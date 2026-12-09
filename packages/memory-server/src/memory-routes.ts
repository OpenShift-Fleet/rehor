import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, HTTPMethods } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import type { createEventBus } from "./events.js";
import { createLogger } from "./log.js";
import {
  deleteMemory,
  listMemories,
  type MemoryRow,
  memoryColumns,
  memoryFields,
  queryMemoryRows,
  searchMemories,
} from "./memories.js";
import { projectEmbeddings } from "./memory-projection.js";
import { uploadMemories } from "./memory-upload.js";

const logger = createLogger("bot_memory_server.api");
const path = "/api/memories";
type MemoryPath = { Params: { id: string } };
type MemoryQuery = { Querystring: Record<string, string | string[] | undefined> };

function last(query: MemoryQuery["Querystring"], key: string) {
  const value = query[key];
  return (Array.isArray(value) ? value.at(-1) : value) ?? null;
}

function filters(query: MemoryQuery["Querystring"]) {
  return { category: last(query, "category"), repo: last(query, "repo"), tag: last(query, "tag") };
}

function decimal(value: string): bigint {
  const text = value.trim();
  if (!/^[+-]?\d+$/.test(text)) throw new Error("Expected an integer");
  return BigInt(text);
}

const idValue = (id: string) => z.int32().parse(Number(decimal(id)));

export function mountMemoryRoutes(
  app: FastifyInstance,
  pool: Pool,
  bus: ReturnType<typeof createEventBus>,
  uploadMemoryPassword: string | undefined,
): void {
  const expectedAuthorization = uploadMemoryPassword
    ? Buffer.from(`Bearer ${uploadMemoryPassword}`)
    : undefined;
  app.register(async (routes) => {
    routes.removeAllContentTypeParsers();
    routes.addContentTypeParser("*", { parseAs: "string" }, (_request, body, done) =>
      done(null, body),
    );
    routes.setErrorHandler((error, _request, reply) => {
      logger.error("Memory request failed", error);
      return reply.code(500).type("text/plain; charset=utf-8").send("Internal Server Error");
    });
    routes.get<MemoryQuery>(path, ({ query }) =>
      listMemories(
        pool,
        "rest",
        filters(query),
        decimal(last(query, "limit") ?? "20"),
        decimal(last(query, "offset") ?? "0"),
      ),
    );
    routes.get<MemoryQuery>(`${path}/search`, ({ query }, reply) => {
      const q = last(query, "q");
      if (!q) return reply.code(400).send({ error: "missing ?q= parameter" });
      return searchMemories(pool, "rest", q, filters(query), decimal(last(query, "limit") ?? "10"));
    });
    routes.get(`${path}/embeddings`, async () => {
      type ProjectionRow = Pick<
        MemoryRow,
        "id" | "title" | "content" | "category" | "repo" | "tags"
      > & { embedding: number[] };
      const { rows } = await pool.query<ProjectionRow>(
        "SELECT id, title, content, category, repo, tags, embedding FROM memories ORDER BY created_at DESC LIMIT 200",
      );
      const points = projectEmbeddings(rows.map(({ embedding }) => embedding.map(Math.fround)));
      return rows.map(({ embedding: _embedding, content, tags, ...row }, i) => {
        const [x, y, z] = points[i];
        if (![x, y, z].every(Number.isFinite)) throw new Error("Non-finite projection");
        return {
          ...row,
          content: Array.from(content).slice(0, 200).join(""),
          tags: tags ?? [],
          x,
          y,
          z,
        };
      });
    });
    routes.get<MemoryPath>(`${path}/:id`, async ({ params: { id } }, reply) => {
      if (id.includes("/")) return reply.code(404).send("Not Found");
      const {
        rows: [row],
      } = await queryMemoryRows(pool, `SELECT ${memoryColumns} FROM memories WHERE id = $1`, [
        idValue(id),
      ]);
      return row
        ? memoryFields(row, "rest")
        : reply.code(404).send({ error: `Memory ${id} not found` });
    });
    routes.delete<MemoryPath>(`${path}/:id`, async ({ params: { id } }, reply) => {
      if (id.includes("/")) return reply.code(404).send("Not Found");
      return (
        (await deleteMemory(pool, bus, idValue(id))) ??
        reply.code(404).send({ error: `Memory ${id} not found` })
      );
    });
    routes.post(
      `${path}/upload`,
      {
        bodyLimit: 64 * 1024 ** 2, // 64 MiB fits roughly 8,000 memories at 8 KiB each.
        async onRequest({ headers }, reply) {
          if (!expectedAuthorization) return reply.code(404).send({ error: "not found" });
          const authorization = Buffer.from(headers.authorization ?? "");
          if (
            authorization.length !== expectedAuthorization.length ||
            !timingSafeEqual(authorization, expectedAuthorization)
          ) {
            return reply.code(403).send({ error: "forbidden" });
          }
        },
        errorHandler(error, request, reply) {
          if (error.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
            return reply.code(413).send({ error: "payload too large" });
          }
          return routes.errorHandler(error, request, reply);
        },
      },
      ({ body }) => uploadMemories(pool, bus, body),
    );
    routes.get("/api/tags", async () => {
      const { rows } = await pool.query<{ tag: string | null }>(
        "SELECT DISTINCT unnest(tags) AS tag FROM memories ORDER BY tag",
      );
      return rows.map(({ tag }) => tag);
    });

    // Starlette uses the first matching path for 405 and redirects trailing slashes.
    const methods = routes.supportedMethods as HTTPMethods[];
    routes.route<MemoryPath>({
      method: methods.filter((method) => !["HEAD", "GET", "DELETE"].includes(method)),
      url: `${path}/:id`,
      async onRequest({ params: { id } }, reply) {
        if (id.includes("/")) return reply.code(404).send("Not Found");
        return reply
          .header("allow", id === "upload" ? "POST" : "GET, HEAD")
          .code(405)
          .send("Method Not Allowed");
      },
      handler() {},
    });
    for (const url of [path, "/api/tags"]) {
      routes.route({
        url,
        method: methods.filter((method) => method !== "GET" && method !== "HEAD"),
        handler: (_request, reply) =>
          reply.header("allow", "GET, HEAD").code(405).send("Method Not Allowed"),
      });
    }
    for (const url of [`${path}/`, `${path}/:id/`, "/api/tags/"]) {
      routes.route<MemoryPath>({
        url,
        method: methods,
        handler(request, reply) {
          if (request.params.id?.includes("/")) return reply.code(404).send("Not Found");
          const location = request.url.replace(/\/(?=\?|$)/, "");
          return reply.redirect(`${request.protocol}://${request.host}${location}`, 307);
        },
      });
    }
  });
}
