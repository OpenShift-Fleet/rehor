import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { createEventBus } from "../../dist/events.js";
import { registerTaskTools } from "../../dist/task-tools.js";

/**
 * REHOR-289 pause semantics for task_update (TypeScript parity of the
 * retired Python memory-server's test_task_update_pause.py): a paused_reason write is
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

function makePool(currentRow) {
  const calls = [];
  const client = Object.assign(new EventEmitter(), {
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
      if (sql.includes("FOR UPDATE")) {
        return {
          rows: currentRow
            ? [{ ...currentRow, metadata_json: JSON.stringify(currentRow.metadata) }]
            : [],
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
    release() {},
  });
  return {
    calls,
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

test("a missing task fails on the locked select before any pause decision", async () => {
  const { calls, pool } = makePool(undefined);
  const tools = await makeTools(pool);
  await assert.rejects(
    tools.call("task_update", { external_key: KEY, paused_reason: "blocked" }),
    /not found/,
  );
  assert.equal(calls.filter(({ sql }) => sql.startsWith("UPDATE tasks SET")).length, 0);
});
