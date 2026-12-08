import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import type { createEventBus } from "./events.js";
import { lockTokenError, sessionBody, textError, validText } from "./session-input.js";

type Lease = { holder: string; acquired_at: string; expires_at: string };
const keyMax = 512;
const holderMax = 256;
const ttlMax = 86400;
const ttlError = { error: `ttl_seconds must be an integer between 1 and ${ttlMax}` };

function validTtl(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= ttlMax;
}

export function mountSessionLocks(
  app: FastifyInstance,
  pool: Pool,
  bus: ReturnType<typeof createEventBus>,
): void {
  app.get("/api/locks", async () => {
    // Deliberately include expired rows. Consumers read expires_at.
    const { rows } = await pool.query<Lease & { lock_key: string }>(
      "SELECT lock_key, holder, acquired_at, expires_at FROM session_locks ORDER BY acquired_at",
    );
    return rows.map(({ lock_key, ...lease }) => ({ key: lock_key, ...lease }));
  });

  app.post("/api/locks/acquire", async (request, reply) => {
    const { key, holder, ttl_seconds } = sessionBody(request.body);
    if (!validText(key, keyMax)) return reply.code(400).send(textError("key", keyMax));
    if (!validText(holder, holderMax)) return reply.code(400).send(textError("holder", holderMax));
    if (!validTtl(ttl_seconds)) return reply.code(400).send(ttlError);

    const {
      rows: [row],
    } = await pool.query<Lease & { lock_token: string }>(
      `
        INSERT INTO session_locks (lock_key, holder, lock_token, acquired_at, expires_at)
        VALUES ($1, $2, $4, NOW(), NOW() + make_interval(secs => $3))
        ON CONFLICT (lock_key) DO UPDATE SET
            holder = $2, lock_token = $4, acquired_at = NOW(),
            expires_at = NOW() + make_interval(secs => $3)
            WHERE session_locks.expires_at <= NOW()
        RETURNING lock_token, holder, acquired_at, expires_at
      `,
      [key, holder, ttl_seconds, randomUUID()],
    );
    if (row) {
      bus.publish("session_locks", { action: "acquire", key, holder });
      return { acquired: true, key, ...row };
    }
    const {
      rows: [current],
    } = await pool.query<Lease>(
      "SELECT holder, acquired_at, expires_at FROM session_locks WHERE lock_key = $1",
      [key],
    );
    bus.publish("session_locks", { action: "acquire", key, holder });
    // The contending row may disappear before the SELECT.
    return reply.code(409).send({ acquired: false, key, ...(current ?? { holder: null }) });
  });

  app.post("/api/locks/renew", async (request, reply) => {
    const { key, lock_token, ttl_seconds } = sessionBody(request.body);
    if (!validText(key, keyMax)) return reply.code(400).send(textError("key", keyMax));
    if (!validTtl(ttl_seconds)) return reply.code(400).send(ttlError);
    const error = lockTokenError(lock_token);
    if (error) return reply.code(400).send({ error });

    const {
      rows: [row],
    } = await pool.query<{ expires_at: string }>(
      `
        UPDATE session_locks SET expires_at = NOW() + make_interval(secs => $2)
        WHERE lock_key = $1 AND lock_token = $3 AND expires_at > NOW()
        RETURNING expires_at
      `,
      [key, ttl_seconds, lock_token],
    );
    bus.publish("session_locks", { action: "renew", key });
    if (!row) return reply.code(409).send({ renewed: false });
    return { renewed: true, ...row };
  });

  app.post("/api/locks/release", async (request, reply) => {
    const { key, lock_token } = sessionBody(request.body);
    if (!validText(key, keyMax)) return reply.code(400).send(textError("key", keyMax));
    const error = lockTokenError(lock_token);
    if (error) return reply.code(400).send({ error });

    const { rowCount } = await pool.query(
      "DELETE FROM session_locks WHERE lock_key = $1 AND lock_token = $2 RETURNING lock_token",
      [key, lock_token],
    );
    bus.publish("session_locks", { action: "release", key });
    return { released: rowCount === 1 };
  });
}
