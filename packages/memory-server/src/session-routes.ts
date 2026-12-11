import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import type { createEventBus } from "./events.js";
import { createLogger } from "./log.js";
import { configureRawBodyRoutes } from "./rest-routes.js";
import { mountSessionLocks } from "./session-locks.js";
import { mountSessionRegistry } from "./session-registry.js";

const logger = createLogger("bot_memory_server.api");

export function mountSessionRoutes(
  app: FastifyInstance,
  pool: Pool,
  bus: ReturnType<typeof createEventBus>,
): void {
  app.register(async (routes) => {
    configureRawBodyRoutes(routes, (error) => logger.error("Session request failed", error));
    mountSessionLocks(routes, pool, bus);
    mountSessionRegistry(routes, pool, bus);
  });
}
