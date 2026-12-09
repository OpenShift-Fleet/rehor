import assert from "node:assert/strict";
import { test } from "node:test";
import { readonlyUrl } from "../contract/urls.mjs";
import { api, connect, rest } from "../scenario/client.mjs";

const fixture = { instance_id: "scenario-fixtures" };
const hasSeededTask = (tasks) => tasks.some((task) => task.external_key === "staged-report");

test("MCP initializes, lists tools, and reads seeded tasks", async () => {
  const mcp = await connect();
  try {
    const { tools } = await mcp.listTools();
    assert.ok(tools.some(({ name }) => name === "task_list"));
    const result = await mcp.call("task_list", fixture);
    assert.equal(result.isError, false);
    assert.ok(hasSeededTask(result.structuredContent.result));
  } finally {
    await mcp.close();
  }
});

test("GET /api/tasks reads seeded tasks", async () => {
  const { items } = await rest("GET", `?${new URLSearchParams(fixture)}`);
  assert.ok(hasSeededTask(items));
});

test("GET /api/bot-status reads the initialized status row", async () => {
  const status = await api("GET", "/api/bot-status");
  assert.equal(status.state, "idle");
});

test("readonly port serves task outcomes with the API key", async () => {
  const key = process.env.READONLY_API_KEY;
  assert.ok(key, "READONLY_API_KEY is required");
  // Scope to a seeded repo rather than the intentionally malformed outcome fixture.
  const url = new URL("/api/task-outcomes/summary?repo=org/jira", readonlyUrl);
  const denied = await fetch(url, { signal: AbortSignal.timeout(3000) });
  assert.equal(denied.status, 401);
  assert.deepEqual(await denied.json(), { error: "unauthorized" });

  const response = await fetch(url, {
    headers: { "X-API-Key": key },
    signal: AbortSignal.timeout(3000),
  });
  assert.equal(response.status, 200);
  const { summary } = await response.json();
  assert.ok(summary.taskCount > 0);
});
