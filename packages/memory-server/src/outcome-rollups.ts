import type { Pool } from "pg";
import { type filteredOutcomes, monthKeys } from "./outcome-read-query.js";
import { isoFraction } from "./time.js";

const acceptanceDefinition =
  "accepted / (accepted + rejected + obsolete) for delivery-category tasks; monitoring and grooming excluded";

type StateCounts = {
  accepted_count: number;
  rejected_count: number;
  obsolete_count: number;
  inconclusive_count: number;
  unreported_count: number;
  wip_count: number;
};
type CategoryCounts = { task_count: number; monitoring_count: number; grooming_count: number };
type SummaryCounts = StateCounts &
  CategoryCounts & {
    delivery_task_count: number;
    accepted_no_op_count: number;
  } & { [K in keyof StateCounts as `grooming_${K}`]: number };
type TrendCounts = StateCounts & CategoryCounts & { delivery_count: number };
type Query = ReturnType<typeof filteredOutcomes>;

function stateCounts(row: StateCounts) {
  return {
    acceptedCount: row.accepted_count,
    rejectedCount: row.rejected_count,
    obsoleteCount: row.obsolete_count,
    inconclusiveCount: row.inconclusive_count,
    unreportedCount: row.unreported_count,
    wipCount: row.wip_count,
  };
}

function acceptanceRate(row: StateCounts) {
  const denominator = row.accepted_count + row.rejected_count + row.obsolete_count;
  return denominator ? row.accepted_count / denominator : null;
}

function rollup(row: SummaryCounts) {
  const denominator = row.delivery_task_count - row.wip_count;
  const reported =
    row.accepted_count + row.rejected_count + row.obsolete_count + row.inconclusive_count;
  return {
    acceptanceRate: acceptanceRate(row),
    outcomeCoverage: denominator ? reported / denominator : null,
    taskCount: row.task_count,
    deliveryTaskCount: row.delivery_task_count,
    monitoringCount: row.monitoring_count,
    groomingCount: row.grooming_count,
    groomingOutcomes: {
      acceptedCount: row.grooming_accepted_count,
      rejectedCount: row.grooming_rejected_count,
      obsoleteCount: row.grooming_obsolete_count,
      inconclusiveCount: row.grooming_inconclusive_count,
      unreportedCount: row.grooming_unreported_count,
      wipCount: row.grooming_wip_count,
    },
    ...stateCounts(row),
    acceptedNoOpCount: row.accepted_no_op_count,
  };
}

function countByRepo<T extends { repo: string; task_count: number }>(
  rows: T[],
  key: (row: T) => string,
) {
  const grouped = new Map<string, Record<string, number>>();
  for (const row of rows) {
    const counts = grouped.get(row.repo) ?? Object.create(null);
    counts[key(row)] = row.task_count;
    grouped.set(row.repo, counts);
  }
  return grouped;
}

function freshness() {
  const generatedAt = new Date()
    .toISOString()
    .replace(/\.(\d{3})Z$/, (_match, digits: string) => `${isoFraction(digits)}+00:00`);
  return { generatedAt };
}

export async function summarizeOutcomes(pool: Pool, { cte, params, period }: Query) {
  const {
    rows: [counts],
  } = await pool.query<SummaryCounts>(
    `${cte}
        SELECT COUNT(*) AS task_count,
            COUNT(*) FILTER (WHERE category = 'delivery') AS delivery_task_count,
            COUNT(*) FILTER (WHERE category = 'monitoring') AS monitoring_count,
            COUNT(*) FILTER (WHERE category = 'grooming') AS grooming_count,
            COUNT(*) FILTER (WHERE category = 'grooming' AND state = 'accepted') AS grooming_accepted_count,
            COUNT(*) FILTER (WHERE category = 'grooming' AND state = 'rejected') AS grooming_rejected_count,
            COUNT(*) FILTER (WHERE category = 'grooming' AND state = 'obsolete') AS grooming_obsolete_count,
            COUNT(*) FILTER (WHERE category = 'grooming' AND state = 'inconclusive') AS grooming_inconclusive_count,
            COUNT(*) FILTER (WHERE category = 'grooming' AND state = 'unreported') AS grooming_unreported_count,
            COUNT(*) FILTER (WHERE category = 'grooming' AND state = 'wip') AS grooming_wip_count,
            COUNT(*) FILTER (WHERE category = 'delivery' AND state = 'accepted') AS accepted_count,
            COUNT(*) FILTER (
                WHERE category = 'delivery' AND state = 'accepted' AND EXISTS (
                    SELECT 1
                    FROM jsonb_array_elements(COALESCE(evidence, '[]'::jsonb)) AS evidence_item(value)
                    WHERE LOWER(evidence_item.value->>'disposition') = 'won''t do'
                )
            ) AS accepted_no_op_count,
            COUNT(*) FILTER (WHERE category = 'delivery' AND state = 'rejected') AS rejected_count,
            COUNT(*) FILTER (WHERE category = 'delivery' AND state = 'obsolete') AS obsolete_count,
            COUNT(*) FILTER (WHERE category = 'delivery' AND state = 'inconclusive') AS inconclusive_count,
            COUNT(*) FILTER (WHERE category = 'delivery' AND state = 'unreported') AS unreported_count,
            COUNT(*) FILTER (WHERE category = 'delivery' AND state = 'wip') AS wip_count
        FROM filtered`,
    params,
  );
  const { rows: repositoryRows } = await pool.query<SummaryCounts & { repo: string }>(
    `${cte}
        SELECT repositories.repo,
            COUNT(DISTINCT f.task_id) AS task_count,
            COUNT(DISTINCT f.task_id) FILTER (WHERE f.category = 'delivery') AS delivery_task_count,
            COUNT(DISTINCT f.task_id) FILTER (WHERE f.category = 'monitoring') AS monitoring_count,
            COUNT(DISTINCT f.task_id) FILTER (WHERE f.category = 'grooming') AS grooming_count,
            COUNT(DISTINCT f.task_id) FILTER (WHERE f.category = 'grooming' AND f.state = 'accepted')
                AS grooming_accepted_count,
            COUNT(DISTINCT f.task_id) FILTER (WHERE f.category = 'grooming' AND f.state = 'rejected')
                AS grooming_rejected_count,
            COUNT(DISTINCT f.task_id) FILTER (WHERE f.category = 'grooming' AND f.state = 'obsolete')
                AS grooming_obsolete_count,
            COUNT(DISTINCT f.task_id) FILTER (WHERE f.category = 'grooming' AND f.state = 'inconclusive')
                AS grooming_inconclusive_count,
            COUNT(DISTINCT f.task_id) FILTER (WHERE f.category = 'grooming' AND f.state = 'unreported')
                AS grooming_unreported_count,
            COUNT(DISTINCT f.task_id) FILTER (WHERE f.category = 'grooming' AND f.state = 'wip') AS grooming_wip_count,
            COUNT(DISTINCT f.task_id) FILTER (WHERE f.category = 'delivery' AND f.state = 'accepted') AS accepted_count,
            COUNT(DISTINCT f.task_id) FILTER (
                WHERE f.category = 'delivery' AND f.state = 'accepted' AND EXISTS (
                    SELECT 1
                    FROM jsonb_array_elements(COALESCE(f.evidence, '[]'::jsonb)) AS evidence_item(value)
                    WHERE LOWER(evidence_item.value->>'disposition') = 'won''t do'
                )
            ) AS accepted_no_op_count,
            COUNT(DISTINCT f.task_id) FILTER (WHERE f.category = 'delivery' AND f.state = 'rejected') AS rejected_count,
            COUNT(DISTINCT f.task_id) FILTER (WHERE f.category = 'delivery' AND f.state = 'obsolete') AS obsolete_count,
            COUNT(DISTINCT f.task_id) FILTER (WHERE f.category = 'delivery' AND f.state = 'inconclusive') AS inconclusive_count,
            COUNT(DISTINCT f.task_id) FILTER (WHERE f.category = 'delivery' AND f.state = 'unreported') AS unreported_count,
            COUNT(DISTINCT f.task_id) FILTER (WHERE f.category = 'delivery' AND f.state = 'wip') AS wip_count
        FROM filtered f
        CROSS JOIN LATERAL jsonb_array_elements_text(f.canonical_repositories) AS repositories(repo)
        GROUP BY repositories.repo
        ORDER BY task_count DESC, repositories.repo`,
    params,
  );
  const { rows: reasonRows } = await pool.query<{
    repo: string;
    reason: string;
    task_count: number;
  }>(
    `${cte}
        SELECT repositories.repo, f.reason, COUNT(DISTINCT f.task_id) AS task_count
        FROM filtered f
        CROSS JOIN LATERAL jsonb_array_elements_text(f.canonical_repositories) AS repositories(repo)
        WHERE f.category = 'delivery' AND f.reason IS NOT NULL
            AND f.state IN ('accepted', 'rejected', 'obsolete', 'inconclusive')
        GROUP BY repositories.repo, f.reason`,
    params,
  );
  const { rows: providerRows } = await pool.query<{
    repo: string;
    source: string;
    task_count: number;
  }>(
    `${cte}
        SELECT repositories.repo, lower(evidence_item.value->>'source') AS source,
            COUNT(DISTINCT f.task_id) AS task_count
        FROM filtered f
        CROSS JOIN LATERAL jsonb_array_elements_text(f.canonical_repositories) AS repositories(repo)
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(f.evidence, '[]'::jsonb)) AS evidence_item(value)
        WHERE f.category = 'delivery' AND evidence_item.value->>'source' IS NOT NULL
        GROUP BY repositories.repo, lower(evidence_item.value->>'source')`,
    params,
  );
  const reasons = countByRepo(reasonRows, (row) => row.reason);
  const providers = countByRepo(providerRows, (row) => row.source);
  const repositories = repositoryRows.map((row) => ({
    repo: row.repo,
    ...rollup(row),
    reasons: reasons.get(row.repo) ?? {},
    providers: providers.get(row.repo) ?? {},
  }));
  return {
    period,
    summary: { ...rollup(counts), repositoryCount: repositories.length },
    repositories,
    metricDefinitions: {
      acceptanceRate: acceptanceDefinition,
      outcomeCoverage:
        "reported delivery outcomes / (delivery tasks - delivery WIP); monitoring and grooming excluded",
      monitoring:
        "Watch-duty tasks; counted separately and excluded from delivery outcome metrics.",
      grooming:
        "Ticket assessment/preparation (labels/repository mappings, points, sprint); outcomes reported " +
        "separately and excluded from delivery metrics. Task existence, done status, or a no-new-ticket " +
        "check does not prove acceptance; repeated checks require separate no-op adjudication.",
    },
    freshness: freshness(),
    backfill: { state: "not_started", unknownCount: counts.unreported_count },
  };
}

const emptyMonth: TrendCounts = {
  task_count: 0,
  delivery_count: 0,
  monitoring_count: 0,
  grooming_count: 0,
  accepted_count: 0,
  rejected_count: 0,
  obsolete_count: 0,
  inconclusive_count: 0,
  unreported_count: 0,
  wip_count: 0,
};

export async function trendOutcomes(
  pool: Pool,
  { cte, params }: Query,
  period: { from: string; to: string },
) {
  const { rows } = await pool.query<TrendCounts & { month: string }>(
    `${cte}
        SELECT to_char(date_trunc('month', event_at AT TIME ZONE 'UTC'), 'YYYY-MM') AS month,
            COUNT(*) AS task_count,
            COUNT(*) FILTER (WHERE category = 'delivery') AS delivery_count,
            COUNT(*) FILTER (WHERE category = 'monitoring') AS monitoring_count,
            COUNT(*) FILTER (WHERE category = 'grooming') AS grooming_count,
            COUNT(*) FILTER (WHERE category = 'delivery' AND state = 'accepted') AS accepted_count,
            COUNT(*) FILTER (WHERE category = 'delivery' AND state = 'rejected') AS rejected_count,
            COUNT(*) FILTER (WHERE category = 'delivery' AND state = 'obsolete') AS obsolete_count,
            COUNT(*) FILTER (WHERE category = 'delivery' AND state = 'inconclusive') AS inconclusive_count,
            COUNT(*) FILTER (WHERE category = 'delivery' AND state = 'unreported') AS unreported_count,
            COUNT(*) FILTER (WHERE category = 'delivery' AND state = 'wip') AS wip_count
        FROM filtered
        GROUP BY date_trunc('month', event_at AT TIME ZONE 'UTC')
        ORDER BY month`,
    params,
  );
  const byMonth = new Map(rows.map((row) => [row.month, row]));
  const months = monthKeys(period.from, period.to).map((month) => {
    const row = byMonth.get(month) ?? emptyMonth;
    return {
      month,
      taskCount: row.task_count,
      deliveryCount: row.delivery_count,
      monitoringCount: row.monitoring_count,
      groomingCount: row.grooming_count,
      ...stateCounts(row),
      acceptanceRate: acceptanceRate(row),
    };
  });
  return {
    period,
    months,
    freshness: freshness(),
    metricDefinitions: {
      acceptanceRate: acceptanceDefinition,
      month: "UTC calendar month derived from the task event timestamp",
    },
  };
}
