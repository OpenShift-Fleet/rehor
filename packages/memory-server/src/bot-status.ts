import type { Pool } from "pg";

type StatusFields = {
  state: string;
  message: string;
  external_key: string | null;
  source_type: string | null;
  repo: string | null;
};

export type StatusRow = StatusFields & {
  instance_id: string | null;
  cycle_start: string | null;
  updated_at: string;
};

export function statusFields(row: StatusRow) {
  return {
    state: row.state,
    message: row.message,
    external_key: row.external_key,
    source_type: row.source_type,
    repo: row.repo,
    instance_id: row.instance_id,
    cycle_start: row.cycle_start,
    updated_at: row.updated_at,
  };
}

export async function updateStatus(
  pool: Pool,
  mode: "mcp" | "rest",
  {
    state,
    message,
    external_key,
    source_type,
    repo,
    instance_id,
  }: Omit<StatusFields, "message"> & {
    message: string | null;
    instance_id: string | null;
  },
): Promise<StatusRow> {
  const {
    rows: [row],
  } = await pool.query<StatusRow>(
    `UPDATE bot_status SET state = $1, message = $2, external_key = $3, source_type = $4,
        repo = $5, instance_id = COALESCE($6, instance_id),
        cycle_start = CASE WHEN state = 'idle' AND $1 = 'working' THEN NOW() ELSE cycle_start END,
        updated_at = NOW()
    WHERE id = 1 RETURNING *`,
    [state, message, external_key, source_type, repo, instance_id],
  );
  // The REST singleton write commits even when the instance write fails.
  if (mode === "rest" || instance_id) {
    await pool.query(
      `INSERT INTO bot_instances (instance_id, state, message, external_key, source_type, repo,
                                 cycle_start, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6,
          CASE WHEN $2 = 'working' THEN NOW() ELSE NULL END,
          NOW())
      ON CONFLICT (instance_id) DO UPDATE SET
          state = $2, message = $3,
          ${
            mode === "rest"
              ? `external_key = COALESCE($4, bot_instances.external_key),
          source_type = COALESCE($5, bot_instances.source_type),
          repo = COALESCE($6, bot_instances.repo),`
              : "external_key = $4, source_type = $5, repo = $6,"
          }
          cycle_start = CASE
              WHEN bot_instances.state = 'idle' AND $2 = 'working' THEN NOW()
              ELSE bot_instances.cycle_start
          END,
          updated_at = NOW()`,
      [instance_id, state, message, external_key, source_type, repo],
    );
  }
  return row;
}
