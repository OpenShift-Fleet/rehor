import { setTimeout as sleep } from "node:timers/promises";
import type { Pool } from "pg";
import { Counter, collectDefaultMetrics, Gauge, Histogram, Registry } from "prom-client";
import { createLogger } from "./log.js";

export const registry = new Registry();
collectDefaultMetrics({ register: registry });
const logger = createLogger("bot_memory_server.metrics");
const registers = [registry];
const requests = new Counter({
  name: "http_requests_total",
  help: "Total HTTP requests",
  labelNames: ["method", "path", "code"],
  registers,
});
const latency = new Histogram({
  name: "http_request_duration_seconds",
  help: "HTTP request duration in seconds",
  labelNames: ["method", "path"],
  buckets: [0.05, 0.1, 0.25, 0.5, 0.8, 1, 2.5, 5],
  registers,
});

const mcpRequests = new Counter({
  name: "mcp_requests_total",
  help: "Total MCP HTTP requests by protocol version",
  labelNames: ["protocol_version"],
  registers,
});

export function recordMcpRequest(version: string): void {
  mcpRequests.inc({ protocol_version: version });
}

function gauge(column: string, help: string) {
  return new Gauge({
    name: `devbot_db_${column}`,
    help,
    labelNames: ["model", "label"],
    registers,
  });
}

const gauges = {
  cost_usd: gauge("cost_usd", "Lifetime USD spend from DB"),
  input_tokens: gauge("input_tokens", "Lifetime input tokens from DB"),
  output_tokens: gauge("output_tokens", "Lifetime output tokens from DB"),
  cache_read_tokens: gauge("cache_read_tokens", "Lifetime cache read tokens from DB"),
  cache_write_tokens: gauge("cache_write_tokens", "Lifetime cache write tokens from DB"),
  cycles: gauge("cycles", "Lifetime cycle count from DB"),
};

// Existing SLO labels depend on Python's prefix match and Unicode \d.
const id =
  /\/([\p{Nd}a-f]{8}-[\p{Nd}a-f]{4}-[\p{Nd}a-f]{4}-[\p{Nd}a-f]{4}-[\p{Nd}a-f]{12}|\p{Nd}+)/gu;

export function normalizePath(path: string): string {
  return path.replace(id, "/:id");
}

export function recordRequest(method: string, path: string, code: number, seconds: number): void {
  if (path === "/metrics") return;
  const normalized = normalizePath(path);
  requests.inc({ method, path: normalized, code: String(code) });
  latency.observe({ method, path: normalized }, seconds);
}

async function refreshDbGauges(pool: Pool): Promise<void> {
  const { rows } = await pool.query<
    { model: string; label: string } & Record<string, string | number | null>
  >(`
    SELECT COALESCE(model, 'unknown') AS model,
           COALESCE(label, 'unknown') AS label,
           SUM(cost_usd) AS cost_usd,
           SUM(input_tokens) AS input_tokens,
           SUM(output_tokens) AS output_tokens,
           SUM(cache_read_tokens) AS cache_read_tokens,
           SUM(cache_write_tokens) AS cache_write_tokens,
           COUNT(*) AS cycles
    FROM cycles
    GROUP BY model, label
  `);
  for (const row of rows) {
    const labels = { model: row.model, label: row.label };
    for (const [column, metric] of Object.entries(gauges)) {
      metric.set(labels, Number(row[column] ?? 0));
    }
  }
}

export function startGaugeRefresh(pool: Pool): () => Promise<void> {
  const controller = new AbortController();
  const { signal } = controller;
  const loop = (async () => {
    while (!signal.aborted) {
      try {
        await refreshDbGauges(pool);
      } catch (error) {
        logger.error("Failed to refresh DB-backed Prometheus gauges", error);
      }
      await sleep(60_000, undefined, { signal }).catch(() => {});
    }
  })();
  return async () => {
    controller.abort();
    await loop;
  };
}
