import type { FastifyInstance, FastifyRequest } from "fastify";
import pg from "pg";
import { z } from "zod";
import { isObject, pythonTruthy } from "./artifacts.js";
import { constraintError, databaseTypes } from "./db.js";
import type { createEventBus } from "./events.js";
import { createLogger } from "./log.js";
import { configureRawBodyRoutes, json, positiveId, QueryError, queryOf } from "./rest-routes.js";
import { parseTaskTimestamp } from "./time.js";
import { decompressTranscript } from "./transcript.js";

const logger = createLogger("bot_memory_server.api");
const path = "/api/cycle-runs";
const columns =
  "id, task_id, cycle_type, instance_id, started_at, finished_at, " +
  "tool_calls, tokens_used, progress, input_prompt, created_at, " +
  "(transcript IS NOT NULL) AS has_transcript";

// Python decodes JSONB text; keep SQL NULL distinct from JSON null.
const cycleRunTypes: pg.CustomTypesConfig = {
  getTypeParser(oid, format = "text") {
    if (oid === pg.types.builtins.JSONB && format === "text") return (value: string) => value;
    return databaseTypes.getTypeParser(oid, format);
  },
};

type CycleRunRow = {
  id: number;
  task_id: number | null;
  cycle_type: string;
  instance_id: string | null;
  started_at: string | null;
  finished_at: string | null;
  tool_calls: number | null;
  tokens_used: number | null;
  progress: string | null;
  input_prompt: string | null;
  created_at: string;
  has_transcript: boolean;
};

function cycleRun(row: CycleRunRow) {
  return { ...row, progress: row.progress === null ? {} : JSON.parse(row.progress) };
}

const nullableText = z.string().nullable().default(null);
const int32 = z.int32();
const nullableCounter = int32.nullable().default(null);
const postInput = z.object({
  task_id: z.union([int32, z.string()]).nullable().default(null),
  instance_id: nullableText,
  cycle_type: z.string().nullable().optional(),
  started_at: nullableText,
  finished_at: nullableText,
  tool_calls: nullableCounter,
  tokens_used: nullableCounter,
  input_prompt: nullableText,
  progress: z.unknown().optional(),
  transcript_b64: nullableText,
});

function integer(text: string): bigint {
  if (!/^[+-]?\d+$/.test(text)) throw new Error("Invalid integer");
  return BigInt(text);
}

function parseId(text: string): number {
  return int32.parse(Number(integer(text)));
}

async function listRuns(pool: pg.Pool, request: FastifyRequest) {
  const query = queryOf(request);
  const limit = integer(query("limit") ?? "50");
  const offset = integer(query("offset") ?? "0");
  const task = query("task_id");
  const run = query("run_id");
  const externalKey = query("external_key");
  const idError = "task_id and run_id must be positive integers (task_id also accepts none)";
  const instance = query("instance_id");
  const type = query("cycle_type");
  const args: (number | string)[] = [];
  const conditions: string[] = [];
  if (task === "none") conditions.push("task_id IS NULL");
  else if (task !== undefined) {
    const id = args.push(positiveId(task, idError));
    conditions.push(
      `(task_id = $${id} OR (task_id IS NULL AND progress->>'external_key' =
         (SELECT external_key FROM tasks WHERE id = $${id} AND source_type = 'jira')))`,
    );
  }
  if (run !== undefined) conditions.push(`id = $${args.push(positiveId(run, idError))}`);
  if (externalKey !== undefined)
    conditions.push(`COALESCE(progress->>'external_key', '') = $${args.push(externalKey)}`);
  if (instance) conditions.push(`instance_id = $${args.push(instance)}`);
  if (type) conditions.push(`cycle_type = $${args.push(type)}`);
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const {
    rows: [{ count: total }],
  } = await pool.query<{ count: number }>(`SELECT COUNT(*) FROM cycle_runs ${where}`, args);
  const limitIndex = args.push(String(limit));
  const offsetIndex = args.push(String(offset));
  const { rows } = await pool.query<CycleRunRow>({
    text: `
      SELECT ${columns}
      FROM cycle_runs ${where}
      ORDER BY created_at DESC, id DESC
      LIMIT $${limitIndex} OFFSET $${offsetIndex}
    `,
    values: args,
    types: cycleRunTypes,
  });
  return { items: rows.map(cycleRun), total, limit: Number(limit), offset: Number(offset) };
}

function decodeBase64(text: string): Buffer {
  if (text.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text))
    throw new Error("Invalid transcript base64");
  return Buffer.from(text, "base64");
}

async function completeRun(pool: pg.Pool, input: unknown) {
  const body = postInput.parse(input);
  const instance = body.instance_id;
  let taskId = !body.task_id
    ? null
    : typeof body.task_id === "string"
      ? parseId(body.task_id)
      : body.task_id;
  let progress: unknown =
    typeof body.progress === "string" ? JSON.parse(body.progress) : body.progress;
  let suppliedTaskId: number | null = null;
  if (taskId !== null) {
    const { rowCount } = await pool.query("SELECT id FROM tasks WHERE id = $1", [taskId]);
    if (!rowCount) {
      suppliedTaskId = taskId;
      taskId = null;
      logger.warn(
        `cycle-runs POST from instance ${instance} supplied task_id ${suppliedTaskId} matching no task; storing cycle run without that task link`,
      );
      if (isObject(progress)) progress = { ...progress, supplied_task_id: suppliedTaskId };
    }
  }
  if (!taskId && pythonTruthy(progress)) {
    if (!isObject(progress)) throw new Error("Expected a progress object for task lookup");
    const key = progress.external_key;
    if (pythonTruthy(key)) {
      const {
        rows: [task],
      } = await pool.query<{ id: number }>(
        "SELECT id FROM tasks WHERE external_key = $1 AND source_type = 'jira'",
        [z.string().parse(key)],
      );
      taskId = task?.id ?? null;
    }
  }
  const transcript = body.transcript_b64 ? decodeBase64(body.transcript_b64) : null;
  const started = body.started_at ? parseTaskTimestamp(body.started_at) : null;
  const finished = body.finished_at ? parseTaskTimestamp(body.finished_at) : null;

  async function store(taskIdValue: number | null) {
    if (instance) {
      const {
        rows: [row],
      } = await pool.query<CycleRunRow>({
        text: `
          UPDATE cycle_runs
          SET transcript = COALESCE($1, transcript),
              finished_at = COALESCE($2, finished_at, NOW()),
              tool_calls = COALESCE(NULLIF($3, 0), tool_calls),
              tokens_used = COALESCE(NULLIF($4, 0), tokens_used),
              task_id = COALESCE(task_id, $5),
              input_prompt = COALESCE($7, input_prompt),
              started_at = CASE
                  WHEN $8::timestamptz IS NULL THEN started_at
                  WHEN started_at IS NULL THEN $8
                  WHEN $8 < started_at THEN $8
                  ELSE started_at
              END,
              cycle_type = CASE
                  WHEN $9::text IS NULL THEN cycle_type
                  WHEN $9::text = 'error' THEN 'error'
                  ELSE COALESCE(cycle_type, $9)
              END,
              progress = COALESCE(progress, '{}'::jsonb)
                         || COALESCE($10::jsonb, '{}'::jsonb)
          WHERE id = (
              SELECT id FROM cycle_runs
              WHERE instance_id = $6
                AND transcript IS NULL
                AND created_at > NOW() - INTERVAL '2 hours'
              ORDER BY created_at DESC
              LIMIT 1
          )
          RETURNING ${columns}
        `,
        values: [
          transcript,
          finished,
          body.tool_calls,
          body.tokens_used,
          taskIdValue,
          instance,
          body.input_prompt,
          started,
          body.cycle_type ?? null,
          progress == null ? null : JSON.stringify(progress),
        ],
        types: cycleRunTypes,
      });
      if (row) return row;
    }
    const {
      rows: [row],
    } = await pool.query<CycleRunRow>({
      text: `
        INSERT INTO cycle_runs (task_id, cycle_type, instance_id, started_at, finished_at,
                                tool_calls, tokens_used, progress, transcript, input_prompt)
        VALUES ($1, $2, $3, COALESCE($4, NOW()), $5, $6, $7, $8, $9, $10)
        RETURNING ${columns}
      `,
      values: [
        taskIdValue,
        body.cycle_type === undefined ? "task_work" : body.cycle_type,
        instance,
        started,
        finished,
        body.tool_calls,
        body.tokens_used,
        JSON.stringify(pythonTruthy(progress) ? progress : {}),
        transcript,
        body.input_prompt,
      ],
      types: cycleRunTypes,
    });
    return row;
  }

  let row: CycleRunRow;
  try {
    row = await store(taskId);
  } catch (error) {
    if (!constraintError(error, "23503", "cycle_runs_task_id_fkey")) throw error;
    suppliedTaskId ??= taskId;
    logger.warn(
      `cycle-runs POST from instance ${instance} lost task ${suppliedTaskId} to deletion while storing; storing cycle run without task link`,
    );
    if (isObject(progress) && !Object.hasOwn(progress, "supplied_task_id")) {
      progress = { ...progress, supplied_task_id: suppliedTaskId };
    }
    row = await store(null);
  }
  return {
    ...cycleRun(row),
    has_transcript: transcript !== null,
    ...(suppliedTaskId !== null && { supplied_task_id: suppliedTaskId }),
  };
}

async function groupRuns(pool: pg.Pool, request: FastifyRequest) {
  const instance = queryOf(request)("instance_id");
  const where = instance ? "WHERE cr.instance_id = $1" : "";
  const { rows } = await pool.query(
    `
      WITH resolved AS (
          SELECT
              cr.*,
              COALESCE(t_direct.id, t_key.id) AS resolved_task_id,
              COALESCE(
                  t_direct.external_key,
                  t_key.external_key,
                  cr.progress->>'external_key'
              ) AS resolved_key,
              COALESCE(t_direct.title, t_key.title) AS resolved_title,
              COALESCE(t_direct.status, t_key.status) AS resolved_status,
              COALESCE(t_direct.repo, t_key.repo, cr.progress->>'repo') AS resolved_repo,
              COALESCE(t_direct.source_type, t_key.source_type) AS resolved_source_type
          FROM cycle_runs cr
          LEFT JOIN tasks t_direct ON t_direct.id = cr.task_id
          LEFT JOIN tasks t_key ON cr.task_id IS NULL
              AND t_key.external_key = cr.progress->>'external_key'
              AND t_key.source_type = 'jira'
          ${where}
      )
      SELECT
          MAX(resolved_task_id) AS task_id,
          resolved_key AS external_key,
          MAX(resolved_source_type) AS source_type,
          MAX(resolved_title) AS title,
          MAX(resolved_status::text) AS task_status,
          MAX(resolved_repo) AS repo,
          COUNT(*) AS cycle_count,
          COUNT(*) FILTER (WHERE transcript IS NOT NULL) AS transcript_count,
          SUM(tool_calls) AS total_tool_calls,
          SUM(tokens_used) AS total_tokens,
          MIN(started_at) AS first_cycle,
          MAX(started_at) AS last_cycle
      FROM resolved
      GROUP BY resolved_task_id, resolved_key
      ORDER BY MAX(started_at) DESC
    `,
    instance ? [instance] : [],
  );
  return { items: rows, total: rows.length };
}

export function mountCycleRunRoutes(
  app: FastifyInstance,
  pool: pg.Pool,
  bus: ReturnType<typeof createEventBus>,
): void {
  app.register(async (routes) => {
    configureRawBodyRoutes(routes, (error) => logger.error("Cycle run request failed", error));
    routes.get(path, async (request, reply) => {
      try {
        return json(reply, await listRuns(pool, request));
      } catch (error) {
        if (error instanceof QueryError) return json(reply.code(400), { error: error.message });
        throw error;
      }
    });
    routes.get(`${path}/by-task`, async (request, reply) =>
      json(reply, await groupRuns(pool, request)),
    );
    // 32 MiB leaves JSON metadata headroom after base64 expands the coordinator's 16 MiB zstd cap.
    routes.post(path, { bodyLimit: 32 * 1024 * 1024 }, async (request, reply) => {
      const result = await completeRun(pool, JSON.parse(String(request.body)));
      const { id, task_id, cycle_type, instance_id } = result;
      bus.publish("cycle_run_added", { id, task_id, cycle_type, instance_id });
      return json(reply.code(201), result);
    });
    routes.get<{ Params: { id: string } }>(`${path}/:id/transcript`, async (request, reply) => {
      const runId = request.params.id;
      if (!runId) return json(reply.code(400), { error: "missing cycle run id" });
      const {
        rows: [row],
      } = await pool.query<{ transcript: Buffer | null }>(
        "SELECT transcript FROM cycle_runs WHERE id = $1",
        [parseId(runId)],
      );
      if (!row) return json(reply.code(404), { error: `Cycle run ${runId} not found` });
      if (row.transcript === null) {
        return json(reply.code(404), { error: `Cycle run ${runId} has no transcript` });
      }
      if (!["true", "1", "yes"].includes(queryOf(request)("decompress")?.toLowerCase() ?? "")) {
        return reply.type("application/zstd").send(row.transcript);
      }
      try {
        return reply.type("application/x-ndjson").send(await decompressTranscript(row.transcript));
      } catch (error) {
        return json(reply.code(500), {
          error: `Decompression failed: ${error instanceof Error ? error.message : error}`,
        });
      }
    });
  });
}
