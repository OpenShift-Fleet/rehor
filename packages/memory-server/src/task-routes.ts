import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { inTransaction } from "./db.js";
import type { EventBus } from "./events.js";
import { createLogger } from "./log.js";
import {
  configureRawBodyRoutes,
  json,
  lastParam,
  positiveId,
  QueryError,
  queryParamsOf,
} from "./rest-routes.js";
import { AmbiguousTaskKeyError, archiveTask, lockTask, TaskArchiveError } from "./task-archive.js";
import { activeStatuses, restoredStatus, type TaskRow, taskFields } from "./task-rows.js";
import { searchTasks, validateTaskSearch } from "./task-search.js";
import { isObject, pythonTruthy } from "./values.js";

const logger = createLogger("bot_memory_server.api");
const statuses = new Set([...activeStatuses, "paused", "done", "archived"]);
const paginationError = "limit must be positive and offset nonnegative integers";

function last(query: URLSearchParams, key: string): string | undefined {
  return lastParam(query, key);
}

function pageInt(value: string | undefined, fallback: bigint): bigint {
  if (value === undefined) return fallback;
  const text = value.trim();
  if (!/^[+-]?\d(?:_?\d)*$/.test(text)) throw new QueryError(paginationError);
  // Keep PG's signed int8 range, even when the value is too big for JS numbers.
  const int = BigInt(text.replaceAll("_", ""));
  if (int < 0n || int > 9223372036854775807n) throw new QueryError(paginationError);
  return int;
}

type Notification = { event_type: string; message: string; sent_at: string };

function restTask(row: TaskRow, notification?: Notification) {
  return {
    ...taskFields(row),
    jira_key: row.external_key,
    ...(notification && { slack_notification: notification }),
  };
}

async function listTasks(pool: Pool, query: URLSearchParams) {
  const status = last(query, "status");
  const exclude = last(query, "exclude_status");
  const instance = last(query, "instance_id");
  const limit = pageInt(last(query, "limit"), 20n);
  const offset = pageInt(last(query, "offset"), 0n);
  if (limit === 0n) throw new QueryError(paginationError);
  const text = validateTaskSearch(last(query, "q"));
  if ([status, exclude].some((value) => value && !statuses.has(value)))
    throw new QueryError("unsupported task status");
  const task = last(query, "task_id");
  const filters: string[] = [];
  const args: string[] = [];
  if (task !== undefined) {
    const id = positiveId(task, "task_id must be a positive task ID");
    filters.push(`id = $${args.push(String(id))}`);
  }
  if (status) filters.push(`status = $${args.push(status)}::task_status`);
  if (exclude && (text !== undefined || !status))
    filters.push(`status != $${args.push(exclude)}::task_status`);
  if (instance) filters.push(`instance_id = $${args.push(instance)}`);
  const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
  const order = status === "archived" ? "last_addressed" : "created_at";
  const { total, rows } =
    text !== undefined
      ? await searchTasks(pool, text, filters, args, order, limit, offset)
      : await (async () => {
          const {
            rows: [{ count }],
          } = await pool.query<{ count: number }>(`SELECT COUNT(*) FROM tasks ${where}`, args);
          const { rows } = await pool.query<TaskRow>(
            `SELECT * FROM tasks ${where} ORDER BY ${order} DESC, id DESC LIMIT $${args.push(String(limit))} OFFSET $${args.push(String(offset))}`,
            args,
          );
          return { total: count, rows };
        })();
  const notifications = new Map<string, Notification>();
  if (rows.length) {
    const { rows: found } = await pool.query<Notification & { external_key: string }>(
      `SELECT DISTINCT ON (external_key) external_key, event_type, message, sent_at
       FROM slack_notifications WHERE external_key = ANY($1) ORDER BY external_key, sent_at DESC`,
      [rows.map((row) => row.external_key)],
    );
    for (const { external_key, ...notification } of found)
      notifications.set(external_key, notification);
  }
  return {
    items: rows.map((row) => restTask(row, notifications.get(row.external_key))),
    total,
    limit: Number(limit),
    offset: Number(offset),
  };
}

function pauseReason(raw: unknown): string {
  let body: unknown;
  try {
    body = JSON.parse(String(raw));
  } catch {
    body = null;
  }
  const reason = isObject(body) ? body.paused_reason : null;
  if (!pythonTruthy(reason)) return "Paused via dashboard";
  if (typeof reason !== "string") throw new Error("Invalid pause reason");
  return reason;
}

export function mountTaskRoutes(app: FastifyInstance, pool: Pool, bus: EventBus): void {
  app.register(async (routes) => {
    configureRawBodyRoutes(routes, (error) => logger.error("Task request failed", error));
    routes.get("/api/tasks", async (request, reply) => {
      try {
        return json(reply, await listTasks(pool, queryParamsOf(request)));
      } catch (error) {
        if (error instanceof QueryError) return json(reply.code(400), { error: error.message });
        throw error;
      }
    });
    routes.delete<{ Params: { "*": string } }>("/api/tasks/*", async (request, reply) => {
      const external_key = request.params["*"];
      if (!external_key) return reply.code(400).send({ error: "missing key" });
      const query = queryParamsOf(request);
      const manual = (last(query, "manual") ?? "false").toLowerCase();
      if (manual !== "true" && manual !== "false")
        return reply.code(400).send({ error: "manual must be true or false" });
      const source = last(query, "source_type");
      if (source === "") return reply.code(400).send({ error: "source_type must not be empty" });
      try {
        const { row, changed } = await archiveTask(
          pool,
          external_key,
          source ?? null,
          manual === "true",
        );
        if (changed) bus.publish("task_archived", { external_key, source_type: row.source_type });
        return { archived: true, external_key, task: restTask(row) };
      } catch (error) {
        if (error instanceof TaskArchiveError) return reply.code(error.status).send(error.payload);
        throw error;
      }
    });
    routes.post<{ Params: { "*": string } }>("/api/tasks/*", async (request, reply) => {
      const path = request.params["*"];
      const split = path.lastIndexOf("/");
      const action = path.slice(split + 1);
      if (split < 0 || !["pause", "unpause", "unarchive"].includes(action))
        return reply.callNotFound();
      const external_key = path.slice(0, split);
      if (!external_key) return reply.code(400).send({ error: "missing key" });
      const source = last(queryParamsOf(request), "source_type");
      if (source === "") return reply.code(400).send({ error: "source_type must not be empty" });
      const reason = action === "pause" ? pauseReason(request.body) : null;
      const previous = action === "unarchive" ? "archived" : "paused";
      const eligible = action === "pause" ? activeStatuses : [previous];
      try {
        const row = await inTransaction(pool, async (db) => {
          const existing = await lockTask(db, external_key, source ?? null, eligible);
          if (!existing || !eligible.includes(existing.status)) return;
          if (reason !== null) {
            const { rows } = await db.query<TaskRow>(
              `UPDATE tasks SET status = 'paused', outcome_report_id = NULL, last_addressed = NOW(),
                paused_reason = $2, metadata = jsonb_set(COALESCE(metadata, '{}'), '{status_before_pause}', to_jsonb(status::text))
               WHERE id = $1 RETURNING *`,
              [existing.id, reason],
            );
            return rows[0];
          }
          const { rows } = await db.query<TaskRow>(
            `UPDATE tasks SET status = $2::task_status, paused_reason = NULL, outcome_report_id = NULL,
              ${action === "unarchive" ? "archived_at = NULL," : ""}
              last_addressed = NOW(), metadata = metadata - 'status_before_pause'
             WHERE id = $1 RETURNING *`,
            [existing.id, restoredStatus(existing)],
          );
          return rows[0];
        });
        if (!row)
          return reply.code(404).send({
            error: `Task ${external_key} not found or not ${action === "pause" ? "active" : previous}`,
          });
        bus.publish("task_updated", {
          external_key,
          status: row.status,
          ...(reason !== null && { summary: reason }),
        });
        return {
          [action === "pause" ? "paused" : action === "unarchive" ? "unarchived" : "unpaused"]:
            true,
          external_key,
          task: restTask(row),
        };
      } catch (error) {
        if (error instanceof AmbiguousTaskKeyError)
          return reply.code(409).send({ error: error.message });
        throw error;
      }
    });
  });
}
