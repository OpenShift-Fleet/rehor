import assert from "node:assert/strict";
import test from "node:test";
import { readResolveSettings, readResolveWatermark, selectResolveComments } from "../dist/preflights/fabric-project-state/resolve.js";

const comment = (id, minute, body, author = { accountId: "person", displayName: "Pat", accountType: "atlassian" }) => ({
  id: String(id), body, created: `2026-12-18T10:${String(minute).padStart(2, "0")}:00Z`, author,
});
const source = (key, kind, priority, limit, comments, total = comments.length) => ({
  key, kind, priority, limit, comments, total,
});
const watermark = { time: "2026-12-18T10:00:00Z", last_ids: ["1"] };
const start = "2026-12-18T10:30:00Z";

test("resolver settings use the latest authenticated receipt for each setting", () => {
  const receipt = (request, values, botAuthor = true) => ({
    botAuthor,
    body: `COORDINATOR: Coordinator update - Step settings #1\nCoordinator step settings: ${JSON.stringify(values)}\nCoordinator action: reply-${request}`,
  });
  const settings = readResolveSettings([
    receipt(10, { "resolve-answers": "confirm-all", "resolve-comment-limit": "12 50 6 3 70" }),
    receipt(11, { "resolve-on-comments": "true" }),
    receipt(9, { "resolve-answers": "auto-factual" }),
    receipt(12, { "resolve-on-comments": "false" }, false),
  ]);
  assert.equal(settings.answers, "confirm-all");
  assert.equal(settings.on_comments, true);
  assert.equal(settings.on_unblock, true);
  assert.deepEqual(settings.limits, [12, 50, 6, 3, 70]);
  assert.throws(() => readResolveSettings([receipt(20, { "resolve-comment-limit": "1 51 1 1 1" })]), /Invalid resolver step setting/);
});

test("resolver restores only its own watermark, or starts at the plan publication", () => {
  const comments = [
    { id: "10", body: "PLANNER: plan", created: "2026-12-18T09:00:00Z", botAuthor: true },
    { id: "11", body: "RESOLVER:\n[resolve-watermark: 2026-12-18T10:00:00Z · last-ids: 4,5]", botAuthor: false },
    { id: "12", body: "RESOLVER:\n[resolve-watermark: 2026-12-18T10:10:00Z · last-ids: 6,7]", botAuthor: true },
  ];
  assert.deepEqual(readResolveWatermark(comments, "10"), { time: "2026-12-18T10:10:00Z", last_ids: ["6", "7"] });
  assert.deepEqual(readResolveWatermark(comments.slice(0, 2), "10"), { time: "2026-12-18T09:00:00Z", last_ids: [] });
  assert.deepEqual(readResolveWatermark([], undefined), { time: "1970-01-01T00:00:00Z", last_ids: [] });
  assert.throws(() => readResolveWatermark([], "10"), /Published plan comment is unavailable/);
});

test("resolver skips boundary duplicates, commands, its own comments, and later arrivals", () => {
  const input = [source("RHCLOUD-100", "epic", 1, 50, [
    comment(1, 0, "already processed"),
    comment(2, 0, "same-time new Q-2 RHCLOUD-10"),
    comment(3, 1, "/coord plan"),
    comment(4, 2, "Coordinator output", { accountId: "coordinator", accountType: "app" }),
    comment(5, 3, "Fullsend says ready", { accountId: "triage-bot", displayName: "Triage", accountType: "app" }),
    comment(6, 31, "arrived during the run"),
  ])];
  const result = selectResolveComments(input, watermark, start, "coordinator", { "triage-bot": "triage" });
  assert.deepEqual(result.comments.map((item) => item.comment_id), ["2", "5"]);
  assert.equal(result.comments[1].author_class, "triage");
  assert.deepEqual(result.comments[0].question_ids, ["Q-2"]);
  assert.ok(result.comments[0].jira_keys.includes("RHCLOUD-10"));
  assert.deepEqual(result.next_watermark, { time: start, last_ids: [] });
});

test("resolver respects source priority and reports comments dropped at each limit", () => {
  const result = selectResolveComments([
    source("RHCLOUD-4", "child", 5, 1, [comment(4, 4, "older"), comment(5, 5, "newer")]),
    source("RHCLOUD-3", "external", 4, 5, [comment(3, 3, "blocker")]),
    source("RHCLOUD-1", "control", 0, 30, [comment(1, 1, "control")]),
    source("RHCLOUD-2", "epic", 1, 50, [comment(2, 2, "epic")]),
  ], { time: "2026-12-18T09:00:00Z", last_ids: [] }, start, "coordinator", {}, 2);
  assert.deepEqual(result.comments.map((item) => item.ticket), ["RHCLOUD-1", "RHCLOUD-2"]);
  assert.deepEqual(result.unprocessed_tickets, ["RHCLOUD-3", "RHCLOUD-4"]);
  assert.equal(result.counts.find((item) => item.ticket === "RHCLOUD-4").skipped_in_page, 2);
  assert.equal(result.next_watermark.time, "2026-12-18T10:02:00Z");
  assert.deepEqual(result.next_watermark.last_ids, ["2"]);
});

test("resolver marks older comments as unchecked and truncates long bodies", () => {
  const result = selectResolveComments([
    source("RHCLOUD-100", "epic", 1, 50, [comment(2, 10, "x".repeat(5000))], 100),
  ], watermark, start, "coordinator");
  assert.equal(result.counts[0].older_unchecked, true);
  assert.match(result.comments[0].body, /\[Comment truncated\]$/);
});
