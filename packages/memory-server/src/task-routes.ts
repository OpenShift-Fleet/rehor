import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { isObject, pythonTruthy } from "./artifacts.js";
import type { createEventBus } from "./events.js";
import { createLogger } from "./log.js";
import { archiveTask, TaskArchiveError } from "./task-archive.js";
import { activeStatuses, restoredStatus, type TaskRow, taskFields } from "./task-rows.js";

const logger = createLogger("bot_memory_server.api");

function params(request: FastifyRequest): URLSearchParams {
  const query = request.url.indexOf("?");
  return new URLSearchParams(query < 0 ? "" : request.url.slice(query));
}

function last(query: URLSearchParams, key: string): string | null {
  return query.getAll(key).at(-1) ?? null;
}

function pageInt(value: string | null, fallback: bigint): bigint {
  if (value === null) return fallback;
  const text = value.trim();
  if (!/^[+-]?\d(?:_?\d)*$/.test(text)) throw new Error("Invalid pagination integer");
  // Keep PG's signed int8 range, even when the value is too big for JS numbers.
  const int = BigInt(text.replaceAll("_", ""));
  if (int < 0n || int > 9223372036854775807n) throw new Error("Invalid pagination range");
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
  const filters: string[] = [];
  const args: string[] = [];
  if (status) filters.push(`status = $${args.push(status)}::task_status`);
  else if (exclude) filters.push(`status != $${args.push(exclude)}::task_status`);
  if (instance) filters.push(`instance_id = $${args.push(instance)}`);
  const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
  const order = status === "archived" ? "last_addressed" : "created_at";
  const {
    rows: [{ count: total }],
  } = await pool.query<{ count: number }>(`SELECT COUNT(*) FROM tasks ${where}`, args);
  const { rows } = await pool.query<TaskRow>(
    `SELECT * FROM tasks ${where} ORDER BY ${order} DESC LIMIT $${args.push(String(limit))} OFFSET $${args.push(String(offset))}`,
    args,
  );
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

export function mountTaskRoutes(
  app: FastifyInstance,
  pool: Pool,
  bus: ReturnType<typeof createEventBus>,
): void {
  app.register(async (routes) => {
    // Starlette attempts JSON decoding regardless of Content-Type and ignores malformed bodies.
    routes.removeAllContentTypeParsers();
    routes.addContentTypeParser("*", { parseAs: "string" }, (_request, body, done) =>
      done(null, body),
    );
    routes.setErrorHandler((error, _request, reply) => {
      logger.error("Task request failed", error);
      return reply.code(500).type("text/plain; charset=utf-8").send("Internal Server Error");
    });
    routes.get("/api/tasks", (request) => listTasks(pool, params(request)));
    routes.delete<{ Params: { "*": string } }>("/api/tasks/*", async (request, reply) => {
      const external_key = request.params["*"];
      if (!external_key) return reply.code(400).send({ error: "missing key" });
      const query = params(request);
      const manual = (last(query, "manual") ?? "false").toLowerCase();
      if (manual !== "true" && manual !== "false")
        return reply.code(400).send({ error: "manual must be true or false" });
      const source = last(query, "source_type");
      if (source === "") return reply.code(400).send({ error: "source_type must not be empty" });
      try {
        const { row, changed } = await archiveTask(pool, external_key, source, manual === "true");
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
      if (action === "pause") {
        const reason = pauseReason(request.body);
        const {
          rows: [row],
        } = await pool.query<TaskRow>(
          `UPDATE tasks SET status = 'paused', outcome_report_id = NULL, last_addressed = NOW(),
            paused_reason = $2, metadata = jsonb_set(COALESCE(metadata, '{}'), '{status_before_pause}', to_jsonb(status::text))
           WHERE external_key = $1 AND status = ANY($3::task_status[]) RETURNING *`,
          [external_key, reason, activeStatuses],
        );
        if (!row)
          return reply.code(404).send({ error: `Task ${external_key} not found or not active` });
        bus.publish("task_updated", { external_key, status: "paused", summary: reason });
        return { paused: true, external_key, task: restTask(row) };
      }
      const previous = action === "unarchive" ? "archived" : "paused";
      const missing = { error: `Task ${external_key} not found or not ${previous}` };
      const {
        rows: [existing],
      } = await pool.query<TaskRow>(
        "SELECT * FROM tasks WHERE external_key = $1 AND status = $2::task_status",
        [external_key, previous],
      );
      if (!existing) return reply.code(404).send(missing);
      const status = restoredStatus(existing);
      const {
        rows: [row],
      } = await pool.query<TaskRow>(
        `UPDATE tasks SET status = $2::task_status, paused_reason = NULL, outcome_report_id = NULL,
          ${action === "unarchive" ? "archived_at = NULL," : ""}
          last_addressed = NOW(), metadata = metadata - 'status_before_pause'
         WHERE external_key = $1 AND status = $3::task_status RETURNING *`,
        [external_key, status, previous],
      );
      if (!row) return reply.code(404).send(missing);
      bus.publish("task_updated", { external_key, status });
      return {
        [action === "unarchive" ? "unarchived" : "unpaused"]: true,
        external_key,
        task: restTask(row),
      };
    });
  });
}
