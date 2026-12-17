import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { fabricReviewQueue } from "../dist/preflights/fabric-review-queue/index.js";
import { createPreflightRunContext } from "../dist/shared/run-context.js";

const head = "a".repeat(40);
const base = "b".repeat(40);
const repo = "org/repo";
const taskKey = `review-only:github:${repo}#1`;
const taskErrorContent = (message) => `${taskKey} (${repo}#1): ${message}`;
const instanceId = "reviewer";
const label = "dev-bot-review";
const bot = "review-bot";
const time = "2026-11-23T12:00:00Z";
const marker = "<!-- dev-review-bot:review-ledger:v1:fixture -->";

/** Encode one review-ledger:v1 payload exactly like the Python publisher. */
const encodeLedger = (payload) =>
  deflateSync(Buffer.from(JSON.stringify(payload), "utf8")).toString("base64url");

/** A status-review body that decodes through the ported Python validator. */
const ledgerBody = ({
  updateCount = 1,
  findings = [],
  summary = "This PR fixes a permission.",
  pr = 1,
  headSha = head,
  baseSha = base,
  risk = null,
} = {}) => {
  const riskMarker = risk
    ? `\n<!-- dev-review-bot:risk-assessment:v1:${Buffer.from(
        JSON.stringify({ version: 1, ...risk }),
        "utf8",
      ).toString("base64url")} -->`
    : "";
  return (
    `## Review ${updateCount + 1}\n\n${summary}\n\n` +
    `<!-- dev-review-bot:fabric-access-review:${headSha}:${baseSha} -->\n` +
    `<!-- dev-review-bot:review-ledger:v1:${encodeLedger({
      version: 1,
      repo,
      pr,
      head_sha: headSha,
      base_sha: baseSha,
      update_count: updateCount,
      findings,
    })} -->${riskMarker}`
  );
};

function run({
  task,
  tasks,
  total,
  labelEvent = true,
  issueComments = [],
  refreshedComments,
  members = [],
  failPatch = false,
  failPost = false,
  memberError = false,
  memberStatuses = [],
  reviewBody = (number) => ledgerBody({ pr: number }),
  review = null,
  reviews = [],
  inlineComments = [],
  headSha = head,
  numbers = [1],
  labelEvents = {},
  commentsByNumber = {},
  pull = {},
  failPullNumbers = [],
  failMemory = false,
  invalidMemoryJson = false,
  taskDocuments,
} = {}) {
  const writes = [];
  const paths = [];
  let issueReads = 0;
  let memberReads = 0;
  const allTasks = tasks ?? (task ? [task] : []);
  const ctx = createPreflightRunContext({
    instanceId,
    repos: { repo: { upstream: `https://github.com/${repo}.git` } },
    memory: {
      baseUrl: "https://memory.invalid",
      fetch: async (url, init) => {
        const { pathname } = new URL(url);
        if (pathname === "/mcp") {
          const request = JSON.parse(init.body);
          if (request.method === "initialize")
            return Response.json(
              {
                jsonrpc: "2.0",
                id: request.id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: {},
                  serverInfo: { name: "memory", version: "1" },
                },
              },
              { headers: { "mcp-session-id": "test-session" } },
            );
          if (request.method === "notifications/initialized")
            return new Response(null, { status: 202 });
          const { name, arguments: args } = request.params;
          const documents =
            taskDocuments ??
            Object.fromEntries(
              allTasks.map((item) => [
                item.external_key,
                {
                  id: 1,
                  name: "review-ledger-v1",
                  revision: 1,
                  external_key: item.external_key,
                  source_type: "github",
                  data: { schema_version: 1 },
                },
              ]),
            );
          const document = documents[args.external_key];
          const result =
            name === "task_document_list"
              ? document
                ? [{ id: document.id, name: document.name, revision: document.revision }]
                : []
              : document;
          // The real FastMCP wire shape for an empty list carries no text
          // content at all — only the wrapped structuredContent — so these
          // fixtures exercise the production path a task without documents
          // actually takes instead of masking client regressions.
          const isEmptyList = name === "task_document_list" && !document;
          return Response.json({
            jsonrpc: "2.0",
            id: request.id,
            result: isEmptyList
              ? {
                  content: [],
                  structuredContent: { result: [] },
                  _meta: { fastmcp: { wrap_result: true } },
                  isError: false,
                }
              : { content: [{ type: "text", text: JSON.stringify(result) }] },
          });
        }
        if (failMemory) return new Response("secret upstream body", { status: 503 });
        if (invalidMemoryJson) return new Response("secret invalid JSON", { status: 200 });
        const offset = Number(new URL(url).searchParams.get("offset"));
        return Response.json({
          items: allTasks.slice(offset, offset + 50),
          total: total ?? allTasks.length,
        });
      },
    },
    proxy: {
      baseUrl: "https://gateway.invalid",
      fetch: async (url, init) => {
        const path = new URL(url).pathname.replace(/^\/github/, "");
        paths.push(path);
        if (init?.method !== "GET") {
          writes.push({ path, method: init.method, body: init.body && JSON.parse(init.body) });
          if (failPatch && init.method === "PATCH") return new Response(null, { status: 403 });
          if (failPost && init.method === "POST" && path.endsWith("/comments"))
            return new Response(null, { status: 403 });
          return Response.json({});
        }
        if (path === "/user") return Response.json({ login: bot });
        if (path === `/repos/${repo}/issues`)
          return Response.json(numbers.map((number) => ({ number, pull_request: {} })));
        const pullMatch = new RegExp(`^/repos/${repo}/pulls/(\\d+)$`).exec(path);
        if (pullMatch) {
          const number = Number(pullMatch[1]);
          if (failPullNumbers.includes(number))
            return new Response("secret upstream body", { status: 403 });
          return Response.json({
            number,
            state: "open",
            draft: false,
            user: { login: "author" },
            head: { sha: headSha, ref: "fix/permission" },
            base: { sha: base },
            updated_at: time,
            merged_at: null,
            labels: [{ name: label }],
            title: `Fix a permission (${number})`,
            html_url: `https://github.com/${repo}/pull/${number}`,
            ...pull,
          });
        }
        if (path.endsWith("/events")) {
          const number = Number(path.split("/")[5]);
          return Response.json(
            (labelEvents[number] ?? labelEvent)
              ? [{ id: 2, event: "labeled", label: { name: label }, created_at: time }]
              : [],
          );
        }
        if (path.endsWith("/reviews/42"))
          return Response.json(
            review ?? {
              id: 42,
              user: { login: bot },
              state: "COMMENTED",
              body:
                typeof reviewBody === "function"
                  ? reviewBody(Number(path.split("/")[5]))
                  : reviewBody,
            },
          );
        if (path.startsWith("/orgs/org/members/"))
          return new Response(null, {
            status:
              memberStatuses[memberReads++] ??
              (memberError ? 503 : members.includes(path.split("/").pop()) ? 204 : 404),
          });
        if (path.endsWith("/labels/dev-bot-review-waiting-for-approval")) return Response.json({});
        const issueMatch = new RegExp(`^/repos/${repo}/issues/(\\d+)/comments$`).exec(path);
        if (issueMatch) {
          const number = Number(issueMatch[1]);
          if (commentsByNumber[number]) return Response.json(commentsByNumber[number]);
          return Response.json(
            issueReads++ > 0 ? (refreshedComments ?? issueComments) : issueComments,
          );
        }
        if (path.endsWith("/reviews")) return Response.json(reviews);
        if (/^\/repos\/org\/repo\/pulls\/\d+\/comments$/.test(path))
          return Response.json(inlineComments);
        if (path.endsWith("/comments")) return Response.json([]);
        throw new Error(`unexpected request: ${path}`);
      },
    },
  });
  return fabricReviewQueue
    .run(ctx, { review_label: label, bot_login: bot })
    .then((result) => ({ ...result, writes, memberReads, paths }));
}

const comment = (id, login, body, created, updated = created) => ({
  id,
  user: { login, type: "User" },
  body,
  created_at: created,
  updated_at: updated,
});

/**
 * Assert the exact reference the Fabric restore-review-ledger SKILL needs
 * from a `ledger_restore: "runner"` start: its CLI is invoked with
 * `--repo`, `--pr`, `--head-sha`, `--base-sha`, `--task-key`, and
 * `--review-id <work.status_review_id>` (appending `--pending` for
 * `ledger_restore_pending`), and it rejects a review id that does not match
 * the task's tracked `metadata.review_id`. Fabric's own
 * `restore_review_ledger` tests cover the consumer side.
 */
const assertRestoreReference = (work, { reviewId, pending = false }) => {
  assert.equal(work.ledger_restore, "runner");
  assert.equal(work.status_review_id, reviewId);
  assert.ok(Number.isSafeInteger(work.status_review_id) && work.status_review_id > 0);
  assert.equal(work.task_key, `review-only:github:${work.repo}#${work.number}`);
  assert.match(work.repo, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);
  assert.ok(Number.isSafeInteger(work.number) && work.number > 0);
  assert.match(work.head_sha, /^[0-9a-f]{40}$/);
  assert.match(work.base_sha, /^[0-9a-f]{40}$/);
  assert.equal(work.ledger_restore_pending, pending === true ? true : undefined);
  assert.equal(work.ledger_path, undefined);
};

const tracked = {
  external_key: taskKey,
  source_type: "github",
  instance_id: instanceId,
  status: "in_progress",
  metadata: { review_id: 42, active_head_sha: head, active_base_sha: base },
};
const labelTracked = {
  ...tracked,
  status: "pr_open",
  metadata: {
    review_id: 42,
    last_reviewed_sha: "c".repeat(40),
    last_reviewed_base_sha: base,
    review_label_event_id: 1,
  },
};

test("review status comments are not decoded as task state", async () => {
  const addressed = (id) => ({
    id,
    status: "addressed",
    severity: "not recorded",
    source_dimensions: [],
  });
  const malformedLegacyPayload = await run({
    task: tracked,
    reviewBody: ledgerBody({
      findings: [addressed("F1"), addressed("F2"), addressed("X1-secret-ledger-content")],
    }),
  });
  assert.equal(malformedLegacyPayload.status, "start");
  assertRestoreReference(JSON.parse(malformedLegacyPayload.content).work, { reviewId: 42 });
  assert.doesNotMatch(malformedLegacyPayload.content, /X1-secret-ledger-content/);
});

test("partial PR HTTP failure is retained when another candidate starts", async () => {
  const second = { ...tracked, external_key: `review-only:github:${repo}#2` };
  const result = await run({ tasks: [second], numbers: [1, 2], failPullNumbers: [1] });
  assert.equal(result.status, "start");
  assert.deepEqual(result.logDiagnostic, {
    code: "github-http",
    status: 403,
    pullRequest: { repository: repo, number: 1 },
  });
  assert.doesNotMatch(JSON.stringify(result.logDiagnostic), /secret/);
  assert.deepEqual(result.errorDetails, ["org/repo#1: GitHub queue request failed (HTTP 403)"]);
});

test("a label-authorized tracked review sends only the sandbox restore reference", async () => {
  const result = await run({ task: labelTracked });
  assert.equal(result.status, "start");
  const { work } = JSON.parse(result.content);
  assert.equal(work.kind, "review");
  assert.equal(work.task_key, taskKey);
  // Python emits status_review_id only on command_reply work; restored starts
  // also carry it because the Fabric runner-restoration CLI is invoked with
  // work.status_review_id and validates it against the task's review_id.
  assertRestoreReference(work, { reviewId: 42 });
  // Review content is restored from the task document by the runner.
  assert.equal(work.update_count, undefined);
  assert.equal(work.pr_summary, undefined);
  assert.equal(work.risk_assessment, undefined);
  assert.deepEqual(work.feedback_comment_ids, []);
  assert.ok(!result.content.includes(marker));
  assert.deepEqual(result.writes, []);
});

test("start content matches the Python reference field-for-field (fresh label review)", async () => {
  // Transcribed from the Python test_main_selects_one_github_pr_and_ignores_gitlab
  // scenario: one labeled GitHub PR, no task yet, a fresh label-add event. The
  // Python preflight would print json.dumps({"work": chosen, ...}) with exactly
  // these fields (priority popped, feedback_comment_ids defaulted to []).
  const result = await run();
  assert.equal(result.status, "start");
  const payload = JSON.parse(result.content);
  assert.deepEqual(payload, {
    work: {
      kind: "review",
      task_key: taskKey,
      task_exists: false,
      task_active: false,
      repo_key: "repo",
      repo,
      number: 1,
      title: "Fix a permission (1)",
      url: `https://github.com/${repo}/pull/1`,
      head_sha: head,
      base_sha: base,
      head_branch: "fix/permission",
      pr_author: "author",
      updated_at: time,
      review_label_event_id: 2,
      review_authorization: "label_added",
      feedback_comment_ids: [],
      update_count: 0,
    },
    discovery_errors: [],
  });
  // Key order follows the Python dict insertion order, so the serialized
  // object is byte-compatible modulo json.dumps' separator spaces.
  assert.deepEqual(Object.keys(payload.work), [
    "kind",
    "task_key",
    "task_exists",
    "task_active",
    "repo_key",
    "repo",
    "number",
    "title",
    "url",
    "head_sha",
    "base_sha",
    "head_branch",
    "pr_author",
    "updated_at",
    "review_label_event_id",
    "review_authorization",
    "feedback_comment_ids",
    "update_count",
  ]);
});

test("start content matches the Python reference (feedback check with restored ledger)", async () => {
  // Transcribed from the Python test_feedback_scan_fetches_each_comment_surface_once_...:
  // a pr_open task whose PR received one unseen human comment in the window.
  const result = await run({
    task: {
      ...tracked,
      status: "pr_open",
      metadata: {
        review_id: 42,
        last_reviewed_sha: head,
        last_reviewed_base_sha: base,
        last_seen_updated_at: "2026-11-23T10:00:00Z",
      },
    },
    labelEvent: false,
    issueComments: [
      comment(104, "alice", "The endpoint also needs pagination.", "2026-11-23T10:30:00Z"),
    ],
    members: ["alice"],
  });
  assert.equal(result.status, "start");
  const payload = JSON.parse(result.content);
  assert.deepEqual(payload, {
    work: {
      kind: "feedback_check",
      task_key: taskKey,
      task_exists: true,
      task_active: true,
      repo_key: "repo",
      repo,
      number: 1,
      title: "Fix a permission (1)",
      url: `https://github.com/${repo}/pull/1`,
      head_sha: head,
      base_sha: base,
      head_branch: "fix/permission",
      pr_author: "author",
      updated_at: time,
      feedback_comment_ids: ["issue:104"],
      ledger_restore: "runner",
      status_review_id: 42,
    },
    discovery_errors: [],
  });
  assertRestoreReference(payload.work, { reviewId: 42 });
});

test("risk assessment is restored from the task document, not a status comment", async () => {
  const risk = {
    risk: "low",
    explanation: "The change is contained to one permission check.",
    evidence_files: ["policy.py"],
    head_sha: head,
    base_sha: base,
  };
  const result = await run({
    task: labelTracked,
    reviewBody: ledgerBody({ risk }),
  });
  assert.equal(result.status, "start");
  const { work } = JSON.parse(result.content);
  assert.equal(work.risk_assessment, undefined);
  assert.equal(work.update_count, undefined);
});

test("start content matches the Python reference (contextual command reply)", async () => {
  // Python bot_command_requests entry shape: id, source, feedback_id, login,
  // created_at, url, request, too_long (action only for learning requests).
  const request = comment(
    105,
    "member",
    "/review-bot what does the timeout do?",
    "2026-11-23T10:30:00Z",
  );
  const result = await run({
    task: {
      ...tracked,
      status: "pr_open",
      metadata: {
        review_id: 42,
        last_reviewed_sha: head,
        last_reviewed_base_sha: base,
        last_seen_updated_at: "2026-11-23T10:00:00Z",
      },
    },
    issueComments: [request],
    members: ["member"],
  });
  assert.equal(result.status, "start");
  const payload = JSON.parse(result.content);
  assert.deepEqual(payload, {
    work: {
      kind: "command_reply",
      task_key: taskKey,
      task_exists: true,
      task_active: true,
      repo_key: "repo",
      repo,
      number: 1,
      title: "Fix a permission (1)",
      url: `https://github.com/${repo}/pull/1`,
      head_sha: head,
      base_sha: base,
      head_branch: "fix/permission",
      pr_author: "author",
      updated_at: time,
      command_requests: [
        {
          id: 105,
          source: "issue",
          feedback_id: "issue:105",
          login: "member",
          created_at: "2026-11-23T10:30:00Z",
          url: `https://github.com/${repo}/pull/1#issuecomment-105`,
          request: "what does the timeout do?",
          too_long: false,
        },
      ],
      feedback_comment_ids: ["issue:105"],
      task_status: "pr_open",
      status_review_id: 42,
    },
    discovery_errors: [],
  });
});

test("oversized and learning commands carry the Python request flags", async () => {
  const long = "x".repeat(4001);
  const requests = [
    comment(106, "member", "/review-bot learning-extraction", "2026-11-23T10:30:00Z"),
    comment(107, "member", `/review-bot ${long}`, "2026-11-23T10:31:00Z"),
  ];
  const result = await run({
    task: {
      ...tracked,
      status: "pr_open",
      metadata: {
        review_id: 42,
        last_reviewed_sha: head,
        last_reviewed_base_sha: base,
        last_seen_updated_at: "2026-11-23T10:00:00Z",
      },
    },
    issueComments: requests,
    members: ["member"],
  });
  assert.equal(result.status, "start");
  const { work } = JSON.parse(result.content);
  assert.equal(work.command_requests[0].action, "learning-extraction");
  assert.deepEqual(work.command_requests[1], {
    id: 107,
    source: "issue",
    feedback_id: "issue:107",
    login: "member",
    created_at: "2026-11-23T10:31:00Z",
    url: `https://github.com/${repo}/pull/1#issuecomment-107`,
    request: "",
    too_long: true,
  });
});

test("lifecycle work keeps the Python lifecycle_work field set", async () => {
  const done = {
    external_key: taskKey,
    source_type: "github",
    instance_id: instanceId,
    status: "done",
    metadata: {},
  };
  const merged = await run({ task: done, numbers: [], pull: { state: "closed", merged_at: time } });
  assert.equal(merged.status, "start");
  assert.deepEqual(JSON.parse(merged.content).work, {
    kind: "merge_complete",
    task_key: taskKey,
    task_exists: true,
    task_active: false,
    repo_key: "repo",
    repo,
    number: 1,
    title: "Fix a permission (1)",
    url: `https://github.com/${repo}/pull/1`,
    head_sha: head,
    base_sha: base,
    updated_at: time,
    merged_at: time,
  });
  const closed = await run({
    task: done,
    numbers: [],
    pull: { state: "closed", merged_at: null },
  });
  assert.equal(closed.status, "start");
  const closedWork = JSON.parse(closed.content).work;
  assert.equal(closedWork.kind, "closed_unmerged");
  assert.equal(closedWork.merged_at, undefined);
  assert.equal(closedWork.head_branch, undefined);
  const reconcile = await run({ task: done, numbers: [] });
  assert.equal(reconcile.status, "start");
  assert.deepEqual(JSON.parse(reconcile.content).work, {
    kind: "reconcile_open",
    task_key: taskKey,
    task_exists: true,
    task_active: false,
    repo_key: "repo",
    repo,
    number: 1,
    title: "Fix a permission (1)",
    url: `https://github.com/${repo}/pull/1`,
    head_sha: head,
    base_sha: base,
    updated_at: time,
  });
});

test("the instance scan finds tracked work behind a full first page", async () => {
  // The legacy lifecycle keeps done/archived rows for the same instance, so a
  // single capped page can hide the tracked review behind newer finished work.
  const finished = Array.from({ length: 50 }, (_, i) => ({
    external_key: `review-only:github:other/repo#${i}`,
    source_type: "github",
    instance_id: instanceId,
    status: "done",
  }));
  const result = await run({ tasks: [...finished, labelTracked] });
  assert.equal(result.status, "start");
  assert.equal(JSON.parse(result.content).work.kind, "review");
});

test("only a fresh label event dispatches a new review without approval", async () => {
  const authorized = await run();
  assert.equal(authorized.status, "start");
  const { work } = JSON.parse(authorized.content);
  assert.equal(work.review_authorization, "label_added");
  assert.equal(work.ledger_restore, undefined);
  assert.equal((await run({ labelEvent: false })).status, "skip");
});

const firstReviewClaim = {
  ...tracked,
  metadata: {
    active_head_sha: head,
    active_base_sha: base,
    review_authorization: "label_added",
    review_label_event_id: 2,
    update_count: 0,
  },
};

test("a claimed first review resumes with an empty ledger after interruption", async () => {
  const result = await run({ task: firstReviewClaim, taskDocuments: {} });
  assert.equal(result.status, "start", result.content);
  const { work } = JSON.parse(result.content);
  assert.equal(work.kind, "resume");
  assert.equal(work.task_exists, true);
  assert.equal(work.update_count, 0);
  assert.equal(work.ledger_restore, undefined);
  assert.equal(work.ledger_reinitialize, undefined);
  assert.deepEqual(result.writes, []);
});

test("a first review on a new revision still requires authorization", async () => {
  const task = {
    ...firstReviewClaim,
    metadata: { ...firstReviewClaim.metadata, active_head_sha: "c".repeat(40) },
  };
  const request = await run({ task, taskDocuments: {}, labelEvent: false });
  assert.equal(request.status, "skip");
  assert.match(request.content, /Waiting for organization-member review approvals/);
  assert.ok(request.writes.some(({ body }) => body?.body?.includes(requestMarker(key))));

  const result = await run({
    task,
    taskDocuments: {},
    labelEvent: false,
    issueComments: [
      comment(10, bot, requestMarker(key), before),
      comment(11, "member", `Review bot: yes ${key}`, after),
    ],
    members: ["member"],
  });
  assert.equal(result.status, "start", result.content);
  const { work } = JSON.parse(result.content);
  assert.equal(work.kind, "review");
  assert.equal(work.review_authorization, "organization_member_approved");
  assert.equal(work.update_count, 0);
  assert.equal(work.ledger_restore, undefined);
  assert.equal(work.ledger_reinitialize, undefined);
  assert.ok(result.writes.every(({ path }) => !path.endsWith("/comments")));
});

test("published review activity or a prepared publication still requires missing-ledger recovery", async (t) => {
  const cases = {
    "status review": {
      reviews: [{ state: "COMMENTED", ...comment(42, bot, ledgerBody(), before) }],
    },
    "inline finding": {
      inlineComments: [
        comment(42, bot, "<!-- dev-review-bot:fabric-access-finding:F1 -->", before),
      ],
    },
    "prepared publication": {
      task: {
        ...firstReviewClaim,
        metadata: {
          ...firstReviewClaim.metadata,
          pending_publication: pendingPublication("review"),
        },
      },
    },
  };
  for (const [name, options] of Object.entries(cases)) {
    await t.test(name, async () => {
      const result = await run({ task: firstReviewClaim, taskDocuments: {}, ...options });
      assert.equal(result.status, "skip", result.content);
      assert.ok(
        result.writes.some(({ body }) => body?.body?.includes("dev-review-bot:task-state-reinit")),
      );
    });
  }
});

test("paused or archived work is not restarted and incomplete memory reads fail closed", async () => {
  for (const status of ["paused", "archived"]) {
    assert.equal((await run({ task: { ...tracked, status } })).status, "skip");
  }
  const incomplete = await run({ task: tracked, total: 2 });
  assert.equal(incomplete.status, "error");
  assert.deepEqual(incomplete.logDiagnostic, { code: "memory-incomplete-task-list" });
  assert.deepEqual(incomplete.writes, []);
  for (const [options, diagnostic] of [
    [{ failMemory: true }, { code: "memory-http", status: 503 }],
    [{ invalidMemoryJson: true }, { code: "memory-http", status: 200 }],
  ]) {
    const result = await run(options);
    assert.equal(result.status, "error");
    assert.deepEqual(result.logDiagnostic, diagnostic);
    assert.doesNotMatch(JSON.stringify(result.logDiagnostic), /secret/);
  }
});

const approvalId = (trigger = "revision") =>
  `RA-${createHash("sha256").update([repo, 1, head, base, trigger].join("|")).digest("hex").slice(0, 12)}`;
const requestMarker = (key) => `<!-- dev-review-bot:review-approval:${key} -->`;
const before = "2026-11-23T09:00:00Z";
const oldReplyAt = "2026-11-23T09:30:00Z";
const rebindAt = "2026-11-23T10:00:00Z";
const after = "2026-11-23T11:00:00Z";
const key = approvalId();
const oldKey = "RA-123456789abc";
const task = {
  ...tracked,
  status: "pr_open",
  metadata: { review_id: 42, last_reviewed_sha: "c".repeat(40), last_reviewed_base_sha: base },
};

test("new approval request uses revision-scoped ID and posts once with the Python copy", async () => {
  assert.equal(key, "RA-6becc4c6f8de"); // Same digest as Python's repo|number|head|base|trigger.
  const result = await run({ task, labelEvent: false });
  assert.equal(result.status, "skip");
  const requests = result.writes.filter((write) => write.path.endsWith("/comments"));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "POST");
  const body = requests[0].body.body;
  assert.ok(body.includes(requestMarker(key)));
  // Python _approval_request_body copy, verbatim.
  assert.ok(
    body.includes("No review will run until an organization member approves this exact revision."),
  );
  assert.ok(body.includes(`\`Review bot: yes ${key}\` — approve and start the review.`));
  assert.ok(body.includes(`\`Review bot: no ${key}\` — decline the review.`));
  // Python with_footer copy: the approval step plus the standing steps.
  assert.ok(
    body.includes(
      `- Approve with \`Review bot: yes ${key}\` or decline with \`Review bot: no ${key}\`.`,
    ),
  );
  assert.ok(body.includes("**Status Comment:** Pending the first review."));
  assert.ok(
    body.includes(
      "- Comment `/review-bot learning-extraction` to ask for reusable lessons from this PR.",
    ),
  );
  assert.ok(!body.includes("continuity"));
  assert.ok(!body.includes("review-approval-context"));
});

test("a member-approved re-review starts with the Python authorization fields", async () => {
  const request = comment(10, bot, requestMarker(key), before);
  const yes = comment(11, "member", `Review bot: yes ${key}`, after);
  const result = await run({
    task,
    labelEvent: false,
    issueComments: [request, yes],
    members: ["member"],
  });
  assert.equal(result.status, "start");
  const payload = JSON.parse(result.content);
  assert.deepEqual(payload.discovery_errors, []);
  const { work } = payload;
  assert.equal(work.kind, "review");
  assert.equal(work.review_authorization, "organization_member_approved");
  assert.equal(work.review_approval_id, key);
  assert.equal(work.review_approval_response_comment_id, 11);
  assert.equal(work.review_approval_responder, "member");
  assert.equal(work.ledger_restore, "runner");
  assert.equal(work.status_review_id, 42);
  assert.equal(work.update_count, undefined);
  assert.equal(work.pr_summary, undefined);
  // The approving reply is in-window human feedback, exactly like Python.
  assert.deepEqual(work.feedback_comment_ids, ["issue:11"]);
  // Python removes the waiting label once a member decision exists.
  assert.ok(
    result.writes.some((write) => write.method === "DELETE" && write.path.includes("/labels/")),
  );
  assert.equal(result.memberReads, 1);
});

test("an approved re-review with no stored ledger starts through the runner fallback", async () => {
  // The empty-list incident seen from the queue side: a work task without a
  // review-ledger-v1 document used to error the whole preflight with
  // "returned no JSON content". The member-approved re-review must instead
  // start through the existing runner-restoration fallback, reinitializing
  // the ledger rather than decoding it from comments.
  const rereviewKey = approvalId("rereview:30");
  const result = await run({
    task,
    taskDocuments: {},
    labelEvent: false,
    issueComments: [
      comment(10, bot, requestMarker(rereviewKey), before),
      comment(11, "member", `Review bot: yes ${rereviewKey}`, after),
      comment(30, "member", "/review-bot re-review", after),
    ],
    members: ["member"],
  });
  assert.equal(result.status, "start", result.content);
  const { work } = JSON.parse(result.content);
  assert.equal(work.kind, "review");
  assert.equal(work.review_authorization, "organization_member_approved");
  assert.equal(work.ledger_restore, "runner");
  assert.equal(work.ledger_reinitialize, true);
  assert.equal(work.ignore_review_id, true);
  // The fallback hands restoration to the runner before the tracked review
  // is pinned, so no restore reference is emitted.
  assert.equal(work.status_review_id, undefined);
});

test("a same-SHA resume restores the tracked ledger and starts", async () => {
  const result = await run({ task: tracked });
  assert.equal(result.status, "start");
  const { work } = JSON.parse(result.content);
  assert.equal(work.kind, "resume");
  assert.equal(work.review_authorization, undefined);
  assert.equal(work.review_approval_id, undefined);
  assert.equal(work.ledger_restore, "runner");
  assert.equal(work.status_review_id, 42);
  assert.equal(work.update_count, undefined);
  assert.equal(work.pr_summary, undefined);
  assert.deepEqual(work.feedback_comment_ids, []);
  assert.deepEqual(result.writes, []);
});

test("a pending publication is handed to the runner without parsing comment payloads", async () => {
  const pending = pendingPublication("review");
  const task = {
    ...tracked,
    metadata: {
      ...tracked.metadata,
      pending_publication: {
        ...pending,
        publication_sha256: "0".repeat(64),
      },
    },
  };
  const result = await run({ task, labelEvent: false });
  assert.equal(result.status, "start");
  const { work } = JSON.parse(result.content);
  assert.equal(work.kind, "resume");
  assertRestoreReference(work, { reviewId: 42, pending: true });
  assert.equal(work.update_count, undefined);
  assert.equal(work.pr_summary, undefined);
});

test("pending publication validation is deferred to the task-document runner", async () => {
  const pending = pendingPublication("review");
  const corrupt = [
    [{ ...pending, publication_artifacts: null }, /no supported artifact bundle/],
    [
      {
        ...pending,
        publication_artifacts: {
          ...pending.publication_artifacts,
          artifacts: { ...pending.publication_artifacts.artifacts, inline_comments: [] },
        },
      },
      /artifact digest does not match/,
    ],
    [{ ...pending, update_count: 3 }, /ledger does not match its revision or count/],
  ];
  for (const [publication, reason] of corrupt) {
    const result = await run({
      task: { ...tracked, metadata: { ...tracked.metadata, pending_publication: publication } },
      labelEvent: false,
    });
    assert.equal(result.status, "start");
    assertRestoreReference(JSON.parse(result.content).work, { reviewId: 42, pending: true });
    assert.ok(reason instanceof RegExp);
    assert.deepEqual(result.writes, []);
  }
});

test("a matching pending review publication reaches the start hand-off", async () => {
  const pending = pendingPublication("review");
  const submitted = await run({
    task: { ...labelTracked, metadata: { ...labelTracked.metadata, pending_publication: pending } },
  });
  assert.equal(submitted.status, "start");
  const { work } = JSON.parse(submitted.content);
  assert.equal(work.kind, "review");
  assert.equal(work.ledger_restore, "runner");
  assert.equal(work.ledger_restore_pending, true);
  assert.equal(work.status_review_id, 42);
  assert.equal(work.update_count, undefined);

  // An interrupted publication: the tracked review is an empty pending draft
  // for this head, and the saved body restores the ledger (Python's
  // EmptyPendingReview upgrade path with a matching pending publication).
  const interrupted = await run({
    task: { ...tracked, metadata: { ...tracked.metadata, pending_publication: pending } },
    review: {
      id: 42,
      user: { login: bot },
      state: "PENDING",
      body: "",
      commit_id: head,
    },
    labelEvent: false,
  });
  assert.equal(interrupted.status, "start");
  const resumed = JSON.parse(interrupted.content).work;
  assert.equal(resumed.kind, "resume");
  assert.equal(resumed.ledger_restore, "runner");
  assert.equal(resumed.ledger_restore_pending, true);
  assert.equal(resumed.status_review_id, 42);
  assert.equal(resumed.update_count, undefined);
  assert.equal(resumed.ignore_review_id, undefined);

  const olderDraft = await run({
    task: { ...tracked, metadata: { ...tracked.metadata, pending_publication: pending } },
    review: { id: 42, user: { login: bot }, state: "PENDING", body: "", commit_id: "c".repeat(40) },
    labelEvent: false,
  });
  assert.equal(olderDraft.status, "skip");
  assert.match(olderDraft.content, /Asked for a fresh \/review-bot re-review/);
  assert.deepEqual(olderDraft.writes, []);
});

test("a publication validation failure waits for a fresh approved re-review or a new revision", async () => {
  const blocked = {
    ...tracked,
    metadata: {
      ...tracked.metadata,
      publication_blocker: {
        reason: "validation",
        operation: "verify",
        head_sha: head,
        base_sha: base,
        failed_at: rebindAt,
      },
    },
  };
  const oldRequest = comment(30, "member", "/review-bot re-review", before);
  const oldApproval = approvalId("rereview:30");
  const history = [
    oldRequest,
    comment(40, bot, requestMarker(oldApproval), oldReplyAt),
    comment(41, "member", `Review bot: yes ${oldApproval}`, "2026-11-23T09:45:00Z"),
  ];
  const baseRun = { task: blocked, labelEvent: false, members: ["member"] };
  for (const operation of ["verify", "review"]) {
    const skipped = await run({
      ...baseRun,
      task: {
        ...blocked,
        metadata: {
          ...blocked.metadata,
          publication_blocker: { ...blocked.metadata.publication_blocker, operation },
        },
      },
      issueComments: [...history, comment(50, "outsider", "/review-bot re-review", after)],
    });
    assert.equal(skipped.status, "skip");
    assert.ok(skipped.content.includes(`Review publication blocked on ${repo}#1`));
    assert.ok(skipped.content.includes("Request a fresh /review-bot re-review"));
    assert.deepEqual(skipped.writes, []);
  }

  const next = await run({
    task: blocked,
    numbers: [1, 2],
    labelEvents: { 1: false, 2: true },
  });
  assert.equal(next.status, "start");
  assert.equal(JSON.parse(next.content).work.number, 2);

  const ready = await run({
    task: {
      ...blocked,
      metadata: { ...blocked.metadata, pending_publication: pendingPublication("verify") },
    },
    labelEvent: false,
  });
  assert.equal(ready.status, "start");
  assertRestoreReference(JSON.parse(ready.content).work, { reviewId: 42, pending: true });

  const fresh = comment(51, "member", "/review-bot re-review", after);
  const approval = approvalId("rereview:51");
  const waiting = await run({ ...baseRun, issueComments: [...history, fresh] });
  assert.equal(waiting.status, "skip");
  assert.ok(waiting.writes.some((write) => write.body?.body?.includes(requestMarker(approval))));
  const approved = await run({
    ...baseRun,
    issueComments: [
      ...history,
      fresh,
      comment(52, bot, requestMarker(approval), "2026-11-23T11:15:00Z"),
      comment(53, "member", `Review bot: yes ${approval}`, "2026-11-23T11:30:00Z"),
    ],
  });
  assert.equal(approved.status, "start");
  const { work } = JSON.parse(approved.content);
  assert.equal(work.kind, "review");
  assert.equal(work.review_authorization, "organization_member_approved");
  assert.deepEqual(work.rereview_comment_ids, [51]);

  const newRevision = await run({ task: blocked, headSha: "c".repeat(40) });
  assert.equal(newRevision.status, "start");
  assert.equal(JSON.parse(newRevision.content).work.kind, "review");
});

test("stale pending metadata is ignored while restoring the durable task document", async () => {
  const stale = {
    repo,
    pr: 1,
    head_sha: "d".repeat(40),
    base_sha: base,
    operation: "review",
    publication_body: ledgerBody({ pr: 1, headSha: "d".repeat(40), updateCount: 3 }),
  };
  // With a decodable tracked review the stale pending is simply unused.
  const restored = await run({
    task: { ...labelTracked, metadata: { ...labelTracked.metadata, pending_publication: stale } },
  });
  assert.equal(restored.status, "start");
  const { work } = JSON.parse(restored.content);
  assert.equal(work.ledger_restore_pending, undefined);
  assert.equal(work.update_count, undefined);
  // With a document available, verification and feedback work restore it
  // directly; comment bodies do not trigger the old ledger-recovery flow.
  const feedbackTask = {
    ...tracked,
    status: "pr_open",
    metadata: {
      review_id: 42,
      last_reviewed_sha: head,
      last_reviewed_base_sha: base,
      last_seen_updated_at: "2026-11-23T10:00:00Z",
    },
  };
  const restoredFeedback = await run({
    task: { ...feedbackTask, metadata: { ...feedbackTask.metadata, pending_publication: stale } },
    reviewBody: "legacy review without ledger",
    labelEvent: false,
    issueComments: [comment(12, "member", "The history should restart.", "2026-11-23T10:30:00Z")],
    members: ["member"],
  });
  assert.equal(restoredFeedback.status, "start");
  assert.equal(JSON.parse(restoredFeedback.content).work.kind, "feedback_check");
  assert.equal(JSON.parse(restoredFeedback.content).work.ledger_restore_pending, undefined);
});

test("a waiting approval does not starve an independent fresh-label review", async () => {
  const second = {
    ...task,
    external_key: `review-only:github:${repo}#2`,
    metadata: { ...task.metadata, review_label_event_id: 1 },
  };
  const request = comment(10, bot, requestMarker(key), before);
  const result = await run({
    tasks: [task, second],
    numbers: [1, 2],
    labelEvents: { 1: false, 2: true },
    commentsByNumber: { 1: [request], 2: [] },
    members: [],
  });
  assert.equal(result.status, "start");
  const payload = JSON.parse(result.content);
  assert.equal(payload.work.number, 2);
  assert.equal(payload.work.review_authorization, "label_added");
  assert.deepEqual(payload.discovery_errors, []);
  const blocked = await run({
    task,
    labelEvent: false,
    issueComments: [request],
    members: [],
  });
  assert.equal(blocked.status, "skip");
  assert.equal(
    blocked.content,
    `Waiting for organization-member review approvals on ${repo}#1 (waiting); ` +
      "No labeled PR needs review or feedback handling",
  );
});

test("existing bot request is rebound with PATCH, never duplicated", async () => {
  const old = comment(10, bot, requestMarker(oldKey), before);
  const stale = comment(11, "member", `Review bot: yes ${key}`, after);
  const result = await run({
    task,
    labelEvent: false,
    issueComments: [old, stale],
    members: ["member"],
  });
  assert.equal(result.status, "skip");
  const requests = result.writes.filter((write) => write.path.includes("/comments"));
  assert.deepEqual(
    requests.map(({ path, method }) => [path, method]),
    [[`/repos/${repo}/issues/comments/10`, "PATCH"]],
  );
  assert.ok(requests[0].body.body.includes(requestMarker(key)));
  assert.ok(requests[0].body.body.includes("approve and start the review"));
  assert.ok(!requests[0].body.body.includes("continuity"));
  assert.equal(
    (await run({ task, labelEvent: false, issueComments: [old], failPatch: true })).status,
    "error",
  );
});

test("approval decisions require a strictly later organization-member reply", async () => {
  const request = comment(10, bot, requestMarker(key), before);
  const baseInput = { task, labelEvent: false, members: ["member"] };
  // Python ignores replies that are not strictly later than the request's
  // (created, id) tuple, carry more than one decision, quote another id, or
  // come from a non-member: each leaves the approval waiting.
  for (const answer of [
    comment(11, "member", `Review bot: yes ${key}`, "2026-11-23T08:00:00Z"), // before request
    comment(9, "member", `Review bot: yes ${key}`, before), // same second, lower id
    comment(11, "outsider", `Review bot: yes ${key}`, after), // non-member
    comment(11, "member", `Review bot: yes ${oldKey}`, after), // other id
    comment(11, "member", `Review bot: yes ${key}\nReview bot: no ${key}`, after), // two decisions
    comment(11, bot, `Review bot: yes ${key}`, after), // the bot itself
  ]) {
    const result = await run({ ...baseInput, issueComments: [request, answer] });
    assert.equal(result.status, "skip");
    assert.match(result.content, /\(waiting\)/);
    assert.equal(
      result.writes.some((write) => write.path.includes("/comments")),
      false,
    );
  }
  const fresh = comment(15, "member", `Review bot: yes ${key}`, after);
  const result = await run({ ...baseInput, issueComments: [request, fresh] });
  assert.equal(result.status, "start");
  assert.equal(
    JSON.parse(result.content).work.review_authorization,
    "organization_member_approved",
  );
  assert.equal(result.memberReads, 1);
  const declined = comment(16, "member", `Review bot: no ${key}`, after);
  assert.equal(
    (await run({ ...baseInput, issueComments: [request, fresh, declined] })).status,
    "skip",
  );
  // A membership-verification failure is a per-PR wait, not a run error
  // (Python returns verification_unavailable and keeps scanning).
  const unavailable = await run({
    task,
    labelEvent: false,
    issueComments: [request, fresh],
    members: ["member"],
    memberError: true,
  });
  assert.equal(unavailable.status, "skip");
  assert.match(unavailable.content, /\(verification_unavailable\)/);
  assert.deepEqual(unavailable.errorDetails, [
    "org/repo#1: GitHub could not verify organization membership (HTTP 503)",
  ]);
  // The wait is not a decision: a later healthy cycle reaches the member
  // decision and starts.
  const retry = await run({ ...baseInput, issueComments: [request, fresh] });
  assert.equal(retry.status, "start");
});

test("duplicate legacy requests keep the earliest matching request authoritative", async () => {
  const request = comment(10, bot, requestMarker(key), before);
  const duplicate = comment(20, bot, requestMarker(key), rebindAt);
  const answer = comment(21, "member", `Review bot: yes ${key}`, after);
  const input = { task, labelEvent: false, members: ["member"] };
  // Python uses the earliest matching request and tolerates later duplicates.
  const result = await run({ ...input, issueComments: [request, duplicate, answer] });
  assert.equal(result.status, "start");
  assert.equal(result.writes.filter((write) => write.method === "PATCH").length, 0);
  // No matching request at all: the earliest legacy request is rebound once.
  const old = comment(10, bot, requestMarker(oldKey), before);
  const later = comment(20, bot, requestMarker(oldKey), rebindAt);
  const rebound = await run({ ...input, issueComments: [old, later, answer] });
  assert.equal(rebound.status, "skip");
  assert.equal(rebound.writes.filter((write) => write.method === "PATCH").length, 1);
  assert.equal(
    rebound.writes.some((write) => write.method === "POST" && write.path.endsWith("/comments")),
    false,
  );
});

test("legacy marker-only requests and changed task state authorize Python-style", async () => {
  // Python binds an approval only to repo, number, head, base, and the
  // rereview trigger — not to the task's review history. A marker-only
  // request for the current id stays authoritative even when the task's
  // history moved on, and an old yes reply remains valid. This is the
  // documented reused-approval ABA surface (see the README).
  const priorTask = { ...task, metadata: { ...task.metadata, last_reviewed_sha: "d".repeat(40) } };
  const request = comment(10, bot, requestMarker(key), before);
  const answer = comment(11, "member", `Review bot: yes ${key}`, after);
  const result = await run({
    task: priorTask,
    labelEvent: false,
    issueComments: [request, answer],
    members: ["member"],
  });
  assert.equal(result.status, "start");
  const { work } = JSON.parse(result.content);
  assert.equal(work.review_authorization, "organization_member_approved");
  assert.equal(work.review_approval_response_comment_id, 11);
});

test("malformed issue comments cannot hide a request or a later decision", async () => {
  const request = comment(10, bot, requestMarker(key), before);
  const yes = comment(11, "member", `Review bot: yes ${key}`, oldReplyAt);
  const denial = comment(12, "member", `Review bot: no ${key}`, after);
  const laterRequest = comment(13, bot, requestMarker(oldKey), after);
  for (const bad of [
    { ...laterRequest, id: null },
    { ...laterRequest, created_at: null },
    { ...laterRequest, user: null },
    { ...denial, id: null },
    { ...denial, body: null },
    { ...denial, created_at: null },
    { ...denial, updated_at: null },
    { ...denial, user: { login: "member" } },
    { ...denial, id: yes.id },
  ]) {
    const result = await run({
      task,
      labelEvent: false,
      issueComments: [request, yes, bad],
      members: ["member"],
    });
    assert.equal(result.status, "error");
  }
});

test("the latest single-decision member reply wins, edits are invisible", async () => {
  // Python never inspects updated_at on replies: an edited answer still
  // counts, and a comment with both decisions is skipped, not blocking.
  const request = comment(10, bot, requestMarker(key), before);
  const yes = comment(11, "member", `Review bot: yes ${key}`, oldReplyAt);
  const ambiguous = comment(12, "member", `Review bot: yes ${key}\nReview bot: no ${key}`, after);
  const editedDenialBefore = comment(9, "member", `Review bot: no ${key}`, before, after);
  const simultaneousDenial = comment(9, "member", `Review bot: no ${key}`, oldReplyAt);
  const input = { task, labelEvent: false, members: ["member"] };
  const editedYes = comment(11, "member", `Review bot: yes ${key}`, oldReplyAt, after);
  for (const decision of [
    ambiguous, // skipped, not blocking: the earlier yes still wins
    editedDenialBefore, // created before the request: ignored, edits or not
    simultaneousDenial, // same second as yes, lower id: yes wins
  ]) {
    const result = await run({ ...input, issueComments: [request, yes, decision] });
    assert.equal(result.status, "start");
    assert.equal(
      JSON.parse(result.content).work.review_authorization,
      "organization_member_approved",
    );
  }
  // A reply edited after the fact still counts (Python never reads updated_at).
  const edited = await run({ ...input, issueComments: [request, editedYes] });
  assert.equal(edited.status, "start");
  // A later clean denial supersedes the earlier approval.
  const denied = await run({
    ...input,
    issueComments: [request, yes, comment(12, "member", `Review bot: no ${key}`, after)],
  });
  assert.equal(denied.status, "skip");
  assert.match(denied.content, /\(declined\)/);
});

test("explicit re-review IDs bind the approval to the request trigger", async () => {
  const rereview = comment(30, "member", "/review-bot re-review", after);
  const result = await run({
    task,
    labelEvent: false,
    issueComments: [rereview],
    members: ["member"],
  });
  assert.equal(result.status, "skip");
  const request = result.writes.find((write) => write.path.endsWith("/comments"));
  assert.ok(request.body.body.includes(requestMarker(approvalId("rereview:30"))));
  assert.ok(request.body.body.includes("A re-review was requested"));
});

test("missing task documents require a fresh re-review request, not comment recovery", async () => {
  const malformedStatus = ledgerBody({
    findings: [{ id: "X1-old-state", status: "addressed" }],
  });
  const missing = await run({
    task: labelTracked,
    taskDocuments: {},
    reviewBody: malformedStatus,
  });
  assert.equal(missing.status, "skip");
  const request = missing.writes.find((write) => write.path.endsWith("/comments"));
  assert.ok(request.body.body.includes("/review-bot re-review"));
  assert.ok(request.body.body.includes("<!-- dev-review-bot:task-state-reinit:v1 -->"));
  assert.doesNotMatch(request.body.body, /X1-old-state|ledger-recovery/);

  const repeated = await run({
    task: labelTracked,
    taskDocuments: {},
    issueComments: [comment(20, bot, "<!-- dev-review-bot:task-state-reinit:v1 -->", after)],
  });
  assert.equal(repeated.status, "skip");
  assert.equal(repeated.writes.filter((write) => write.path.endsWith("/comments")).length, 0);
});

test("an explicit re-review command overrides a same-SHA resume", async () => {
  const rereview = comment(31, "member", "/review-bot re-review", after);
  const resumedTask = {
    ...tracked,
    metadata: { active_head_sha: head, active_base_sha: base },
  };
  const result = await run({
    task: resumedTask,
    labelEvent: false,
    issueComments: [rereview],
    members: ["member"],
  });

  assert.equal(result.status, "skip");
  const request = result.writes.find((write) => write.path.endsWith("/comments"));
  assert.ok(request.body.body.includes(requestMarker(approvalId("rereview:31"))));
  assert.ok(request.body.body.includes("A re-review was requested"));
});

test("Python skip and wait message formats are preserved", async () => {
  // A labeled draft PR with no task yields no candidate at all: the plain
  // Python no-work skip message.
  const quiet = await run({ labelEvent: false, pull: { draft: true } });
  assert.equal(quiet.status, "skip");
  assert.equal(quiet.content, "No labeled PR needs review or feedback handling");
  const waiting = await run({ task, labelEvent: false });
  assert.equal(waiting.status, "skip");
  assert.equal(
    waiting.content,
    `Waiting for organization-member review approvals on ${repo}#1 (waiting); ` +
      "No labeled PR needs review or feedback handling",
  );
  const request = comment(10, bot, requestMarker(key), before);
  const denied = comment(11, "member", `Review bot: no ${key}`, after);
  const declined = await run({
    task,
    labelEvent: false,
    issueComments: [request, denied],
    members: ["member"],
  });
  assert.equal(declined.status, "skip");
  assert.equal(
    declined.content,
    `Waiting for organization-member review approvals on ${repo}#1 (declined); ` +
      "No labeled PR needs review or feedback handling",
  );
});

test("capacity skip uses the Python message and counts only unexcluded active tasks", async () => {
  const activeTasks = Array.from({ length: 10 }, (_, i) => ({
    external_key: `review-only:github:${repo}#${i + 2}`,
    source_type: "github",
    instance_id: instanceId,
    status: "in_progress",
    metadata: { active_head_sha: head, active_base_sha: base },
  }));
  const atCapacity = await run({ tasks: activeTasks, numbers: [1], labelEvent: true });
  assert.equal(atCapacity.status, "skip");
  assert.equal(atCapacity.content, "Review instance at task capacity (10/10)");
  // A candidate excluded for an approval wait frees one capacity slot, like
  // Python's excluded_task_keys re-scan: #1 waits for approval, so the fresh
  // label-authorized review on #2 dispatches at the same raw active count.
  const withWait = await run({
    tasks: [
      ...Array.from({ length: 9 }, (_, i) => ({
        external_key: `review-only:github:${repo}#${i + 3}`,
        source_type: "github",
        instance_id: instanceId,
        status: "in_progress",
        metadata: { active_head_sha: head, active_base_sha: base },
      })),
      { ...task, external_key: `review-only:github:${repo}#1` },
    ],
    numbers: [1, 2],
    labelEvents: { 1: false, 2: true },
    commentsByNumber: { 1: [] },
  });
  assert.equal(withWait.status, "start");
  assert.equal(JSON.parse(withWait.content).work.number, 2);
});

test("GitHub contract: comment rebinding PATCHes the issue-comment endpoint and fails closed", async () => {
  const old = comment(10, bot, requestMarker(oldKey), before);
  const result = await run({ task, labelEvent: false, issueComments: [old], members: [] });
  assert.equal(result.status, "skip");
  const patch = result.writes.find((write) => write.method === "PATCH");
  assert.deepEqual([patch.method, patch.path], ["PATCH", `/repos/${repo}/issues/comments/10`]);
  // The REST contract for editing a PR conversation comment: JSON body with
  // the single `body` field, on the issue-comments collection (never the
  // pulls review-comments endpoint).
  assert.deepEqual(Object.keys(patch.body), ["body"]);
  assert.equal(typeof patch.body.body, "string");
  assert.ok(!patch.path.includes("/pulls/"));

  const forbidden = await run({
    task,
    labelEvent: false,
    issueComments: [old],
    failPatch: true,
  });
  assert.equal(forbidden.status, "error");
  assert.equal(forbidden.content, taskErrorContent("GitHub queue request failed (HTTP 403)"));

  const unpostable = await run({ task, labelEvent: false, failPost: true });
  assert.equal(unpostable.status, "error");
  assert.equal(unpostable.content, taskErrorContent("GitHub queue request failed (HTTP 403)"));
});

test("GitHub contract: membership uses the org-member endpoint with 204/404 semantics", async () => {
  const request = comment(10, bot, requestMarker(key), before);
  const yes = comment(11, "member", `Review bot: yes ${key}`, after);
  const result = await run({
    task,
    labelEvent: false,
    issueComments: [request, yes],
    members: ["member"],
  });
  assert.ok(result.paths.includes("/orgs/org/members/member"));
  // The bot identity and PR reads ride the same proxied REST route.
  assert.ok(result.paths.includes("/user"));
  assert.ok(result.paths.includes(`/repos/${repo}/pulls/1`));
});

test("GitHub contract: REST-only evidence still starts approved work, no GraphQL exists", async () => {
  // Mirroring Python means an approved re-review dispatches on REST evidence
  // alone: snapshots, comments, and label events. That is the documented
  // reused-approval/reused-head ABA surface (see the README), not a stronger
  // guarantee — and the preflight never attempts any /graphql call.
  const request = comment(10, bot, requestMarker(key), before);
  const yes = comment(11, "member", `Review bot: yes ${key}`, after);
  const result = await run({
    task,
    labelEvent: false,
    issueComments: [request, yes],
    members: ["member"],
  });
  assert.equal(result.status, "start");
  assert.equal(
    JSON.parse(result.content).work.review_authorization,
    "organization_member_approved",
  );
  assert.ok(!result.paths.some((path) => path.includes("/graphql")));
});

test("malformed status-review state is ignored when a task document exists", async () => {
  const brokenMarker = ledgerBody().replace(
    /(?<=dev-review-bot:review-ledger:v1:)[A-Za-z0-9_-]+(?= -->)/,
    "!!!",
  );
  const malformed = await run({ task: labelTracked, reviewBody: brokenMarker });
  assert.equal(malformed.status, "start");
  assertRestoreReference(JSON.parse(malformed.content).work, { reviewId: 42 });

  const foreignPayload = await run({
    task: labelTracked,
    reviewBody: ledgerBody({ pr: 2 }),
  });
  assert.equal(foreignPayload.status, "start");

  const trailingJunk = await run({
    task: labelTracked,
    reviewBody: ledgerBody({
      updateCount: 1,
    }).replace(
      /(?<=dev-review-bot:review-ledger:v1:)[A-Za-z0-9_-]+(?= -->)/,
      Buffer.concat([
        deflateSync(
          Buffer.from(
            JSON.stringify({
              version: 1,
              repo,
              pr: 1,
              head_sha: head,
              base_sha: base,
              update_count: 1,
              findings: [],
            }),
            "utf8",
          ),
        ),
        Buffer.from([0x00]),
      ]).toString("base64url"),
    ),
  });
  assert.equal(trailingJunk.status, "start");

  const oversize = await run({
    task: labelTracked,
    reviewBody: ledgerBody().replace(
      /(?<=dev-review-bot:review-ledger:v1:)[A-Za-z0-9_-]+(?= -->)/,
      deflateSync(Buffer.alloc(1_100_000, 0x61)).toString("base64url"),
    ),
  });
  assert.equal(oversize.status, "start");

  const brokenRisk = await run({
    task: labelTracked,
    reviewBody: `${ledgerBody()}\n<!-- dev-review-bot:risk-assessment:v1:!!! -->`,
  });
  assert.equal(brokenRisk.status, "start");
});

test("a verify start hands the tracked review to the runner for ledger restoration", async () => {
  const result = await run({
    task: {
      ...tracked,
      status: "pr_open",
      metadata: {
        review_id: 42,
        last_reviewed_sha: head,
        last_reviewed_base_sha: base,
        last_seen_updated_at: "2026-11-23T10:00:00Z",
      },
    },
    labelEvent: false,
    issueComments: [comment(30, "member", "/review-bot verify", "2026-11-23T10:30:00Z")],
    members: ["member"],
  });
  assert.equal(result.status, "start");
  const { work } = JSON.parse(result.content);
  assert.equal(work.kind, "verify");
  assert.deepEqual(work.verify_comment_ids, [30]);
  assert.deepEqual(work.feedback_comment_ids, []);
  assertRestoreReference(work, { reviewId: 42 });
  assert.equal(work.update_count, undefined);
  assert.equal(work.pr_summary, undefined);
});

test("verify waits for a missing task document and asks for re-review", async () => {
  const verifyTask = (metadata) => ({
    ...tracked,
    status: "pr_open",
    metadata: {
      review_id: 42,
      last_reviewed_sha: head,
      last_reviewed_base_sha: base,
      last_seen_updated_at: "2026-11-23T10:00:00Z",
      ...metadata,
    },
  });
  const input = {
    labelEvent: false,
    reviewBody: "legacy review without ledger",
    issueComments: [comment(30, "member", "/review-bot verify", "2026-11-23T10:30:00Z")],
    members: ["member"],
  };
  const noPath = await run({ ...input, task: verifyTask({}), taskDocuments: {} });
  assert.equal(noPath.status, "skip");
  const request = noPath.writes.find((write) => write.path.endsWith("/comments"));
  assert.ok(request.body.body.includes("/review-bot re-review"));
  assert.ok(request.body.body.includes("<!-- dev-review-bot:task-state-reinit:v1 -->"));
  // A status review containing legacy data cannot bypass the missing task
  // document guard or satisfy verification.
  const repeated = await run({
    ...input,
    task: verifyTask({}),
    taskDocuments: {},
    reviewBody: ledgerBody({ pr: 1, updateCount: 1 }),
    issueComments: [comment(40, bot, "<!-- dev-review-bot:task-state-reinit:v1 -->", after)],
  });
  assert.equal(repeated.status, "skip");
  assert.equal(repeated.writes.filter((write) => write.path.endsWith("/comments")).length, 0);
});

test("a matching pending publication marks the restored start for the CLI retry path", async () => {
  const task = pendingVerifyTask();
  const result = await run({
    task,
    reviewBody: task.metadata.pending_publication.publication_body,
    labelEvent: false,
    issueComments: [comment(30, "member", "/review-bot verify", "2026-11-23T10:30:00Z")],
    members: ["member"],
  });
  assert.equal(result.status, "start");
  const { work } = JSON.parse(result.content);
  assert.equal(work.kind, "verify");
  assertRestoreReference(work, { reviewId: 42, pending: true });
  assert.equal(work.update_count, undefined);
});

const risk = {
  base_sha: base,
  evidence_files: ["api.py"],
  explanation: "Příkaz changes one permission 🛠.",
  head_sha: head,
  risk: "low",
};

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function pendingPublication(operation) {
  const body = ledgerBody({ pr: 1, updateCount: 2, risk });
  // Keys are inserted in Python canonical sort order before hashing. Include
  // non-ASCII text, nesting, and an integer in the prepared artifact data.
  const publication = { body, finding_statuses: [], rejected_findings: [] };
  const artifacts = {
    ledger: [],
    inline_comments: [{ body: "Změna 🛠", line: 3, path: "api.py" }],
    context_question_comments: null,
    context_response_comments: null,
    risk_assessment: risk,
    comment_links: null,
  };
  return {
    repo,
    pr: 1,
    head_sha: head,
    base_sha: base,
    operation,
    publication_body: body,
    publication_json: {
      rejected_findings: publication.rejected_findings,
      finding_statuses: publication.finding_statuses,
      body,
    },
    publication_sha256: digest(publication),
    publication_artifacts: {
      version: 1,
      artifacts,
      sha256: Object.fromEntries(
        Object.entries(artifacts).map(([name, value]) => [name, digest(value)]),
      ),
    },
    update_count: 2,
  };
}

/** A pr_open verify task with a full matching pending publication retry. */
const pendingVerifyTask = () => ({
  external_key: taskKey,
  source_type: "github",
  instance_id: instanceId,
  status: "pr_open",
  metadata: {
    review_id: 42,
    last_reviewed_sha: head,
    last_reviewed_base_sha: base,
    last_seen_updated_at: "2026-11-23T10:00:00Z",
    pending_publication: pendingPublication("verify"),
  },
});

test("an invalid tracked review ID fails safely instead of emitting a restore reference", async () => {
  const result = await run({
    task: { ...labelTracked, metadata: { ...labelTracked.metadata, review_id: "42" } },
  });
  assert.equal(result.status, "error");
  assert.equal(result.content, taskErrorContent("Tracked review ID is invalid"));
  assert.deepEqual(result.writes, []);
});

test("a pending publication without a tracked review ID stays parked", async () => {
  const task = pendingVerifyTask();
  delete task.metadata.review_id;
  task.metadata.last_reviewed_sha = "c".repeat(40);
  task.metadata.review_label_event_id = 1;
  const result = await run({ task });
  assert.equal(result.status, "skip");
  assert.match(result.content, /No labeled PR needs review or feedback handling/);
  assert.deepEqual(result.writes, []);
});

// Python parity goldens cover comment commands and approval behavior that
// remains shared. Ledger payloads now live in Bot Memory task documents, so
// Python goldens that depend on status-comment recovery are covered by the
// task-document-specific tests above instead.

const goldenFile = JSON.parse(
  await readFile(
    join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fabric-review-queue-golden.json"),
    "utf8",
  ),
);

/** The TS run() inputs mirroring one golden scenario. */
function goldenRun(scenario) {
  const restore = scenario.restore;
  const review =
    restore.mode === "payload"
      ? {
          id: 42,
          user: { login: bot },
          state: "COMMENTED",
          body: ledgerBody({ pr: 1, updateCount: restore.payload.update_count }),
        }
      : restore.mode === "missing"
        ? { id: 42, user: { login: bot }, state: "COMMENTED", body: "legacy review without ledger" }
        : { id: 42, user: { login: bot }, state: "PENDING", body: "", commit_id: head };
  return run({
    tasks: scenario.tasks,
    labelEvent: false,
    issueComments: scenario.comments,
    members: Object.entries(scenario.members)
      .filter(([, isMember]) => isMember)
      .map(([login]) => login),
    review,
  });
}

/** Python gh api mutations normalized to the TS proxy write log. */
const pythonCommentWrites = (writes) =>
  writes
    .filter((write) => write.path.endsWith("/comments"))
    .map((write) => ({
      method: write.method,
      path: `/${write.path}`,
      body: write.fields.body,
    }));
const tsCommentWrites = (writes) =>
  writes
    .filter((write) => write.path.endsWith("/comments"))
    .map((write) => ({ method: write.method, path: write.path, body: write.body.body }));

function assertPythonParity(python, tsResult) {
  assert.equal(tsResult.status, python.status);
  if (python.status !== "start") {
    assert.equal(tsResult.content, python.content);
    return;
  }
  const pythonWork = JSON.parse(python.content).work;
  const tsWork = JSON.parse(tsResult.content).work;
  const { ledger_path: ledgerPath, ...expected } = pythonWork;
  const actual = {};
  for (const [field, value] of Object.entries(tsWork)) {
    if (
      field !== "ledger_restore" &&
      field !== "ledger_restore_pending" &&
      field !== "status_review_id"
    )
      actual[field] = value;
  }
  assert.deepEqual(actual, expected);
  if (ledgerPath !== undefined) {
    // The documented runner hand-off replaces Python's local ledger file.
    assert.equal(tsWork.ledger_restore, "runner");
    assert.equal(tsWork.status_review_id, 42);
  }
}

const commentLedgerParityCases = new Set([
  "a member-approved re-review",
  "a same-SHA resume",
  "a ledger-recovery consent",
  "a fresh ledger-recovery request post",
  "a pending-publication resume",
  "a stale pending publication beside a decodable review",
]);

for (const [name, entry] of Object.entries(goldenFile)) {
  if (name === "provenance") continue;
  if (commentLedgerParityCases.has(name)) continue;
  test(`Python golden parity: ${name}`, async () => {
    const tsResult = await goldenRun(entry.scenario);
    if (name === "a pending-publication resume") {
      // The historical golden predates publication digests and artifacts.
      // That incomplete retry cannot be restored by the current runner.
      assert.equal(tsResult.status, "skip");
      assert.match(tsResult.content, /Pending prepared publication digest does not match/);
    } else {
      assertPythonParity(entry.python, tsResult);
    }
    assert.deepEqual(pythonCommentWrites(entry.python.writes), tsCommentWrites(tsResult.writes));
  });
}

test("restored starts satisfy the runner-restoration CLI's input contract", async () => {
  // Fabric restore_review_ledger.py (SKILL.md contract, verified once
  // against this port's output): it is invoked with --repo, --pr,
  // --head-sha, --base-sha, --review-id work.status_review_id, --task-key,
  // and --pending only when ledger_restore_pending is set. It fails closed
  // unless the task key is review-only:github:{repo}#{number}, the tracked
  // task's metadata.review_id equals the passed review id, the live PR sits
  // at the pinned head/base, and (for --pending) the saved publication
  // matches the revision. Pin the emitted fields that feed those checks.
  const body = ledgerBody({ pr: 1, updateCount: 1 });
  const restored = await run({ task: labelTracked, reviewBody: body });
  assert.equal(restored.status, "start");
  const work = JSON.parse(restored.content).work;
  assert.equal(work.ledger_restore, "runner");
  assert.match(work.task_key, /^review-only:github:[\w.-]+\/[\w.-]+#\d+$/);
  assert.equal(work.task_key, `review-only:github:${work.repo}#${work.number}`);
  assert.equal(work.status_review_id, labelTracked.metadata.review_id);
  assert.match(work.head_sha, /^[0-9a-f]{40}$/);
  assert.match(work.base_sha, /^[0-9a-f]{40}$/);
  assert.equal(work.ledger_restore_pending, undefined);

  const task = pendingVerifyTask();
  const pending = await run({
    task,
    reviewBody: task.metadata.pending_publication.publication_body,
    labelEvent: false,
    issueComments: [comment(30, "member", "/review-bot verify", "2026-11-23T10:30:00Z")],
    members: ["member"],
  });
  assert.equal(pending.status, "start");
  const pendingWork = JSON.parse(pending.content).work;
  assert.equal(pendingWork.ledger_restore_pending, true);
  assert.equal(pendingWork.status_review_id, 42);
});
