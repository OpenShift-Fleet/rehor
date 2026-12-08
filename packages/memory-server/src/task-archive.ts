import type { Pool } from "pg";
import { z } from "zod";
import { inTransaction } from "./db.js";
import type { TaskRow } from "./task-rows.js";

export const archiveRecovery =
  "Archive failed; ignore DONE. Call task_outcome_report for same task (artifacts,evidence,notes), then task_remove. Do not rerun skill; other steps may have completed.";
export const archiveEvidence =
  "Call task_outcome_report first: each evidence item needs source, reference, resolution: accepted|rejected|unknown, disposition, reason; then retry task_remove. Do not provide a final task decision. For an already archived task, set correction=true.";

export class TaskArchiveError extends Error {
  readonly payload;

  constructor(
    detail: string,
    external_key: string,
    source_type: string | null,
    readonly status = 409,
  ) {
    super(`${archiveRecovery} ${detail} ${archiveEvidence}`);
    this.payload = {
      error: archiveRecovery,
      detail,
      evidence: archiveEvidence,
      external_key,
      source_type,
    };
  }
}

// These schemas validate rows already staged by Python; they do not create reports.
const author = z.enum(["human", "workflow", "agent", "automation"]).nullish();
const evidence = z
  .strictObject({
    source: z.string(),
    reference: z.string(),
    resolution: z.enum(["accepted", "rejected", "unknown"]),
    disposition: z.string(),
    reason: z.string(),
    kind: z.enum(["state", "comment"]).optional(),
    authorType: author,
    author_type: author,
  })
  .refine((item) => !(Object.hasOwn(item, "authorType") && Object.hasOwn(item, "author_type")));
const artifact = z.looseObject({
  type: z.string(),
  url: z.string().nullish(),
  id: z.string().nullish(),
  supersedes: z.array(z.string()).optional(),
});
const reportSchema = z.object({
  id: z.number(),
  task_id: z.number(),
  decision: z.enum(["accepted", "rejected", "obsolete", "inconclusive"]),
  confidence: z.string(),
  reason: z.string().refine((value) => value.trim().length > 0),
  reported_by: z.string(),
  reported_at: z.string(),
  verified_at: z.string().nullable(),
  artifacts: z.array(artifact),
  evidence: z.array(evidence),
  canonical_repositories: z.array(z.string()),
  notes: z.string().nullable(),
  run_id: z.string().nullable(),
  reporting_cycle_id: z.number().nullable(),
  attempt: z.number().nullable(),
  workflow: z.string().nullable(),
  instance_id: z.string().nullable(),
});

function stagedOutcome(raw: unknown, task: TaskRow) {
  const parsed = reportSchema.safeParse(raw);
  if (!parsed.success) return null;
  const report = parsed.data;
  if (
    report.id !== task.outcome_report_id ||
    report.task_id !== task.id ||
    report.confidence !== (report.decision === "inconclusive" ? "inconclusive" : "conclusive")
  )
    return null;
  return {
    id: report.id,
    decision: report.decision,
    confidence: report.confidence,
    reason: report.reason,
    reportedBy: report.reported_by,
    reportedAt: report.reported_at,
    verifiedAt: report.verified_at,
    artifacts: report.artifacts,
    evidence: report.evidence,
    canonicalRepositories: report.canonical_repositories,
    notes: report.notes,
    runId: report.run_id,
    reportingCycleId: report.reporting_cycle_id,
    attempt: report.attempt,
    workflow: report.workflow,
    instanceId: report.instance_id,
  };
}

export function archiveTask(pool: Pool, key: string, source: string | null, manual = false) {
  return inTransaction(pool, async (db) => {
    const { rows } =
      source === null
        ? await db.query<TaskRow>(
            "SELECT * FROM tasks WHERE external_key = $1 ORDER BY id FOR UPDATE",
            [key],
          )
        : await db.query<TaskRow>(
            "SELECT * FROM tasks WHERE external_key = $1 AND source_type = $2 FOR UPDATE",
            [key, source],
          );
    if (rows.length > 1)
      throw new TaskArchiveError("Ambiguous task key; specify source_type.", key, source);
    const task = rows[0];
    if (!task) throw new TaskArchiveError(`Task ${key} not found`, key, source, 404);
    let outcome = null;
    if (!manual) {
      if (task.outcome_report_id === null) {
        throw new TaskArchiveError(
          "Task requires task_outcome_report before archival.",
          key,
          task.source_type,
        );
      }
      const { rows: reports } = await db.query(
        "SELECT * FROM task_outcome_reports WHERE id = $1 AND task_id = $2",
        [task.outcome_report_id, task.id],
      );
      outcome = stagedOutcome(reports[0], task);
      if (!outcome) {
        throw new TaskArchiveError(
          "Task has an invalid staged outcome report; replace it with fresh evidence.",
          key,
          task.source_type,
        );
      }
      if (task.status === "archived") return { row: task, outcome, changed: false };
    }
    const {
      rows: [row],
    } = await db.query<TaskRow>(
      `UPDATE tasks SET status = 'archived', ${manual ? "outcome_report_id = NULL," : ""}
       archived_at = CASE WHEN status = 'archived' THEN COALESCE(archived_at, NOW()) ELSE NOW() END
       WHERE id = $1 RETURNING *`,
      [task.id],
    );
    return { row, outcome, changed: true };
  });
}
