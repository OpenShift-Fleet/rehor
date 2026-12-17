import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import pg from "pg";
import { databaseTypes, inTransaction } from "../../dist/db.js";

function transactionClient(rollbackError) {
  const client = new EventEmitter();
  client.query = async (statement) => {
    if (statement === "ROLLBACK" && rollbackError) throw rollbackError;
  };
  const releases = [];
  client.release = (error) => releases.push(error);
  return { client, pool: { connect: async () => client }, releases };
}

test("a failed rollback discards the client and does not mask the work error", async () => {
  const original = new Error("work failed");
  const rollback = new Error("could not roll back");
  const { pool, client, releases } = transactionClient(rollback);
  await assert.rejects(
    inTransaction(pool, async () => {
      throw original;
    }),
    (error) => error === original,
  );
  assert.deepEqual(releases, [rollback]);
  assert.equal(client.listenerCount("error"), 0);
});

test("a connection drop between queries does not escape the client error event", async () => {
  const dropped = new Error("connection dropped");
  const { client, pool, releases } = transactionClient();
  await assert.rejects(
    inTransaction(pool, async () => {
      // Let EventEmitter emit outside the transaction callback's call stack.
      await new Promise((resolve) => {
        setImmediate(() => {
          client.emit("error", dropped);
          resolve();
        });
      });
    }),
    (error) => error === dropped,
  );
  assert.deepEqual(releases, [dropped]);
  assert.equal(client.listenerCount("error"), 0);
});

test("a rolled-back application error does not discard a healthy client", async () => {
  const { pool, client, releases } = transactionClient();
  const original = new Error("application error");
  await assert.rejects(
    inTransaction(pool, async () => {
      throw original;
    }),
    (error) => error === original,
  );
  assert.deepEqual(releases, [undefined]);
  assert.equal(client.listenerCount("error"), 0);
});

for (const [type, value, expected] of [
  ["TIMESTAMPTZ", "2026-12-04 08:07:09.981614+00", "2026-12-04T08:07:09.981614+00:00"],
  ["TIMESTAMPTZ", "2026-12-04 08:07:09.9816-04", "2026-12-04T08:07:09.981600-04:00"],
  ["TIMESTAMPTZ", "2026-12-04 08:07:09+05:30", "2026-12-04T08:07:09+05:30"],
  ["TIMESTAMPTZ", "2026-12-04 08:07:09+00", "2026-12-04T08:07:09+00:00"],
  ["TIMESTAMP", "2026-12-04 08:07:09.001", "2026-12-04T08:07:09.001000"],
  ["TIMESTAMP", "2026-12-04 08:07:09.000000", "2026-12-04T08:07:09"],
  ["TIMESTAMP", "2026-12-04 08:07:09", "2026-12-04T08:07:09"],
  ["DATE", "2024-02-29", "2024-02-29"],
  ["FLOAT4", "0.1", 0.10000000149011612],
  ["FLOAT4", "0.15", 0.15000000596046448],
  ["INT8", "0", 0],
  ["INT8", "9007199254740991", Number.MAX_SAFE_INTEGER],
  ["INT8", "-9007199254740991", Number.MIN_SAFE_INTEGER],
  ["NUMERIC", "3.14159265358979323846", "3.14159265358979323846"],
]) {
  test(`database parser: ${type} ${value}`, () => {
    const parse = databaseTypes.getTypeParser(pg.types.builtins[type], "text");
    assert.equal(parse(value), expected);
  });
}

for (const value of ["9007199254740992", "-9007199254740992", "9223372036854775807"]) {
  test(`database parser rejects unsafe INT8 ${value}`, () => {
    const parse = databaseTypes.getTypeParser(pg.types.builtins.INT8, "text");
    assert.throws(() => parse(value), RangeError);
  });
}
