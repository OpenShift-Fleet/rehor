import assert from "node:assert/strict";
import test from "node:test";
import { createPreflightRunContext } from "../dist/index.js";
import { createPopulatedRegistry } from "../dist/preflights/index.js";
import { hasNewJiraFeedback } from "../dist/preflights/jira-common/triage.js";
import {
  activeTask,
  candidateIssue,
  cleanIssueEntries,
  createTestContext,
  jsonResponse,
  pausedTask,
  tenCleanActiveTasks,
} from "./jira-fixtures.mjs";

const registry = createPopulatedRegistry();
const jiraSprint = registry.get("jira-sprint");

const runSprint = (ctx, withParams = {}) =>
  jiraSprint.run(ctx, jiraSprint.input.parse({ label: "hcc-ai-test", ...withParams }));

const cleanJiraEntry = {
  fields: { status: { name: "Code Review" }, labels: [], issuelinks: [] },
  comments: [],
};

// --- hasNewJiraFeedback (ported from test_jira_sprint_preflight.py) ---

test("new feedback detected", () => {
  const comments = [{ created: "2026-07-01T10:00:00", body: "Hey can you check this?" }];
  assert.equal(hasNewJiraFeedback(comments, "2026-06-30T10:00:00"), true);
});

test("old feedback ignored", () => {
  const comments = [{ created: "2026-06-30T08:00:00", body: "Hey can you check this?" }];
  assert.equal(hasNewJiraFeedback(comments, "2026-06-30T10:00:00"), false);
});

test("bot structured comment not feedback", () => {
  const comments = [
    {
      created: "2026-07-01T10:00:00",
      body: "### Analysis\n\n| col1 | col2 |\n|---|---|\n| a | b |",
    },
  ];
  assert.equal(hasNewJiraFeedback(comments, "2026-06-30T10:00:00"), false);
});

test("pr link not feedback", () => {
  const comments = [
    { created: "2026-07-01T10:00:00", body: "PR: https://github.com/org/repo/pull/42" },
  ];
  assert.equal(hasNewJiraFeedback(comments, "2026-06-30T10:00:00"), false);
});

test("empty comments", () => {
  assert.equal(hasNewJiraFeedback([], "2026-06-30T10:00:00"), false);
});

test("same-minute-after last_addressed detected", () => {
  // Regression for RHCLOUD-53177: full-resolution comparison must catch a
  // comment posted seconds after last_addressed within the same minute.
  const comments = [
    { created: "2026-11-10T08:59:41.053+0000", body: "can you read it and implement it?" },
  ];
  assert.equal(hasNewJiraFeedback(comments, "2026-11-10T08:59:05.470894+00:00"), true);
});

test("same-minute-before last_addressed ignored", () => {
  const comments = [
    { created: "2026-11-10T08:59:05.053+0000", body: "can you read it and implement it?" },
  ];
  assert.equal(hasNewJiraFeedback(comments, "2026-11-10T08:59:41.470894+00:00"), false);
});

// --- run() decision logic (ported, params instead of env) ---

test("no active tasks and no candidates returns skip", async () => {
  const ctx = createTestContext({ tasks: [], search: async () => [] });
  const result = await runSprint(ctx);
  assert.equal(result.status, "skip");
  assert.match(result.content, /No eligible work/);
});

// Sanitized Dec 2 interrupted-resume shape: blocker lives in current task
// metadata. A metadata-only update need not have stamped last_addressed.
test("unchanged blocked Jira resume is paced and new Jira feedback still starts", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-02T10:15:00Z") });
  const task = activeTask({
    external_key: "TEST-1",
    last_addressed: null,
    metadata: { blockers: ["Xvfb missing"] },
  });
  const run = (task, comments = []) =>
    runSprint(
      createTestContext({
        instanceId: "framework-blocked-retry",
        tasks: [task],
        issues: { "TEST-1": { ...cleanJiraEntry, comments } },
        search: async () => [],
      }),
      { blocked_retry_minutes: 120 },
    );
  assert.match((await run(task)).content, /### INTERRUPTED/);
  assert.equal((await run(task)).status, "skip");
  t.mock.timers.tick(120 * 60_000);
  assert.match((await run(task)).content, /### INTERRUPTED/);
  const comment = {
    author: { displayName: "Reviewer" },
    created: "2026-12-02T10:10:00Z",
    body: "New guidance",
  };
  assert.match((await run(task, [comment])).content, /### INTERRUPTED/);
  assert.equal((await run(task, [comment])).status, "skip");
  assert.match(
    (await run({ ...task, last_addressed: "2026-12-02T10:00:00Z" }, [comment])).content,
    /### JIRA FEEDBACK/,
  );
  assert.match(
    (await run({ ...task, metadata: { blockers: ["different missing tool"] } })).content,
    /### INTERRUPTED/,
  );
});

test("no active tasks with candidates returns start", async () => {
  const ctx = createTestContext({
    tasks: [],
    repos: { "my-repo": { upstream: "https://github.com/org/my-repo" } },
    search: async () => [
      candidateIssue("TEST-1", {
        summary: "Fix bug",
        labels: ["hcc-ai-test", "repo:my-repo"],
        description: "Fix it",
      }),
    ],
  });
  const result = await runSprint(ctx);
  assert.equal(result.status, "start");
  assert.match(result.content, /TEST-1/);
  assert.match(result.content, /### New Work Candidates \(1\)/);
  assert.match(result.content, /-> Top pick: TEST-1 repos=my-repo/);
});

// --- pickup label display (RHCLOUD-53222/53224 wasted cycles) ---

test("candidate with the bot label shows a verified pickup_label line", async () => {
  const ctx = createTestContext({
    tasks: [],
    repos: { "my-repo": { upstream: "https://github.com/org/my-repo" } },
    search: async () => [
      candidateIssue("TEST-20", {
        summary: "Labeled sprint work",
        labels: ["hcc-ai-test", "repo:my-repo", "Security"],
        description: "Fix it",
      }),
    ],
  });
  const result = await runSprint(ctx);
  assert.equal(result.status, "start");
  assert.match(result.content, /pickup_label: hcc-ai-test \(verified by preflight Jira search/);
  assert.match(result.content, /labels: Security/);
  assert.doesNotMatch(result.content, /labels: hcc-ai-test/);
});

test("candidate without the bot label shows no pickup_label line", async () => {
  const ctx = createTestContext({
    tasks: [],
    repos: { "my-repo": { upstream: "https://github.com/org/my-repo" } },
    search: async () => [
      candidateIssue("TEST-21", {
        summary: "Unlabeled sprint work",
        labels: ["repo:my-repo", "Security"],
        description: "Fix it",
      }),
    ],
  });
  const result = await runSprint(ctx);
  assert.equal(result.status, "start");
  assert.doesNotMatch(result.content, /pickup_label/);
});

test("active task with feedback returns start", async () => {
  // Comments arrive through the paginated comment endpoint and are merged
  // into fields.comment.comments by the client (the Python legacy
  // top-level/fields.comment.comments paths are the same merge now).
  const ctx = createTestContext({
    tasks: [
      activeTask({
        external_key: "TEST-2",
        status: "pr_open",
        last_addressed: "2026-06-30T10:00:00",
        metadata: { prs: [{ repo: "my-repo", number: 1, host: "github" }] },
      }),
    ],
    issues: {
      "TEST-2": {
        fields: { status: { name: "In Progress" }, labels: [], issuelinks: [] },
        comments: [
          {
            created: "2026-07-01T10:00:00",
            body: "Can you check this?",
            author: { displayName: "Human" },
          },
        ],
      },
    },
  });
  const result = await runSprint(ctx);
  assert.equal(result.status, "start");
  assert.match(result.content, /JIRA FEEDBACK/);
  assert.match(result.content, /jira_comments \(1, newest first\)/);
  assert.match(result.content, /Can you check this\?/);
});

test("active task with feedback records jira state on the run context", async () => {
  const ctx = createTestContext({
    tasks: [
      activeTask({
        external_key: "TEST-2",
        status: "pr_open",
        last_addressed: "2026-06-30T10:00:00",
        metadata: { prs: [{ repo: "my-repo", number: 1, host: "github" }] },
      }),
    ],
    issues: {
      "TEST-2": {
        fields: { status: { name: "In Progress" }, labels: [], issuelinks: [] },
        comments: [
          {
            created: "2026-07-01T10:00:00",
            body: "Can you check this?",
            author: { displayName: "Human" },
          },
        ],
      },
    },
  });
  await runSprint(ctx);
  assert.deepEqual(ctx.state.get("jira"), { feedback: 1, interrupted: 0 });
});

test("active tasks all clean, no candidates returns skip", async () => {
  const ctx = createTestContext({
    tasks: [
      activeTask({
        external_key: "TEST-3",
        status: "pr_open",
        last_addressed: "2026-07-01T12:00:00",
        metadata: { prs: [{ repo: "my-repo", number: 1, host: "github" }] },
      }),
    ],
    issues: { "TEST-3": cleanJiraEntry },
    search: async () => [],
  });
  const result = await runSprint(ctx);
  assert.equal(result.status, "skip");
  assert.match(result.content, /No eligible work/);
  assert.match(result.content, /### CLEAN \(1\)/);
});

test("active tasks all clean with candidates returns start", async () => {
  const ctx = createTestContext({
    tasks: [
      activeTask({
        external_key: "TEST-3",
        status: "pr_open",
        last_addressed: "2026-07-01T12:00:00",
        metadata: { prs: [{ repo: "my-repo", number: 1, host: "github" }] },
      }),
    ],
    issues: { "TEST-3": cleanJiraEntry },
    repos: { "my-repo": { upstream: "https://github.com/org/my-repo" } },
    search: async () => [
      candidateIssue("TEST-99", {
        summary: "New feature",
        labels: ["hcc-ai-test", "repo:my-repo"],
        description: "Build it",
      }),
    ],
  });
  const result = await runSprint(ctx);
  assert.equal(result.status, "start");
  assert.match(result.content, /TEST-99/);
});

test("at capacity with investigation tickets returns start", async () => {
  const ctx = createTestContext({
    tasks: tenCleanActiveTasks(),
    issues: cleanIssueEntries(),
    search: async (jql) =>
      jql.includes("needs-investigation")
        ? [
            candidateIssue("TEST-4", {
              summary: "Investigate outage",
              labels: ["hcc-ai-test", "needs-investigation"],
              description: "Look into it",
            }),
          ]
        : [],
  });
  const result = await runSprint(ctx);
  assert.equal(result.status, "start");
  assert.match(result.content, /Investigation/);
  assert.match(result.content, /### Investigation Candidates \(at capacity 10\/10\)/);
});

test("at capacity without investigation tickets returns skip", async () => {
  const ctx = createTestContext({
    tasks: tenCleanActiveTasks(),
    issues: cleanIssueEntries(),
    search: async () => [],
  });
  const result = await runSprint(ctx);
  assert.equal(result.status, "skip");
  assert.match(result.content, /capacity/i);
  assert.match(result.content, /At capacity \(10\/10\), no investigation tickets/);
});

test("candidates without repo labels return skip", async () => {
  // The RHCLOUD-48805 fix: candidates exist but none have repo: labels.
  const ctx = createTestContext({
    tasks: [],
    search: async () => [
      candidateIssue("RHCLOUD-48805", {
        summary: "No repo label ticket",
        labels: ["hcc-ai-framework"],
        description: "Missing repo label",
      }),
    ],
  });
  const result = await runSprint(ctx);
  assert.equal(result.status, "skip");
  assert.match(result.content, /lack repo: labels/);
});

test("mixed candidates only start with repos", async () => {
  const ctx = createTestContext({
    tasks: [],
    repos: { "my-repo": { upstream: "https://github.com/org/my-repo" } },
    search: async () => [
      candidateIssue("TEST-10", {
        summary: "Has repo",
        labels: ["hcc-ai-test", "repo:my-repo"],
        description: "Fix it",
      }),
      candidateIssue("TEST-11", {
        summary: "No repo",
        labels: ["hcc-ai-test"],
        description: "Missing label",
      }),
    ],
  });
  const result = await runSprint(ctx);
  assert.equal(result.status, "start");
  assert.match(result.content, /TEST-10/);
  assert.doesNotMatch(result.content, /### New Work Candidates[\s\S]*TEST-11/);
  assert.match(result.content, /-> 1 with matching repos, 1 without/);
});

test("interrupted task returns start", async () => {
  const ctx = createTestContext({
    tasks: [activeTask({ external_key: "TEST-5", metadata: { last_step: "implemented" } })],
    issues: { "TEST-5": cleanJiraEntry },
  });
  const result = await runSprint(ctx);
  assert.equal(result.status, "start");
  assert.match(result.content, /INTERRUPTED/);
});

// --- interrupted blocked-task cooldown (CCXDEV-17030 regression) ---

test("interrupted blocked task recently addressed waits", async () => {
  const recently = new Date(Date.now() - 60_000).toISOString();
  const ctx = createTestContext({
    tasks: [
      activeTask({
        external_key: "TEST-5",
        last_addressed: recently,
        metadata: { last_step: "assessment_blocked", blockers: ["prod SBOM copy Forbidden"] },
      }),
    ],
    issues: { "TEST-5": cleanJiraEntry },
    search: async () => [],
  });
  const result = await runSprint(ctx);
  assert.equal(result.status, "skip");
  assert.doesNotMatch(result.content, /INTERRUPTED/);
  assert.match(result.content, /CLEAN/);
});

test("interrupted blocked task with stale last_addressed retries", async () => {
  const stale = new Date(Date.now() - 45 * 60_000).toISOString();
  const ctx = createTestContext({
    tasks: [
      activeTask({
        external_key: "TEST-5",
        last_addressed: stale,
        metadata: { last_step: "assessment_blocked", blockers: ["prod SBOM copy Forbidden"] },
      }),
    ],
    issues: { "TEST-5": cleanJiraEntry },
  });
  const result = await runSprint(ctx);
  assert.equal(result.status, "start");
  assert.match(result.content, /INTERRUPTED/);
});

test("interrupted unblocked task recently addressed resumes immediately", async () => {
  const recently = new Date(Date.now() - 60_000).toISOString();
  const ctx = createTestContext({
    tasks: [
      activeTask({
        external_key: "TEST-5",
        last_addressed: recently,
        metadata: { last_step: "implemented" },
      }),
    ],
    issues: { "TEST-5": cleanJiraEntry },
  });
  const result = await runSprint(ctx);
  assert.equal(result.status, "start");
  assert.match(result.content, /INTERRUPTED/);
});

test("interrupted_retry_minutes parameter overrides the cooldown", async () => {
  const stale = new Date(Date.now() - 45 * 60_000).toISOString();
  const tasks = [
    activeTask({
      external_key: "TEST-5",
      last_addressed: stale,
      metadata: { last_step: "assessment_blocked", blockers: ["prod SBOM copy Forbidden"] },
    }),
  ];
  const longCooldown = createTestContext({
    tasks,
    issues: { "TEST-5": cleanJiraEntry },
    search: async () => [],
  });
  const stillWaiting = await runSprint(longCooldown, { interrupted_retry_minutes: 60 });
  assert.equal(stillWaiting.status, "skip");

  const defaultCooldown = createTestContext({ tasks, issues: { "TEST-5": cleanJiraEntry } });
  const dueNow = await runSprint(defaultCooldown, { interrupted_retry_minutes: 30 });
  assert.equal(dueNow.status, "start");
  assert.match(dueNow.content, /INTERRUPTED/);
});

// --- candidate query construction ---

test("sprint candidate queries run unassigned, bot-assigned, then backlog", async () => {
  const jqls = [];
  const ctx = createTestContext({
    tasks: [],
    search: async (jql) => {
      jqls.push(jql);
      return [];
    },
  });
  const result = await runSprint(ctx, { email: "bot@test.com", include_backlog: true });
  assert.equal(result.status, "skip");
  const statusList = '"New", "Backlog", "Refinement", "To Do"';
  assert.deepEqual(jqls, [
    `labels = hcc-ai-test AND sprint in openSprints() AND assignee is EMPTY AND status IN (${statusList}) ORDER BY priority DESC, created ASC`,
    `labels = hcc-ai-test AND sprint in openSprints() AND assignee = "bot@test.com" AND status IN (${statusList}) ORDER BY priority DESC, created ASC`,
    `labels = hcc-ai-test AND (assignee is EMPTY OR assignee = "bot@test.com") AND status IN (${statusList}) AND (sprint is EMPTY OR sprint not in openSprints()) ORDER BY priority DESC, created ASC`,
  ]);
});

test("sprint skips bot-assigned and backlog queries without email or backlog flag", async () => {
  const jqls = [];
  const ctx = createTestContext({
    tasks: [],
    search: async (jql) => {
      jqls.push(jql);
      return [];
    },
  });
  await runSprint(ctx);
  assert.equal(jqls.length, 1);
  assert.match(jqls[0], /sprint in openSprints\(\) AND assignee is EMPTY/);
});

// --- deployment-provided bot identity (BOT_JIRA_EMAIL default) ---

test("explicit with.email takes precedence over the deployment-provided identity", async () => {
  // Behavior, not query text: each search only answers the identity it is
  // asked for, so which candidate is found proves which identity won.
  const searchFor = (identity) => async (jql) =>
    jql.includes(identity)
      ? [
          candidateIssue("TEST-9", {
            summary: "Bot-assigned work",
            labels: ["hcc-ai-test", "repo:my-repo"],
            description: "Already ours",
          }),
        ]
      : [];

  const declaredCtx = createTestContext({
    tasks: [],
    jiraEmail: "deployed@example.invalid",
    repos: { "my-repo": { upstream: "https://github.com/org/my-repo" } },
    search: searchFor("declared@example.invalid"),
  });
  const declared = await runSprint(declaredCtx, { email: "declared@example.invalid" });
  assert.equal(declared.status, "start");
  assert.match(declared.content, /TEST-9/);

  // A blank (whitespace-only) declaration means absent, so the
  // deployment-provided identity applies instead of a blank winner.
  const blankCtx = createTestContext({
    tasks: [],
    jiraEmail: "deployed@example.invalid",
    repos: { "my-repo": { upstream: "https://github.com/org/my-repo" } },
    search: searchFor("deployed@example.invalid"),
  });
  const blank = await runSprint(blankCtx, { email: " " });
  assert.equal(blank.status, "start");
  assert.match(blank.content, /TEST-9/);
});

test("bot-assigned intake starts on a bot-assigned sprint candidate via the default identity", async () => {
  // Behavior, not query text: only the bot-assigned sprint search returns
  // a repo-labeled candidate, so a start proves the fallback query ran.
  const ctx = createTestContext({
    tasks: [],
    jiraEmail: "bot@example.invalid",
    repos: { "my-repo": { upstream: "https://github.com/org/my-repo" } },
    search: async (jql) =>
      jql.includes("bot@example.invalid")
        ? [
            candidateIssue("TEST-7", {
              summary: "Bot-assigned work",
              labels: ["hcc-ai-test", "repo:my-repo"],
              description: "Already ours",
            }),
          ]
        : [],
  });
  const result = await runSprint(ctx);
  assert.equal(result.status, "start");
  assert.match(result.content, /### New Work Candidates \(1\)/);
  assert.match(result.content, /TEST-7/);
});

test("backlog intake includes bot-assigned tickets via the default identity", async () => {
  // Only the backlog query (sprint is EMPTY / not in openSprints) returns
  // a candidate; the bot-assigned disjunction must let it through.
  const ctx = createTestContext({
    tasks: [],
    jiraEmail: "bot@example.invalid",
    repos: { "my-repo": { upstream: "https://github.com/org/my-repo" } },
    search: async (jql) =>
      jql.includes("sprint is EMPTY") && jql.includes("bot@example.invalid")
        ? [
            candidateIssue("TEST-8", {
              summary: "Backlog work",
              labels: ["hcc-ai-test", "repo:my-repo"],
              description: "From the backlog",
            }),
          ]
        : [],
  });
  const result = await runSprint(ctx, { include_backlog: true });
  assert.equal(result.status, "start");
  assert.match(result.content, /TEST-8/);
});

test("unassigned-only search is preserved without a usable identity anywhere", async () => {
  const jqls = [];
  const ctx = createTestContext({
    tasks: [],
    search: async (jql) => {
      jqls.push(jql);
      return [];
    },
  });
  const result = await runSprint(ctx, { include_backlog: true });
  assert.equal(result.status, "skip");
  assert.equal(jqls.length, 2);
  assert.ok(jqls.every((jql) => !jql.includes("assignee =")));
});

test("feedback buried under many newer bot comments starts with the feedback visible", async () => {
  // Classification reads the full paginated comment history, so a human
  // comment followed by 35 structured bot comments (more than the 30-newest
  // rendering cap) still classifies as feedback, and the bounded prompt
  // selection keeps that triggering feedback visible in the start prompt.
  const botStatusComment = (minutes) => ({
    created: `2026-07-01T10:${String(minutes).padStart(2, "0")}:00`,
    body: "### Cycle status\n| step | state |\n| --- | --- |\n| build | ok |",
    author: { displayName: "rehor-bot" },
  });
  const comments = [
    { created: "2026-06-29T09:00:00", body: "earlier note", author: { displayName: "Human" } },
    {
      created: "2026-07-01T09:00:00",
      body: "Please fix the flaky test",
      author: { displayName: "Human" },
    },
    ...Array.from({ length: 35 }, (_unused, index) => botStatusComment(index)),
  ];
  const ctx = createTestContext({
    tasks: [
      activeTask({
        external_key: "TEST-2",
        status: "pr_open",
        last_addressed: "2026-06-30T00:00:00",
        metadata: { prs: [{ repo: "my-repo", number: 1, host: "github" }] },
      }),
    ],
    issues: {
      "TEST-2": {
        fields: { status: { name: "In Progress" }, labels: [], issuelinks: [] },
        comments,
      },
    },
  });
  const result = await runSprint(ctx);
  assert.equal(result.status, "start");
  assert.match(result.content, /### JIRA FEEDBACK \(1\)/);
  assert.match(result.content, /Please fix the flaky test/);
  assert.match(result.content, /jira_comments \(11, newest first\)/);
  assert.doesNotMatch(result.content, /truncated/);
});

// --- execution-error mapping (adapted from the missing-instance/unavailable paths) ---

test("jira failures map to an error result, never a silent skip", async () => {
  const ctx = createPreflightRunContext({
    instanceId: "test-instance",
    memory: { baseUrl: "http://memory.test", fetch: async () => jsonResponse({ items: [] }) },
    jira: {
      baseUrl: "https://proxy.test",
      fetch: async () => jsonResponse({ error: "boom" }, 500),
    },
  });
  const result = await runSprint(ctx);
  assert.equal(result.status, "error");
  assert.match(result.content, /500/);
});

test("jira preflight without a wired jira client returns an error result", async () => {
  const ctx = createPreflightRunContext({
    instanceId: "test-instance",
    memory: { baseUrl: "http://memory.test", fetch: async () => jsonResponse({ items: [] }) },
  });
  const result = await runSprint(ctx);
  assert.equal(result.status, "error");
  assert.match(result.content, /jira client not wired/);
});

// --- paused tasks never start from preflight (REHOR-289, Framework 90677/90681) ---
//
// Sanitized Framework incident shape: the sprint candidate search re-offers
// a Jira ticket that stays New while the bot's task for it is paused, so
// identical prompts launch repeat sessions that only recheck the same
// unchanged prerequisites. Maintainer design: paused tasks must not show
// in new work at all and never emit a start signal — the shared getTasks
// listing excludes them, and splitPausedCandidates checks unmatched
// candidate keys with the all-status getTaskByKey lookup so a paused
// task's ticket is neither offered nor registered as a new task. The only
// wake path is a human unpause in the dashboard.

const pausedWorkTask = (overrides = {}) =>
  pausedTask({
    external_key: "TEST-P",
    repo: "my-repo",
    last_addressed: "2026-12-04T09:27:00Z",
    paused_reason: "psimon: waiting for chrome.locale deployment",
    metadata: { blockers: ["chrome.locale not deployed to the test environment"] },
    ...overrides,
  });

const pausedWorkCandidate = (fields = {}) =>
  candidateIssue("TEST-P", {
    summary: "Adopt the shared useChromeLocale() hook",
    labels: ["hcc-ai-test", "repo:my-repo"],
    description: "Do not start until the prerequisites are deployed.",
    ...fields,
  });

const unrelatedCandidate = () =>
  candidateIssue("TEST-U", {
    summary: "Unrelated eligible work",
    labels: ["hcc-ai-test", "repo:other-repo"],
    description: "Independent work",
  });

const exclusionContext = (instanceId, tasks, search) =>
  createTestContext({
    instanceId,
    tasks,
    repos: {
      "my-repo": { upstream: "https://github.com/org/my-repo" },
      "other-repo": { upstream: "https://github.com/org/other-repo" },
    },
    search,
  });

test("paused-only candidates: preflight skips — no offer, no launch", async () => {
  const run = () =>
    runSprint(
      exclusionContext("framework-paused-exclusion-only", [pausedWorkTask()], async () => [
        pausedWorkCandidate(),
      ]),
    );
  // Every cycle skips — exclusion by design, not a retry window.
  for (const _cycle of [1, 2, 3]) {
    const result = await run();
    assert.equal(result.status, "skip");
    assert.doesNotMatch(result.content, /New Work Candidates/);
    assert.doesNotMatch(result.content, /Top pick/);
    assert.match(result.content, /No eligible work candidates in sprint\/backlog/);
    assert.match(result.content, /1 paused candidate\(s\) excluded by design.*TEST-P/s);
  }
});

test("paused-only candidates stay excluded even after the blocked-retry window expires", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-04T09:31:00Z") });
  const run = () =>
    runSprint(
      exclusionContext("framework-paused-exclusion-window", [pausedWorkTask()], async () => [
        pausedWorkCandidate(),
      ]),
      { blocked_retry_minutes: 120 },
    );
  assert.equal((await run()).status, "skip");
  // Window expiry must NOT re-offer a paused candidate: the veto is not
  // the #720 pacing.
  t.mock.timers.tick(120 * 60_000);
  const afterWindow = await run();
  assert.equal(afterWindow.status, "skip");
  assert.match(afterWindow.content, /1 paused candidate\(s\) excluded by design/);
});

test("paused and active candidates: only the active candidate is offered and starts", async () => {
  const result = await runSprint(
    exclusionContext("framework-paused-exclusion-mixed", [pausedWorkTask()], async () => [
      pausedWorkCandidate(),
      unrelatedCandidate(),
    ]),
  );
  assert.equal(result.status, "start");
  assert.match(result.content, /### New Work Candidates \(1\)/);
  assert.match(result.content, /-> Top pick: TEST-U repos=other-repo/);
  // The paused candidate's body is gone from the candidate section.
  assert.doesNotMatch(result.content, /Adopt the shared useChromeLocale/);
  assert.match(result.content, /1 paused candidate\(s\) excluded by design.*TEST-P/s);
});

test("a task unpaused in the dashboard is offered again — the only wake path", async () => {
  const ctx = (tasks) =>
    exclusionContext("framework-paused-exclusion-wake", tasks, async () => [pausedWorkCandidate()]);
  assert.equal((await runSprint(ctx([pausedWorkTask()]))).status, "skip");
  // The human unpause lands in the dashboard: the task is active again
  // (pr_open with an open PR) and the same ticket is offered as normal
  // new work — no trace of the exclusion.
  const revived = await runSprint(
    ctx([
      activeTask({
        external_key: "TEST-P",
        repo: "my-repo",
        status: "pr_open",
        last_addressed: "2026-12-07T09:00:00Z",
        metadata: { prs: [{ repo: "my-repo", number: 7, host: "github" }] },
      }),
    ]),
  );
  assert.equal(revived.status, "start");
  assert.match(revived.content, /### New Work Candidates \(1\)/);
  assert.match(revived.content, /-> Top pick: TEST-P repos=my-repo/);
  assert.doesNotMatch(revived.content, /excluded by design/);
});

test("fresh human feedback on a paused task does not surface or start it", async () => {
  const human = {
    author: { displayName: "Petr Simon" },
    created: "2026-12-04T09:40:00Z",
    body: "you can start",
  };
  const run = (withParams) =>
    runSprint(
      exclusionContext("framework-paused-exclusion-feedback", [pausedWorkTask()], async () => [
        pausedWorkCandidate({ comment: { comments: [human] } }),
      ]),
      withParams,
    );
  // Without the retry option and with it: the fresh comment never becomes
  // an offer — the paced-offer wake path is gone under exclusion.
  for (const withParams of [{}, { blocked_retry_minutes: 120 }]) {
    const result = await run(withParams);
    assert.equal(result.status, "skip");
    assert.doesNotMatch(result.content, /New Work Candidates/);
    assert.doesNotMatch(result.content, /you can start/);
    assert.match(result.content, /1 paused candidate\(s\) excluded by design/);
  }
});

test("paused task with fresh Jira feedback never starts through active-task triage", async () => {
  // The veto is decision-level, not just candidate-list filtering: even a
  // paused task whose ticket carries fresh human feedback (the strongest
  // non-candidate start trigger) is not triaged, not offered, not started.
  const human = {
    author: { displayName: "Petr Simon" },
    created: "2026-12-07T10:00:00Z",
    body: "the registry version is published now",
  };
  const result = await runSprint(
    createTestContext({
      instanceId: "framework-paused-exclusion-triage-veto",
      tasks: [pausedWorkTask()],
      issues: { "TEST-P": { ...cleanJiraEntry, comments: [human] } },
      search: async () => [],
    }),
    { blocked_retry_minutes: 120 },
  );
  assert.equal(result.status, "skip");
  assert.doesNotMatch(result.content, /JIRA FEEDBACK/);
  assert.doesNotMatch(result.content, /INTERRUPTED/);
  assert.doesNotMatch(result.content, /registry version is published/);
});

// --- runner-paused rows (REHOR-289, nxtcm ui-config / FCN-861 incident) ---
//
// Sanitized incident shape: the pause was written through the runner
// task_update tool, which set paused_reason while the status stayed
// 'in_progress'. Every status-based exclusion passed the row through, so
// the active-task triage kept re-offering the "paused" task as INTERRUPTED
// work and cycles rechecked the same blocker. A lingering paused_reason
// now pauses the row equally; only the dashboard unpause (which clears
// the reason and restores the status) revives it.

const runnerPausedTask = (overrides = {}) =>
  activeTask({
    external_key: "TEST-R",
    repo: "my-repo",
    last_addressed: "2026-12-08T21:28:57Z",
    paused_reason: "CT/E2E blocked: Chromium headless shell revision 1234 missing",
    metadata: { blockers: ["Chromium headless shell unavailable"] },
    ...overrides,
  });

const runnerPausedCandidate = (fields = {}) =>
  candidateIssue("TEST-R", {
    summary: "Restore unit test coverage",
    labels: ["hcc-ai-test", "repo:my-repo"],
    description: "Coverage work gated on an accessible browser.",
    ...fields,
  });

test("runner-paused task (in_progress + paused_reason) never reaches active-task triage", async () => {
  const human = {
    author: { displayName: "Petr Simon" },
    created: "2026-12-08T22:10:00Z",
    body: "any update?",
  };
  const run = () =>
    runSprint(
      createTestContext({
        instanceId: "nxtcm-runner-paused-triage",
        tasks: [runnerPausedTask()],
        issues: { "TEST-R": { ...cleanJiraEntry, comments: [human] } },
        search: async () => [],
      }),
    );
  // Every cycle skips: the row is gone from the listing, so no feedback,
  // interrupted, or blocked-retry path can re-offer it.
  for (const _cycle of [1, 2, 3]) {
    const result = await run();
    assert.equal(result.status, "skip");
    assert.doesNotMatch(result.content, /JIRA FEEDBACK/);
    assert.doesNotMatch(result.content, /INTERRUPTED/);
    assert.doesNotMatch(result.content, /any update\?/);
    assert.match(result.content, /No active tasks/);
  }
});

test("runner-paused task's ticket stays withheld from candidate offers", async () => {
  const result = await runSprint(
    exclusionContext("nxtcm-runner-paused-candidate", [runnerPausedTask()], async () => [
      runnerPausedCandidate(),
    ]),
  );
  assert.equal(result.status, "skip");
  assert.doesNotMatch(result.content, /New Work Candidates/);
  assert.match(result.content, /1 paused candidate\(s\) excluded by design.*TEST-R/s);
});

test("a runner-paused task unpaused in the dashboard is offered again — the only wake path", async () => {
  const ctx = (tasks) =>
    exclusionContext("nxtcm-runner-paused-wake", tasks, async () => [runnerPausedCandidate()]);
  assert.equal((await runSprint(ctx([runnerPausedTask()]))).status, "skip");
  // The human unpause lands in the dashboard: paused_reason is cleared and
  // the status restored, so the row is active again and the same ticket is
  // offered as normal new work — no trace of the exclusion.
  const revived = await runSprint(
    ctx([
      activeTask({
        external_key: "TEST-R",
        repo: "my-repo",
        status: "pr_open",
        last_addressed: "2026-12-09T09:00:00Z",
        metadata: { prs: [{ repo: "my-repo", number: 9, host: "github" }] },
      }),
    ]),
  );
  assert.equal(revived.status, "start");
  assert.match(revived.content, /### New Work Candidates \(1\)/);
  assert.match(revived.content, /-> Top pick: TEST-R repos=my-repo/);
  assert.doesNotMatch(revived.content, /excluded by design/);
});

test("active blocked-task resume pacing (#720) is unchanged by the paused veto", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-04T09:31:00Z") });
  const blocked = activeTask({
    external_key: "TEST-A",
    last_addressed: null,
    metadata: { blockers: ["Xvfb missing"] },
  });
  const run = () =>
    runSprint(
      createTestContext({
        instanceId: "framework-paused-exclusion-720",
        tasks: [blocked, pausedWorkTask()],
        issues: { "TEST-A": { ...cleanJiraEntry, comments: [] } },
        repos: { "my-repo": { upstream: "https://github.com/org/my-repo" } },
        search: async () => [pausedWorkCandidate()],
      }),
      { blocked_retry_minutes: 120 },
    );
  // First cycle: the active blocked resume starts through INTERRUPTED;
  // the paused candidate is never offered alongside it.
  const first = await run();
  assert.equal(first.status, "start");
  assert.match(first.content, /### INTERRUPTED/);
  // Second cycle: the unchanged blocked resume is paced (#720) and the
  // paused candidate stays excluded — no start from either path.
  const second = await run();
  assert.equal(second.status, "skip");
  assert.doesNotMatch(second.content, /INTERRUPTED/);
  assert.match(second.content, /1 paused candidate\(s\) excluded by design/);
  // Window expiry reoffers the active blocked resume — pacing, not veto.
  t.mock.timers.tick(120 * 60_000);
  assert.match((await run()).content, /### INTERRUPTED/);
});

test("at capacity, paused tasks are excluded from investigation candidates", async () => {
  const result = await runSprint(
    createTestContext({
      instanceId: "framework-paused-exclusion-capacity",
      tasks: [...tenCleanActiveTasks(), pausedWorkTask()],
      issues: cleanIssueEntries(),
      search: async () => [pausedWorkCandidate({ labels: ["hcc-ai-test", "needs-investigation"] })],
    }),
  );
  assert.equal(result.status, "skip");
  assert.match(result.content, /At capacity \(10\/10\), no investigation tickets/);
  assert.match(result.content, /1 paused candidate\(s\) excluded by design/);
});

test("a paused candidate without repo labels is filtered from the candidate list entirely", async () => {
  const result = await runSprint(
    exclusionContext("framework-paused-exclusion-no-repo", [pausedWorkTask()], async () => [
      pausedWorkCandidate({ labels: ["hcc-ai-test"] }),
    ]),
  );
  assert.equal(result.status, "skip");
  // Not listed as merely lacking a repo: label — excluded outright.
  assert.doesNotMatch(result.content, /lack repo: labels/);
  assert.match(result.content, /1 paused candidate\(s\) excluded by design/);
});
