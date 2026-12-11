import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import {
  api,
  assertRequestMetrics,
  assertRestTimestamp,
  request,
  scenarioDatabase,
  subscribe,
} from "./client.mjs";

const post = (action, body, status) => api("POST", `/api/locks/${action}`, status, body);
const list = () => api("GET", "/api/locks");
const acquire = (key, holder, ttl_seconds = 60) => ({ key, holder, ttl_seconds });

function acquiredLock(result, key, holder, ttl) {
  const { lock_token, acquired_at, expires_at } = result;
  assert.match(lock_token, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assertRestTimestamp(acquired_at);
  assertRestTimestamp(expires_at);
  assert.equal(Date.parse(expires_at) - Date.parse(acquired_at), ttl * 1000);
  const lock = { key, holder, acquired_at, expires_at };
  assert.deepEqual(result, { acquired: true, lock_token, ...lock });
  return lock;
}

describe("session lock scenarios", { skip: process.env.CONTRACT_WRITES !== "1" }, () => {
  let events;
  before(async () => {
    events = await subscribe();
  });
  after(() => events?.close());

  async function write(action, body, status = 200) {
    const result = await post(action, body, status);
    await events.expect("session_locks", {
      action,
      key: body.key,
      ...(action === "acquire" && { holder: body.holder }),
    });
    return result;
  }

  test("acquire, contend, renew, and release only by token", async () => {
    const key = "scenario-lock";
    const result = await write("acquire", acquire(key, "pod-a"));
    const lock = acquiredLock(result, key, "pod-a", 60);
    assert.deepEqual(await list(), [lock]);
    assert.deepEqual(await write("acquire", acquire(key, "pod-b"), 409), {
      acquired: false,
      ...lock,
    });
    const wrong = { key, lock_token: randomUUID() };
    assert.deepEqual(await write("renew", { ...wrong, ttl_seconds: 90 }, 409), { renewed: false });
    assert.deepEqual(await write("release", wrong), { released: false });
    assert.deepEqual(await list(), [lock]);

    const owner = { key, lock_token: result.lock_token };
    const wrongKey = { ...owner, key: "scenario-other-key" };
    assert.deepEqual(await write("renew", { ...wrongKey, ttl_seconds: 90 }, 409), {
      renewed: false,
    });
    assert.deepEqual(await write("release", wrongKey), { released: false });
    assert.deepEqual(await list(), [lock]);
    const renewal = await write("renew", { ...owner, ttl_seconds: 30 });
    assertRestTimestamp(renewal.expires_at);
    assert.deepEqual(renewal, { renewed: true, expires_at: renewal.expires_at });
    assert.ok(Date.parse(renewal.expires_at) < Date.parse(lock.expires_at));
    assert.deepEqual(await list(), [{ ...lock, expires_at: renewal.expires_at }]);
    assert.deepEqual(await write("release", owner), { released: true });
    assert.deepEqual(await write("release", owner), { released: false });
    assert.deepEqual(await write("renew", { ...owner, ttl_seconds: 60 }, 409), { renewed: false });
    assert.deepEqual(await list(), []);
  });

  test("parallel acquires have one winner", async () => {
    const body = acquire("scenario-parallel", "pod-a");
    const send = () => request("POST", "/api/locks/acquire", body);
    const replies = await Promise.all([send(), send()]);
    const [winner, loser] = replies.sort((a, b) => a.status - b.status);
    assert.deepEqual([winner.status, loser.status], [200, 409]);
    const result = await winner.json();
    const lock = acquiredLock(result, body.key, body.holder, 60);
    assert.deepEqual(await loser.json(), { acquired: false, ...lock });
    for (let i = 0; i < 2; i++) {
      await events.expect("session_locks", {
        action: "acquire",
        key: body.key,
        holder: body.holder,
      });
    }
    assert.deepEqual(await write("release", { key: body.key, lock_token: result.lock_token }), {
      released: true,
    });
  });

  test("contention reports a null holder if the row disappears", async () => {
    const key = "scenario-raced-away";
    await write("acquire", acquire(key, "pod-a"));
    assert.deepEqual(await write("acquire", acquire(key, "pod-b"), 409), {
      acquired: false,
      key,
      holder: null,
    });
    assert.deepEqual(await list(), []);
  });

  test("expiry permits takeover, but the old token cannot renew or delete the new lease", async (t) => {
    const db = scenarioDatabase();
    t.after(() => db.end());
    const key = "scenario-expiry";
    const first = await write("acquire", acquire(key, "pod-a", 1));
    const other = await write("acquire", acquire("scenario-expired-release", "pod-a", 1));
    const expires_at = "2000-01-01T00:00:00+00:00";
    const { rowCount } = await db.query(
      "UPDATE session_locks SET expires_at = $2 WHERE lock_key = ANY($1)",
      [[key, other.key], expires_at],
    );
    assert.equal(rowCount, 2);
    assert.deepEqual(await list(), [
      { ...acquiredLock(first, key, "pod-a", 1), expires_at },
      { ...acquiredLock(other, other.key, "pod-a", 1), expires_at },
    ]);
    const old = { key, lock_token: first.lock_token };
    assert.deepEqual(await write("renew", { ...old, ttl_seconds: 60 }, 409), { renewed: false });
    assert.deepEqual(await write("release", { key: other.key, lock_token: other.lock_token }), {
      released: true,
    });
    const second = await write("acquire", acquire(key, "pod-b", 86400));
    assert.notEqual(second.lock_token, first.lock_token);
    assert.ok(Date.parse(second.acquired_at) >= Date.parse(first.acquired_at));
    assert.deepEqual(await write("renew", { ...old, ttl_seconds: 60 }, 409), { renewed: false });
    assert.deepEqual(await write("release", old), { released: false });
    assert.deepEqual(await list(), [acquiredLock(second, key, "pod-b", 86400)]);
    assert.deepEqual(await write("release", { key, lock_token: second.lock_token }), {
      released: true,
    });
  });

  test("validates fields in order without writing locks or events", async () => {
    const keyError = "key must be a string of 1..512 characters";
    const holderError = "holder must be a string of 1..256 characters";
    const ttlError = "ttl_seconds must be an integer between 1 and 86400";
    const tokenError = "lock_token must be a non-empty string";
    const uuidError = "lock_token must be a UUID";
    const body = acquire("scenario-validation", "pod-a");
    for (const [action, payload, error] of [
      ...[undefined, "", 123, "🔒".repeat(513)].map((key) => [
        "acquire",
        { ...body, key },
        keyError,
      ]),
      ...[undefined, "", false, "h".repeat(257)].map((holder) => [
        "acquire",
        { ...body, holder },
        holderError,
      ]),
      ...[undefined, 0, 86401, "300", true, 30.5].map((ttl_seconds) => [
        "acquire",
        { ...body, ttl_seconds },
        ttlError,
      ]),
      ["acquire", {}, keyError],
      ["renew", {}, keyError],
      ...[undefined, 0, 86401, 30.5].map((ttl_seconds) => [
        "renew",
        { key: body.key, lock_token: "bad", ttl_seconds },
        ttlError,
      ]),
      ["renew", { key: body.key, ttl_seconds: 1 }, tokenError],
      ["renew", { key: body.key, ttl_seconds: 1, lock_token: "bad" }, uuidError],
      ["release", {}, keyError],
      ["release", { key: "", lock_token: "bad" }, keyError],
      ["release", { key: body.key }, tokenError],
      ["release", { key: body.key, lock_token: "" }, tokenError],
      ["release", { key: body.key, lock_token: "bad" }, uuidError],
    ]) {
      assert.deepEqual(await post(action, payload, 400), { error });
    }
    assert.equal(await post("acquire", "{", 500), "Internal Server Error");
    assert.deepEqual(await list(), []);
    const boundary = acquire("🔒".repeat(512), "🙂".repeat(256));
    const { lock_token } = await write("acquire", boundary);
    assert.deepEqual(await write("release", { key: boundary.key, lock_token }), { released: true });
    await assertRequestMetrics([
      ["GET", "/api/locks", 200],
      ["POST", "/api/locks/acquire", 400],
      ["POST", "/api/locks/renew", 409],
      ["POST", "/api/locks/release", 200],
    ]);
  });
});
