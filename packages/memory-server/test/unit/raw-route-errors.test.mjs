import assert from "node:assert/strict";
import { test } from "node:test";
import fastify from "fastify";
import { mountCostRoutes } from "../../dist/cost-routes.js";
import { setupLogging } from "../../dist/log.js";
import { mountSessionRoutes } from "../../dist/session-routes.js";

for (const [mount, url, message] of [
  [mountSessionRoutes, "/api/locks", "Session request failed"],
  [mountCostRoutes, "/api/costs", "Cost or analytics request failed"],
]) {
  test(`${url} logs a redacted cause for server errors`, async (t) => {
    const records = [];
    const write = process.stdout.write.bind(process.stdout);
    t.mock.method(process.stdout, "write", (line, ...args) => {
      if (typeof line !== "string") return write(line, ...args);
      records.push(JSON.parse(line));
      return true;
    });
    setupLogging(false);
    const pool = {
      async query() {
        throw new Error("database unavailable: Bearer synthetic-fixture");
      },
    };
    const app = fastify();
    t.after(() => app.close());
    mount(app, pool);
    const response = await app.inject({ method: "GET", url });
    assert.equal(response.statusCode, 500);
    assert.equal(response.body, "Internal Server Error");
    assert.equal(records.length, 1);
    assert.equal(records[0].message, message);
    assert.match(records[0].exc_info, /^Error: database unavailable: Bearer \[REDACTED\]/);
  });
}
