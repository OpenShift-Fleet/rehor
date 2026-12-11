import type { FastifyInstance, HTTPMethods } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { analytics, stats } from "./analytics.js";
import { isObject, pythonTruthy } from "./artifacts.js";
import { costFilter, costNumber, queryInteger } from "./cost-query.js";
import type { createEventBus } from "./events.js";
import { createLogger } from "./log.js";
import { configureRawBodyRoutes, json, queryOf } from "./rest-routes.js";

const logger = createLogger("bot_memory_server.api");
const costsPath = "/api/costs";
const analyticsPath = "/api/analytics";
const statsPath = "/api/stats";
const text = z.string().nullable();
// This REST route passes JSON scalars directly to asyncpg, not through Pydantic.
const numeric = z.union([z.number(), z.boolean()]).transform(Number);
const integer = numeric.transform(Math.trunc).pipe(z.int32()).default(0);
const cycleBody = z.object({
  label: z.string().default(""),
  session_id: text.default(""),
  num_turns: integer,
  duration_ms: integer,
  cost_usd: numeric.default(0),
  input_tokens: integer,
  output_tokens: integer,
  cache_read_tokens: integer,
  cache_write_tokens: integer,
  model: text.default(""),
  is_error: z.boolean().default(false),
  no_work: z.boolean().default(false),
  external_key: text.default(null),
  source_type: text.default(null),
  repo: text.default(null),
  work_type: text.default(null),
  summary: text.default(null),
  instance_id: text.default(null),
});

type CycleRow = z.output<typeof cycleBody> & {
  id: number;
  timestamp: string;
  cost_status: string | null;
  cost_incomplete: boolean;
};
type DailyRow = {
  day: string;
  cycles: number;
  total_cost: string;
  input_tokens: number;
  output_tokens: number;
  cache_read: number;
  cache_write: number;
  total_duration: number;
  total_turns: number;
  idle_cycles: number;
  error_cycles: number;
  estimated_cycles: number;
  incomplete_cycles: number;
};

function cycleFields(row: CycleRow) {
  return { ...row, cost_usd: costNumber(row.cost_usd) };
}

export function mountCostRoutes(
  app: FastifyInstance,
  pool: Pool,
  bus: ReturnType<typeof createEventBus>,
): void {
  app.register(async (routes) => {
    configureRawBodyRoutes(routes, (error) =>
      logger.error("Cost or analytics request failed", error),
    );
    routes.get(costsPath, async (request, reply) => {
      const limit = queryInteger(queryOf(request)("limit") ?? "200");
      const { where, params } = costFilter(request);
      const { rows: items } = await pool.query<CycleRow>(
        `SELECT * FROM cycles WHERE ${where} ORDER BY timestamp DESC LIMIT $${params.length + 1}`,
        [...params, limit],
      );
      const { rows: daily } = await pool.query<DailyRow>(
        `
        SELECT DATE(timestamp) AS day,
               COUNT(*) AS cycles,
               SUM(cost_usd::numeric) AS total_cost,
               SUM(input_tokens) AS input_tokens,
               SUM(output_tokens) AS output_tokens,
               SUM(cache_read_tokens) AS cache_read,
               SUM(cache_write_tokens) AS cache_write,
               SUM(duration_ms) AS total_duration,
               SUM(num_turns) AS total_turns,
               SUM(CASE WHEN no_work THEN 1 ELSE 0 END) AS idle_cycles,
               SUM(CASE WHEN is_error THEN 1 ELSE 0 END) AS error_cycles,
               COUNT(*) FILTER (WHERE cost_status = 'estimated') AS estimated_cycles,
               COUNT(*) FILTER (WHERE cost_incomplete OR cost_status = 'unknown') AS incomplete_cycles
        FROM cycles
        WHERE ${where}
        GROUP BY DATE(timestamp)
        ORDER BY day DESC
        `,
        params,
      );
      return json(reply, {
        items: items.map(cycleFields),
        daily: daily.map((row) => ({ ...row, total_cost: costNumber(row.total_cost) })),
      });
    });
    routes.post(costsPath, async (request, reply) => {
      const body: unknown = JSON.parse(String(request.body));
      if (!isObject(body)) throw new Error("Expected a JSON object");
      const { cost_status = null, cost_usd = 0 } = body;
      if (
        cost_status !== null &&
        cost_status !== "provider" &&
        cost_status !== "estimated" &&
        cost_status !== "unknown"
      ) {
        return json(reply.code(400), { error: "Invalid cost_status" });
      }
      const unknownCost = cost_status === "unknown";
      if (unknownCost && cost_usd !== null && cost_usd !== 0 && cost_usd !== false) {
        return json(reply.code(400), { error: "Unknown cost must have cost_usd = 0" });
      }
      const cycle = cycleBody.parse({
        ...body,
        cost_usd: unknownCost ? 0 : cost_usd,
        source_type: pythonTruthy(body.source_type)
          ? body.source_type
          : pythonTruthy(body.external_key)
            ? "jira"
            : null,
      });
      const {
        rows: [row],
      } = await pool.query<CycleRow>(
        `
        INSERT INTO cycles (label, session_id, num_turns, duration_ms, cost_usd,
                            input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                            model, is_error, no_work,
                            external_key, source_type, repo, work_type, summary, instance_id,
                            cost_status, cost_incomplete)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
        RETURNING *
        `,
        [
          cycle.label,
          cycle.session_id,
          cycle.num_turns,
          cycle.duration_ms,
          costNumber(Math.fround(cycle.cost_usd)),
          cycle.input_tokens,
          cycle.output_tokens,
          cycle.cache_read_tokens,
          cycle.cache_write_tokens,
          cycle.model,
          cycle.is_error,
          cycle.no_work,
          cycle.external_key,
          cycle.source_type,
          cycle.repo,
          cycle.work_type,
          cycle.summary,
          cycle.instance_id,
          cost_status,
          pythonTruthy(body.cost_incomplete) || unknownCost,
        ],
      );
      const result = cycleFields(row);
      bus.publish("cycle_recorded", result);
      return json(reply.code(201), result);
    });
    routes.get(analyticsPath, async (request, reply) =>
      json(reply, await analytics(pool, costFilter(request))),
    );
    routes.get(statsPath, async (_request, reply) => json(reply, await stats(pool)));

    const methods = routes.supportedMethods as HTTPMethods[];
    for (const path of [costsPath, analyticsPath, statsPath]) {
      const allowed = path === costsPath ? ["GET", "POST", "HEAD"] : ["GET", "HEAD"];
      routes.route({
        method: methods.filter((method) => !allowed.includes(method)),
        url: path,
        // Reject unsupported methods before parsing a body, like Starlette.
        async onRequest(_request, reply) {
          return reply.header("allow", allowed.join(", ")).code(405).send("Method Not Allowed");
        },
        handler() {},
      });
      routes.route({
        method: methods,
        url: `${path}/`,
        async onRequest(request, reply) {
          const location = request.url.replace(/\/(?=\?|$)/, "");
          return reply.redirect(`${request.protocol}://${request.host}${location}`, 307);
        },
        handler() {},
      });
    }
  });
}
