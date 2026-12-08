import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { isObject, pythonTruthy } from "./artifacts.js";
import { type StatusRow, statusFields, updateStatus } from "./bot-status.js";
import type { createEventBus } from "./events.js";
import { loadInstanceNavigation } from "./instance-navigation.js";
import { createLogger } from "./log.js";
import { parseTaskTimestamp } from "./time.js";

const logger = createLogger("bot_memory_server.api");
type InstanceRow = StatusRow & {
  instance_id: string;
  idle_consecutive_cycles: number;
  last_idle_reminder_sent_at: string | null;
};
type InstancePath = { Params: { instance_id: string } };

function objectBody(raw: unknown): Record<string, unknown> {
  const body: unknown = JSON.parse(String(raw));
  if (!isObject(body)) throw new Error("Expected a JSON object");
  return body;
}

function optionalText(value: unknown): string | null {
  if (value == null || typeof value === "string") return value ?? null;
  throw new Error("Expected a string");
}

const idleCycles = z.int32().nullish();

export function mountStatusRoutes(
  app: FastifyInstance,
  pool: Pool,
  bus: ReturnType<typeof createEventBus>,
): void {
  const navigation = loadInstanceNavigation(process.env.INSTANCE_NAVIGATION ?? "");
  function instanceFields(row: InstanceRow, activeTasks = 0) {
    return {
      ...statusFields(row),
      active_tasks: activeTasks,
      max_tasks: 10,
      ...navigation.get(row.instance_id),
      idle_consecutive_cycles: row.idle_consecutive_cycles || 0,
      last_idle_reminder_sent_at: row.last_idle_reminder_sent_at,
    };
  }

  app.register(async (routes) => {
    routes.removeAllContentTypeParsers();
    routes.addContentTypeParser("*", { parseAs: "string" }, (_request, body, done) =>
      done(null, body),
    );
    routes.setErrorHandler((error, _request, reply) => {
      logger.error("Status request failed", error);
      return reply.code(500).type("text/plain; charset=utf-8").send("Internal Server Error");
    });
    routes.get("/api/bot-status", async () => {
      const {
        rows: [row],
      } = await pool.query<StatusRow>("SELECT * FROM bot_status WHERE id = 1");
      return row ? statusFields(row) : { state: "unknown", message: "" };
    });
    routes.post("/api/bot-status", async (request, reply) => {
      const {
        state,
        message = "",
        external_key,
        source_type,
        repo,
        instance_id,
      } = objectBody(request.body);
      if (state !== "working" && state !== "idle" && state !== "error")
        return reply.code(400).send({ error: "state must be working, idle, or error" });
      const row = await updateStatus(pool, "rest", {
        state,
        message: optionalText(message),
        external_key: optionalText(external_key),
        source_type: optionalText(
          pythonTruthy(source_type) ? source_type : external_key ? "jira" : null,
        ),
        repo: optionalText(repo),
        instance_id: optionalText(instance_id),
      });
      const result = statusFields(row);
      bus.publish("bot_status", result);
      return result;
    });
    routes.get("/api/instances", async () => {
      const { rows } = await pool.query<InstanceRow>(
        "SELECT * FROM bot_instances ORDER BY updated_at DESC",
      );
      const { rows: counts } = await pool.query<{ instance_id: string; active: number }>(
        `SELECT instance_id, COUNT(*) AS active
        FROM tasks
        WHERE status IN ('in_progress', 'pr_open', 'pr_changes')
        AND instance_id IS NOT NULL
        GROUP BY instance_id`,
      );
      const active = new Map(counts.map((row) => [row.instance_id, row.active]));
      return rows.map((row) => instanceFields(row, active.get(row.instance_id)));
    });
    routes.get<InstancePath>("/api/instances/:instance_id", async ({ params }, reply) => {
      if (params.instance_id.includes("/")) return reply.code(404).send("Not Found");
      const {
        rows: [row],
      } = await pool.query<InstanceRow>("SELECT * FROM bot_instances WHERE instance_id = $1", [
        params.instance_id,
      ]);
      return row ? instanceFields(row) : reply.code(404).send({ error: "not found" });
    });
    routes.patch<InstancePath>("/api/instances/:instance_id/idle", async (request, reply) => {
      if (request.params.instance_id.includes("/")) return reply.code(404).send("Not Found");
      const { idle_consecutive_cycles, last_idle_reminder_sent_at } = objectBody(request.body);
      let lastSent: string | null = null;
      if (last_idle_reminder_sent_at != null) {
        try {
          if (typeof last_idle_reminder_sent_at !== "string") throw new Error();
          lastSent = parseTaskTimestamp(last_idle_reminder_sent_at);
        } catch {
          return reply.code(400).send({ error: "invalid last_idle_reminder_sent_at" });
        }
      }
      const {
        rows: [row],
      } = await pool.query<InstanceRow>(
        `INSERT INTO bot_instances (instance_id, idle_consecutive_cycles, last_idle_reminder_sent_at)
        VALUES ($1, $2, $3)
        ON CONFLICT (instance_id) DO UPDATE SET
            idle_consecutive_cycles    = $2,
            last_idle_reminder_sent_at = $3
        RETURNING *`,
        [request.params.instance_id, idleCycles.parse(idle_consecutive_cycles) ?? 0, lastSent],
      );
      return instanceFields(row);
    });
  });
}
