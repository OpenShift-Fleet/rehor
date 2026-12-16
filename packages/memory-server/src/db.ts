import { readFile } from "node:fs/promises";
import pg from "pg";
import { registerTypes } from "pgvector/pg";
import { createLogger } from "./log.js";
import { backfillPullRequests } from "./pull-request-backfill.js";
import { isoFraction } from "./time.js";

const schemaPath = new URL("../schema.sql", import.meta.url);
const logger = createLogger("bot_memory_server.db");
const { types } = pg;

function parseTimestamp(value: string): string {
  return value
    .replace(
      / (\d{2}:\d{2}:\d{2})(?:\.(\d+))?/,
      (_, time: string, digits = "") => `T${time}${isoFraction(digits)}`,
    )
    .replace(/(T.*[+-]\d{2})$/, "$1:00");
}

function parseBigint(value: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number))
    throw new RangeError("Postgres int8 exceeds JS safe integer range");
  return number;
}

// Leave numeric as text; handlers choose when to convert it.
const parsers = new Map<number, (value: string) => unknown>([
  [types.builtins.TIMESTAMPTZ, parseTimestamp],
  [types.builtins.TIMESTAMP, parseTimestamp],
  [types.builtins.DATE, (value) => value],
  [types.builtins.INT8, parseBigint],
  // PostgreSQL prints REAL with enough digits to recover float32, not float64.
  [types.builtins.FLOAT4, (value) => Math.fround(Number(value))],
]);

export const databaseTypes: pg.CustomTypesConfig = {
  getTypeParser(oid, format = "text") {
    return (format === "text" ? parsers.get(oid) : undefined) ?? types.getTypeParser(oid, format);
  },
};

export function constraintError(
  error: unknown,
  code: string,
  constraint?: string,
): Error | undefined {
  if (
    error instanceof Error &&
    "code" in error &&
    error.code === code &&
    "constraint" in error &&
    error.constraint === constraint &&
    "detail" in error
  ) {
    return new Error(`${error.message}\nDETAIL:  ${error.detail}`);
  }
}

export async function inTransaction<T>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let releaseError: Error | undefined;
  // pg-pool only handles error events while the client is idle in the pool.
  const onError = (error: Error) => {
    releaseError ??= error;
  };
  client.on("error", onError);
  try {
    await client.query("BEGIN");
    const value = await work(client);
    if (releaseError) throw releaseError;
    await client.query("COMMIT");
    return value;
  } catch (error) {
    if (!releaseError) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        releaseError ??=
          rollbackError instanceof Error
            ? rollbackError
            : new Error("Rollback failed", { cause: rollbackError });
      }
    }
    throw error;
  } finally {
    client.removeListener("error", onError);
    client.release(releaseError);
  }
}

export async function initPool(connectionString: string): Promise<pg.Pool> {
  const schema = await readFile(schemaPath, "utf8");
  const client = new pg.Client({ connectionString });
  try {
    await client.connect();
    await client.query(schema);
  } finally {
    await client.end();
  }

  const pool = new pg.Pool({
    connectionString,
    max: 10,
    types: databaseTypes,
    async onConnect(client) {
      await client.query("SET TIME ZONE 'UTC'; SET DateStyle TO 'ISO, YMD'");
      await registerTypes(client);
    },
  });
  pool.on("error", (error) => logger.error("Idle database connection failed", error));
  try {
    await inTransaction(pool, backfillPullRequests);
    return pool;
  } catch (error) {
    await pool.end();
    throw error;
  }
}
