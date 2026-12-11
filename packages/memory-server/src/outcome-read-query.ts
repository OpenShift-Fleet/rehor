import { z } from "zod";
import { lastParam } from "./rest-routes.js";
import { isDecimalInteger, strip } from "./text.js";

export const taskOutcomesCte = `
WITH task_outcomes AS (
    SELECT
        t.id AS task_id,
        t.external_key,
        t.source_type,
        t.source_url,
        t.status::text AS task_status,
        t.category,
        t.repo,
        t.title,
        t.summary,
        t.created_at,
        t.last_addressed,
        t.archived_at,
        COALESCE(t.artifacts, '[]'::jsonb) AS task_artifacts,
        o.id AS outcome_id,
        o.decision,
        o.confidence,
        o.reason,
        o.reported_by,
        o.reported_at,
        o.verified_at,
        o.artifacts AS outcome_artifacts,
        o.evidence,
        COALESCE(o.canonical_repositories, outcome_canonical_repositories(
            t.repo, COALESCE(t.artifacts, '[]'::jsonb) ||
            CASE WHEN jsonb_typeof(t.metadata->'prs') = 'array'
                 THEN t.metadata->'prs' ELSE '[]'::jsonb END
        )) AS canonical_repositories,
        o.notes,
        o.run_id,
        o.reporting_cycle_id,
        o.attempt,
        o.workflow,
        COALESCE(o.instance_id, t.instance_id) AS instance_id,
        CASE
            WHEN t.status::text = ANY(ARRAY['in_progress', 'pr_open', 'pr_changes', 'paused']) THEN 'wip'
            WHEN t.status::text IN ('archived', 'done') AND o.id IS NOT NULL
                AND (o.confidence = 'inconclusive' OR o.decision = 'inconclusive') THEN 'inconclusive'
            WHEN t.status::text IN ('archived', 'done') AND o.id IS NOT NULL AND o.decision = 'obsolete' THEN 'obsolete'
            WHEN t.status::text IN ('archived', 'done') AND o.id IS NOT NULL THEN o.decision
            ELSE 'unreported'
        END AS state,
        COALESCE(o.reported_at,
            CASE WHEN t.status::text = 'archived' THEN t.archived_at END,
            t.last_addressed,
            t.created_at
        ) AS event_at
    FROM tasks t
    LEFT JOIN task_outcome_reports o
        ON o.id = t.outcome_report_id
        AND o.task_id = t.id
        AND t.status::text IN ('archived', 'done')
)
`;

export class OutcomeQueryError extends Error {}

function dateParam(query: URLSearchParams, key: "from" | "to") {
  const value = lastParam(query, key);
  if (value === undefined) return null;
  if (value.startsWith("0000") || !z.iso.date().safeParse(value).success)
    throw new OutcomeQueryError(`${key} must use YYYY-MM-DD format`);
  return value;
}

function checkRange(from: string | null, to: string | null) {
  if (from && to && from > to) throw new OutcomeQueryError("from must be on or before to");
}

function isoDate(date: Date) {
  return date.toISOString().slice(0, 10);
}

export function trendPeriod(query: URLSearchParams, now = new Date()) {
  const today = isoDate(now);
  const from = dateParam(query, "from");
  const to = dateParam(query, "to");
  checkRange(from, to);
  return { from: from ?? `${today.slice(0, 7)}-01`, to: to ?? today };
}

const enumFilters = [
  [
    "category",
    "category",
    ["delivery", "monitoring", "grooming"],
    "delivery, monitoring, or grooming",
  ],
  [
    "decision",
    "state",
    ["accepted", "rejected", "obsolete", "inconclusive", "unreported", "wip"],
    "accepted, rejected, obsolete, inconclusive, unreported, or wip",
  ],
  ["confidence", "confidence", ["conclusive", "inconclusive"], "conclusive or inconclusive"],
] as const;

export function filteredOutcomes(query: URLSearchParams, dates?: { from: string; to: string }) {
  const params: (string | string[])[] = [];
  const conditions: string[] = [];
  const last = (key: string) => lastParam(query, key);
  const repos = query.getAll("repo");
  if (repos.length) conditions.push(`canonical_repositories ?| $${params.push(repos)}::text[]`);
  for (const [key, column, allowed, message] of enumFilters) {
    const value = last(key);
    if (!value) continue;
    if (!allowed.some((item) => item === value))
      throw new OutcomeQueryError(`${key} must be ${message}`);
    conditions.push(`${column} = $${params.push(value)}`);
  }
  const reason = last("reason");
  if (reason) conditions.push(`reason = $${params.push(reason)}`);
  const source = last("source");
  if (source)
    conditions.push(
      "EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(evidence, '[]'::jsonb)) AS evidence_item(value) " +
        `WHERE lower(evidence_item.value->>'source') = $${params.push(source.toLowerCase())})`,
    );

  const from = dates?.from ?? dateParam(query, "from");
  const to = dates?.to ?? dateParam(query, "to");
  checkRange(from, to);
  if (from)
    conditions.push(`event_at >= ($${params.push(from)}::date::timestamp AT TIME ZONE 'UTC')`);
  if (to) {
    const next = new Date(`${to}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    conditions.push(
      `event_at < ($${params.push(isoDate(next))}::date::timestamp AT TIME ZONE 'UTC')`,
    );
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  return {
    cte: `${taskOutcomesCte}, filtered AS (SELECT * FROM task_outcomes ${where})`,
    params,
    period: { from, to },
  };
}

export function monthKeys(from: string, to: string) {
  const current = new Date(`${from.slice(0, 7)}-01T00:00:00Z`);
  const end = new Date(`${to.slice(0, 7)}-01T00:00:00Z`);
  const keys = [];
  for (; current <= end; current.setUTCMonth(current.getUTCMonth() + 1)) {
    keys.push(isoDate(current).slice(0, 7));
  }
  return keys;
}

export function pagination(query: URLSearchParams) {
  const rawLimit = strip(lastParam(query, "limit") ?? "50");
  const rawOffset = strip(lastParam(query, "offset") ?? "0");
  if (!isDecimalInteger(rawLimit) || !isDecimalInteger(rawOffset))
    throw new OutcomeQueryError("limit and offset must be integers");
  const limit = Number(rawLimit);
  const offset = Number(rawOffset);
  if (limit < 1 || limit > 100) throw new OutcomeQueryError("limit must be between 1 and 100");
  if (offset < 0) throw new OutcomeQueryError("offset must be zero or greater");
  if (!Number.isSafeInteger(offset))
    throw new OutcomeQueryError("limit and offset must be integers");
  return { limit, offset };
}
