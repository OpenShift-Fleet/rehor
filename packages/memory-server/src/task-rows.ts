import { z } from "zod";
import { pythonTruthy } from "./artifacts.js";
import { constraintError } from "./db.js";

export const activeStatuses = ["in_progress", "pr_open", "pr_changes"];
export const taskCategory = z.enum(["delivery", "monitoring", "grooming"]);
const object = z.record(z.string(), z.unknown());

export type TaskRow = {
  id: number;
  external_key: string;
  source_type: string;
  source_url: string | null;
  artifacts: unknown;
  status: string;
  category: z.infer<typeof taskCategory>;
  repo: string | null;
  branch: string | null;
  title: string | null;
  summary: string | null;
  created_at: string;
  last_addressed: string;
  paused_reason: string | null;
  instance_id: string | null;
  metadata: unknown;
  outcome_report_id: number | null;
};

// Keep Python's asyncpg error details for input-driven enum and duplicate identity errors only.
export async function taskCall<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error)) throw error;
    if (error.code === "22P02") throw new Error(error.message);
    // Keep the original stack for the registry to log without exposing it to the caller.
    throw (
      constraintError(error, "23505", "tasks_external_key_source_type_key") ??
      new Error("Internal Server Error", { cause: error })
    );
  }
}

export function taskMetadata(row: TaskRow): Record<string, unknown> {
  return object.parse(pythonTruthy(row.metadata) ? row.metadata : {});
}

export function taskFields(row: TaskRow) {
  const {
    id,
    external_key,
    source_type,
    source_url,
    artifacts,
    status,
    category,
    repo,
    branch,
    title,
    summary,
    created_at,
    last_addressed,
    paused_reason,
    instance_id,
    metadata,
  } = row;
  return {
    id,
    external_key,
    source_type,
    source_url,
    artifacts: artifacts ?? [],
    status,
    category,
    repo,
    branch,
    title,
    summary,
    created_at,
    last_addressed,
    paused_reason,
    instance_id,
    metadata: pythonTruthy(metadata) ? metadata : {},
  };
}

export function mcpTimestamp(timestamp: string): string {
  return timestamp.replace(/\+00:00$/, "Z");
}

export function mcpTask(row: TaskRow) {
  const task = taskFields(row);
  return {
    ...task,
    artifacts: z.array(object).parse(task.artifacts),
    metadata: taskMetadata(row),
    created_at: mcpTimestamp(task.created_at),
    last_addressed: mcpTimestamp(task.last_addressed),
  };
}

export function restoredStatus(row: TaskRow): string {
  const metadata = taskMetadata(row);
  const saved = metadata.status_before_pause;
  if (typeof saved === "string" && activeStatuses.includes(saved)) return saved;
  for (const artifact of z.array(object).parse(row.artifacts ?? [])) {
    if (artifact.type === "pull_request" || artifact.type === "merge_request") return "pr_open";
  }
  return pythonTruthy(metadata.prs) ? "pr_open" : "in_progress";
}
