import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { createLogger } from "./log.js";
import { internalServerError, json, lastParam, QueryError, queryParamsOf } from "./rest-routes.js";
import { escapeSearchPattern, validateTaskSearch } from "./task-search.js";

const logger = createLogger("bot_memory_server.api");
const searchTypes = ["jira_issue", "pr_label", "bot"] as const;
type SearchType = (typeof searchTypes)[number];
const taskFields = ["external_key", "title", "summary", "repo"] as const;

function parseQuery(params: URLSearchParams) {
  const text = validateTaskSearch(lastParam(params, "q"));
  if (text === undefined) throw new QueryError("q is required");
  const rawLimit = lastParam(params, "limit") ?? "30";
  const limit = Number(rawLimit);
  if (!/^[1-9]\d?$/.test(rawLimit) || limit > 50)
    throw new QueryError("limit must be an integer from 1 to 50");
  const requestedTypes = params.getAll("type");
  const types = searchTypes.filter(
    (type) => !requestedTypes.length || requestedTypes.includes(type),
  );
  if (requestedTypes.some((type) => !types.some((known) => known === type)))
    throw new QueryError("unsupported search type");
  const instance = lastParam(params, "instance_id") ?? null;
  if (
    instance !== null &&
    (instance.length === 0 || Array.from(instance).length > 500 || instance.includes("\0"))
  )
    throw new QueryError("invalid instance_id");
  return { text, types, limit, instance };
}

// Rank only indexed candidates. Separate subquery limits keep a broad match in
// one group from crowding out other groups before the shared response cap.
// Every dynamic SQL fragment comes from fixed fields or the validated type list.
function rank(fields: readonly string[]) {
  const matches = (operator: string) =>
    fields.map((field) => `lower(${field}) ${operator}`).join(" OR ");
  return `CASE WHEN ${matches("= $1")} THEN 0 WHEN ${matches("LIKE $3")} THEN 1 ELSE 2 END`;
}

const order = "relevance, updated_at DESC, id";
function searchQuery(type: SearchType, short: boolean): string {
  switch (type) {
    case "jira_issue": {
      const fields = taskFields.map((field) => `t.${field}`);
      return `SELECT 'jira_issue' AS type, t.id::text AS id,
        coalesce(nullif(t.title, ''), t.external_key) AS title,
        concat_ws(' · ', t.external_key, nullif(t.repo, ''), CASE WHEN t.status = 'archived' THEN 'Archived' END) AS context,
        t.instance_id, t.last_addressed AS updated_at,
        array_remove(ARRAY[${fields.map((field, i) => `CASE WHEN lower(${field}) LIKE $2 THEN '${taskFields[i]}' END`).join(", ")}], NULL) AS matched_fields,
        NULL::text[] AS labels, NULL::text AS provider_url, t.id AS task_id, t.status = 'archived' AS archived,
        ${rank(fields)} AS relevance
      FROM tasks t
      WHERE t.source_type = 'jira' AND ($4::text IS NULL OR t.instance_id = $4)
        ${short ? "AND t.search_bigrams ? $1" : ""}
        AND (${fields.map((field) => `lower(${field}) LIKE $2`).join(" OR ")})
      ORDER BY ${order} LIMIT $5`;
    }
    case "pr_label":
      return `SELECT 'pr_label' AS type, pr.id::text AS id,
        coalesce(nullif(pr.title, ''), pr.repository || CASE WHEN pr.host = 'gitlab' THEN '!' ELSE '#' END || pr.number) AS title,
        pr.repository || CASE WHEN pr.host = 'gitlab' THEN '!' ELSE '#' END || pr.number AS context,
        t.instance_id, pr.updated_at, ARRAY['labels']::text[] AS matched_fields,
        array_agg(l.label ORDER BY ${rank(["l.label"])}, l.label) AS labels,
        pr.url AS provider_url, t.id AS task_id, t.status = 'archived' AS archived,
        min(${rank(["l.label"])}) AS relevance
      FROM pull_request_labels l
      JOIN pull_requests pr ON pr.id = l.pull_request_id
      JOIN tasks t ON t.id = pr.task_id
      WHERE ($4::text IS NULL OR t.instance_id = $4)
        AND ${short ? "l.search_bigrams ? $1" : "lower(l.label) LIKE $2"}
      GROUP BY pr.id, t.id
      ORDER BY ${order} LIMIT $5`;
    case "bot":
      return `SELECT 'bot' AS type, b.instance_id AS id, b.instance_id AS title, b.state AS context,
        b.instance_id, b.updated_at, ARRAY['instance_id']::text[] AS matched_fields,
        NULL::text[] AS labels, NULL::text AS provider_url, NULL::integer AS task_id, false AS archived,
        ${rank(["b.instance_id"])} AS relevance
      FROM bot_instances b
      WHERE ($4::text IS NULL OR b.instance_id = $4) AND lower(b.instance_id) LIKE $2
      ORDER BY ${order} LIMIT $5`;
  }
}

type Candidate = {
  type: SearchType;
  id: string;
  title: string;
  context: string;
  instance_id: string | null;
  updated_at: string;
  matched_fields: string[];
  labels: string[] | null;
  provider_url: string | null;
  task_id: number | null;
  archived: boolean;
};

function toItem(row: Candidate) {
  const base = row.instance_id ? `/instances/${encodeURIComponent(row.instance_id)}` : "";
  const taskUrl = `${base}/${row.archived ? "archived" : "tasks"}?task_id=${row.task_id}`;
  const parsed = row.provider_url && URL.parse(row.provider_url);
  const providerUrl =
    parsed && ["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password
      ? parsed.href
      : undefined;
  const url = row.type === "bot" ? `${base}/tasks` : (providerUrl ?? taskUrl);
  return {
    id: row.id,
    title: row.title,
    context: row.context,
    instance_id: row.instance_id,
    url,
    updated_at: row.updated_at,
    matched_fields: row.matched_fields,
    ...(row.labels ? { labels: row.labels } : {}),
  };
}

async function search(pool: Pool, { text, types, limit, instance }: ReturnType<typeof parseQuery>) {
  // Use the database's collation for both query and indexed fields.
  const normalized = (
    await pool.query<{ normalized: string }>("SELECT lower($1::text) AS normalized", [text])
  ).rows[0].normalized;
  const escaped = escapeSearchPattern(normalized);
  const short = Array.from(normalized).length === 2;
  const union = types.map((type) => `(${searchQuery(type, short)})`).join(" UNION ALL ");
  // Keep parameter types and LIKE defined even for a short, label-only query.
  const { rows } = await pool.query<Candidate>(
    `SELECT * FROM (${union}) AS candidates WHERE $2::text IS NOT NULL ORDER BY ${order}`,
    [normalized, `%${escaped}%`, `${escaped}%`, instance, limit + 1],
  );
  const candidates = types.map((type) => rows.filter((row) => row.type === type));
  const groups = types.map((type) => ({
    type,
    items: [] as ReturnType<typeof toItem>[],
    has_more: false,
  }));
  // Each nonempty group gets a chance at the global budget without sacrificing
  // the relevance order within a group.
  let remaining = limit;
  for (
    let index = 0;
    remaining && index < Math.max(...candidates.map((entries) => entries.length));
    index++
  ) {
    for (const [i, group] of groups.entries()) {
      const row = candidates[i][index];
      if (!row) continue;
      group.items.push(toItem(row));
      if (!--remaining) break;
    }
  }
  for (const [i, group] of groups.entries())
    group.has_more = candidates[i].length > group.items.length;
  return {
    groups: groups.filter((group) => group.items.length || group.has_more),
    has_more: groups.some((group) => group.has_more),
  };
}

export function mountGroupedSearchRoutes(app: FastifyInstance, pool: Pool) {
  app.get("/api/search", async (request, reply) => {
    try {
      return json(reply, await search(pool, parseQuery(queryParamsOf(request))));
    } catch (error) {
      if (error instanceof QueryError) return json(reply.code(400), { error: error.message });
      logger.error("Grouped search failed");
      return internalServerError(reply);
    }
  });
}
