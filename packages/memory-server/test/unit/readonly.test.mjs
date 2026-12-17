import assert from "node:assert/strict";
import { test } from "node:test";
import { createReadonlyServer } from "../../dist/readonly.js";

test("readonly listener exposes only health and gates the task-outcome prefix", async (t) => {
  const app = createReadonlyServer("test-key");
  t.after(() => app.close());
  const authorized = { "x-api-key": "test-key" };
  for (const [method, url, headers, status, body] of [
    ["GET", "/health", {}, 200, { status: "ok" }],
    ["POST", "/health", {}, 404, { error: "not found" }],
    ["GET", "/api/task-outcomes/summary", {}, 401, { error: "unauthorized" }],
    [
      "GET",
      "/api/task-outcomes/summary",
      { "x-api-key": "bad--key" },
      401,
      { error: "unauthorized" },
    ],
    ["GET", "/api/task-outcomes/summary", { "x-api-key": "short" }, 401, { error: "unauthorized" }],
    ["POST", "/api/task-outcomes/summary", {}, 401, { error: "unauthorized" }],
    ["GET", "/api/task-outcomes/summary", authorized, 404, { error: "not found" }],
    ["GET", "/api/task-outcomes", {}, 404, { error: "not found" }],
    ["GET", "/api/task-outcomes-near/summary", {}, 404, { error: "not found" }],
    ["POST", "/mcp", authorized, 404, { error: "not found" }],
    ["GET", "/api/tasks", authorized, 404, { error: "not found" }],
  ]) {
    const response = await app.inject({ method, url, headers });
    assert.equal(response.statusCode, status, `${method} ${url}`);
    assert.deepEqual(response.json(), body);
  }
});

test("readonly task outcomes fail closed when the key is unset or empty", async () => {
  for (const key of [undefined, ""]) {
    const app = createReadonlyServer(key);
    try {
      const response = await app.inject({
        url: "/api/task-outcomes/summary",
        headers: { "x-api-key": "test-key" },
      });
      assert.equal(response.statusCode, 401);
      assert.deepEqual(response.json(), { error: "unauthorized" });
    } finally {
      await app.close();
    }
  }
});
