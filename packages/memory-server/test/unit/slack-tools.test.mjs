import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { registerSlackTools } from "../../dist/slack-tools.js";

const task = {
  external_key: "unit-digest",
  status: "pr_open",
  artifacts: [],
  metadata: {},
  created_at: "2026-01-01T00:00:00+00:00",
};

test("Slack never advertises a configured webhook but uses it for omitted and null arguments", async (t) => {
  const webhook = "https://example.test/services/synthetic-private-webhook";
  const tools = [];
  const post = t.mock.method(globalThis, "fetch", async () => new Response("ok"));
  registerSlackTools(
    { register: (tool) => tools.push(tool) },
    { query: async (sql) => ({ rows: sql.includes("FROM tasks") ? [task] : [] }) },
    { publish() {} },
    webhook,
  );
  for (const { schema, handler, name } of tools) {
    const input = z.toJSONSchema(schema, { io: "input" });
    assert.equal(input.properties.webhook_url.default, null);
    assert.equal(JSON.stringify(input).includes(webhook), false);
    const args = name === "slack_notify" ? { external_key: "unit-notify", message: "Message" } : {};
    for (const value of [undefined, null]) {
      const result = await handler(schema.parse({ ...args, webhook_url: value }));
      assert.equal(result.structuredContent.sent, true);
      assert.equal(post.mock.calls.at(-1).arguments[0], webhook);
    }
    const empty = await handler(schema.parse({ ...args, webhook_url: "" }));
    assert.equal(empty.structuredContent.reason, "SLACK_WEBHOOK_URL not configured");
  }
  assert.equal(post.mock.callCount(), 4);
});

test("Slack notification HTTP failures return only the status, not the webhook or response body", async (t) => {
  const tools = new Map();
  const query = t.mock.fn(async () => ({ rows: [] }));
  const publish = t.mock.fn();
  t.mock.method(globalThis, "fetch", async () => new Response("private response", { status: 503 }));
  registerSlackTools({ register: (tool) => tools.set(tool.name, tool) }, { query }, { publish });
  const { handler, schema } = tools.get("slack_notify");
  const args = schema.parse({
    external_key: "unit-notify",
    webhook_url: "https://example.test/private-webhook",
  });
  assert.deepEqual((await handler(args)).structuredContent, {
    sent: false,
    reason: "Webhook error: HTTP 503",
  });
  assert.equal(query.mock.callCount(), 1);
  assert.equal(publish.mock.callCount(), 0);
});
