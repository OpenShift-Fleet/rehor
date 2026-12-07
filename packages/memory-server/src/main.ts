import { join } from "node:path";
import { unescape as decodePath } from "node:querystring";
import fastifyStatic from "@fastify/static";
import fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { loadConfig } from "./config.js";
import { initPool } from "./db.js";
import { createLogger, setupLogging } from "./log.js";
import { recordRequest, registry, startGaugeRefresh } from "./metrics.js";

const logger = createLogger("bot_memory_server.server");
const access = createLogger("access");
const host = "0.0.0.0";
const mainPort = 8080;
const metricsPort = 9091;

function logAccess(request: FastifyRequest, reply: FastifyReply): string {
  const path = decodePath(request.url.split("?", 1)[0]);
  access.info(`${request.method} ${path} ${reply.statusCode}`);
  return path;
}

async function main(): Promise<void> {
  const config = loadConfig();
  setupLogging(config.debug);
  const app = fastify();
  const metrics = fastify();
  const shutdown = new AbortController();
  process.once("SIGTERM", () => shutdown.abort());
  process.once("SIGINT", () => shutdown.abort());
  const stopped = new Promise<void>((resolve) => {
    shutdown.signal.addEventListener("abort", () => resolve(), { once: true });
  });

  app.addHook("onResponse", async (request, reply) => {
    const path = logAccess(request, reply);
    recordRequest(request.method, path, reply.statusCode, reply.elapsedTime / 1000);
  });
  app.register(fastifyStatic, { root: config.staticDir, prefix: "/static/", index: false });
  app.register(fastifyStatic, {
    root: join(config.staticDir, "assets"),
    prefix: "/assets/",
    index: false,
    decorateReply: false,
  });
  app.get("/", (_request, reply) => reply.sendFile("index.html"));
  app.get("/health", async () => ({ status: "ok" }));
  metrics.addHook("onResponse", async (request, reply) => {
    logAccess(request, reply);
  });
  metrics.get("/metrics", async (_request, reply) => {
    return reply.type(registry.contentType).send(await registry.metrics());
  });

  let pool: Pool | undefined;
  let stopGauges: (() => Promise<void>) | undefined;
  try {
    logger.info("Connecting to database...");
    pool = await initPool(config.databaseUrl);
    logger.info("Database ready");
    if (shutdown.signal.aborted) return;
    stopGauges = startGaugeRefresh(pool);
    await app.listen({ host, port: mainPort });
    logger.info(`Main server listening on port ${mainPort}`);
    if (shutdown.signal.aborted) return;
    await metrics.listen({ host, port: metricsPort });
    logger.info(`Metrics server listening on port ${metricsPort}`);
    await stopped;
  } finally {
    try {
      await Promise.all([app.close(), metrics.close()]);
    } finally {
      await stopGauges?.();
      await pool?.end();
    }
  }
}

main().catch((error) => {
  logger.error("Fatal error during memory server startup/execution", error);
  process.exitCode = 1;
});
