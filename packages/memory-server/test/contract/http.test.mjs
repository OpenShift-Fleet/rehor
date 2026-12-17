import assert from "node:assert/strict";
import { test } from "node:test";
import { mainUrl, metricsUrl, readonlyUrl } from "./urls.mjs";

for (const [port, url] of Object.entries({ main: mainUrl, readonly: readonlyUrl })) {
  test(`${port} /health is open`, async () => {
    const response = await fetch(new URL("/health", url));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "ok" });
  });
}

const apiKey = process.env.READONLY_API_KEY;
assert.ok(apiKey, "READONLY_API_KEY is required");

for (const [name, headers, status] of [
  ["no key", {}, 401],
  ["wrong key", { "X-API-Key": `${apiKey}-wrong` }, 401],
  ["right key", { "X-API-Key": apiKey }, 200],
]) {
  test(`readonly task outcomes with ${name}`, async () => {
    const response = await fetch(new URL("/api/task-outcomes/summary", readonlyUrl), { headers });
    assert.equal(response.status, status);
    const body = await response.json();
    if (status === 401) assert.deepEqual(body, { error: "unauthorized" });
    else {
      assert.equal(body.summary.taskCount, 0);
      assert.deepEqual(body.repositories, []);
    }
  });
}

for (const path of ["/mcp", "/api/tasks"]) {
  test(`readonly ${path} is hidden even with the right key`, async () => {
    const response = await fetch(new URL(path, readonlyUrl), { headers: { "X-API-Key": apiKey } });
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: "not found" });
  });
}

test("metrics expose application metric families", async () => {
  const response = await fetch(new URL("/metrics", metricsUrl));
  assert.equal(response.status, 200);
  const lines = (await response.text()).split(/\r?\n/);
  for (const family of [
    "http_requests_total counter",
    "http_request_duration_seconds histogram",
    "devbot_db_cost_usd gauge",
    "devbot_db_input_tokens gauge",
    "devbot_db_output_tokens gauge",
    "devbot_db_cache_read_tokens gauge",
    "devbot_db_cache_write_tokens gauge",
    "devbot_db_cycles gauge",
  ]) {
    assert.ok(lines.includes(`# TYPE ${family}`), `Missing # TYPE ${family}`);
  }
});
