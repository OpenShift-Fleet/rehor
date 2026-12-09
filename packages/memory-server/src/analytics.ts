import type { Pool } from "pg";
import { type costFilter, costNumber } from "./cost-query.js";

type Breakdown = { cycles: number; total_cost: string; avg_turns: string };
type WorkType = Breakdown & { category: string; avg_cost: string; avg_duration_ms: string };
type Repo = Breakdown & { repo: string; tickets: number };
type Ticket = {
  external_key: string;
  title: string | null;
  task_status: string | null;
  repo: string | null;
  total_cycles: number;
  impl_cycles: number;
  review_cycles: number;
  total_cost: string;
  hours_span: string;
};
type Summary = {
  total_cycles: number;
  unique_tickets: number;
  total_cost: string | null;
  avg_cost_per_work_cycle: string | null;
  avg_turns: string | null;
  avg_duration_ms: string | null;
  idle_cycles: number;
  error_cycles: number;
  work_cycles: number;
  repos_touched: number;
};
type Feedback = {
  avg_review_rounds: string | null;
  zero_review: number;
  one_review: number;
  multi_review: number;
};

export async function analytics(
  pool: Pool,
  { where, params, resolvedDays }: ReturnType<typeof costFilter>,
) {
  const { rows: workTypes } = await pool.query<WorkType>(
    `
        SELECT
            CASE
                WHEN summary ILIKE '%%investigation%%' OR work_type = 'investigation' THEN 'investigation'
                WHEN external_key IS NOT NULL AND (
                    summary ILIKE '%%CVE%%' OR summary ILIKE '%%cve%%'
                    OR external_key IN (SELECT DISTINCT external_key FROM tasks WHERE title ILIKE '%%CVE%%')
                ) THEN 'cve'
                WHEN work_type = 'pr_review' THEN 'pr_review'
                WHEN work_type = 'new_ticket' THEN 'new_ticket'
                WHEN no_work THEN 'idle'
                WHEN is_error THEN 'error'
                ELSE 'other'
            END AS category,
            COUNT(*) AS cycles,
            ROUND(SUM(cost_usd)::numeric, 2) AS total_cost,
            ROUND(AVG(cost_usd)::numeric, 2) AS avg_cost,
            ROUND(AVG(num_turns)::numeric, 1) AS avg_turns,
            ROUND(AVG(duration_ms)::numeric, 0) AS avg_duration_ms
        FROM cycles
        WHERE ${where}
        GROUP BY category
        ORDER BY cycles DESC
        `,
    params,
  );
  const { rows: repos } = await pool.query<Repo>(
    `
        SELECT repo,
            COUNT(DISTINCT external_key) AS tickets,
            COUNT(*) AS cycles,
            ROUND(SUM(cost_usd)::numeric, 2) AS total_cost,
            ROUND(AVG(num_turns)::numeric, 1) AS avg_turns
        FROM cycles
        WHERE ${where} AND repo IS NOT NULL AND NOT no_work
        GROUP BY repo
        ORDER BY cycles DESC
        `,
    params,
  );
  const cycleWhere = where
    .replaceAll("instance_id", "c.instance_id")
    .replaceAll("timestamp", "c.timestamp");
  const { rows: tickets } = await pool.query<Ticket>(
    `
        SELECT
            c.external_key,
            t.title,
            t.status::text AS task_status,
            t.repo,
            COUNT(*) AS total_cycles,
            SUM(CASE WHEN c.work_type = 'new_ticket' THEN 1 ELSE 0 END) AS impl_cycles,
            SUM(CASE WHEN c.work_type = 'pr_review' THEN 1 ELSE 0 END) AS review_cycles,
            ROUND(SUM(c.cost_usd)::numeric, 2) AS total_cost,
            ROUND(EXTRACT(EPOCH FROM (MAX(c.timestamp) - MIN(c.timestamp)))/3600.0, 1) AS hours_span
        FROM cycles c
        LEFT JOIN tasks t ON t.external_key = c.external_key
        WHERE ${cycleWhere} AND c.external_key IS NOT NULL AND NOT c.no_work
        GROUP BY c.external_key, t.title, t.status, t.repo
        ORDER BY total_cycles DESC
        LIMIT 30
        `,
    params,
  );
  const {
    rows: [summary],
  } = await pool.query<Summary>(
    `
        SELECT
            COUNT(*) AS total_cycles,
            COUNT(DISTINCT external_key) FILTER (WHERE external_key IS NOT NULL AND NOT no_work) AS unique_tickets,
            ROUND(SUM(cost_usd)::numeric, 2) AS total_cost,
            ROUND(AVG(cost_usd) FILTER (WHERE NOT no_work)::numeric, 2) AS avg_cost_per_work_cycle,
            ROUND(AVG(num_turns) FILTER (WHERE NOT no_work)::numeric, 1) AS avg_turns,
            ROUND(AVG(duration_ms) FILTER (WHERE NOT no_work)::numeric, 0) AS avg_duration_ms,
            COUNT(*) FILTER (WHERE no_work) AS idle_cycles,
            COUNT(*) FILTER (WHERE is_error) AS error_cycles,
            COUNT(*) FILTER (WHERE NOT no_work AND NOT is_error) AS work_cycles,
            COUNT(DISTINCT repo) FILTER (WHERE repo IS NOT NULL) AS repos_touched
        FROM cycles
        WHERE ${where}
        `,
    params,
  );
  // This count is fleet-wide and uses 365 days for an absolute date filter.
  const {
    rows: [{ count: ticketsResolved }],
  } = await pool.query<{ count: number }>(
    `
        SELECT COUNT(*) FROM tasks
        WHERE status = 'archived'
        AND last_addressed >= NOW() - make_interval(days => $1)
        `,
    [resolvedDays],
  );
  const {
    rows: [feedback],
  } = await pool.query<Feedback>(
    `
        SELECT
            ROUND(AVG(review_count)::numeric, 1) AS avg_review_rounds,
            COUNT(*) FILTER (WHERE review_count = 0) AS zero_review,
            COUNT(*) FILTER (WHERE review_count = 1) AS one_review,
            COUNT(*) FILTER (WHERE review_count > 1) AS multi_review
        FROM (
            SELECT external_key, COUNT(*) FILTER (WHERE work_type = 'pr_review') AS review_count
            FROM cycles
            WHERE ${where} AND external_key IS NOT NULL AND NOT no_work
            GROUP BY external_key
        ) sub
        `,
    params,
  );

  return {
    summary: {
      ...summary,
      total_cost: costNumber(summary.total_cost),
      avg_cost_per_work_cycle: costNumber(summary.avg_cost_per_work_cycle),
      avg_turns: costNumber(summary.avg_turns),
      avg_duration_ms: costNumber(summary.avg_duration_ms),
      tickets_resolved: ticketsResolved,
    },
    work_types: workTypes.map((row) => ({
      ...row,
      total_cost: costNumber(row.total_cost),
      avg_cost: costNumber(row.avg_cost),
      avg_turns: costNumber(row.avg_turns),
      avg_duration_ms: costNumber(row.avg_duration_ms),
    })),
    repos: repos.map((row) => ({
      ...row,
      total_cost: costNumber(row.total_cost),
      avg_turns: costNumber(row.avg_turns),
    })),
    tickets: tickets.map(({ task_status, ...row }) => ({
      ...row,
      status: task_status,
      total_cost: costNumber(row.total_cost),
      hours_span: costNumber(row.hours_span),
    })),
    feedback: { ...feedback, avg_review_rounds: costNumber(feedback.avg_review_rounds) },
  };
}

export async function stats(pool: Pool) {
  const { rows: tasks } = await pool.query<{ status: string; count: number }>(
    "SELECT status::text, COUNT(*) as count FROM tasks GROUP BY status",
  );
  const {
    rows: [{ count: total }],
  } = await pool.query<{ count: number }>("SELECT COUNT(*) FROM memories");
  const { rows: categories } = await pool.query<{ category: string; count: number }>(
    "SELECT category, COUNT(*) as count FROM memories GROUP BY category",
  );
  const { rows: repos } = await pool.query<{ repo: string; count: number }>(
    "SELECT COALESCE(repo, 'unset') as repo, COUNT(*) as count FROM memories GROUP BY repo ORDER BY count DESC",
  );
  return {
    tasks: Object.fromEntries(tasks.map(({ status, count }) => [status, count])),
    memories: {
      total,
      by_category: Object.fromEntries(categories.map(({ category, count }) => [category, count])),
      by_repo: Object.fromEntries(repos.map(({ repo, count }) => [repo, count])),
    },
  };
}
