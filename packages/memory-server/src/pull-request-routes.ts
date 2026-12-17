import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { inTransaction } from "./db.js";
import { createLogger } from "./log.js";
import { configureRawBodyRoutes, internalServerError, json } from "./rest-routes.js";

const logger = createLogger("bot_memory_server.api");
const text = z.string().min(1).max(500);
const snapshotInput = z.strictObject({
  external_key: text,
  source_type: text,
  host: z.enum(["github", "gitlab"]),
  repository: text.refine((value) => {
    const parts = value.split("/");
    return parts.length >= 2 && parts.every((part) => !["", ".", ".."].includes(part));
  }),
  number: z.int32().positive(),
  url: z.httpUrl().refine((value) => {
    const url = URL.parse(value);
    return url && !url.username && !url.password;
  }),
  // Zod 4.6 measures string limits in code points, as Pydantic does.
  labels: z.array(text.refine((label) => !label.includes("\0"))).max(100),
  title: z.string().max(2000).nullable().default(null),
  state: z.string().max(50).nullable().default(null),
  is_draft: z.boolean().nullable().default(null),
});

type Snapshot = z.output<typeof snapshotInput>;

function replaceSnapshot(pool: Pool, snapshot: Snapshot) {
  return inTransaction(pool, async (client) => {
    const {
      external_key,
      source_type,
      host,
      repository,
      number,
      url,
      title,
      state,
      is_draft,
      labels,
    } = snapshot;
    // SHARE conflicts with reference updates, so label writes cannot race pruning.
    const {
      rows: [task],
    } = await client.query<{ id: number; referenced: boolean }>(
      `SELECT id, task_references_pr(metadata, artifacts, $3, $4, $5, $6, source_url) AS referenced
       FROM tasks WHERE external_key = $1 AND source_type = $2 FOR SHARE`,
      [external_key, source_type, host, repository, number, url],
    );
    if (!task) return { status: 404, body: { error: "task not found" } };
    if (!task.referenced)
      return { status: 409, body: { error: "PR/MR is not referenced by task" } };
    // The upsert locks the parent through replacement and never reassigns it.
    const {
      rows: [pr],
    } = await client.query<{ id: number }>(
      `INSERT INTO pull_requests (task_id, host, repository, number, url, title, state, is_draft)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (host, repository, number) DO UPDATE
       SET url = EXCLUDED.url, title = EXCLUDED.title, state = EXCLUDED.state,
           is_draft = EXCLUDED.is_draft, updated_at = NOW()
       WHERE pull_requests.task_id = EXCLUDED.task_id
       RETURNING id`,
      [task.id, host, repository, number, url, title, state, is_draft],
    );
    if (!pr) return { status: 409, body: { error: "PR/MR is associated with another task" } };
    await client.query("DELETE FROM pull_request_labels WHERE pull_request_id = $1", [pr.id]);
    if (labels.length) {
      await client.query(
        `INSERT INTO pull_request_labels (pull_request_id, label)
         SELECT $1, label FROM unnest($2::text[]) AS labels(label)`,
        [pr.id, [...new Set(labels)]],
      );
    }
    return { status: 200, body: { updated: true } };
  });
}

export function mountPullRequestRoutes(app: FastifyInstance, pool: Pool, token?: string) {
  const expected = token ? Buffer.from(`Bearer ${token}`) : undefined;
  app.register(async (routes) => {
    configureRawBodyRoutes(routes, (error) => logger.error("PR/MR snapshot request failed", error));
    routes.post(
      "/api/internal/pull-requests",
      {
        bodyLimit: 64 * 1024,
        async onRequest({ headers }, reply) {
          if (!expected) return json(reply.code(503), { error: "snapshot ingestion disabled" });
          const auth = Buffer.from(headers.authorization ?? "");
          if (
            headers.origin !== undefined ||
            headers["sec-fetch-site"] !== undefined ||
            auth.length !== expected.length ||
            !timingSafeEqual(auth, expected)
          )
            return json(reply.code(403), { error: "forbidden" });
        },
        errorHandler(error, _request, reply) {
          if (error.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
            return json(reply.code(413), { error: "snapshot exceeds 64 KiB" });
          }
          // A SQLSTATE helps distinguish database failures without logging
          // error messages, SQL, credentials, or snapshot data.
          const sqlstate =
            typeof error.code === "string" && /^[0-9A-Z]{5}$/.test(error.code)
              ? ` (SQLSTATE ${error.code})`
              : "";
          logger.error(`PR/MR snapshot write failed${sqlstate}`);
          return internalServerError(reply);
        },
      },
      async (request, reply) => {
        let payload: unknown;
        try {
          payload = JSON.parse(String(request.body));
        } catch {
          return json(reply.code(400), { error: "invalid PR/MR snapshot" });
        }
        const parsed = snapshotInput.safeParse(payload);
        if (!parsed.success) return json(reply.code(400), { error: "invalid PR/MR snapshot" });
        const result = await replaceSnapshot(pool, parsed.data);
        return json(reply.code(result.status), result.body);
      },
    );
  });
}
