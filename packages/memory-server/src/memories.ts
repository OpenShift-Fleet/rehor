import pg, { type Pool } from "pg";
import { toSql } from "pgvector/pg";
import { databaseTypes } from "./db.js";
import { embed } from "./embeddings.js";
import type { EventBus } from "./events.js";
import { mcpTimestamp } from "./time.js";
import { isObject } from "./values.js";

export const memoryColumns =
  "id, category, repo, external_key, source_type, title, content, tags, created_at, metadata";

type Surface = "mcp" | "rest";
type MemoryFilters = { category: string | null; repo: string | null; tag: string | null };
export type MemoryRow = {
  id: number;
  category: string;
  repo: string | null;
  external_key: string | null;
  source_type: string | null;
  title: string;
  content: string;
  tags: (string | null)[] | null;
  created_at: string;
  metadata: string | null;
};

// asyncpg returns JSONB text, so JSON null and SQL NULL are distinct.
const memoryTypes: pg.CustomTypesConfig = {
  getTypeParser(oid, format = "text") {
    if (oid === pg.types.builtins.JSONB && format === "text") return (value: string) => value;
    return databaseTypes.getTypeParser(oid, format);
  },
};

export function queryMemoryRows<Row extends MemoryRow = MemoryRow>(
  pool: Pool,
  text: string,
  values: unknown[],
) {
  return pool.query<Row>({ text, values, types: memoryTypes });
}

export function memoryFields(
  {
    embedding: _embedding,
    distance: _distance,
    ...row
  }: MemoryRow & {
    embedding?: number[];
    distance?: number;
  },
  surface: Surface,
) {
  const tags = row.tags ?? [];
  const metadata: unknown = row.metadata === null ? {} : JSON.parse(row.metadata);
  if (surface === "mcp" && (!isObject(metadata) || tags.includes(null))) {
    throw new Error("Invalid stored memory metadata or tags");
  }
  return {
    ...row,
    tags,
    metadata,
    created_at: surface === "mcp" ? mcpTimestamp(row.created_at) : row.created_at,
  };
}

function memoryWhere(params: unknown[], { category, repo, tag }: MemoryFilters): string {
  const conditions = [];
  if (category) conditions.push(`category = $${params.push(category)}`);
  if (repo) conditions.push(`repo = $${params.push(repo)}`);
  if (tag) conditions.push(`$${params.push(tag)} = ANY(tags)`);
  return conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
}

export async function listMemories(
  pool: Pool,
  surface: Surface,
  filters: MemoryFilters,
  limit: number | bigint,
  offset: number | bigint,
) {
  const params: unknown[] = [];
  const where = memoryWhere(params, filters);
  const {
    rows: [{ count: total }],
  } = await pool.query<{ count: number }>(`SELECT COUNT(*) FROM memories ${where}`, params);
  const { rows } = await queryMemoryRows(
    pool,
    `SELECT ${memoryColumns} FROM memories ${where}
     ORDER BY created_at DESC LIMIT $${params.push(limit)} OFFSET $${params.push(offset)}`,
    params,
  );
  return {
    items: rows.map((row) => memoryFields(row, surface)),
    total,
    limit: Number(limit),
    offset: Number(offset),
  };
}

function roundPythonHalfEvenFourDecimals(similarity: number): number {
  if (!Number.isFinite(similarity)) throw new Error("Non-finite similarity");
  // A four-decimal halfway point is an odd multiple of 1/20000.
  // Only odd multiples of 1/32 are exact binary halfway points (20000 = 32 * 625).
  // Python rounds those to even, unlike toFixed.
  if (Math.abs(similarity * 32) % 2 === 1) return (Math.round(similarity * 5000) * 2) / 10000;
  return Number(similarity.toFixed(4));
}

export async function searchMemories(
  pool: Pool,
  surface: Surface,
  query: string,
  filters: MemoryFilters,
  limit: number | bigint,
) {
  const params: unknown[] = [toSql(await embed(query)), limit];
  const where = memoryWhere(params, filters);
  const { rows } = await queryMemoryRows<MemoryRow & { distance: number }>(
    pool,
    `SELECT ${memoryColumns}, embedding <=> $1 AS distance
     FROM memories ${where} ORDER BY distance LIMIT $2`,
    params,
  );
  return rows.map((row) => ({
    ...memoryFields(row, surface),
    similarity:
      surface === "mcp" ? 1 - row.distance : roundPythonHalfEvenFourDecimals(1 - row.distance),
  }));
}

export async function deleteMemory(pool: Pool, bus: EventBus, id: number) {
  const { rowCount } = await pool.query("DELETE FROM memories WHERE id = $1", [id]);
  if (!rowCount) return null;
  bus.publish("memory_deleted", { id });
  return { deleted: true, id };
}
