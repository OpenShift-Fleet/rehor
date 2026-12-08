import type { FastifyInstance } from "fastify";
import pg, { type Pool } from "pg";
import { databaseTypes } from "./db.js";
import type { createEventBus } from "./events.js";
import { isUuid, lockTokenError, sessionBody, textError, validText } from "./session-input.js";

const stateMax = 32;
const nameMax = 64;
const nameFields = {
  state: stateMax,
  workspace_name: nameMax,
  sandbox_name: nameMax,
  provider_name: nameMax,
  profile_name: nameMax,
};
const runIdError = { error: "run_id must be a UUID string" };

// asyncpg returns the JSONB column as text. Keep this parser local to registry reads.
const registryTypes: pg.CustomTypesConfig = {
  getTypeParser(oid, format = "text") {
    if (oid === pg.types.builtins.JSONB && format === "text") return (value: string) => value;
    return databaseTypes.getTypeParser(oid, format);
  },
};

type RegistryRow = {
  run_id: string;
  agent_id: string;
  holder: string;
  lock_token: string | null;
  state: string;
  workspace_name: string | null;
  sandbox_name: string | null;
  provider_name: string | null;
  profile_name: string | null;
  started_at: string;
  updated_at: string;
  detail: string | null;
};

export function mountSessionRegistry(
  app: FastifyInstance,
  pool: Pool,
  bus: ReturnType<typeof createEventBus>,
): void {
  app.get("/api/session-registry", async (request, reply) => {
    const start = request.url.indexOf("?");
    const query = new URLSearchParams(start === -1 ? "" : request.url.slice(start));
    const state = query.getAll("state").at(-1);
    if (state !== undefined && !validText(state, stateMax))
      return reply.code(400).send(textError("state", stateMax));
    const { rows } = await pool.query<RegistryRow>(
      state === undefined
        ? { text: "SELECT * FROM session_registry ORDER BY started_at", types: registryTypes }
        : {
            text: "SELECT * FROM session_registry WHERE state = $1 ORDER BY started_at",
            values: [state],
            types: registryTypes,
          },
    );
    return rows;
  });

  app.post("/api/session-registry/register", async (request, reply) => {
    const { run_id, agent_id, holder, lock_token = null } = sessionBody(request.body);
    if (!isUuid(run_id)) return reply.code(400).send(runIdError);
    if (!validText(agent_id, 512)) return reply.code(400).send(textError("agent_id", 512));
    if (!validText(holder, 256)) return reply.code(400).send(textError("holder", 256));
    if (lock_token !== null) {
      const error = lockTokenError(lock_token);
      if (error) return reply.code(400).send({ error });
    }
    const {
      rows: [row],
    } = await pool.query<{ run_id: string; started_at: string }>(
      `
        INSERT INTO session_registry (run_id, agent_id, holder, lock_token)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (run_id) DO UPDATE SET
            agent_id = $2, holder = $3, lock_token = $4, state = 'open',
            workspace_name = NULL, sandbox_name = NULL, provider_name = NULL,
            profile_name = NULL, detail = NULL,
            started_at = NOW(), updated_at = NOW()
        RETURNING run_id, started_at
      `,
      [run_id, agent_id, holder, lock_token],
    );
    bus.publish("session_registry", { action: "register", run_id, holder });
    return { registered: true, ...row };
  });

  app.post("/api/session-registry/update", async (request, reply) => {
    const body = sessionBody(request.body);
    const { run_id } = body;
    if (!isUuid(run_id)) return reply.code(400).send(runIdError);

    const updates = new Map<string, unknown>();
    for (const [field, max] of Object.entries(nameFields)) {
      if (!Object.hasOwn(body, field)) continue;
      const value = body[field];
      if (!(value === null && field !== "state") && !validText(value, max))
        return reply.code(400).send(textError(field, max));
      updates.set(field, value);
    }
    if (Object.hasOwn(body, "detail")) updates.set("detail", body.detail);
    if (Object.hasOwn(body, "lock_token")) {
      if (body.lock_token !== null) {
        const error = lockTokenError(body.lock_token);
        if (error) return reply.code(400).send({ error });
      }
      updates.set("lock_token", body.lock_token);
    }
    if (!updates.size)
      return reply.code(400).send({ error: "at least one updatable field is required" });

    const assignments: string[] = [];
    const values: unknown[] = [run_id];
    for (const [field, value] of updates) {
      values.push(field === "detail" && value !== null ? JSON.stringify(value) : value);
      assignments.push(`${field} = $${values.length}`);
    }
    assignments.push("updated_at = NOW()");
    const {
      rows: [row],
    } = await pool.query<RegistryRow>({
      text: `UPDATE session_registry SET ${assignments.join(", ")} WHERE run_id = $1 RETURNING *`,
      values,
      types: registryTypes,
    });
    bus.publish("session_registry", { action: "update", run_id });
    if (!row) return reply.code(404).send({ updated: false });
    return { updated: true, record: row };
  });
}
