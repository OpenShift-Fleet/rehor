import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { connect, subscribe } from "./client.mjs";

const instance = "progress-bot";
const utc = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{6})?Z$/;

function normalizeRun(run) {
  assert.ok(Number.isInteger(run.id) && run.id > 0);
  assert.match(run.created_at, utc);
  assert.match(run.started_at, utc);
  return { ...run, id: "<id>", created_at: "<timestamp>", started_at: "<timestamp>" };
}

describe("cycle progress", { skip: process.env.CONTRACT_WRITES !== "1" }, () => {
  let mcp, events, task;
  before(async () => {
    mcp = await connect();
    events = await subscribe((type) => type === "cycle_run_added");
    const result = await mcp.call("task_get", {
      external_key: "progress-task",
      source_type: "github",
    });
    task = result.structuredContent.result;
  });
  after(async () => {
    events?.close();
    await mcp?.close();
  });

  async function store(args) {
    const result = await mcp.call("progress_store", { instance_id: instance, ...args });
    assert.equal(result.isError, false, JSON.stringify(result.content));
    const run = result.structuredContent;
    assert.deepEqual(
      result.content.map(({ type, text }) => [type, JSON.parse(text)]),
      [["text", run]],
    );
    await events.expect("cycle_run_added", {
      id: run.id,
      task_id: run.task_id,
      cycle_type: args.cycle_type ?? "task_work",
      instance_id: args.instance_id ?? instance,
    });
    return run;
  }

  async function load(args = {}) {
    const result = await mcp.call("progress_load", { task_id: task.id, ...args });
    assert.equal(result.isError, false, JSON.stringify(result.content));
    const { result: runs } = result.structuredContent;
    assert.deepEqual(result._meta, { fastmcp: { wrap_result: true } });
    assert.deepEqual(
      result.content.map(({ type, text }) => [type, JSON.parse(text)]),
      runs.length ? [["text", runs]] : [],
    );
    return runs;
  }

  test("check-ins preserve the start, link a resolved task, and merge into the same open row", async () => {
    const started_at = "2026-01-15T12:00:00.123456Z";
    const finished_at = "2026-01-15T12:02:00Z";
    const first = await store({
      task_id: 0,
      cycle_type: "triage_only",
      started_at: "2026-01-15T13:00:00.123456+01:00",
      progress: { last_step: "start", notes: "keep", nested: { old: true } },
      tool_calls: 3,
    });
    assert.equal(first.started_at, started_at);
    assert.deepEqual(normalizeRun(first), {
      id: "<id>",
      task_id: null,
      cycle_type: "triage_only",
      instance_id: instance,
      started_at: "<timestamp>",
      finished_at: null,
      tool_calls: 3,
      tokens_used: null,
      progress: { last_step: "start", notes: "keep", nested: { old: true } },
      created_at: "<timestamp>",
    });
    const unresolved = await store({ external_key: "progress-task" });
    assert.deepEqual(unresolved, first);
    const linked = await store({
      task_id: -1,
      external_key: "progress-task",
      source_type: "github",
      started_at: finished_at,
      finished_at,
      tool_calls: 0,
      tokens_used: 100,
      progress: { last_step: "linked", nested: { new: true } },
    });
    assert.deepEqual(linked, {
      ...first,
      task_id: task.id,
      finished_at,
      tool_calls: 0,
      tokens_used: 100,
      progress: { last_step: "linked", notes: "keep", nested: { new: true } },
    });
    const errored = await store({ cycle_type: "error" });
    assert.deepEqual(errored, { ...linked, cycle_type: "error" });
    assert.deepEqual(await store({}), errored);
    const history = await load({ instance_id: instance, limit: 3 });
    assert.deepEqual(
      history.map((run) => run.progress.last_step),
      ["linked", "closed", "expired"],
    );
    assert.deepEqual(history[0], errored);
  });

  test("loads newest first, filters by instance, and caps history at 50", async () => {
    const progress = { ["__proto__"]: { note: "ordinary JSON key" }, constructor: 42 };
    const other = await store({
      task_id: String(task.id),
      instance_id: "another-progress-bot",
      progress,
    });
    assert.equal(other.task_id, task.id);
    assert.equal(other.started_at, other.created_at);
    assert.deepEqual(other.progress, progress);
    const unscoped = await store({ task_id: task.id, instance_id: "" });
    const next = await store({ task_id: task.id, instance_id: "" });
    assert.notEqual(next.id, unscoped.id);
    assert.deepEqual(await load({ limit: 3, instance_id: "" }), [next, unscoped, other]);
    assert.deepEqual(await load({ instance_id: other.instance_id, limit: "+1" }), [other]);
    assert.deepEqual(await load({ instance_id: "missing-progress-bot" }), []);
    assert.deepEqual(await load({ limit: 0 }), []);
    assert.equal((await load()).length, 5);
    assert.equal((await load({ limit: 999 })).length, 50);
  });

  test("reports progress argument, timestamp, and database errors without changing stored history", async () => {
    const latest = await load({ limit: 1 });
    for (const [name, args] of [
      ["progress_store", { instance_id: instance, started_at: "not a timestamp" }],
      ["progress_load", { task_id: task.id, limit: -1 }],
      ["progress_store", { instance_id: instance, tool_calls: 2147483648 }],
    ]) {
      assert.equal((await mcp.call(name, args)).isError, true);
    }
    const foreignKey = await mcp.call("progress_store", { instance_id: instance, task_id: 999999 });
    assert.equal(foreignKey.isError, true);
    assert.deepEqual(foreignKey.content, [
      {
        type: "text",
        text: `Error calling tool 'progress_store': insert or update on table "cycle_runs" violates foreign key constraint "cycle_runs_task_id_fkey"\nDETAIL:  Key (task_id)=(999999) is not present in table "tasks".`,
      },
    ]);
    const payload = "private-progress-argument";
    for (const [name, args, fields] of [
      ["progress_load", { task_id: payload, limit: 1.5 }, [/\btask_id\b/, /\blimit\b/]],
      ["progress_store", { instance_id: instance, progress: [payload] }, [/\bprogress\b/]],
    ]) {
      const invalid = await mcp.call(name, args);
      assert.equal(invalid.isError, true);
      for (const field of fields) assert.match(invalid.content[0].text, field);
      assert.ok(!JSON.stringify(invalid).includes(payload));
    }
    assert.deepEqual(await load({ limit: 1 }), latest);
  });
});
