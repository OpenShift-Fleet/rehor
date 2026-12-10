import type { Pool } from "pg";
import { z } from "zod";
import { isObject, pythonTruthy } from "./artifacts.js";
import { inTransaction } from "./db.js";
import type { createEventBus } from "./events.js";
import { classifyTaskOutcome } from "./outcome-classifier.js";
import { outcomeArtifact, outcomeEvidence } from "./outcome-models.js";
import { canonicalRepositories } from "./outcome-repositories.js";
import { mcpTask, type TaskRow, taskCall } from "./task-rows.js";
import { strip } from "./text.js";
import { parseTaskTimestamp } from "./time.js";
import { type createToolRegistry, toolResult } from "./tools.js";

const nullableString = z.string().nullable().default(null);
const input = z.strictObject({
  external_key: z.string(),
  artifacts: z.array(outcomeArtifact),
  evidence: z.array(outcomeEvidence),
  notes: z.string().nullable(),
  source_type: z.string().default("jira"),
  verified_at: nullableString,
  run_id: nullableString,
  reporting_cycle_id: z.int().nullable().default(null),
  attempt: z.int32().nullable().default(null),
  workflow: nullableString,
  reported_by: z.enum(["agent", "workflow", "migration"]).default("agent"),
  correction: z.boolean().default(false),
});

export type OutcomeReportRow = {
  id: number;
  task_id: number;
  decision: "accepted" | "rejected" | "obsolete" | "inconclusive";
  confidence: string;
  reason: string;
  reported_by: string;
  reported_at: string;
  verified_at: string | null;
  artifacts: Record<string, unknown>[];
  evidence: Record<string, unknown>[];
  canonical_repositories: string[];
  notes: string | null;
  run_id: string | null;
  reporting_cycle_id: number | null;
  attempt: number | null;
  workflow: string | null;
  instance_id: string | null;
};

export function outcomeFromRow(report: OutcomeReportRow) {
  return {
    id: report.id,
    decision: report.decision,
    confidence: report.confidence,
    reason: report.reason,
    reportedBy: report.reported_by,
    reportedAt: report.reported_at,
    verifiedAt: report.verified_at,
    artifacts: pythonTruthy(report.artifacts) ? report.artifacts : [],
    evidence: pythonTruthy(report.evidence) ? report.evidence : [],
    canonicalRepositories: pythonTruthy(report.canonical_repositories)
      ? report.canonical_repositories
      : [],
    notes: report.notes,
    runId: report.run_id,
    reportingCycleId: report.reporting_cycle_id,
    attempt: report.attempt,
    workflow: report.workflow,
    instanceId: report.instance_id,
  };
}

function mergeArtifacts(reported: Record<string, unknown>[], raw: unknown) {
  const artifacts = [...reported];
  const urls = new Set(reported.map(({ url }) => url).filter(pythonTruthy));
  if (!pythonTruthy(raw)) return artifacts;
  if (!Array.isArray(raw)) throw new Error("Invalid task artifacts");
  for (const item of raw) {
    if (!isObject(item)) throw new Error("Invalid task artifact");
    if (!pythonTruthy(item.url) || urls.has(item.url)) continue;
    artifacts.push(item);
    urls.add(item.url);
  }
  return artifacts;
}

function verifiedTimestamp(value: string | null) {
  if (!value) return null;
  try {
    // Unlike task_update, Python treats a naive verification timestamp as UTC.
    return parseTaskTimestamp(value, "utc");
  } catch {
    throw new Error("verified_at must be an ISO 8601 timestamp");
  }
}

async function recordTaskOutcome(pool: Pool, args: z.output<typeof input>) {
  const verifiedAt = verifiedTimestamp(args.verified_at);
  const { external_key, source_type, correction, reported_by, evidence } = args;
  return inTransaction(pool, async (db) => {
    const {
      rows: [task],
    } = await db.query<TaskRow>(
      "SELECT * FROM tasks WHERE external_key = $1 AND source_type = $2 FOR UPDATE",
      [external_key, source_type],
    );
    if (!task) throw new Error(`Task ${external_key} not found`);
    if (correction && task.status !== "archived") {
      throw new Error(`Task ${external_key} is not archived; correction requires an archived task`);
    }
    if (!correction && task.status === "archived" && reported_by !== "migration") {
      throw new Error(
        `Task ${external_key} is archived; set correction=true to append a correction`,
      );
    }
    const { artifacts, decision, confidence, reason } = classifyTaskOutcome(
      mergeArtifacts(args.artifacts, task.artifacts),
      evidence,
      external_key,
    );
    // The shared BEFORE INSERT trigger also includes persisted artifacts and metadata.prs.
    const {
      rows: [report],
    } = await db.query<OutcomeReportRow>(
      `INSERT INTO task_outcome_reports (
            task_id, decision, confidence, reason, reported_by, verified_at,
            artifacts, evidence, canonical_repositories, notes, run_id,
            reporting_cycle_id, attempt, workflow, instance_id
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb,
                $10, $11, $12, $13, $14, $15)
        RETURNING *`,
      [
        task.id,
        decision,
        confidence,
        strip(reason),
        reported_by,
        verifiedAt,
        JSON.stringify(artifacts),
        JSON.stringify(evidence),
        JSON.stringify(canonicalRepositories(task.repo, artifacts)),
        args.notes,
        args.run_id,
        args.reporting_cycle_id,
        args.attempt,
        args.workflow,
        task.instance_id,
      ],
    );
    const {
      rows: [row],
    } = await db.query<TaskRow>(
      "UPDATE tasks SET outcome_report_id = $1 WHERE id = $2 RETURNING *",
      [report.id, task.id],
    );
    return { row, outcome: outcomeFromRow(report) };
  });
}

export function registerOutcomeTools(
  tools: ReturnType<typeof createToolRegistry>,
  pool: Pool,
  bus: ReturnType<typeof createEventBus>,
): void {
  tools.register({
    name: "task_outcome_report",
    description: `Record evidence before archival; reports are append-only.
Set correction=true to append a corrected report to an already archived task.
Each evidence item uses the same fields: source, reference, resolution
(accepted/rejected/unknown), disposition, reason, optional authorType and kind (state/comment;
default state). LLM fills resolution/reason
from source evidence; do not send a final task decision. Human/workflow comments are authoritative;
agent/automation comments (kind=comment) are ignored. State evidence remains authoritative
regardless of authorType.
A staged report does not archive the task; call task_remove afterward. Manual dashboard archive
remains unreported.
Grooming acceptance needs evidence of assessment, labels/repository mappings, points, and sprint
preparation as applicable. Task existence or done status does not prove acceptance. Repeated
no-new-ticket checks need separate no-op adjudication before accepted evidence is reported.
external_key: The external identifier (e.g. Jira key 'RHCLOUD-12345').`,
    schema: input,
    async handler(args) {
      const { row, outcome } = await taskCall(() => recordTaskOutcome(pool, args));
      const task = { ...mcpTask(row), outcome };
      bus.publish(args.correction ? "task_outcome_corrected" : "task_outcome_reported", {
        external_key: args.external_key,
        report_id: outcome.id,
        state: outcome.decision,
      });
      return toolResult(task);
    },
  });
}
