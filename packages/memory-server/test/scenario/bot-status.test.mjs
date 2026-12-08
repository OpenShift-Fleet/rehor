import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { api, connect, subscribe } from "./client.mjs";

const id = "Řehoř Hrubý z Jelení";
const lookalike = "Rehor Hruby z Jeleni";
const statusPath = "/api/bot-status";
const instancesPath = "/api/instances";
const instancePath = (name) => `${instancesPath}/${encodeURIComponent(name)}`;
const getInstance = (name, status) => api("GET", instancePath(name), status);
const patchIdle = (name, body, status) => api("PATCH", `${instancePath(name)}/idle`, status, body);
const stamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{6})?\+00:00$/;
const navigation = JSON.parse(process.env.INSTANCE_NAVIGATION || "[]").find(
  (entry) => entry.instance_id === id,
);
const idleDefaults = {
  active_tasks: 0,
  max_tasks: 10,
  idle_consecutive_cycles: 0,
  last_idle_reminder_sent_at: null,
};

function normalizeStatus(status) {
  assert.match(status.updated_at, stamp);
  if (status.cycle_start !== null) assert.match(status.cycle_start, stamp);
  return {
    ...status,
    updated_at: "<timestamp>",
    cycle_start: status.cycle_start === null ? null : "<timestamp>",
  };
}

describe("bot status and instances", { skip: process.env.CONTRACT_WRITES !== "1" }, () => {
  let bound, unbound, empty, events;
  before(async () => {
    bound = await connect({ "X-Bot-Instance-Id": Buffer.from(id, "utf8").toString("latin1") });
    unbound = await connect();
    empty = await connect({ "X-Bot-Instance-Id": "" });
    events = await subscribe((type) => type === "bot_status");
  });
  after(async () => {
    events?.close();
    await Promise.all([bound?.close(), unbound?.close(), empty?.close()]);
  });

  async function updateMcp(client, args) {
    const result = await client.call("bot_status_update", args);
    assert.equal(result.isError, false, JSON.stringify(result.content));
    const value = result.structuredContent;
    assert.deepEqual(
      result.content.map(({ type, text }) => [type, JSON.parse(text)]),
      [["text", value]],
    );
    await events.expect("bot_status", value);
    return value;
  }

  async function postStatus(body) {
    const value = await api("POST", statusPath, 200, body);
    await events.expect("bot_status", value);
    assert.deepEqual(await api("GET", statusPath), value);
    return value;
  }

  test("MCP binds UTF-8 header identity, rejects spoofing, and leaves instances alone without a header", async () => {
    assert.deepEqual(normalizeStatus(await api("GET", statusPath)), {
      state: "idle",
      message: "",
      external_key: null,
      source_type: null,
      repo: null,
      instance_id: null,
      cycle_start: null,
      updated_at: "<timestamp>",
    });
    const args = {
      state: "working",
      message: "Starting",
      external_key: "status-working",
      repo: "org/repo",
    };
    const initial = await updateMcp(bound, args);
    assert.deepEqual(normalizeStatus(initial), {
      ...args,
      instance_id: id,
      cycle_start: "<timestamp>",
      updated_at: "<timestamp>",
    });
    assert.deepEqual(await api("GET", statusPath), { ...initial, source_type: "jira" });
    const working = await getInstance(id);
    assert.deepEqual(normalizeStatus(working), {
      ...normalizeStatus(initial),
      source_type: "jira",
      ...idleDefaults,
      ...(navigation && { handle: navigation.handle, jira_label: navigation.jira_label }),
    });
    const spoof = await bound.call("bot_status_update", { ...args, instance_id: lookalike });
    assert.equal(spoof.isError, true);
    assert.match(spoof.content[0].text, /<extra-key>/);
    assert.ok(!JSON.stringify(spoof).includes(lookalike));
    const payload = "private-status-message";
    const invalid = await bound.call("bot_status_update", { ...args, message: { payload } });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /\bmessage\b/);
    assert.ok(!JSON.stringify(invalid).includes(payload));
    assert.deepEqual(await getInstance(lookalike, 404), { error: "not found" });
    assert.deepEqual(await api("GET", statusPath), { ...initial, source_type: "jira" });
    for (const client of [unbound, empty]) {
      const idle = await updateMcp(client, { state: "idle", message: "Unbound" });
      assert.deepEqual(normalizeStatus(idle), {
        ...normalizeStatus(initial),
        state: "idle",
        message: "Unbound",
        external_key: null,
        repo: null,
      });
      assert.deepEqual(await getInstance(id), working);
    }
    const clear = await updateMcp(bound, { state: "custom", message: "Cleared" });
    const cleared = await getInstance(id);
    assert.deepEqual(normalizeStatus(cleared), {
      ...normalizeStatus(working),
      state: "custom",
      message: "Cleared",
      external_key: null,
      source_type: null,
      repo: null,
    });
    assert.equal(cleared.cycle_start, working.cycle_start);
    assert.equal(clear.state, "custom");
  });

  test("REST associates the singleton with the writer and keeps instance work context on idle", async () => {
    const fields = {
      instance_id: lookalike,
      external_key: "issue-7",
      source_type: "github",
      repo: "org/other",
    };
    const working = await postStatus({ ...fields, state: "working" });
    assert.deepEqual(normalizeStatus(working), {
      ...fields,
      state: "working",
      message: "",
      cycle_start: "<timestamp>",
      updated_at: "<timestamp>",
    });
    const active = await getInstance(lookalike);
    assert.match(active.cycle_start, stamp);
    const idle = await postStatus({ state: "idle", message: "Done", instance_id: lookalike });
    assert.deepEqual(idle, {
      ...working,
      state: "idle",
      message: "Done",
      external_key: null,
      source_type: null,
      repo: null,
      updated_at: idle.updated_at,
    });
    const instance = await getInstance(lookalike);
    assert.deepEqual(instance, {
      ...active,
      state: "idle",
      message: "Done",
      updated_at: instance.updated_at,
    });
    const restarted = await postStatus({ ...fields, source_type: "", state: "working" });
    assert.equal(restarted.source_type, "jira");
    assert.ok(restarted.cycle_start > working.cycle_start);
    assert.ok((await getInstance(lookalike)).cycle_start > active.cycle_start);
    assert.deepEqual(await api("POST", statusPath, 400, { state: "custom" }), {
      error: "state must be working, idle, or error",
    });
    assert.equal(await api("POST", statusPath, 500, "{"), "Internal Server Error");
    assert.equal(
      await api("POST", statusPath, 500, { state: "error", message: "Unscoped" }),
      "Internal Server Error",
    );
    const singleton = await api("GET", statusPath);
    assert.deepEqual(normalizeStatus(singleton), {
      state: "error",
      message: "Unscoped",
      instance_id: lookalike,
      external_key: null,
      source_type: null,
      repo: null,
      cycle_start: "<timestamp>",
      updated_at: "<timestamp>",
    });
    assert.equal((await getInstance(lookalike)).state, "working");
    await postStatus({ state: "idle", instance_id: lookalike });
  });

  test("idle PATCH upserts, clears omitted fields, and leaves status and sleep timestamps alone", async () => {
    const path = "idle-only";
    const reminder = "2026-01-15T13:00:00.123456+01:00";
    const utc = "2026-01-15T12:00:00.123456+00:00";
    const created = await patchIdle(path, {
      idle_consecutive_cycles: 2,
      last_idle_reminder_sent_at: reminder,
    });
    assert.deepEqual(normalizeStatus(created), {
      instance_id: path,
      state: "idle",
      message: "",
      external_key: null,
      source_type: null,
      repo: null,
      cycle_start: null,
      updated_at: "<timestamp>",
      ...idleDefaults,
      idle_consecutive_cycles: 2,
      last_idle_reminder_sent_at: utc,
    });
    assert.deepEqual(await getInstance(path), created);
    const working = await getInstance(lookalike);
    const patched = await patchIdle(lookalike, {
      idle_consecutive_cycles: 3,
      last_idle_reminder_sent_at: reminder,
    });
    assert.deepEqual(patched, {
      ...working,
      idle_consecutive_cycles: 3,
      last_idle_reminder_sent_at: utc,
    });
    for (const invalid of [42, "2026-02-30", "not a timestamp"]) {
      assert.deepEqual(await patchIdle(lookalike, { last_idle_reminder_sent_at: invalid }, 400), {
        error: "invalid last_idle_reminder_sent_at",
      });
    }
    assert.equal(
      await patchIdle(lookalike, { idle_consecutive_cycles: "2.5" }, 500),
      "Internal Server Error",
    );
    assert.deepEqual(await getInstance(lookalike), patched);
    await postStatus({ state: "working", instance_id: lookalike });
    const active = await getInstance(lookalike);
    assert.equal(active.idle_consecutive_cycles, 3);
    assert.equal(active.last_idle_reminder_sent_at, utc);
    assert.deepEqual(await patchIdle(lookalike, {}), {
      ...active,
      idle_consecutive_cycles: 0,
      last_idle_reminder_sent_at: null,
    });
  });

  test("catalog counts active tasks and includes navigation only for exact registered IDs", async () => {
    const list = await api("GET", instancesPath);
    assert.deepEqual(
      list.map((row) => row.instance_id),
      [lookalike, "idle-only", id],
    );
    const detail = await getInstance(id);
    assert.equal(detail.active_tasks, 0);
    assert.deepEqual(list[2], { ...detail, active_tasks: 3 });
    assert.equal(detail.handle, navigation?.handle);
    assert.equal(detail.jira_label, navigation?.jira_label);
    assert.equal(Object.hasOwn(list[0], "handle"), false);
    assert.equal(Object.hasOwn(list[0], "jira_label"), false);
    assert.deepEqual(await getInstance("navigation-only", 404), { error: "not found" });
  });
});
