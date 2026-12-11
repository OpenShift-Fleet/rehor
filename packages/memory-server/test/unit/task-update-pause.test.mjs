import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { createEventBus } from "../../dist/events.js";
import { registerTaskTools } from "../../dist/task-tools.js";

/**
 * REHOR-289 pause semantics for task_update (TypeScript parity of
 * memory-server/tests/test_task_update_pause.py): a paused_reason write is
 * a real pause (status='paused' plus status_before_pause, like the
 * dashboard pause endpoint) and a paused task is only woken by the
 * unpause endpoint — never by a runner status write. Incident shape: the
 * nxtcm ui-config instance paused FCN-861 through task_update, the
 * status stayed 'in_progress', and cycles 92428/92431/92440 kept working
 * the "paused" task.
 */

const KEY = "FCN-861";

function taskRow(overrides = {}) {
  return {
    id: 1893,
    external_key: KEY,
    source_type: "jira",
    source_url: `https://redhat.atlassian.net/browse/${KEY}`,
    artifacts: [],
    status: "in_progress",
    category: "delivery",
    repo: "nxtcm-components",
    branch: `bot/${KEY}`,
    title: "Restore unit test coverage",
    summary: "Coverage restored; CT/E2E blocked.",
    created_at: "2026-12-08T21:05:47.599448Z",
    last_addressed: "2026-12-08T21:28:57.865595Z",
    paused_reason: null,
    instance_id: "Řehoř řečený Stormbreaker",
    metadata: {},
    outcome_report_id: null,
    ...overrides,
  };
}

function makePool(currentRow, updateRow) {
  const calls = [];
  const state = { currentRow, updateRow: updateRow ?? currentRow };
  const client = Object.assign(new EventEmitter(), {
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
      if (sql.includes("FOR UPDATE")) {
        const row = state.currentRow;
        return { rows: row ? [{ ...row, metadata_json: JSON.stringify(row.metadata) }] : [] };
      }
      if (sql.startsWith("UPDATE tasks SET")) return { rows: [state.updateRow] };
      throw new Error(`unexpected query: ${sql}`);
    },
    release() {},
  });
  return {
    calls,
    state,
    pool: {
      async connect() {
        return client;
      },
      query: client.query,
    },
  };
}

async function makeTools(pool) {
  const definitions = {};
  const registry = {
    register: (definition) => {
      definitions[definition.name] = definition;
    },
  };
  registerTaskTools(registry, pool, createEventBus());
  return {
    async call(name, args) {
      const tool = definitions[name];
      assert.ok(tool, `tool ${name} registered`);
      return await tool.handler(tool.schema.parse(args));
    },
  };
}

function updateCall(calls) {
  const updates = calls.filter(({ sql }) => sql.startsWith("UPDATE tasks SET"));
  assert.ok(updates.length > 0, `no UPDATE issued; calls: ${calls.map((c) => c.sql)}`);
  return updates.at(-1);
}

test("paused_reason pauses the task: status='paused' plus status_before_pause", async () => {
  const { calls, pool } = makePool(
    taskRow(),
    taskRow({ status: "paused", paused_reason: "CT/E2E blocked" }),
  );
  const tools = await makeTools(pool);
  const result = await tools.call("task_update", {
    external_key: KEY,
    paused_reason: "CT/E2E blocked",
  });
  const { sql, values } = updateCall(calls);
  assert.match(sql, /status = \$3::task_status/);
  assert.match(sql, /paused_reason = \$4/);
  assert.match(sql, /status_before_pause/);
  assert.match(sql, /last_addressed = NOW\(\)/);
  assert.equal(values[0], KEY);
  assert.equal(values[2], "paused");
  assert.equal(values[3], "CT/E2E blocked");
  assert.equal(result.structuredContent.status, "paused");
});

test("paused_reason with a conflicting status is rejected before any write", async () => {
  const { calls, pool } = makePool(taskRow());
  const tools = await makeTools(pool);
  await assert.rejects(
    tools.call("task_update", {
      external_key: KEY,
      status: "in_progress",
      paused_reason: "blocked",
    }),
    /Cannot set paused_reason together with status='in_progress'/,
  );
  assert.equal(calls.filter(({ sql }) => sql.startsWith("UPDATE tasks SET")).length, 0);
});

test("task_update cannot resume a paused task — only the unpause endpoint wakes it", async () => {
  const { calls, pool } = makePool(
    taskRow({ status: "paused", paused_reason: "waiting on humans" }),
  );
  const tools = await makeTools(pool);
  await assert.rejects(
    tools.call("task_update", { external_key: KEY, status: "in_progress" }),
    /only the unpause endpoint/,
  );
  assert.equal(calls.filter(({ sql }) => sql.startsWith("UPDATE tasks SET")).length, 0);
});

test("a reason refresh on a paused task keeps the pause and the original status_before_pause", async () => {
  const { calls, pool } = makePool(
    taskRow({
      status: "paused",
      paused_reason: "old",
      metadata: { status_before_pause: "in_progress" },
    }),
  );
  const tools = await makeTools(pool);
  await tools.call("task_update", { external_key: KEY, paused_reason: "still blocked" });
  const { sql, values } = updateCall(calls);
  assert.match(sql, /paused_reason = \$3/);
  assert.doesNotMatch(sql, /status = \$/);
  assert.doesNotMatch(sql, /status_before_pause/);
  assert.equal(values[2], "still blocked");
});

test("status='paused' records status_before_pause like the dashboard pause endpoint", async () => {
  const { calls, pool } = makePool(taskRow({ status: "pr_open" }));
  const tools = await makeTools(pool);
  await tools.call("task_update", { external_key: KEY, status: "paused" });
  const { sql, values } = updateCall(calls);
  assert.match(sql, /status = \$3::task_status/);
  assert.match(sql, /status_before_pause/);
  assert.equal(values[2], "paused");
});

test("a pause with metadata records status_before_pause inside the merged metadata", async () => {
  const { calls, pool } = makePool(
    taskRow({ status: "in_progress", metadata: { last_step: "implemented" } }),
  );
  const tools = await makeTools(pool);
  await tools.call("task_update", {
    external_key: KEY,
    paused_reason: "blocked",
    metadata: { last_step: "verification_blocked" },
  });
  const { sql, values } = updateCall(calls);
  assert.match(sql, /metadata = \$5::jsonb/);
  const merged = JSON.parse(values[4]);
  assert.equal(merged.status_before_pause, "in_progress");
  assert.equal(merged.last_step, "verification_blocked");
});

test("after the dashboard unpause, ordinary status writes flow again", async () => {
  const { calls, pool } = makePool(taskRow(), taskRow({ status: "pr_open" }));
  const tools = await makeTools(pool);
  const result = await tools.call("task_update", {
    external_key: KEY,
    status: "pr_open",
    summary: "PR opened",
  });
  const { sql, values } = updateCall(calls);
  assert.match(sql, /status = \$3::task_status/);
  assert.doesNotMatch(sql, /status_before_pause/);
  assert.equal(values[2], "pr_open");
  assert.equal(result.structuredContent.status, "pr_open");
});

test("a missing task fails on the locked select before any pause decision", async () => {
  const { calls, pool } = makePool(undefined);
  const tools = await makeTools(pool);
  await assert.rejects(
    tools.call("task_update", { external_key: KEY, paused_reason: "blocked" }),
    /not found/,
  );
  assert.equal(calls.filter(({ sql }) => sql.startsWith("UPDATE tasks SET")).length, 0);
});
