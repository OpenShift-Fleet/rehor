import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { pythonTruthy } from "./artifacts.js";
import { createLogger } from "./log.js";
import {
  filteredOutcomes,
  OutcomeQueryError,
  pagination,
  taskOutcomesCte,
  trendPeriod,
} from "./outcome-read-query.js";
import { summarizeOutcomes, trendOutcomes } from "./outcome-rollups.js";
import { internalServerError, json, queryParamsOf } from "./rest-routes.js";
import { type OutcomeReportRow, outcomeFromRow } from "./task-outcomes.js";
import type { TaskRow } from "./task-rows.js";
import { strip } from "./text.js";
import { isDecimalInteger } from "./tool-input.js";

const logger = createLogger("bot_memory_server.api");
const path = "/api/task-outcomes";

type TaskOutcomeRow = Pick<
  TaskRow,
  | "external_key"
  | "source_type"
  | "source_url"
  | "category"
  | "repo"
  | "title"
  | "summary"
  | "created_at"
  | "last_addressed"
> & {
  task_id: number;
  archived_at: string | null;
  task_status: string;
  task_artifacts: OutcomeReportRow["artifacts"];
  canonical_repositories: string[];
  state: string;
} & (
    | (Omit<OutcomeReportRow, "id" | "artifacts" | "canonical_repositories" | "task_id"> & {
        outcome_id: number;
        outcome_artifacts: OutcomeReportRow["artifacts"];
      })
    | { outcome_id: null; reported_at: null; verified_at: null }
  );

type CycleReferenceRow = {
  id: number;
  cycle_type: string;
  instance_id: string | null;
  started_at: string | null;
  finished_at: string | null;
};

function serializeTask(row: TaskOutcomeRow) {
  const outcome =
    row.outcome_id === null
      ? null
      : outcomeFromRow({
          ...row,
          id: row.outcome_id,
          artifacts: row.outcome_artifacts,
        });
  const timestamps = {
    createdAt: row.created_at,
    lastAddressed: row.last_addressed,
    archivedAt: row.archived_at,
  };
  return {
    taskId: row.task_id,
    externalKey: row.external_key,
    sourceType: row.source_type,
    sourceUrl: row.source_url,
    lifecycle: { status: row.task_status, ...timestamps },
    state: row.state,
    category: row.category,
    repo: row.repo,
    canonicalRepositories: pythonTruthy(row.canonical_repositories)
      ? row.canonical_repositories
      : [],
    title: row.title,
    summary: row.summary,
    outcome,
    artifacts: outcome?.artifacts ?? (pythonTruthy(row.task_artifacts) ? row.task_artifacts : []),
    evidence: outcome?.evidence ?? [],
    timestamps: { ...timestamps, reportedAt: row.reported_at, verifiedAt: row.verified_at },
  };
}

async function listOutcomes(pool: Pool, query: URLSearchParams) {
  const { cte, params } = filteredOutcomes(query);
  const { limit, offset } = pagination(query);
  const {
    rows: [{ count: total }],
  } = await pool.query<{ count: number }>(`${cte} SELECT COUNT(*) FROM filtered`, params);
  const { rows } = await pool.query<TaskOutcomeRow>(
    `${cte}
        SELECT * FROM filtered
        ORDER BY event_at DESC, task_id DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset],
  );
  return { items: rows.map(serializeTask), total, limit, offset };
}

async function outcomeDetail(pool: Pool, id: number) {
  const {
    rows: [row],
  } = await pool.query<TaskOutcomeRow>(
    `${taskOutcomesCte} SELECT * FROM task_outcomes WHERE task_id = $1`,
    [id],
  );
  if (!row) return null;
  const { rows: reports } = await pool.query<OutcomeReportRow>(
    "SELECT * FROM task_outcome_reports WHERE task_id = $1 ORDER BY id",
    [id],
  );
  const { rows: cycles } = await pool.query<CycleReferenceRow>(
    `
        SELECT id, cycle_type, instance_id, started_at, finished_at
        FROM cycle_runs
        WHERE task_id = $1
        ORDER BY started_at, id
    `,
    [id],
  );
  return {
    ...serializeTask(row),
    outcomeHistory: reports.map(outcomeFromRow),
    taskCycles: cycles.map((cycle) => ({
      id: cycle.id,
      cycleType: cycle.cycle_type,
      instanceId: cycle.instance_id,
      startedAt: cycle.started_at,
      finishedAt: cycle.finished_at,
    })),
  };
}

export function mountOutcomeReadRoutes(app: FastifyInstance, pool: Pool): void {
  app.register(async (routes) => {
    routes.setErrorHandler((error, _request, reply) => {
      if (error instanceof OutcomeQueryError)
        return json(reply.code(400), { error: error.message });
      logger.error("Task outcome request failed", error);
      return internalServerError(reply);
    });
    routes.get(`${path}/summary`, async (request, reply) =>
      json(reply, await summarizeOutcomes(pool, filteredOutcomes(queryParamsOf(request)))),
    );
    routes.get(`${path}/trends`, async (request, reply) => {
      const query = queryParamsOf(request);
      const period = trendPeriod(query);
      return json(reply, await trendOutcomes(pool, filteredOutcomes(query, period), period));
    });
    routes.get(`${path}/tasks`, async (request, reply) =>
      json(reply, await listOutcomes(pool, queryParamsOf(request))),
    );
    routes.get<{ Params: { id: string } }>(`${path}/tasks/:id`, async ({ params }, reply) => {
      if (params.id.includes("/")) return reply.code(404).send("Not Found");
      const rawId = strip(params.id);
      if (!isDecimalInteger(rawId)) throw new OutcomeQueryError("task_id must be an integer");
      const id = Number(rawId);
      const detail = await outcomeDetail(pool, id);
      return detail
        ? json(reply, detail)
        : json(reply.code(404), { error: `Task ${id} not found` });
    });
  });
}
