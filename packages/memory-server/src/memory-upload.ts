import type { Pool } from "pg";
import { toSql } from "pgvector/pg";
import { z } from "zod";
import { isObject, pythonTruthy } from "./artifacts.js";
import { constraintError } from "./db.js";
import { embed } from "./embeddings.js";
import type { createEventBus } from "./events.js";
import { createLogger } from "./log.js";
import { formatArgIssues } from "./tool-input.js";

const logger = createLogger("bot_memory_server.api");
const text = z.string().nullable();
const identity = z.object({ title: text, category: text, repo: text.default(null) });
const fields = z.object({
  content: text,
  tags: z.array(z.string()),
  metadata: z.unknown().refine(isObject).nullable().default(null),
  external_key: text.default(null),
  source_type: text.default(null),
});

function uploadArgs<S extends z.ZodObject>(schema: S, raw: unknown): z.output<S> {
  const parsed = schema.safeParse(raw, { reportInput: true });
  if (!parsed.success) throw new Error(formatArgIssues(parsed.error.issues));
  return parsed.data;
}

export async function uploadMemories(
  pool: Pool,
  bus: ReturnType<typeof createEventBus>,
  raw: unknown,
) {
  const body: unknown = JSON.parse(String(raw));
  if (!isObject(body)) throw new Error("Expected a JSON object");
  const memories = pythonTruthy(body.memories) ? body.memories : [];
  if (!Array.isArray(memories)) throw new Error("Expected a memories array");
  let uploaded = 0;
  const errors = [];
  for (const [index, memory] of memories.entries()) {
    if (!isObject(memory)) throw new Error("Expected a memory object");
    const missing = ["title", "category", "content"].find((field) => !Object.hasOwn(memory, field));
    if (missing) {
      errors.push({ index, reason: `missing field: '${missing}'` });
      continue;
    }
    try {
      const { title, category, repo } = uploadArgs(identity, memory);
      const { rowCount } = await pool.query(
        "SELECT id FROM memories WHERE title = $1 AND category = $2 AND repo IS NOT DISTINCT FROM $3",
        [title, category, repo],
      );
      if (rowCount) {
        errors.push({ index, title, reason: "duplicate" });
        continue;
      }
      const { content, tags, metadata, external_key, source_type } = uploadArgs(fields, {
        ...memory,
        tags: pythonTruthy(memory.tags) ? memory.tags : [],
        source_type: pythonTruthy(memory.source_type) ? memory.source_type : null,
      });
      const vector = await embed(`${title ?? "None"}\n${content ?? "None"}`);
      const {
        rows: [{ id }],
      } = await pool.query<{ id: number }>(
        `INSERT INTO memories (category, repo, title, content, tags, embedding, metadata, external_key, source_type)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
        [
          category,
          repo,
          title,
          content,
          tags,
          toSql(vector),
          JSON.stringify(metadata ?? {}),
          external_key,
          source_type || (external_key ? "jira" : null),
        ],
      );
      bus.publish("memory_stored", { id, title, category });
      uploaded++;
    } catch (error) {
      const reason =
        constraintError(error, "23502")?.message ??
        (error instanceof Error ? error.message : String(error));
      errors.push({ index, title: memory.title, reason });
    }
  }
  logger.info(`Memory upload: ${uploaded} uploaded, ${errors.length} errors/skipped`);
  return { uploaded, errors };
}
