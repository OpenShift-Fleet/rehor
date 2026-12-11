import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { validateGet } from "../contract/openapi.mjs";
import { api, scenarioDatabase } from "./client.mjs";

const items = (body) => body.items;

// These probes run before the write scenarios, which may remove fixture rows.
// Preserve the wire contract; allow only the observed OpenAPI mismatches.
const knownNulls = {
  "/api/tasks": ["items/*/repo", "items/*/branch"],
  "/api/memories": ["items/*/repo", "items/*/metadata"],
  "/api/memories/search": ["*/repo", "*/metadata"],
  "/api/memories/embeddings": ["*/repo"],
  "/api/costs": ["items/*/session_id"],
  "/api/analytics": ["tickets/*/title", "tickets/*/status", "tickets/*/repo"],
  "/api/cycle-runs": ["items/*/tool_calls", "items/*/tokens_used"],
  "/api/cycle-runs/by-task": [
    "items/*/task_id",
    "items/*/external_key",
    "items/*/title",
    "items/*/task_status",
    "items/*/repo",
    "items/*/total_tool_calls",
    "items/*/total_tokens",
  ],
};

describe("populated REST response schemas", {
  skip: process.env.CONTRACT_WRITES !== "1",
}, () => {
  for (const [path, query, populated] of [
    ["/api/tasks", "?instance_id=scenario-fixtures", items],
    ["/api/memories", "?category=projection", items],
    ["/api/memories/search", "?q=First&category=projection", (body) => body],
    ["/api/memories/embeddings", "", (body) => body],
    ["/api/costs", "?from=2025-01-02&to=2025-01-03&instance_id=cost-analytics", items],
    [
      "/api/analytics",
      "?from=2025-01-02&to=2025-01-03&instance_id=cost-analytics",
      (body) => body.tickets,
    ],
    ["/api/cycle-runs", "?instance_id=cycle-groups", items],
    ["/api/cycle-runs/by-task", "?instance_id=cycle-groups", items],
    ["/api/task-outcomes/tasks", "", items],
  ]) {
    test(`GET ${path}`, async (t) => {
      const body = await api("GET", `${path}${query}`);
      assert.ok(populated(body).length > 0, "expected populated fixtures");
      const mismatches = (knownNulls[path] ?? []).map((field) => `null ${field}`);
      if (path === "/api/memories/search") {
        mismatches.push("extra */similarity");
        for (const hit of body) assert.ok(Number.isFinite(hit.similarity));
      }
      if (mismatches.length) t.diagnostic(`Known OpenAPI mismatches: ${mismatches.join(", ")}`);
      validateGet(path, 200, body, mismatches);
    });
  }

  test("GET /api/task-outcomes/tasks/{task_id}", async (t) => {
    const db = scenarioDatabase();
    t.after(() => db.end());
    const {
      rows: [{ id }],
    } = await db.query(
      "SELECT id FROM tasks WHERE external_key = 'staged-report' AND source_type = 'jira'",
    );
    const body = await api("GET", `/api/task-outcomes/tasks/${id}`);
    assert.ok(body.outcomeHistory.length > 0, "expected an outcome report fixture");
    validateGet("/api/task-outcomes/tasks/{task_id}", 200, body);
  });
});
