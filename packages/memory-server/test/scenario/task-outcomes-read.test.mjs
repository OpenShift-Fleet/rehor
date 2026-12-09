import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { readonlyUrl } from "../contract/urls.mjs";
import { assertRestTimestamp, connect, request } from "./client.mjs";

const path = "/api/task-outcomes";
const repoA = "outcomes-read/app";
const repoB = "outcomes-read/backend";
const repos = `repo=${repoA}&repo=${repoB}`;
const reportRef = `https://github.example.test/${repoA}/pull/5`;
const fact = (reference, fields = {}) => ({
  source: "GitHub",
  reference,
  resolution: "accepted",
  disposition: "Merged",
  reason: "Verified",
  ...fields,
});

async function get(route, status, headers, base) {
  const response = await request("GET", `${path}/${route}`, undefined, headers, base);
  assert.equal(response.status, status, `${route} on ${base ?? "main"}`);
  assert.match(response.headers.get("content-type"), /^application\/json(?:;|$)/);
  return response.json();
}

function withoutFreshness(body) {
  const { freshness, ...rest } = body;
  if (freshness) {
    assertRestTimestamp(freshness.generatedAt);
    assert.ok(Math.abs(Date.now() - Date.parse(freshness.generatedAt)) < 60_000);
  }
  return rest;
}

async function read(route, status = 200) {
  const body = await get(route, status);
  const readonly = await get(
    route,
    status,
    { "X-API-Key": process.env.READONLY_API_KEY },
    readonlyUrl,
  );
  assert.equal(Boolean(readonly.freshness), Boolean(body.freshness));
  assert.deepEqual(withoutFreshness(readonly), withoutFreshness(body));
  return body;
}

describe("task-outcome REST scenarios", { skip: process.env.CONTRACT_WRITES !== "1" }, () => {
  let mcp, accepted, rejected, unreported, wip, month;
  async function tool(name, args) {
    const result = await mcp.call(name, args);
    assert.equal(result.isError, false, JSON.stringify(result.content));
    return result.structuredContent;
  }

  const add = (name, fields) =>
    tool("task_add", {
      external_key: `outcomes-read-${name}`,
      branch: "bot/outcomes-read",
      instance_id: "outcomes-read",
      repo: repoA,
      status: "done",
      ...fields,
    });
  const update = ({ external_key }, fields) => tool("task_update", { external_key, ...fields });
  const report = ({ external_key }, evidence, fields) =>
    tool("task_outcome_report", { external_key, artifacts: [], evidence, notes: null, ...fields });

  before(async () => {
    assert.ok(process.env.READONLY_API_KEY, "READONLY_API_KEY is required");
    mcp = await connect();
    accepted = await add("accepted", { repo: "outcomes-read/fork" });
    const { outcome } = await report(
      accepted,
      [fact(reportRef, { disposition: "Won't Do" }), fact(reportRef)],
      {
        artifacts: [
          { type: "github_pr", url: reportRef },
          { type: "github_pr", url: `https://github.example.test/${repoB}/pull/8` },
        ],
      },
    );
    month = outcome.reportedAt.slice(0, 7);
    rejected = await add("rejected", { repo: repoB });
    await report(rejected, [
      fact(rejected.external_key, { resolution: "rejected", reason: "Closed" }),
    ]);
    const obsolete = await add("obsolete", { repo: repoB });
    await report(obsolete, [
      fact(obsolete.external_key, {
        disposition: "Obsolete",
        reason: "Superseded",
        source: "Jira",
      }),
    ]);
    for (const category of ["grooming", "monitoring"]) {
      const task = await add(category, { category });
      await report(task, [fact(task.external_key)]);
    }
    unreported = await add("unreported");
    wip = await add("wip", { status: "paused", repo: repoB });
    for (const task of [unreported, wip]) {
      await update(task, { last_addressed: "2025-01-31T23:59:59.999999Z" });
    }
  });
  after(() => mcp?.close());

  test("summary counts delivery and grooming separately, including multi-repo no-ops", async () => {
    const body = await read(`summary?${repos}`);
    const groomingOutcomes = {
      acceptedCount: 1,
      rejectedCount: 0,
      obsoleteCount: 0,
      inconclusiveCount: 0,
      unreportedCount: 0,
      wipCount: 0,
    };
    assert.deepEqual(body.summary, {
      acceptanceRate: 1 / 3,
      outcomeCoverage: 3 / 4,
      taskCount: 7,
      deliveryTaskCount: 5,
      monitoringCount: 1,
      groomingCount: 1,
      groomingOutcomes,
      repositoryCount: 2,
      acceptedCount: 1,
      acceptedNoOpCount: 1,
      rejectedCount: 1,
      obsoleteCount: 1,
      inconclusiveCount: 0,
      unreportedCount: 1,
      wipCount: 1,
    });
    assert.deepEqual(
      body.repositories.map(({ repo }) => repo),
      [repoA, repoB],
    );
    const [app, backend] = body.repositories;
    assert.deepEqual(app.providers, { github: 1 });
    assert.deepEqual(app.reasons, { Verified: 1 });
    assert.deepEqual(app.groomingOutcomes, groomingOutcomes);
    assert.equal(app.outcomeCoverage, 1 / 2);
    assert.deepEqual(backend.providers, { github: 2, jira: 1 });
    assert.deepEqual(backend.reasons, { Verified: 1, Closed: 1, Superseded: 1 });
    assert.equal(backend.acceptedNoOpCount, 1);
    assert.deepEqual(body.period, { from: null, to: null });
    assert.deepEqual(body.backfill, { state: "not_started", unknownCount: 1 });
    assertRestTimestamp(body.freshness.generatedAt);
    const grooming = await read(`summary?repo=${repoA}&category=grooming&decision=accepted`);
    assert.equal(grooming.summary.taskCount, 1);
    assert.equal(grooming.summary.acceptanceRate, null);
    assert.equal(grooming.summary.outcomeCoverage, null);
    assert.deepEqual(grooming.repositories[0].providers, {});
  });

  test("trends use UTC dates, zero-fill missing months and default to the current UTC month", async () => {
    const to = new Date().toISOString().slice(0, 10);
    const body = await read(`trends?${repos}&from=2025-01-31&to=${to}`);
    assert.deepEqual(body.period, { from: "2025-01-31", to });
    assert.deepEqual(body.months.slice(0, 2), [
      {
        month: "2025-01",
        taskCount: 2,
        deliveryCount: 2,
        monitoringCount: 0,
        groomingCount: 0,
        acceptedCount: 0,
        rejectedCount: 0,
        obsoleteCount: 0,
        inconclusiveCount: 0,
        unreportedCount: 1,
        wipCount: 1,
        acceptanceRate: null,
      },
      {
        month: "2025-02",
        taskCount: 0,
        deliveryCount: 0,
        monitoringCount: 0,
        groomingCount: 0,
        acceptedCount: 0,
        rejectedCount: 0,
        obsoleteCount: 0,
        inconclusiveCount: 0,
        unreportedCount: 0,
        wipCount: 0,
        acceptanceRate: null,
      },
    ]);
    const populated = body.months.find((row) => row.month === month);
    assert.ok(populated.acceptedCount >= 1);
    assertRestTimestamp(body.freshness.generatedAt);
    const defaults = await read(`trends?${repos}`);
    const today = defaults.freshness.generatedAt.slice(0, 10);
    assert.deepEqual(defaults.period, { from: `${today.slice(0, 7)}-01`, to: today });
    const current = defaults.months.find((row) => row.month === month);
    assert.equal(current.taskCount, 5);
    assert.equal(current.monitoringCount, 1);
    assert.equal(current.groomingCount, 1);
    assert.equal(current.acceptanceRate, 1 / 3);
  });

  test("list paginates by event timestamp then task ID and intersects filters", async () => {
    const list = await read(`tasks?${repos}&from=2025-01-31&to=2025-01-31`);
    assert.deepEqual([list.total, list.limit, list.offset], [2, 50, 0]);
    assert.deepEqual(
      list.items.map(({ taskId, state }) => [taskId, state]),
      [
        [wip.id, "wip"],
        [unreported.id, "unreported"],
      ],
    );
    assert.deepEqual(await read(`tasks?${repos}&to=2025-01-31&limit=12&limit=1&offset=1`), {
      items: [list.items[1]],
      total: 2,
      limit: 1,
      offset: 1,
    });
    assert.deepEqual(await read(`tasks?${repos}&to=2025-01-31&limit=1&offset=2`), {
      items: [],
      total: 2,
      limit: 1,
      offset: 2,
    });
    const { items, total } = await read(
      `tasks?repo=${repoB}&category=delivery&decision=accepted&confidence=conclusive&reason=Verified&source=GITHUB`,
    );
    assert.equal(total, 1);
    const [item] = items;
    assert.equal(item.taskId, accepted.id);
    assert.equal(item.repo, "outcomes-read/fork");
    assert.deepEqual(item.canonicalRepositories, [repoA, repoB]);
    assert.equal(item.outcome.evidence[0].disposition, "Won't Do");
    assert.equal("outcomeHistory" in item, false);
    assert.equal("taskCycles" in item, false);
    const reported = await read(`tasks?${repos}&source=github&category=delivery`);
    assert.deepEqual(
      reported.items.map((task) => task.taskId),
      [rejected.id, accepted.id],
    );
  });

  test("detail selects fresh reports only but retains history and chronological task cycles", async () => {
    const task = await add("freshness", { status: "pr_open", repo: "outcomes-read/freshness" });
    const progress = (started_at, instance_id) =>
      tool("progress_store", { task_id: task.id, instance_id, started_at });
    const later = await progress("2025-01-02T00:00:01Z", "outcomes-read-later");
    const earlier = await progress("2025-01-02T00:00:00.123456Z", "outcomes-read-earlier");
    const { outcome: first } = await report(task, [fact(task.external_key)], {
      reporting_cycle_id: earlier.id,
    });
    const detail = () => read(`tasks/${task.id}`);
    let body = await detail();
    assert.equal(body.state, "wip");
    assert.equal(body.outcome, null);
    assert.deepEqual(body.outcomeHistory, [first]);
    await update(task, { status: "done" });
    body = await detail();
    assert.equal(body.state, "accepted");
    assert.equal(body.lifecycle.status, "done");
    assert.deepEqual(body.outcome, { ...first, instanceId: "outcomes-read" });
    await update(task, { metadata: { evidence: "changed" } });
    body = await detail();
    assert.equal(body.state, "unreported");
    assert.equal(body.outcome, null);
    assert.equal(body.timestamps.reportedAt, null);
    assert.deepEqual(body.outcomeHistory, [first]);
    const { outcome: second } = await report(
      task,
      [fact(task.external_key, { resolution: "rejected", reason: "Review failed" })],
      {
        reporting_cycle_id: later.id,
        verified_at: "2025-01-02T00:00:02.123456Z",
        run_id: "fresh-run",
        attempt: 2,
        workflow: "jira-sprint",
        notes: "Reverified",
      },
    );
    await tool("task_remove", { external_key: task.external_key });
    body = await detail();
    assert.equal(body.state, "rejected");
    assert.equal(body.lifecycle.status, "archived");
    assertRestTimestamp(body.lifecycle.archivedAt);
    assert.deepEqual(body.outcome, { ...second, instanceId: "outcomes-read" });
    assert.deepEqual(body.outcomeHistory, [first, second]);
    assert.deepEqual(body.evidence, second.evidence);
    assert.deepEqual(body.artifacts, second.artifacts);
    const { status: _status, ...lifecycleTimes } = body.lifecycle;
    assert.deepEqual(body.timestamps, {
      ...lifecycleTimes,
      reportedAt: second.reportedAt,
      verifiedAt: "2025-01-02T00:00:02.123456+00:00",
    });
    assert.deepEqual(body.taskCycles, [
      {
        id: earlier.id,
        cycleType: "task_work",
        instanceId: "outcomes-read-earlier",
        startedAt: "2025-01-02T00:00:00.123456+00:00",
        finishedAt: null,
      },
      {
        id: later.id,
        cycleType: "task_work",
        instanceId: "outcomes-read-later",
        startedAt: "2025-01-02T00:00:01+00:00",
        finishedAt: null,
      },
    ]);
  });

  test("validation returns Python's 400 messages and missing tasks return 404", async () => {
    for (const [route, error] of [
      ["summary?category=other", "category must be delivery, monitoring, or grooming"],
      [
        "summary?decision=other",
        "decision must be accepted, rejected, obsolete, inconclusive, unreported, or wip",
      ],
      ["summary?confidence=other", "confidence must be conclusive or inconclusive"],
      ["summary?from=2025-02-29", "from must use YYYY-MM-DD format"],
      ["tasks?to=", "to must use YYYY-MM-DD format"],
      ["trends?from=2025-02-01&to=2025-01-31&category=other", "from must be on or before to"],
      ["trends?to=2000-01-01&category=other", "category must be delivery, monitoring, or grooming"],
      ["tasks?limit=", "limit and offset must be integers"],
      ["tasks?offset=abc", "limit and offset must be integers"],
      ["tasks?limit=101", "limit must be between 1 and 100"],
      ["tasks?limit=0", "limit must be between 1 and 100"],
      ["tasks?offset=-1", "offset must be zero or greater"],
      ["tasks/nope", "task_id must be an integer"],
    ]) {
      assert.deepEqual(await read(route, 400), { error });
    }
    assert.deepEqual(await read("tasks/000", 404), { error: "Task 0 not found" });
  });

  test("readonly requires the right key before validating or reading any outcome route", async () => {
    for (const route of [
      `summary?${repos}`,
      `trends?${repos}`,
      `tasks?${repos}`,
      `tasks/${accepted.id}`,
      "tasks/nope",
    ]) {
      for (const headers of [{}, { "X-API-Key": `${process.env.READONLY_API_KEY}-wrong` }]) {
        assert.deepEqual(await get(route, 401, headers, readonlyUrl), { error: "unauthorized" });
      }
    }
  });
});
