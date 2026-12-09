import { createHash, timingSafeEqual } from "node:crypto";
import { unescape as decodePath } from "node:querystring";
import fastify from "fastify";
import { json } from "./rest-routes.js";

function digest(key: string): Buffer {
  return createHash("sha256").update(key).digest();
}

export function createReadonlyServer(apiKey: string | undefined) {
  const app = fastify();
  const expected = apiKey ? digest(apiKey) : undefined;
  app.addHook("onRequest", async (request, reply) => {
    const path = decodePath(request.url.split("?", 1)[0]);
    if (request.method === "GET" && path === "/health") return;
    if (path.startsWith("/api/task-outcomes/")) {
      const key = request.headers["x-api-key"];
      // Hash first so unequal key lengths still go through the same comparison.
      if (!expected || typeof key !== "string" || !timingSafeEqual(expected, digest(key))) {
        return json(reply.code(401), { error: "unauthorized" });
      }
      return;
    }
    return reply.code(404).send({ error: "not found" });
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: "not found" }));
  app.get("/health", { exposeHeadRoute: false }, async () => ({ status: "ok" }));
  return app;
}
