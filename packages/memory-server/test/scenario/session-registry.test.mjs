import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { readonlyUrl } from "../contract/urls.mjs";
import { api, assertRequestMetrics, assertRestTimestamp, subscribe } from "./client.mjs";

const post = (action, body, status) => api("POST", `/api/session-registry/${action}`, status, body);
const list = (query = "", status) => api("GET", `/api/session-registry${query}`, status);
const names = {
  workspace_name: null,
  sandbox_name: null,
  provider_name: null,
  profile_name: null,
};

describe("session registry scenarios", { skip: process.env.CONTRACT_WRITES !== "1" }, () => {
  let events;
  before(async () => {
    events = await subscribe();
  });
  after(() => events?.close());

  async function write(action, body, status = 200) {
    const response = await post(action, body, status);
    await events.expect("session_registry", {
      action,
      run_id: body.run_id,
      ...(action === "register" && { holder: body.holder }),
    });
    return response;
  }

  async function register(body) {
    const result = await write("register", body);
    assertRestTimestamp(result.started_at);
    assert.deepEqual(result, {
      registered: true,
      run_id: body.run_id,
      started_at: result.started_at,
    });
    return {
      ...body,
      lock_token: body.lock_token ?? null,
      state: "open",
      ...names,
      detail: null,
      started_at: result.started_at,
      updated_at: result.started_at,
    };
  }

  async function patch(before, fields, expected = fields) {
    const result = await write("update", { run_id: before.run_id, ...fields });
    const { updated_at } = result.record;
    assertRestTimestamp(updated_at);
    assert.ok(updated_at > before.updated_at);
    const after = { ...before, ...expected, updated_at };
    assert.deepEqual(result, { updated: true, record: after });
    return after;
  }

  test("register, patch, clear, filter, and re-register to reset", async () => {
    const run_id = randomUUID();
    const first = await register({
      run_id,
      agent_id: "agent-a",
      holder: "pod-a",
      lock_token: randomUUID(),
    });
    const other = await register({ run_id: randomUUID(), agent_id: "agent-b", holder: "pod-b" });
    assert.deepEqual(await list(), [first, other]);

    const fields = {
      state: "custom-running",
      workspace_name: "workspace",
      sandbox_name: "sandbox",
      provider_name: "provider",
      profile_name: "profile",
      detail: { reason: "ready", flags: [true, 1] },
      lock_token: randomUUID().toUpperCase(),
    };
    const patched = await patch(first, fields, {
      ...fields,
      detail: '{"flags": [true, 1], "reason": "ready"}',
    });
    assert.deepEqual(await list("?state=open"), [other]);
    assert.deepEqual(await list("?state=Open"), []);
    assert.deepEqual(await list("?state=open&state=custom-running"), [patched]);
    const completed = await patch(patched, { state: "completed" });
    const cleared = await patch(completed, {
      workspace_name: null,
      detail: null,
      lock_token: null,
    });
    assert.deepEqual(await list("?state=completed"), [cleared]);
    const scalar = await patch(cleared, { detail: false }, { detail: "false" });
    assert.deepEqual(await list(), [scalar, other]);

    const numeric = await patch(
      scalar,
      { detail: [1, 1.25, 1e-8] },
      { detail: "[1, 1.25, 0.00000001]" },
    );

    const reset = await register({
      run_id,
      agent_id: "agent-new",
      holder: "pod-new",
      lock_token: null,
    });
    assert.ok(reset.started_at > numeric.updated_at);
    assert.deepEqual(await list("?state=open"), [other, reset]);
    assert.deepEqual(await list("?state=completed"), []);
  });

  test("validation matches Python messages and precedence; unknown run is 404", async () => {
    const body = { run_id: randomUUID(), agent_id: "agent-a", holder: "pod-a" };
    const runIdError = "run_id must be a UUID string";
    const stateError = "state must be a string of 1..32 characters";
    const tokenError = "lock_token must be a non-empty string";
    const uuidError = "lock_token must be a UUID";
    const noFields = "at least one updatable field is required";
    for (const [payload, error] of [
      ...[undefined, "not-a-uuid", false].map((run_id) => [{ ...body, run_id }, runIdError]),
      ...[undefined, "", "a".repeat(513)].map((agent_id) => [
        { ...body, agent_id },
        "agent_id must be a string of 1..512 characters",
      ]),
      ...[undefined, "", "h".repeat(257)].map((holder) => [
        { ...body, holder },
        "holder must be a string of 1..256 characters",
      ]),
      [{ ...body, lock_token: "" }, tokenError],
      [{ ...body, lock_token: "nope" }, uuidError],
      [{}, runIdError],
    ]) {
      assert.deepEqual(await post("register", payload, 400), { error });
    }
    const { run_id } = body;
    for (const [payload, error] of [
      [{ state: "running" }, runIdError],
      [{ run_id: "not-a-uuid", state: null }, runIdError],
      ...["", "s".repeat(33), null, 1].map((state) => [{ run_id, state }, stateError]),
      ...Object.keys(names).map((field) => [
        { run_id, [field]: "n".repeat(65) },
        `${field} must be a string of 1..64 characters`,
      ]),
      [{ run_id, lock_token: 0 }, tokenError],
      [{ run_id, lock_token: "nope" }, uuidError],
      [{ run_id }, noFields],
      [{ run_id, agent_id: "ignored" }, noFields],
    ]) {
      assert.deepEqual(await post("update", payload, 400), { error });
    }
    for (const query of ["?state=", `?state=${"s".repeat(33)}`]) {
      assert.deepEqual(await list(query, 400), { error: stateError });
    }
    assert.deepEqual(await write("update", { run_id, state: "running" }, 404), { updated: false });
    assert.ok((await list()).every((row) => row.run_id !== run_id));
    await assertRequestMetrics([
      ["GET", "/api/session-registry", 400],
      ["POST", "/api/session-registry/register", 200],
      ["POST", "/api/session-registry/update", 404],
    ]);
  });

  test("all lock and registry routes are hidden on the readonly port", async () => {
    for (const path of [
      "/api/locks",
      "/api/locks/acquire",
      "/api/locks/renew",
      "/api/locks/release",
      "/api/session-registry",
      "/api/session-registry/register",
      "/api/session-registry/update",
    ]) {
      const response = await fetch(new URL(path, readonlyUrl), {
        method: path.split("/").length === 3 ? "GET" : "POST",
        headers: { "x-api-key": process.env.READONLY_API_KEY },
        signal: AbortSignal.timeout(3000),
      });
      assert.equal(response.status, 404, path);
      assert.deepEqual(await response.json(), { error: "not found" });
    }
  });
});
