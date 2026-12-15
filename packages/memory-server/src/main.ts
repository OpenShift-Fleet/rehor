import { join } from "node:path";
import fastifyStatic from "@fastify/static";
import fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { loadConfig } from "./config.js";
import { mountCostRoutes } from "./cost-routes.js";
import { mountCycleRunRoutes } from "./cycle-run-routes.js";
import { initPool } from "./db.js";
import { embed } from "./embeddings.js";
import { createEventBus, mountEvents } from "./events.js";
import { mountGroupedSearchRoutes } from "./grouped-search.js";
import { registerKonfluxTools } from "./konflux-tools.js";
import { createLogger, setupLogging } from "./log.js";
import { mountMcp } from "./mcp.js";
import { mountMemoryRoutes } from "./memory-routes.js";
import { registerMemoryTools } from "./memory-tools.js";
import { recordRequest, registry, startGaugeRefresh } from "./metrics.js";
import { registerOrgMemberTools } from "./org-member-tools.js";
import { mountOutcomeReadRoutes } from "./outcome-read-routes.js";
import { registerProgressTools } from "./progress-tools.js";
import { mountPullRequestRoutes } from "./pull-request-routes.js";
import { createReadonlyServer } from "./readonly.js";
import { decodePath } from "./rest-routes.js";
import { mountSessionRoutes } from "./session-routes.js";
import { registerSlackTools } from "./slack-tools.js";
import { mountStatusRoutes } from "./status-routes.js";
import { registerStatusTools } from "./status-tools.js";
import { registerTaskDocumentTools } from "./task-document-tools.js";
import { registerOutcomeTools } from "./task-outcomes.js";
import { mountTaskRoutes } from "./task-routes.js";
import { registerTaskTools } from "./task-tools.js";
import { createToolRegistry } from "./tools.js";

const logger = createLogger("bot_memory_server.server");
const access = createLogger("access");
const host = "0.0.0.0";
const mainPort = 8080;
const readonlyPort = 8081;
const metricsPort = 9091;

function logAccess(request: FastifyRequest, reply: FastifyReply): string {
  const path = decodePath(request.url);
  access.info(`${request.method} ${path} ${reply.statusCode}`);
  return path;
}

async function main(): Promise<void> {
  const config = loadConfig();
  setupLogging(config.debug);
  const app = fastify();
  const { readonlyKey } = config;
  const readonly = createReadonlyServer(readonlyKey);
  const metrics = fastify();
  if (readonlyKey) logger.info("Readonly server: API key authentication enabled");
  else
    logger.warn(
      "Readonly server: READONLY_API_KEY not set, task-outcome endpoints will return 401",
    );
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
  const bus = createEventBus();
  mountEvents(app, bus);
  app.register(fastifyStatic, { root: config.staticDir, prefix: "/static/", index: false });
  app.register(fastifyStatic, {
    root: join(config.staticDir, "assets"),
    prefix: "/assets/",
    index: false,
    decorateReply: false,
  });
  app.get("/", (_request, reply) => reply.sendFile("index.html"));
  app.get("/health", async () => ({ status: "ok" }));
  readonly.addHook("onResponse", async (request, reply) => {
    logAccess(request, reply);
  });
  metrics.addHook("onResponse", async (request, reply) => {
    logAccess(request, reply);
  });
  metrics.get("/metrics", async (_request, reply) => {
    return reply.type(registry.contentType).send(await registry.metrics());
  });

  let pool: Pool | undefined;
  let stopGauges: (() => Promise<void>) | undefined;
  try {
    await metrics.listen({ host, port: metricsPort });
    logger.info(`Metrics server listening on port ${metricsPort}`);
    if (shutdown.signal.aborted) return;
    logger.info("Loading embedding model...");
    await embed("");
    logger.info("Embedding model ready");
    if (shutdown.signal.aborted) return;
    logger.info("Connecting to database...");
    pool = await initPool(config.databaseUrl);
    logger.info("Database ready");
    if (shutdown.signal.aborted) return;
    const tools = createToolRegistry();
    registerTaskTools(tools, pool, bus, config.jiraBrowse);
    registerOutcomeTools(tools, pool, bus);
    registerStatusTools(tools, pool, bus);
    registerProgressTools(tools, pool, bus);
    registerTaskDocumentTools(tools, pool);
    registerMemoryTools(tools, pool, bus);
    registerSlackTools(tools, pool, bus, config.slackWebhookUrl);
    registerKonfluxTools(tools, config.konfluxClusters, config.kubearchiveToken);
    registerOrgMemberTools(tools, pool, config.trustedBotAccounts);
    mountMcp(app, tools);
    mountMemoryRoutes(app, pool, bus, config.uploadMemoryPassword);
    mountTaskRoutes(app, pool, bus);
    mountGroupedSearchRoutes(app, pool);
    mountPullRequestRoutes(app, pool, config.prSnapshotWriteToken);
    mountOutcomeReadRoutes(app, pool);
    mountOutcomeReadRoutes(readonly, pool);
    mountStatusRoutes(app, pool, bus, config.instanceNavigation);
    mountSessionRoutes(app, pool, bus);
    mountCycleRunRoutes(app, pool, bus);
    mountCostRoutes(app, pool, bus);
    stopGauges = startGaugeRefresh(pool);
    await app.listen({ host, port: mainPort });
    logger.info(`Main server listening on port ${mainPort}`);
    if (shutdown.signal.aborted) return;
    await readonly.listen({ host, port: readonlyPort });
    logger.info(`Readonly server listening on port ${readonlyPort}`);
    await stopped;
  } finally {
    try {
      await Promise.all([app.close(), readonly.close(), metrics.close()]);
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
