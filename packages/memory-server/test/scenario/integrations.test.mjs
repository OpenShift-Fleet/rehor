import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { connect, subscribe } from "./client.mjs";

const notification = "slack_notify";
const digest = "slack_send_digest";
const stamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{6})?\+00:00$/;

describe("integration tools", { skip: process.env.CONTRACT_WRITES !== "1" }, () => {
  let client, events, db, fixture;
  const requests = [];
  const webhook = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({
      method: req.method,
      host: req.headers.host,
      url: req.url,
      authorization: req.headers.authorization ?? null,
      contentType: req.headers["content-type"],
      body: Buffer.concat(chunks).toString("utf8"),
    });
    if (req.url === "/notify-timeout") return;
    const fail = req.url === "/notify-error" || req.url === "/digest-error";
    res.writeHead(fail ? 503 : 200).end(fail ? "synthetic-private-error-body" : "ok");
  });
  const post = (url, payload) => ({
    method: "POST",
    host: new URL(fixture).host,
    url,
    authorization: null,
    contentType: "application/json",
    body: JSON.stringify(payload),
  });

  before(async () => {
    webhook.listen(0, "127.0.0.1");
    await once(webhook, "listening");
    fixture = `http://127.0.0.1:${webhook.address().port}`;
    client = await connect();
    events = await subscribe((type) => type.startsWith("slack_") || type.startsWith("org_member"));
    db = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      host: process.env.PGSQL_HOSTNAME,
      port: Number(process.env.PGSQL_PORT || 5432),
      user: process.env.PGSQL_USER,
      password: process.env.PGSQL_PASSWORD,
      database: process.env.PGSQL_DATABASE,
    });
  });
  after(async () => {
    events?.close();
    if (webhook.listening) {
      const closed = once(webhook, "close");
      webhook.close();
      webhook.closeAllConnections();
      await closed;
    }
    await Promise.all([client?.close(), db?.end()]);
  });

  async function call(name, args, timeout) {
    const result = await client.call(name, args, timeout);
    assert.equal(result.isError, false, JSON.stringify(result.content));
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0].type, "text");
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    return result.structuredContent;
  }

  async function notifications(...keys) {
    const { rows } = await db.query(
      `SELECT external_key, source_type, event_type, message, sent_at
       FROM slack_notifications WHERE external_key = ANY($1) ORDER BY id`,
      [keys],
    );
    return rows;
  }

  test("Slack missing webhook and daily-digest mode leave no notifications, queue writes or requests", async () => {
    const before = requests.length;
    const external_key = "integration-suppressed";
    for (const args of [{}, { webhook_url: null }]) {
      assert.deepEqual(await call(notification, { external_key, ...args }), {
        sent: false,
        reason: "SLACK_WEBHOOK_URL not configured",
      });
      assert.deepEqual(await call(digest, args), {
        sent: false,
        count: 0,
        reason: "SLACK_WEBHOOK_URL not configured",
      });
    }
    assert.deepEqual(
      await call(notification, {
        external_key,
        event_type: "pr_created",
        webhook_url: `${fixture}/unexpected`,
        notify_mode: "daily_digest",
        instance_id: "integration-digest",
      }),
      { sent: false, suppressed: true, reason: "Suppressed — daily digest mode active" },
    );
    assert.deepEqual(await notifications(external_key), []);
    const { rows } = await db.query("SELECT jira_key, sent FROM slack_digest_queue ORDER BY id");
    assert.deepEqual(rows, [{ jira_key: "integration-queued", sent: false }]);
    assert.equal(requests.length, before);
    events.assertEmpty();
  });

  test("Slack sends /services/ text, writes and emits once, and deduplicates across event types", async () => {
    const before = requests.length;
    const args = {
      external_key: "integration-notify",
      event_type: "pr_created",
      message: "PR ready — #42",
    };
    const webhook_url = `${fixture}/services/notify`;
    assert.deepEqual(await call(notification, { ...args, webhook_url, source_type: "github" }), {
      sent: true,
      reason: "ok",
    });
    await events.expect("slack_notification", args);
    const retry = await call(notification, {
      ...args,
      webhook_url,
      event_type: "review_reminder",
      instance_id: "other",
    });
    assert.equal(retry.sent, false);
    const prefix = "Cooldown active — last pr_created for integration-notify sent ";
    assert.ok(retry.reason.startsWith(prefix));
    const time = retry.reason.slice(prefix.length);
    assert.match(time, stamp);
    const [old, row, ...extra] = await notifications(args.external_key);
    assert.deepEqual(extra, []);
    assert.equal(old.event_type, "old");
    assert.deepEqual(row, { ...args, source_type: "github", sent_at: new Date(time) });
    assert.deepEqual(requests.slice(before), [post("/services/notify", { text: args.message })]);
    events.assertEmpty();
  });

  test("Slack HTTP failures and timeout do not persist or emit; a failed notification can be retried", async () => {
    const before = requests.length;
    const args = { external_key: "integration-retry", message: "Retry me" };
    const rejected = await call(notification, { ...args, webhook_url: `${fixture}/notify-error` });
    assert.equal(rejected.sent, false);
    assert.equal(rejected.reason, "Webhook error: HTTP 503");
    assert.deepEqual(
      await call(notification, { ...args, webhook_url: `${fixture}/notify-timeout` }, 13_000),
      { sent: false, reason: "Webhook error: " },
    );
    assert.deepEqual(await notifications(args.external_key), []);
    assert.deepEqual(
      await call(notification, { ...args, webhook_url: `${fixture}/notify-retry` }),
      { sent: true, reason: "ok" },
    );
    await events.expect("slack_notification", { ...args, event_type: "" });
    const [row] = await notifications(args.external_key);
    assert.deepEqual(row, { ...args, source_type: "jira", event_type: "", sent_at: row.sent_at });
    assert.deepEqual(requests.slice(before), [
      post("/notify-error", { msg: args.message }),
      post("/notify-timeout", { msg: args.message }),
      post("/notify-retry", { msg: args.message }),
    ]);
    events.assertEmpty();
  });

  test("Slack digest snapshots ordered PRs, ignores the legacy queue, and deduplicates only by supplied key", async () => {
    const before = requests.length;
    const instance_id = "integration-digest";
    const webhook_url = `${fixture}/services/digest`;
    const digest_key = "integration-digest-current";
    assert.deepEqual(await call(digest, { webhook_url, instance_id: "integration-no-prs" }), {
      sent: false,
      count: 0,
      reason: "No open PRs to report",
    });
    const oldKey = "integration-digest-old";
    assert.deepEqual(await call(digest, { webhook_url, instance_id, digest_key: oldKey }), {
      sent: false,
      count: 0,
      reason: `Digest already sent: ${oldKey}`,
    });
    assert.deepEqual(await call(digest, { webhook_url, instance_id, digest_key }), {
      sent: true,
      count: 2,
      reason: "ok",
    });
    await events.expect("slack_digest_sent", { instance_id, count: 2 });
    assert.deepEqual(await call(digest, { webhook_url, instance_id, digest_key }), {
      sent: false,
      count: 0,
      reason: `Digest already sent: ${digest_key}`,
    });
    const [row, ...extra] = await notifications(digest_key);
    assert.deepEqual(extra, []);
    const message = [
      `Daily Bot Digest — Instance: ${instance_id} | ${row.sent_at.toISOString().slice(0, 10)}`,
      "",
      "Open PRs (2):",
      "• PR #42 — https://example.test/pr/42 — Open PR - integration-open · open for 3d",
      "• org/repo#99 — https://example.test/pr/99 - integration-changes · changes requested · 1d",
      "",
    ].join("\n");
    assert.deepEqual(row, {
      external_key: digest_key,
      source_type: "digest",
      event_type: "daily_digest",
      message,
      sent_at: row.sent_at,
    });
    const failed = await call(digest, {
      webhook_url: `${fixture}/digest-error`,
      instance_id,
      digest_key: "integration-digest-error",
    });
    assert.equal(failed.sent, false);
    assert.equal(failed.count, 2);
    assert.equal(failed.reason, "Webhook error: HTTP 503");
    assert.deepEqual(await notifications("integration-digest-error"), []);
    assert.deepEqual(await call(digest, { webhook_url, instance_id }), {
      sent: true,
      count: 2,
      reason: "ok",
    });
    await events.expect("slack_digest_sent", { instance_id, count: 2 });
    assert.deepEqual(await notifications(digest_key), [row]);
    const { rows } = await db.query("SELECT jira_key, sent FROM slack_digest_queue ORDER BY id");
    assert.deepEqual(rows, [{ jira_key: "integration-queued", sent: false }]);
    assert.deepEqual(requests.slice(before), [
      post("/services/digest", { msg: message }),
      post("/digest-error", { msg: message }),
      post("/services/digest", { msg: message }),
    ]);
    events.assertEmpty();
  });

  test("Org member stores fold case, negative results stay fresh, stale rows miss, and trusted bots bypass the cache", async () => {
    const org = "Integration-Org";
    const username = "MiXeD-User";
    const check = (username) => call("check_org_member", { username, org });
    assert.deepEqual(await check(username), { cached: false, username, org });
    assert.deepEqual(await check("Stale-User"), { cached: false, username: "Stale-User", org });
    assert.deepEqual(await check("Integration-Bot[bot]"), {
      cached: true,
      username: "Integration-Bot[bot]",
      org,
      is_member: true,
      is_bot: true,
    });
    let previous;
    for (const is_member of ["yes", "off"]) {
      const stored = await call("store_org_member", { username, org, is_member });
      assert.match(stored.checked_at, stamp);
      if (previous) assert.ok(stored.checked_at > previous);
      previous = stored.checked_at;
      assert.deepEqual(stored, {
        username: "mixed-user",
        org: "integration-org",
        is_member: is_member === "yes",
        checked_at: stored.checked_at,
      });
      assert.deepEqual(await check(username), { ...stored, cached: true, username, org });
    }
    const { rows } = await db.query(
      "SELECT username, org, is_member, checked_at FROM org_members WHERE username = $1",
      ["mixed-user"],
    );
    assert.deepEqual(rows, [
      {
        username: "mixed-user",
        org: "integration-org",
        is_member: false,
        checked_at: new Date(previous),
      },
    ]);
    events.assertEmpty();
  });
});
