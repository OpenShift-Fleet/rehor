import type { Pool } from "pg";
import { QueryError } from "./rest-routes.js";
import type { TaskRow } from "./task-rows.js";

const searchFields = ["external_key", "title", "summary", "repo", "instance_id"];

export function validateTaskSearch(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const query = text.trim();
  const length = Array.from(query).length;
  if (length >= 2 && length <= 200 && !query.includes("\0")) return query;
  throw new QueryError("q must contain 2 to 200 characters and no NUL");
}

export function escapeSearchPattern(value: string) {
  return value.replace(/[\\%_]/g, "\\$&");
}

export function taskSearchPredicate(normalized: string, index: number) {
  const param = `$${index}`;
  const short = Array.from(normalized).length === 2;
  const fields = short
    ? `search_bigrams ? ${param}`
    : searchFields.map((field) => `lower(${field}) LIKE ${param}`).join(" OR ");
  const labelMatch = short
    ? `labels.search_bigrams ? ${param}`
    : `lower(labels.label) LIKE ${param}`;
  return {
    filter: `(${fields} OR id = ANY(ARRAY(SELECT pr.task_id FROM pull_request_labels labels
      JOIN pull_requests pr ON pr.id = labels.pull_request_id WHERE ${labelMatch})))`,
    value: short ? normalized : `%${escapeSearchPattern(normalized)}%`,
  };
}

export async function searchTasks(
  pool: Pool,
  query: string,
  filters: string[],
  args: string[],
  order: "last_addressed" | "created_at",
  limit: bigint,
  offset: bigint,
) {
  // Use the database collation for both indexed fields and the search term.
  const {
    rows: [{ normalized }],
  } = await pool.query<{ normalized: string }>("SELECT lower($1::text) AS normalized", [query]);
  const { filter, value } = taskSearchPredicate(normalized, args.length + 1);
  args.push(value, String(limit), String(offset));
  const where = [filter, ...filters].join(" AND ");
  // Count and page the same thin match set before fetching rich rows.
  const { rows } = await pool.query<TaskRow & { matched_count: number }>(
    `WITH matches AS MATERIALIZED (SELECT id, ${order} FROM tasks WHERE ${where}),
     page AS (SELECT id FROM matches ORDER BY ${order} DESC, id DESC
       LIMIT $${args.length - 1} OFFSET $${args.length})
     SELECT totals.matched_count, task.* FROM
       (SELECT COUNT(*) AS matched_count FROM matches) totals LEFT JOIN
       (SELECT tasks.* FROM tasks JOIN page ON tasks.id = page.id) task ON TRUE
     ORDER BY task.${order} DESC, task.id DESC`,
    args,
  );
  return { total: rows[0].matched_count, rows: rows.filter((row) => row.id !== null) };
}
