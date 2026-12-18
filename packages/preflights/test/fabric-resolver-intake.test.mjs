import assert from "node:assert/strict";
import test from "node:test";
import { builtinTriageVerdicts, fullsendBatchProgress, readResolveSettings, readResolveWatermark, selectResolveComments } from "../dist/preflights/fabric-project-state/resolve.js";
import { catalogAuthorClasses, triageCatalogSettings } from "../dist/preflights/fabric-project-state/catalog.js";

const comment = (id, minute, body, author = { accountId: "person", displayName: "Pat", accountType: "atlassian" }) => ({
  id: String(id), body, created: `2026-12-18T10:${String(minute).padStart(2, "0")}:00Z`, author,
});
const source = (key, kind, priority, limit, comments, total = comments.length) => ({
  key, kind, priority, limit, comments, total,
});
const watermark = { time: "2026-12-18T10:00:00Z", last_ids: ["1"] };
const start = "2026-12-18T10:30:00Z";

test("shared triage settings supply the completion label, output labels, and timeout", () => {
  const settings = triageCatalogSettings({ agents: { "fullsend-triage": {
    completion_label: "my-triage-done", output_labels: ["my-triage-note"], timeout_hours: 12, jira_account_id: "triage-bot",
  } } });
  assert.equal(settings.completionLabel, "my-triage-done");
  assert.equal(settings.timeoutHours, 12);
  assert.equal(settings.accountId, "triage-bot");
  assert.ok(settings.outputLabels.includes("my-triage-note"));
  assert.throws(() => triageCatalogSettings({ agents: { "fullsend-triage": {
    completion_label: "dev-bot-unclarified",
  } } }), /invalid Fullsend/);
});

test("catalog Jira accounts distinguish triage and review bots", () => {
  const catalog = { agents: {
    triage: { role: "triage", jira_account_id: "triage-bot" },
    review: { role: "reviewer", jira_account_ids: ["review-bot"] },
    other: { role: "implementation", jira_account_id: "other-bot" },
  } };
  assert.deepEqual(catalogAuthorClasses(catalog), {
    "triage-bot": "triage", "review-bot": "review", "other-bot": "other_bot",
  });
  catalog.agents.other.jira_account_id = "review-bot";
  assert.throws(() => catalogAuthorClasses(catalog), /conflicting catalog roles/);
});

test("only authenticated built-in triage receipts supply verdicts", () => {
  const receipt = (id, line, botAuthor = true) => ({ id: String(id), botAuthor,
    body: `COORDINATOR: Coordinator update - Triage #1\n${line}\nCoordinator action: triage-45` });
  const result = builtinTriageVerdicts("RHCLOUD-2", [
    receipt(1, "[triage-verdict] RHCLOUD-7: clarify · Missing scope · Description"),
    receipt(2, "[triage-verdict] RHCLOUD-7: close · obsolete: Remove it · Old ticket", false),
    receipt(3, "[triage-verdict] RHCLOUD-7: ready · Clear scope · Ticket text"),
    receipt(4, "[triage-verdict] RHCLOUD-8: close · unknown: Remove it · Old ticket"),
  ], new Set(["RHCLOUD-7", "RHCLOUD-8"]));
  assert.equal(result.length, 1);
  assert.equal(result[0].verdict, "ready");
  assert.equal(result[0].citation.comment_id, "3");
  assert.equal(result[0].citation.ticket, "RHCLOUD-2");
  assert.ok(result[0].receipt_body.includes(result[0].citation.quote));
});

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

test("Fullsend completes a batch only after the queue command, result, and completion label", () => {
  const bot = { accountId: "coordinator", displayName: "Coordinator", accountType: "app" };
  const fullsend = { accountId: "fullsend", displayName: "Fullsend", accountType: "app" };
  const receipt = { botAuthor: true, body: "COORDINATOR: Coordinator update - Triage batch progress #1\n\nQueued in batch 1 · RHCLOUD-7, RHCLOUD-8\n\nCoordinator action: triage-batch-45-0123456789abcdef-done" };
  const first = source("RHCLOUD-7", "child", 5, 10, [
    comment(1, 1, "Coordinator triage request: RHCLOUD-2#45 /fs-triage", bot),
    comment(2, 2, "/fs-triage", bot),
    comment(3, 3, "Triage completed", fullsend),
  ]);
  const second = source("RHCLOUD-8", "child", 5, 10, [
    comment(4, 1, "Coordinator triage request: [RHCLOUD-2#45](https://jira.example/item) /fs-triage", bot),
    comment(5, 2, "/fs-triage", bot),
  ]);
  const run = (time, labels = { "RHCLOUD-7": ["triaged"], "RHCLOUD-8": [] }, account = "fullsend") =>
    fullsendBatchProgress("RHCLOUD-2", [receipt], [first, second], labels, "coordinator", account, time);
  let batches = run("2026-12-18T10:30:00Z");
  assert.deepEqual(batches[0].tickets.map((ticket) => ticket.status), ["done", "in_progress"]);
  assert.equal(batches[0].complete, false);
  assert.equal(run("2026-12-18T10:02:30Z")[0].tickets[0].status, "in_progress");
  batches = run("2026-12-19T10:30:00Z");
  assert.deepEqual(batches[0].tickets.map((ticket) => ticket.status), ["done", "timed_out"]);
  assert.equal(batches[0].complete, true);
  batches = run("2026-12-18T10:30:00Z", { "RHCLOUD-7": [], "RHCLOUD-8": [] });
  assert.equal(batches[0].tickets[0].status, "in_progress");
  batches = run("2026-12-18T10:30:00Z", { "RHCLOUD-7": ["triaged"] }, "another-bot");
  assert.equal(batches[0].tickets[0].status, "in_progress");
  const repeated = source("RHCLOUD-7", "child", 5, 10, [
    ...first.comments,
    comment(6, 4, "Coordinator triage request: RHCLOUD-2#99 /fs-triage", bot),
    comment(7, 5, "/fs-triage", bot),
  ]);
  batches = fullsendBatchProgress("RHCLOUD-2", [receipt], [repeated], { "RHCLOUD-7": ["triaged"] },
                                 "coordinator", "fullsend", "2026-12-18T10:30:00Z");
  assert.equal(batches[0].tickets[0].status, "done");
  assert.equal(batches[0].tickets[0].queued_at, "2026-12-18T10:02:00Z");
  batches = fullsendBatchProgress("RHCLOUD-2", [receipt], [first, second], { "RHCLOUD-7": ["my-triage-done"] },
                                 "coordinator", "fullsend", "2026-12-18T22:30:00Z", "my-triage-done", 12);
  assert.deepEqual(batches[0].tickets.map((ticket) => ticket.status), ["done", "timed_out"]);
  assert.deepEqual(fullsendBatchProgress("RHCLOUD-2", [{ ...receipt, botAuthor: false }], [first], {},
                                        "coordinator", "fullsend", "2026-12-18T10:30:00Z"), []);
  assert.deepEqual(fullsendBatchProgress("RHCLOUD-2", [{ ...receipt, body: receipt.body + "\nCoordinator action: reply-99" }],
                                        [first], {}, "coordinator", "fullsend", "2026-12-18T10:30:00Z"), []);
});
