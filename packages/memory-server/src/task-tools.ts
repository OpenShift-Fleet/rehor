import { isDeepStrictEqual } from "node:util";
import type { Pool } from "pg";
import { z } from "zod";
import { buildArtifacts, isObject } from "./artifacts.js";
import { inTransaction } from "./db.js";
import { readDocumentJson } from "./document-json.js";
import type { createEventBus } from "./events.js";
import { archiveEvidence, archiveRecovery, archiveTask } from "./task-archive.js";
import {
  activeStatuses,
  mcpTask,
  type TaskRow,
  taskCall,
  taskCategory,
  taskMetadata,
} from "./task-rows.js";
import { parseTaskTimestamp } from "./time.js";
import { type createToolRegistry, toolResult as result } from "./tools.js";

const maxActive = 10;
const nullableString = z.string().nullable().default(null);
const metadataInput = z.record(z.string(), z.unknown()).nullable().default(null);
const identity = { external_key: z.string(), source_type: z.string().default("jira") };
const bookkeeping = new Set(["last_step", "next_step", "status_before_pause"]);

/**
 * REHOR-289 pause semantics for task_update: a paused_reason write is a
 * pause transition, mirroring the dashboard pause endpoint (status
 * 'paused' plus status_before_pause), so every status-based paused
 * exclusion — listings, capacity, preflights — sees the task as paused.
 * A paused task is only woken by the unpause endpoint: a runner status
 * write must never resume it. Returns the effective status and whether
 * status_before_pause must be recorded.
 */
function resolveTaskUpdatePause(
  currentStatus: string,
  status: string | null,
  pausedReason: string | null,
  externalKey: string,
): { status: string | null; recordBeforePause: boolean } {
  if (pausedReason !== null && status !== null && status !== "paused") {
    throw new Error(
      `Cannot set paused_reason together with status='${status}' on task ${externalKey}; ` +
        "pass paused_reason without a conflicting status",
    );
  }
  if (currentStatus === "paused") {
    if (status !== null && status !== "paused") {
      throw new Error(
        `Task ${externalKey} is paused; only the unpause endpoint (dashboard) can resume it`,
      );
    }
    return { status, recordBeforePause: false };
  }
  if (pausedReason !== null) return { status: "paused", recordBeforePause: true };
  if (status === "paused") return { status, recordBeforePause: true };
  return { status, recordBeforePause: false };
}

/** Cosmetic-field-only update (no status, paused_reason or metadata): single UPDATE, no lock. */
async function cosmeticTaskUpdate(
  pool: Pool,
  externalKey: string,
  sourceType: string,
  lastAddressed: string | null,
  fields: Record<string, unknown>,
): Promise<TaskRow> {
  const params: unknown[] = [externalKey, sourceType];
  const sets: string[] = [];
  if (lastAddressed !== null)
    sets.push(`last_addressed = $${params.push(parseTaskTimestamp(lastAddressed))}`);
  for (const [key, value] of Object.entries(fields)) {
    if (value !== null) sets.push(`${key} = $${params.push(value)}`);
  }
  if (!sets.length) throw new Error("No fields to update");
  const {
    rows: [row],
  } = await pool.query<TaskRow>(
    `UPDATE tasks SET ${sets.join(", ")} WHERE external_key = $1 AND source_type = $2 RETURNING *`,
    params,
  );
  if (!row) throw new Error(`Task ${externalKey} not found`);
  return row;
}

/**
 * Lifecycle update (status, paused_reason and/or metadata) on a locked row:
 * the REHOR-289 pause semantics are decided against the current database
 * state, never a stale snapshot.
 */
async function lockedTaskUpdate(
  db: Pick<Pool, "query">,
  externalKey: string,
  sourceType: string,
  status: string | null,
  lastAddressed: string | null,
  pausedReason: string | null,
  metadata: Record<string, unknown> | null,
  fields: Record<string, unknown>,
): Promise<TaskRow> {
  const {
    rows: [current],
  } = await db.query<TaskRow & { metadata_json: string | null }>(
    "SELECT *, metadata::text AS metadata_json FROM tasks WHERE external_key = $1 AND source_type = $2 FOR UPDATE",
    [externalKey, sourceType],
  );
  if (!current) throw new Error(`Task ${externalKey} not found`);
  let resolvedStatus = status;
  let recordBeforePause = false;
  if (status !== null || pausedReason !== null) {
    ({ status: resolvedStatus, recordBeforePause } = resolveTaskUpdatePause(
      current.status,
      status,
      pausedReason,
      externalKey,
    ));
  }
  const params: unknown[] = [externalKey, sourceType];
  const sets: string[] = [];
  let reportPointer: string | undefined;
  if (resolvedStatus !== null) {
    const next = `$${params.push(resolvedStatus)}::task_status`;
    sets.push(
      `status = ${next}`,
      "archived_at = CASE WHEN status = 'archived' THEN NULL ELSE archived_at END",
    );
    if (lastAddressed === null) sets.push("last_addressed = NOW()");
    reportPointer = `CASE WHEN status = 'archived' OR (status != ${next} AND ${next} != 'done') THEN NULL ELSE outcome_report_id END`;
  }
  if (lastAddressed !== null)
    sets.push(`last_addressed = $${params.push(parseTaskTimestamp(lastAddressed))}`);
  if (pausedReason !== null) sets.push(`paused_reason = $${params.push(pausedReason)}`);
  for (const [key, value] of Object.entries(fields)) {
    if (value !== null) sets.push(`${key} = $${params.push(value)}`);
  }
  if (!sets.length && metadata === null) throw new Error("No fields to update");
  if (metadata !== null) {
    const existing = taskMetadata(current);
    const changed = (key: string) =>
      Object.hasOwn(metadata, key) && !isDeepStrictEqual(existing[key], metadata[key]);
    if (Object.keys(metadata).some((key) => !bookkeeping.has(key) && changed(key)))
      reportPointer = "NULL";
    // pg's JSONB parser has already rounded numbers on current.metadata. Use it
    // for legacy comparisons and artifacts only, not for reserializing metadata.
    const exact =
      isObject(current.metadata) && current.metadata_json !== null
        ? (readDocumentJson(current.metadata_json) as Record<string, unknown>)
        : existing;
    const merged = { ...exact, ...metadata };
    if (recordBeforePause) merged.status_before_pause = current.status;
    sets.push(`metadata = $${params.push(JSON.stringify(merged))}::jsonb`);
    if (changed("prs") || changed("related_items"))
      sets.push(
        `artifacts = $${params.push(JSON.stringify(buildArtifacts({ ...existing, ...metadata })))}`,
      );
  } else if (recordBeforePause) {
    // The unqualified status in the expression reads the previous row
    // value, exactly like the dashboard pause endpoint.
    sets.push(
      "metadata = jsonb_set(COALESCE(metadata, '{}'), '{status_before_pause}', to_jsonb(status::text))",
    );
  }
  if (reportPointer) sets.push(`outcome_report_id = ${reportPointer}`);
  const {
    rows: [row],
  } = await db.query<TaskRow>(
    `UPDATE tasks SET ${sets.join(", ")} WHERE external_key = $1 AND source_type = $2 RETURNING *`,
    params,
  );
  if (!row) throw new Error(`Task ${externalKey} not found`);
  return row;
}

async function activeCount(pool: Pool, instanceId: string | null): Promise<number> {
  const {
    rows: [row],
  } = await pool.query<{ count: number }>(
    `SELECT COUNT(*) FROM tasks WHERE status = ANY($1::task_status[])
     ${instanceId ? "AND (instance_id = $2 OR instance_id IS NULL)" : ""}`,
    instanceId ? [activeStatuses, instanceId] : [activeStatuses],
  );
  return row.count;
}

export function registerTaskTools(
  tools: ReturnType<typeof createToolRegistry>,
  pool: Pool,
  bus: ReturnType<typeof createEventBus>,
): void {
  const jiraBrowse = `${(process.env.JIRA_URL ?? "").replace(/\/+$/, "")}/browse`;
  tools.register({
    name: "task_list",
    description: `List tasks, optionally filtered by status and instance_id. Archived tasks are excluded by default.
instance_id: Filter to tasks owned by this bot instance. Omit to see all.`,
    schema: z.strictObject({
      status: nullableString,
      include_archived: z.boolean().default(false),
      instance_id: nullableString,
    }),
    handler: ({ status, include_archived, instance_id }) =>
      taskCall(async () => {
        const params: string[] = [];
        const filters = [];
        if (status) filters.push(`status = $${params.push(status)}::task_status`);
        else if (!include_archived) filters.push("status != 'archived'");
        if (instance_id)
          filters.push(`(instance_id = $${params.push(instance_id)} OR instance_id IS NULL)`);
        const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
        const { rows } = await pool.query<TaskRow>(
          `SELECT * FROM tasks ${where} ORDER BY created_at`,
          params,
        );
        return result(rows.map(mcpTask), true);
      }),
  });
  tools.register({
    name: "task_get",
    description: `Get a single task by external_key + source_type.
external_key: The external identifier (e.g. Jira key like 'RHCLOUD-12345', GitHub issue URL, etc.).`,
    schema: z.strictObject(identity),
    handler: ({ external_key, source_type }) =>
      taskCall(async () => {
        const {
          rows: [row],
        } = await pool.query<TaskRow>(
          "SELECT * FROM tasks WHERE external_key = $1 AND source_type = $2",
          [external_key, source_type],
        );
        return result(row ? mcpTask(row) : null, true);
      }),
  });
  tools.register({
    name: "task_add",
    description: `Add a new task. Fails if >= 10 active tasks exist for this instance.
external_key: The external identifier (e.g. Jira key 'RHCLOUD-12345', GitHub issue URL, etc.).
source_type: Source system — 'jira', 'github', 'gitlab', 'manual'. Defaults to 'jira'.
category: 'delivery' work contributes to delivery outcome metrics; 'monitoring' watch-duty and
    'grooming' ticket assessment/preparation are counted separately and excluded.
title: Ticket title. summary: short description of what the bot is doing/did.
metadata: structured progress data (e.g. last_step, files_changed).
instance_id: Bot instance name — used for multi-instance isolation.
For multi-repo tickets, include repos list and prs array in metadata:
{"repos": ["repo1", "repo2"], "prs": [{"repo": "repo1", "number": 42, "url": "...", "host": "github"}]}
For related work items, include related_items:
{"related_items": [{"name": "Related item", "url": "https://example.test/item/1", "type": "related"}]}`,
    schema: z.strictObject({
      external_key: identity.external_key,
      repo: z.string(),
      branch: z.string(),
      status: z.string().default("in_progress"),
      category: taskCategory.default("delivery"),
      source_type: identity.source_type,
      title: nullableString,
      summary: nullableString,
      metadata: metadataInput,
      instance_id: nullableString,
    }),
    handler: ({
      external_key,
      repo,
      branch,
      status,
      category,
      source_type,
      title,
      summary,
      metadata,
      instance_id,
    }) =>
      taskCall(async () => {
        if (status === "archived") {
          throw new Error(
            `${archiveRecovery} Cannot create a task as archived. Create it with a non-archived status first; ${archiveEvidence}`,
          );
        }
        const count = await activeCount(pool, instance_id);
        if (count >= maxActive) {
          throw new Error(
            `Cannot add task: ${count} active tasks (max ${maxActive}). Complete or pause existing tasks first.`,
          );
        }
        const sourceUrl = source_type === "jira" ? `${jiraBrowse}/${external_key}` : null;
        const meta = metadata ?? {};
        const {
          rows: [row],
        } = await pool.query<TaskRow>(
          `INSERT INTO tasks (external_key, source_type, source_url, artifacts,
          status, category, repo, branch, title, summary, instance_id, metadata)
         VALUES ($1, $2, $3, $4, $5::task_status, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
          [
            external_key,
            source_type,
            sourceUrl,
            JSON.stringify(buildArtifacts(meta)),
            status,
            category,
            repo,
            branch,
            title,
            summary,
            instance_id,
            JSON.stringify(meta),
          ],
        );
        const task = mcpTask(row);
        bus.publish("task_added", { external_key, title, status, category, instance_id });
        return result(task);
      }),
  });
  tools.register({
    name: "task_update",
    description: `Update fields on an existing task. Lookup by external_key + source_type.
external_key: The external identifier (e.g. Jira key 'RHCLOUD-12345').
summary: human-readable description of current state/what was done.
paused_reason: pause the task — sets status='paused' and records status_before_pause like the dashboard pause endpoint; while paused, task_update rejects status changes and only the dashboard unpause endpoint resumes the task.
category: 'delivery', 'monitoring', or 'grooming'. Monitoring and grooming are excluded from
    delivery outcome metrics. Category-only updates preserve reports and lifecycle.
metadata: structured progress data (e.g. last_step, files_changed, commits, repos, prs).
    Merged with existing metadata.
    Changed values invalidate staged outcomes except last_step, next_step and status_before_pause.
    Status changes invalidate outcomes except completion to done and identical status writes.
For multi-repo tickets, use metadata.prs to track all PRs/MRs:
{"prs": [{"repo": "repo1", "number": 42, "url": "...", "host": "github"}]}
For related work items, use metadata.related_items:
{"related_items": [{"name": "Related item", "url": "https://example.test/item/1", "type": "related"}]}`,
    schema: z.strictObject({
      ...identity,
      status: nullableString,
      last_addressed: nullableString,
      paused_reason: nullableString,
      title: nullableString,
      summary: nullableString,
      metadata: metadataInput,
      category: taskCategory.nullable().default(null),
    }),
    handler: ({
      external_key,
      source_type,
      status,
      last_addressed,
      paused_reason,
      metadata,
      ...fields
    }) =>
      taskCall(async () => {
        if (status === "archived") {
          throw new Error(
            `${archiveRecovery} ${archiveEvidence} Cannot set status='archived' directly; do not retry task_update.`,
          );
        }
        const row =
          status === null && paused_reason === null && metadata === null
            ? await cosmeticTaskUpdate(pool, external_key, source_type, last_addressed, fields)
            : await inTransaction(pool, (client) =>
                lockedTaskUpdate(
                  client,
                  external_key,
                  source_type,
                  status,
                  last_addressed,
                  paused_reason,
                  metadata,
                  fields,
                ),
              );
        const task = mcpTask(row);
        bus.publish("task_updated", {
          external_key,
          status: task.status,
          category: task.category,
          summary: task.summary,
        });
        return result(task);
      }),
  });
  tools.register({
    name: "task_remove",
    description: `Archive a task only after task_outcome_report has staged its required outcome.
Repeated archive attempts preserve the selected valid report and lifecycle timestamps.
Set correction=true on task_outcome_report to correct an archived report.
external_key: The external identifier (e.g. Jira key 'RHCLOUD-12345').`,
    schema: z.strictObject(identity),
    handler: ({ external_key, source_type }) =>
      taskCall(async () => {
        const { row, outcome, changed } = await archiveTask(pool, external_key, source_type);
        if (!outcome) throw new Error("Missing validated staged outcome");
        const task = { ...mcpTask(row), outcome };
        if (changed)
          bus.publish("task_archived", {
            external_key,
            decision: outcome.decision,
            confidence: outcome.confidence,
          });
        return result(task);
      }),
  });
  tools.register({
    name: "task_check_capacity",
    description: `Check if the bot can take on new work.
instance_id: Scope capacity check to this instance.`,
    schema: z.strictObject({ instance_id: nullableString }),
    handler: ({ instance_id }) =>
      taskCall(async () => {
        const active = await activeCount(pool, instance_id);
        return result({ active, max: maxActive, has_capacity: active < maxActive });
      }),
  });
}
