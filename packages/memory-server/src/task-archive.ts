import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { inTransaction } from "./db.js";
import { outcomeArtifact, outcomeEvidence } from "./outcome-models.js";
import { type OutcomeReportRow, outcomeFromRow } from "./task-outcomes.js";
import type { TaskRow } from "./task-rows.js";
import { strip } from "./text.js";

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

const reportSchema = z.object({
  id: z.number(),
  task_id: z.number(),
  decision: z.enum(["accepted", "rejected", "obsolete", "inconclusive"]),
  confidence: z.string(),
  reason: z.string().refine((value) => strip(value).length > 0),
  reported_by: z.string(),
  reported_at: z.string(),
  verified_at: z.string().nullable(),
  artifacts: z.array(outcomeArtifact),
  evidence: z.array(outcomeEvidence),
  canonical_repositories: z.array(z.string()),
  notes: z.string().nullable(),
  run_id: z.string().nullable(),
  reporting_cycle_id: z.number().nullable(),
  attempt: z.number().nullable(),
  workflow: z.string().nullable(),
  instance_id: z.string().nullable(),
});

function stagedOutcome(report: OutcomeReportRow | undefined, task: TaskRow) {
  if (!report || !reportSchema.safeParse(report).success) return null;
  if (
    report.id !== task.outcome_report_id ||
    report.task_id !== task.id ||
    report.confidence !== (report.decision === "inconclusive" ? "inconclusive" : "conclusive")
  )
    return null;
  // Validate the models without rewriting a stored snapshot (e.g. historical evidence lacks kind).
  return outcomeFromRow(report);
}

export class AmbiguousTaskKeyError extends Error {
  constructor() {
    super("Ambiguous task key; specify source_type.");
  }
}

export async function lockTask(
  db: PoolClient,
  key: string,
  source: string | null,
  eligibleStatuses?: readonly string[],
) {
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
  const candidates =
    source === null && eligibleStatuses
      ? rows.filter((row) => eligibleStatuses.includes(row.status))
      : rows;
  if (candidates.length > 1) throw new AmbiguousTaskKeyError();
  return candidates[0];
}

export function archiveTask(pool: Pool, key: string, source: string | null, manual = false) {
  return inTransaction(pool, async (db) => {
    const task = await lockTask(db, key, source).catch((error) => {
      if (error instanceof AmbiguousTaskKeyError)
        throw new TaskArchiveError(error.message, key, source);
      throw error;
    });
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
      const { rows: reports } = await db.query<OutcomeReportRow>(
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
