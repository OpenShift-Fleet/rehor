import type { Pool } from "pg";
import { z } from "zod";
import { isObject } from "./artifacts.js";
import { constraintError } from "./db.js";
import type { createEventBus } from "./events.js";
import { parseTaskTimestamp } from "./time.js";
import { type createToolRegistry, toolResult } from "./tools.js";

const columns =
  "id, task_id, cycle_type, instance_id, started_at, finished_at, tool_calls, tokens_used, progress, created_at";
const nullableString = z.string().nullable().default(null);
const nullableInteger = z.int32().nullable().default(null);
const nullableTimestamp = nullableString.transform((value, ctx) => {
  if (!value) return null;
  try {
    return parseTaskTimestamp(value);
  } catch {
    ctx.issues.push({ code: "custom", input: value });
    return z.NEVER;
  }
});
// Validate without rebuilding the JSON object: z.record drops an own __proto__ key.
const progressInput = z
  .unknown()
  .refine(isObject)
  .meta({ type: "object" })
  .nullable()
  .default(null);

type CycleRunRow = {
  id: number;
  task_id: number | null;
  cycle_type: string;
  instance_id: string | null;
  started_at: string;
  finished_at: string | null;
  tool_calls: number | null;
  tokens_used: number | null;
  progress: Record<string, unknown> | null;
  created_at: string;
};

function cycleRun(row: CycleRunRow) {
  return {
    ...row,
    started_at: row.started_at.replace(/\+00:00$/, "Z"),
    finished_at: row.finished_at?.replace(/\+00:00$/, "Z") ?? null,
    progress: row.progress ?? {},
    created_at: row.created_at.replace(/\+00:00$/, "Z"),
  };
}

async function writeRun(pool: Pool, sql: string, params: (string | number | null)[]) {
  try {
    return await pool.query<CycleRunRow>(sql, params);
  } catch (error) {
    throw constraintError(error, "23503", "cycle_runs_task_id_fkey") ?? error;
  }
}

export function registerProgressTools(
  tools: ReturnType<typeof createToolRegistry>,
  pool: Pool,
  bus: ReturnType<typeof createEventBus>,
): void {
  tools.register({
    name: "progress_load",
    description: `Load recent progress entries for a task across cycles.
Returns the last N cycle progress summaries, most recent first.
Use this at cycle start to understand what happened in prior cycles.
task_id: The DB task ID.
instance_id: Optional filter to a specific bot instance.
limit: Max entries to return (default 5).`,
    schema: z.strictObject({
      task_id: z.int32(),
      instance_id: nullableString,
      limit: z.int().default(5),
    }),
    async handler({ task_id, instance_id, limit }) {
      const conditions = ["task_id = $1"];
      const params: (number | string | null)[] = [task_id];
      if (instance_id) conditions.push(`instance_id = $${params.push(instance_id)}`);
      const limitPosition = params.push(Math.min(limit, 50));
      const { rows } = await pool.query<CycleRunRow>(
        `SELECT ${columns}
        FROM cycle_runs
        WHERE ${conditions.join(" AND ")}
        ORDER BY created_at DESC
        LIMIT $${limitPosition}`,
        params,
      );
      return toolResult(rows.map(cycleRun), true);
    },
  });
  tools.register({
    name: "progress_store",
    description: `Store a structured progress summary for the current cycle.
Called by the bot before a cycle ends to persist what happened.
task_id: The DB task ID (from task_add/task_get result). Use 0 or omit for idle/error cycles.
external_key: Jira key or external identifier. If provided without task_id, resolves the task automatically.
source_type: Source type for external_key lookup (default 'jira').
instance_id: Bot instance name.
cycle_type: One of 'task_work', 'triage_only', 'idle', 'error'.
progress: Structured JSON with keys like last_step, next_step, files_changed,
    commits, key_decisions, blockers, notes.
started_at/finished_at: ISO timestamps. If omitted, started_at defaults to NOW().
tool_calls: Number of tool calls in this cycle.
tokens_used: Total tokens consumed.`,
    schema: z.strictObject({
      instance_id: z.string(),
      task_id: nullableInteger,
      external_key: nullableString,
      source_type: nullableString,
      cycle_type: z.string().default("task_work"),
      progress: progressInput,
      started_at: nullableTimestamp,
      finished_at: nullableTimestamp,
      tool_calls: nullableInteger,
      tokens_used: nullableInteger,
    }),
    async handler({
      instance_id,
      task_id,
      external_key,
      source_type,
      cycle_type,
      progress,
      started_at,
      finished_at,
      tool_calls,
      tokens_used,
    }) {
      let resolvedTaskId = task_id && task_id > 0 ? task_id : null;
      if (!resolvedTaskId && external_key) {
        const {
          rows: [task],
        } = await pool.query<{ id: number }>(
          "SELECT id FROM tasks WHERE external_key = $1 AND source_type = $2",
          [external_key, source_type || "jira"],
        );
        resolvedTaskId = task?.id ?? null;
      }
      let row: CycleRunRow | undefined;
      if (instance_id) {
        ({
          rows: [row],
        } = await writeRun(
          pool,
          `UPDATE cycle_runs
          SET task_id = COALESCE($1, task_id),
              cycle_type = CASE
                  WHEN $2::text = 'error' THEN 'error'
                  ELSE COALESCE(cycle_type, $2)
              END,
              finished_at = COALESCE($3, finished_at),
              tool_calls = COALESCE($4, tool_calls),
              tokens_used = COALESCE($5, tokens_used),
              progress = COALESCE(progress, '{}'::jsonb)
                         || COALESCE($6::jsonb, '{}'::jsonb)
          WHERE id = (
              SELECT id FROM cycle_runs
              WHERE instance_id = $7
                AND transcript IS NULL
                AND created_at > NOW() - INTERVAL '2 hours'
              ORDER BY created_at DESC
              LIMIT 1
          )
          RETURNING ${columns}`,
          [
            resolvedTaskId,
            cycle_type,
            finished_at,
            tool_calls,
            tokens_used,
            progress === null ? null : JSON.stringify(progress),
            instance_id,
          ],
        ));
      }
      if (!row) {
        ({
          rows: [row],
        } = await writeRun(
          pool,
          `INSERT INTO cycle_runs (task_id, cycle_type, instance_id, started_at, finished_at,
                                   tool_calls, tokens_used, progress)
          VALUES ($1, $2, $3, COALESCE($4, NOW()), $5, $6, $7, $8)
          RETURNING ${columns}`,
          [
            resolvedTaskId,
            cycle_type,
            instance_id,
            started_at,
            finished_at,
            tool_calls,
            tokens_used,
            JSON.stringify(progress ?? {}),
          ],
        ));
      }
      const result = cycleRun(row);
      bus.publish("cycle_run_added", {
        id: result.id,
        task_id: result.task_id,
        cycle_type,
        instance_id,
      });
      return toolResult(result);
    },
  });
}
