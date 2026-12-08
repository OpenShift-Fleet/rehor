import type { Pool } from "pg";
import { toSql } from "pgvector/pg";
import { z } from "zod";
import { isObject } from "./artifacts.js";
import { embed } from "./embeddings.js";
import type { createEventBus } from "./events.js";
import {
  deleteMemory,
  listMemories,
  memoryFields,
  queryMemoryRows,
  searchMemories,
} from "./memories.js";
import { type createToolRegistry, toolResult } from "./tools.js";

const nullableString = z.string().nullable().default(null);
const filters = { category: nullableString, repo: nullableString, tag: nullableString };

export function registerMemoryTools(
  tools: ReturnType<typeof createToolRegistry>,
  pool: Pool,
  bus: ReturnType<typeof createEventBus>,
): void {
  tools.register({
    name: "memory_search",
    description:
      "Semantic search over memories. Returns top matches with similarity scores. Filter by tag.",
    schema: z.strictObject({ query: z.string(), ...filters, limit: z.int().default(5) }),
    async handler({ query, limit, ...filter }) {
      return toolResult(
        await searchMemories(pool, "mcp", query, filter, Math.min(limit, 100)),
        true,
      );
    },
  });
  tools.register({
    name: "memory_list",
    description: `List recent memories, optionally filtered by category, repo, or tag.
Returns {items, total, limit, offset}.`,
    schema: z.strictObject({ ...filters, limit: z.int().default(20), offset: z.int().default(0) }),
    async handler({ limit, offset, ...filter }) {
      return toolResult(await listMemories(pool, "mcp", filter, Math.min(limit, 100), offset));
    },
  });
  tools.register({
    name: "memory_store",
    description: `Store a memory with auto-generated embedding.
external_key: The external identifier (e.g. Jira key 'RHCLOUD-12345'). Optional.
source_type: Source system — 'jira', 'github', etc. Inferred as 'jira' if external_key looks like a Jira key.
Categories: learning, review_feedback, codebase_pattern.
Tags: free-form labels like bug-fix, cve, css, patternfly, dependency-upgrade, ci, ui-change, testing.`,
    schema: z.strictObject({
      category: z.string(),
      title: z.string(),
      content: z.string(),
      repo: nullableString,
      external_key: nullableString,
      source_type: nullableString,
      tags: z.array(z.string()).nullable().default(null),
      metadata: z.unknown().refine(isObject).meta({ type: "object" }).nullable().default(null),
    }),
    async handler({ category, repo, external_key, source_type, title, content, tags, metadata }) {
      const vector = await embed(`${title}\n${content}`);
      const {
        rows: [row],
      } = await queryMemoryRows(
        pool,
        `INSERT INTO memories (category, repo, external_key, source_type, title, content, tags, embedding, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
        [
          category,
          repo,
          external_key,
          external_key && !source_type ? "jira" : source_type,
          title,
          content,
          tags ?? [],
          toSql(vector),
          JSON.stringify(metadata ?? {}),
        ],
      );
      const memory = memoryFields(row, "mcp");
      bus.publish("memory_stored", { id: memory.id, title, category });
      return toolResult(memory);
    },
  });
  tools.register({
    name: "memory_delete",
    description: "Delete a memory by ID.",
    schema: z.strictObject({ id: z.int32() }),
    async handler({ id }) {
      const deleted = await deleteMemory(pool, bus, id);
      if (!deleted) throw new Error(`Memory ${id} not found`);
      return toolResult(deleted);
    },
  });
}
