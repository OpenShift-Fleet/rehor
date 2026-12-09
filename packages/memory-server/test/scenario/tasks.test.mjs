import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { connect, normalizeTask, rest, scenarioDatabase, subscribe } from "./client.mjs";

const recovery =
  "Archive failed; ignore DONE. Call task_outcome_report for same task (artifacts,evidence,notes), then task_remove. Do not rerun skill; other steps may have completed.";
const evidence =
  "Call task_outcome_report first: each evidence item needs source, reference, resolution: accepted|rejected|unknown, disposition, reason; then retry task_remove. Do not provide a final task decision. For an already archived task, set correction=true.";
const requiresReport = "Task requires task_outcome_report before archival.";
const badReport = "Task has an invalid staged outcome report; replace it with fresh evidence.";
const archiveError = (external_key, source_type, detail) => ({
  error: recovery,
  detail,
  evidence,
  external_key,
  source_type,
});
const path = (key) => `/${encodeURIComponent(key)}`;
const jira = `${(process.env.JIRA_URL ?? "").replace(/\/+$/, "")}/browse`;

function expectedTask(external_key, fields = {}) {
  return {
    id: "<id>",
    external_key,
    source_type: "jira",
    source_url: `${jira}/${external_key}`,
    artifacts: [],
    status: "in_progress",
    category: "delivery",
    repo: "org/repo",
    branch: "bot/work",
    title: null,
    summary: null,
    created_at: "<timestamp>",
    last_addressed: "<timestamp>",
    paused_reason: null,
    instance_id: null,
    metadata: {},
    ...fields,
  };
}

describe("task scenarios", { skip: process.env.CONTRACT_WRITES !== "1" }, () => {
  let mcp, events;
  before(async () => {
    mcp = await connect();
    events = await subscribe();
  });
  after(async () => {
    events?.close();
    await mcp?.close();
  });

  async function tool(name, args, wrapped = false) {
    const result = await mcp.call(name, args);
    assert.equal(result.isError, false, JSON.stringify(result.content));
    const value = wrapped ? result.structuredContent.result : result.structuredContent;
    assert.deepEqual(
      result.content.map(({ type, text }) => [type, JSON.parse(text)]),
      value === null || (Array.isArray(value) && !value.length) ? [] : [["text", value]],
    );
    assert.deepEqual(result._meta, wrapped ? { fastmcp: { wrap_result: true } } : undefined);
    return value;
  }

  async function toolError(name, args, message, prefix = `Error calling tool '${name}': `) {
    const result = await mcp.call(name, args);
    assert.equal(result.isError, true);
    assert.deepEqual(result.content, [{ type: "text", text: `${prefix}${message}` }]);
  }

  async function add(external_key, args = {}) {
    const task = await tool("task_add", {
      external_key,
      repo: "org/repo",
      branch: "bot/work",
      ...args,
    });
    await events.expect("task_added", {
      external_key,
      title: args.title ?? null,
      status: args.status ?? "in_progress",
      category: args.category ?? "delivery",
      instance_id: args.instance_id ?? null,
    });
    return task;
  }

  async function update(external_key, args, event) {
    const task = await tool("task_update", { external_key, ...args });
    await events.expect("task_updated", { external_key, ...event });
    return task;
  }

  async function transition(key, action, flag, event, body, source) {
    const query = source ? `?source_type=${encodeURIComponent(source)}` : "";
    const result = await rest("POST", `${path(key)}/${action}${query}`, 200, body);
    await events.expect("task_updated", { external_key: key, ...event });
    assert.deepEqual(result, { [flag]: true, external_key: key, task: result.task });
    assert.equal(result.task.external_key, key);
    return result.task;
  }

  test("MCP identity, nullable lookups, field updates and tool errors", async () => {
    const key = "identity";
    const get = (args) => tool("task_get", { external_key: key, ...args }, true);
    assert.equal(await get(), null);
    const initial = await add(key, { title: "Initial" });
    assert.deepEqual(normalizeTask(initial), expectedTask(key, { title: "Initial" }));
    assert.deepEqual(
      normalizeTask(await add(key, { source_type: "github", title: "Other", status: "done" })),
      expectedTask(key, {
        source_type: "github",
        source_url: null,
        title: "Other",
        status: "done",
      }),
    );

    const response = await update(
      key,
      {
        title: "Renamed",
        summary: "Review requested",
        category: "grooming",
        paused_reason: "hold",
        last_addressed: "2024-03-04T05:06:07.123456+01:00",
      },
      { status: "paused", category: "grooming", summary: "Review requested" },
    );
    assert.equal(response.id, initial.id);
    assert.equal(response.created_at, initial.created_at);
    assert.equal(response.last_addressed, "2024-03-04T04:06:07.123456Z");
    // REHOR-289: paused_reason through task_update is a real pause — the
    // same transition as the dashboard pause endpoint.
    assert.deepEqual(
      normalizeTask(response),
      expectedTask(key, {
        title: "Renamed",
        summary: "Review requested",
        category: "grooming",
        status: "paused",
        paused_reason: "hold",
        metadata: { status_before_pause: "in_progress" },
      }),
    );
    assert.deepEqual(await get(), response);
    assert.equal((await get({ source_type: "github" })).title, "Other");
    const categoryOnly = await update(
      key,
      { category: "monitoring", summary: null },
      { status: "paused", category: "monitoring", summary: "Review requested" },
    );
    assert.deepEqual(categoryOnly, { ...response, category: "monitoring" });
    const refresh = await update(
      key,
      { paused_reason: "still blocked" },
      { status: "paused", category: "monitoring", summary: "Review requested" },
    );
    assert.deepEqual(refresh, { ...categoryOnly, paused_reason: "still blocked" });
    await toolError("task_update", { external_key: key }, "No fields to update");
    await toolError(
      "task_update",
      { external_key: "absent", metadata: {} },
      "Task absent not found",
    );
    await toolError(
      "task_update",
      { external_key: key, status: "archived" },
      `${recovery} ${evidence} Cannot set status='archived' directly; do not retry task_update.`,
    );
    // A paused task only resumes through the unpause endpoint — a runner
    // status write must never wake it (REHOR-289).
    await toolError(
      "task_update",
      { external_key: key, status: "done" },
      "Task identity is paused; only the unpause endpoint (dashboard) can resume it",
    );
    await toolError(
      "task_add",
      { external_key: key, repo: "r", branch: "b", status: "archived" },
      `${recovery} Cannot create a task as archived. Create it with a non-archived status first; ${evidence}`,
    );
    await toolError(
      "task_add",
      { external_key: key, repo: "r", branch: "b" },
      'duplicate key value violates unique constraint "tasks_external_key_source_type_key"\nDETAIL:  Key (external_key, source_type)=(identity, jira) already exists.',
    );
    const invalid = await mcp.call("task_get", { external_key: 4, "synthetic-extra": true });
    assert.equal(invalid.isError, true);
    assert.equal(invalid.content.length, 1);
    const [{ type, text }] = invalid.content;
    assert.equal(type, "text");
    assert.ok(text.startsWith("Invalid arguments for tool 'task_get': "));
    assert.match(text, /\bexternal_key\b/);
    assert.doesNotMatch(text, /synthetic-extra/);
    await toolError(
      "task_list",
      { status: "invalid" },
      'invalid input value for enum task_status: "invalid"',
    );
    await toolError(
      "task_update",
      { external_key: key, last_addressed: "not-a-date" },
      "Invalid isoformat string: 'not-a-date'",
    );
    await transition(key, "unpause", "unpaused", { status: "in_progress" }, undefined, "jira");
    const next = await update(
      key,
      { status: "pr_open", metadata: { last_step: "implemented" } },
      { status: "pr_open", category: "monitoring", summary: "Review requested" },
    );
    const paused = await update(
      key,
      { status: "paused" },
      { status: "paused", category: "monitoring", summary: "Review requested" },
    );
    assert.deepEqual(paused.metadata, { ...next.metadata, status_before_pause: "pr_open" });
    assert.equal(paused.paused_reason, null);
    assert.ok(paused.last_addressed >= next.last_addressed);
    await transition(key, "unpause", "unpaused", { status: "pr_open" }, undefined, "jira");
    const merged = await update(
      key,
      { paused_reason: "verification blocked", metadata: { next_step: "retry" } },
      { status: "paused", category: "monitoring", summary: "Review requested" },
    );
    assert.deepEqual(merged.metadata, {
      last_step: "implemented",
      next_step: "retry",
      status_before_pause: "pr_open",
    });
    assert.ok(merged.last_addressed >= paused.last_addressed);
    await transition(key, "unpause", "unpaused", { status: "pr_open" }, undefined, "jira");
    const done = await update(
      key,
      { status: "done" },
      { status: "done", category: "monitoring", summary: "Review requested" },
    );
    assert.ok(done.last_addressed > response.last_addressed);
    const { items } = await rest("GET", "?status=done");
    assert.deepEqual(
      items
        .filter((item) => item.external_key === key)
        .map((item) => [item.source_type, item.summary]),
      [
        ["github", null],
        ["jira", "Review requested"],
      ],
    );
  });

  test("metadata merges shallowly and artifacts rebuild in URL precedence order", async () => {
    const key = "artifacts";
    const url = "https://forge.example.test/one";
    const mr = "https://forge.example.test/two";
    const metadata = {
      last_step: "created",
      nested: { old: true },
      related_items: [false, {}, { url }, { url, name: "duplicate" }],
      prs: [{ url, number: 1 }, { url: mr, host: "gitlab", number: 7 }, { url: mr }],
    };
    const task = await add(key, { status: "done", instance_id: key, metadata });
    assert.deepEqual(
      normalizeTask(task),
      expectedTask(key, {
        status: "done",
        instance_id: key,
        metadata,
        artifacts: [
          { url, name: url, type: "related" },
          { url: mr, name: "MR #7", type: "merge_request" },
        ],
      }),
    );
    const event = { status: "done", category: "delivery", summary: null };
    const merged = await update(
      key,
      { metadata: { nested: { new: true }, next_step: "merge" } },
      event,
    );
    assert.deepEqual(merged, {
      ...task,
      metadata: { ...metadata, nested: { new: true }, next_step: "merge" },
    });
    const rebuilt = await update(key, { metadata: { related_items: [] } }, event);
    assert.deepEqual(rebuilt, {
      ...merged,
      metadata: { ...merged.metadata, related_items: [] },
      artifacts: [
        { url, name: "PR #1", type: "pull_request" },
        { url: mr, name: "MR #7", type: "merge_request" },
      ],
    });
    const { items } = await rest("GET", "?instance_id=artifacts&status=done");
    assert.deepEqual(
      items.map((item) => normalizeTask(item, true)),
      [{ ...normalizeTask(rebuilt), jira_key: key }],
    );
  });

  test("MCP metadata updates preserve stored integers beyond JS number precision", async (t) => {
    const key = "precise-task-metadata";
    const { id } = await add(key, { status: "done" });
    const db = scenarioDatabase();
    t.after(() => db.end());
    await db.query("UPDATE tasks SET metadata = $2::jsonb WHERE id = $1", [
      id,
      '{"legacy":{"id":9007199254740993},"next_step":"before"}',
    ]);
    const merged = await update(
      key,
      { metadata: { next_step: "after" } },
      { status: "done", category: "delivery", summary: null },
    );
    assert.equal(merged.metadata.next_step, "after");
    // Read the exact persisted token; the legacy task response uses JS numbers.
    const {
      rows: [{ legacyId }],
    } = await db.query(`SELECT metadata #>> '{legacy,id}' AS "legacyId" FROM tasks WHERE id = $1`, [
      id,
    ]);
    assert.equal(legacyId, "9007199254740993");
  });

  test("REST pause/resume saves status and handles defaults, legacy artifacts and wrong states", async () => {
    const key = "https://forge.example.test/org/repo/issues/7";
    await add(key, { status: "pr_changes", source_type: "github", summary: "Keep task summary" });
    assert.deepEqual(await rest("POST", `${path(key)}/unpause`, 404), {
      error: `Task ${key} not found or not paused`,
    });
    assert.equal(
      await rest("POST", `${path(key)}/pause`, 500, { paused_reason: 42 }),
      "Internal Server Error",
    );
    const paused = await transition(
      key,
      "pause",
      "paused",
      { status: "paused", summary: "blocked" },
      { paused_reason: "blocked" },
    );
    assert.deepEqual(
      normalizeTask(paused, true),
      expectedTask(key, {
        jira_key: key,
        source_type: "github",
        source_url: null,
        status: "paused",
        summary: "Keep task summary",
        paused_reason: "blocked",
        metadata: { status_before_pause: "pr_changes" },
      }),
    );
    assert.deepEqual(await rest("POST", `${path(key)}/pause`, 404), {
      error: `Task ${key} not found or not active`,
    });
    const resumed = await transition(key, "unpause", "unpaused", { status: "pr_changes" });
    assert.deepEqual(normalizeTask(resumed, true), {
      ...normalizeTask(paused, true),
      status: "pr_changes",
      paused_reason: null,
      metadata: {},
    });
    const defaulted = await transition(
      key,
      "pause",
      "paused",
      { status: "paused", summary: "Paused via dashboard" },
      "{",
    );
    assert.equal(defaulted.paused_reason, "Paused via dashboard");
    await add("plain-paused", { status: "paused" });
    assert.equal(
      (await transition("plain-paused", "unpause", "unpaused", { status: "in_progress" })).status,
      "in_progress",
    );
    await add("legacy-paused", {
      status: "paused",
      metadata: { prs: [{ url: "https://forge.example.test/pull/1" }] },
    });
    assert.equal(
      (await transition("legacy-paused", "unpause", "unpaused", { status: "pr_open" })).status,
      "pr_open",
    );
    assert.deepEqual(await rest("POST", "/absent/unpause", 404), {
      error: "Task absent not found or not paused",
    });
    assert.deepEqual(await rest("POST", "/absent/pause", 404), {
      error: "Task absent not found or not active",
    });
  });

  for (const [action, flag, status, requiredState, event] of [
    ["pause", "paused", "pr_open", "active", { status: "paused", summary: "Paused via dashboard" }],
    ["unpause", "unpaused", "paused", "paused", { status: "in_progress" }],
    ["unarchive", "unarchived", "archived", "archived", { status: "in_progress" }],
  ]) {
    test(`REST ${action} is ambiguous only with two eligible tasks`, async () => {
      const key = `transition-identity-${action}`;
      const get = (source_type) => tool("task_get", { external_key: key, source_type }, true);
      async function seed(source_type) {
        const task = await add(key, {
          source_type,
          status: status === "archived" ? "done" : status,
        });
        if (status !== "archived") return task;
        await rest("DELETE", `${path(key)}?manual=true&source_type=${source_type}`);
        await events.expect("task_archived", { external_key: key, source_type });
        return get(source_type);
      }
      const jira = await seed("jira");
      const manual = await seed("manual");
      const url = `${path(key)}/${action}`;
      assert.deepEqual(await rest("POST", url, 409), {
        error: "Ambiguous task key; specify source_type.",
      });
      assert.deepEqual(await rest("POST", `${url}?source_type=`, 400), {
        error: "source_type must not be empty",
      });
      assert.deepEqual(await get("jira"), jira);
      assert.deepEqual(await get("manual"), manual);
      assert.equal((await transition(key, action, flag, event, undefined, "jira")).id, jira.id);
      const changedJira = await get("jira");
      assert.deepEqual(await get("manual"), manual);
      assert.deepEqual(await rest("POST", `${url}?source_type=jira`, 404), {
        error: `Task ${key} not found or not ${requiredState}`,
      });
      assert.equal((await transition(key, action, flag, event)).id, manual.id);
      assert.deepEqual(await get("jira"), changedJira);
      assert.deepEqual(await rest("POST", url, 404), {
        error: `Task ${key} not found or not ${requiredState}`,
      });
      // Leave the fixtures out of subsequent task capacity assertions.
      for (const source of ["jira", "manual"]) {
        await rest("DELETE", `${path(key)}?manual=true&source_type=${source}`);
        await events.expect("task_archived", { external_key: key, source_type: source });
      }
    });
  }

  test("REST manual archive scopes identity and unarchive restores status", async () => {
    const key = "archive";
    const staged = await add(key, {
      status: "paused",
      metadata: { status_before_pause: "pr_changes" },
    });
    await add(key, { source_type: "manual", status: "done" });
    assert.deepEqual(
      await rest("DELETE", `${path(key)}?manual=true`, 409),
      archiveError(key, null, "Ambiguous task key; specify source_type."),
    );
    assert.deepEqual(
      await rest("DELETE", `${path(key)}?source_type=jira`, 409),
      archiveError(key, "jira", requiresReport),
    );
    await toolError(
      "task_remove",
      { external_key: key },
      `${recovery} ${requiresReport} ${evidence}`,
    );
    await toolError(
      "task_remove",
      { external_key: "absent" },
      `${recovery} Task absent not found ${evidence}`,
    );
    assert.deepEqual(
      await rest("DELETE", "/absent", 404),
      archiveError("absent", null, "Task absent not found"),
    );
    assert.deepEqual(await rest("DELETE", `${path(key)}?manual=yes`, 400), {
      error: "manual must be true or false",
    });
    assert.deepEqual(await rest("DELETE", `${path(key)}?source_type=`, 400), {
      error: "source_type must not be empty",
    });
    assert.deepEqual(await rest("DELETE", "/", 400), { error: "missing key" });
    const archived = await rest("DELETE", `${path(key)}?manual=TrUe&source_type=jira`);
    await events.expect("task_archived", { external_key: key, source_type: "jira" });
    assert.equal(archived.task.id, staged.id);
    assert.equal(archived.task.last_addressed, staged.last_addressed.replace("Z", "+00:00"));
    assert.deepEqual(
      { ...archived, task: normalizeTask(archived.task, true) },
      {
        archived: true,
        external_key: key,
        task: expectedTask(key, {
          jira_key: key,
          status: "archived",
          metadata: { status_before_pause: "pr_changes" },
        }),
      },
    );
    assert.deepEqual(await rest("DELETE", `${path(key)}?manual=true&source_type=jira`), archived);
    await events.expect("task_archived", { external_key: key, source_type: "jira" });
    assert.equal(
      (await tool("task_get", { external_key: key, source_type: "manual" }, true)).status,
      "done",
    );
    assert.equal(
      (
        await transition(
          key,
          "unarchive",
          "unarchived",
          { status: "pr_changes" },
          undefined,
          "jira",
        )
      ).status,
      "pr_changes",
    );
    assert.deepEqual(await rest("POST", `${path(key)}/unarchive?source_type=jira`, 404), {
      error: `Task ${key} not found or not archived`,
    });
    assert.deepEqual(await rest("POST", "//unarchive", 400), { error: "missing key" });
  });

  test("strict archive consumes a staged report once and rejects stale or invalid reports", async () => {
    const key = "staged-report";
    await update(
      key,
      { metadata: { next_step: "archive" }, category: "grooming" },
      { status: "done", category: "grooming", summary: null },
    );
    const archived = await tool("task_remove", { external_key: key });
    await events.expect("task_archived", {
      external_key: key,
      decision: "accepted",
      confidence: "conclusive",
    });
    const { outcome, ...task } = archived;
    assert.ok(Number.isInteger(outcome.id) && outcome.id > 0);
    assert.match(outcome.reportedAt, /\+00:00$/);
    assert.deepEqual(
      { ...outcome, id: "<id>", reportedAt: "<timestamp>" },
      {
        id: "<id>",
        reportedAt: "<timestamp>",
        decision: "accepted",
        confidence: "conclusive",
        reason: "Verified completion",
        reportedBy: "agent",
        verifiedAt: null,
        artifacts: [],
        evidence: [],
        canonicalRepositories: [],
        notes: null,
        runId: null,
        reportingCycleId: 2147483648,
        attempt: null,
        workflow: null,
        instanceId: null,
      },
    );
    assert.equal(task.status, "archived");
    assert.deepEqual(await tool("task_remove", { external_key: key }), archived);
    const retry = await rest("DELETE", path(key));
    assert.equal(retry.task.last_addressed, task.last_addressed.replace("Z", "+00:00"));
    assert.equal(retry.task.status, "archived");
    const { items } = await rest("GET", "?instance_id=scenario-fixtures&status=archived");
    assert.deepEqual(
      items.map((row) => row.slack_notification),
      [
        {
          event_type: "pr_created",
          message: "PR opened",
          sent_at: "2025-01-02T03:04:06.123456+00:00",
        },
      ],
    );
    assert.equal((await rest("DELETE", "/rest-report?source_type=jira")).task.status, "archived");
    await events.expect("task_archived", { external_key: "rest-report", source_type: "jira" });
    assert.deepEqual(
      await rest("DELETE", "/invalid-report", 409),
      archiveError("invalid-report", "jira", badReport),
    );
    await update(
      "stale-report",
      { status: "done", metadata: { workflow: { result: "changed" } } },
      { status: "done", category: "delivery", summary: null },
    );
    assert.deepEqual(
      await rest("DELETE", "/stale-report", 409),
      archiveError("stale-report", "jira", requiresReport),
    );
  });

  test("task lists filter, order and paginate with different instance semantics", async () => {
    const owned = await add("list-owned", { instance_id: "list", status: "done" });
    const archived = await add("list-archived", { instance_id: "list", status: "done" });
    await rest("DELETE", "/list-archived?manual=true");
    await events.expect("task_archived", { external_key: "list-archived", source_type: "jira" });
    const newest = await add("list-newest", { instance_id: "list", status: "done" });
    const unassigned = await add("list-unassigned", { status: "done" });
    const list = async (args) =>
      (await tool("task_list", { instance_id: "list", ...args }, true)).filter((row) =>
        row.external_key.startsWith("list-"),
      );
    assert.deepEqual(await list({}), [owned, newest, unassigned]);
    assert.deepEqual(
      (await list({ status: "archived" })).map((row) => row.id),
      [archived.id],
    );
    assert.deepEqual(
      (await list({ include_archived: "yes" })).map((row) => row.id),
      [owned.id, archived.id, newest.id, unassigned.id],
    );
    const page = await rest("GET", "?instance_id=list&exclude_status=archived&limit=1&offset=1");
    assert.deepEqual(
      { ...page, items: page.items.map((task) => normalizeTask(task, true)) },
      {
        items: [
          expectedTask("list-owned", {
            jira_key: "list-owned",
            instance_id: "list",
            status: "done",
          }),
        ],
        total: 2,
        limit: 1,
        offset: 1,
      },
    );
    const filtered = await rest(
      "GET",
      "?instance_id=list&status=archived&exclude_status=archived&status=done&status=archived",
    );
    assert.deepEqual(
      filtered.items.map((row) => row.id),
      [archived.id],
    );
    const all = await rest("GET", "?instance_id=list");
    assert.deepEqual(
      all.items.map((row) => row.id),
      [newest.id, archived.id, owned.id],
    );
    for (const query of ["limit=bad", "limit=-1", "offset=1.5", "offset=-1", "limit="]) {
      assert.deepEqual(await rest("GET", `?${query}`, 400), {
        error: "limit must be positive and offset nonnegative integers",
      });
    }
    assert.deepEqual(await rest("GET", "?status=invalid", 400), {
      error: "unsupported task status",
    });
  });

  test("capacity includes unassigned active tasks and blocks even inactive adds at the limit", async () => {
    const scope = { instance_id: "capacity" };
    const capacity = (args) => tool("task_check_capacity", args);
    const baseline = (await capacity(scope)).active;
    assert.deepEqual(await capacity(scope), { active: baseline, max: 10, has_capacity: true });
    for (let i = baseline; i < 10; i++) await add(`capacity-${i}`, { ...scope, status: "pr_open" });
    assert.deepEqual(await capacity(scope), { active: 10, max: 10, has_capacity: false });
    assert.ok((await capacity({})).active >= 10);
    await toolError(
      "task_add",
      { ...scope, external_key: "over-capacity", repo: "r", branch: "b", status: "done" },
      "Cannot add task: 10 active tasks (max 10). Complete or pause existing tasks first.",
    );
    await transition("capacity-9", "pause", "paused", {
      status: "paused",
      summary: "Paused via dashboard",
    });
    assert.deepEqual(await capacity(scope), { active: 9, max: 10, has_capacity: true });
    assert.deepEqual(await capacity({ instance_id: "unrelated-instance" }), {
      active: baseline,
      max: 10,
      has_capacity: true,
    });
  });

  describe("outcome writes", () => {
    let db;
    before(async () => {
      db = scenarioDatabase();
      await db.query("SET TIME ZONE 'UTC'");
    });
    after(() => db?.end());

    const name = "task_outcome_report";
    const fact = (reference, fields = {}) => ({
      source: "provider",
      reference,
      resolution: "accepted",
      disposition: "merged",
      reason: "Verified",
      ...fields,
    });
    const argsFor = (external_key, fields = {}) => ({
      external_key,
      artifacts: [],
      evidence: [fact(external_key)],
      notes: null,
      ...fields,
    });
    const addOutcomeTask = (key, fields = {}) => add(key, { instance_id: key, ...fields });
    async function record(args, event = "task_outcome_reported") {
      const result = await tool(name, args);
      assert.ok(Number.isSafeInteger(result.outcome.id) && result.outcome.id > 0);
      assert.match(result.outcome.reportedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{6})?\+00:00$/);
      await events.expect(event, {
        external_key: args.external_key,
        report_id: result.outcome.id,
        state: result.outcome.decision,
      });
      return result;
    }
    async function snapshot(task) {
      const {
        rows: [row],
      } = await db.query(
        `SELECT status, outcome_report_id::text, archived_at::text, last_addressed::text
         FROM tasks WHERE id = $1`,
        [task.id],
      );
      return {
        ...row,
        outcome_report_id: row.outcome_report_id === null ? null : Number(row.outcome_report_id),
      };
    }
    async function history(task) {
      const { rows } = await db.query(
        "SELECT to_jsonb(r) AS report FROM task_outcome_reports r WHERE task_id = $1 ORDER BY id",
        [task.id],
      );
      return rows.map(({ report }) => report);
    }
    const strictArchive = async (key, decision, confidence) => {
      const task = await tool("task_remove", { external_key: key });
      await events.expect("task_archived", { external_key: key, decision, confidence });
      return task;
    };

    test("staging stores normalized evidence, supersession, repository snapshot and report metadata", async () => {
      const key = "outcome-normalize";
      const old = "https://github.example.test/old/app/pull/1";
      const replacement =
        "https://gitlab.example.test/gr%C3%BCppe%2Fsub%2Fapp.git/-/merge_requests/2?ignore=1";
      const persisted = "https://github.example.test/guessed/app/pull/3";
      const initial = await addOutcomeTask(key, {
        status: "pr_open",
        metadata: {
          prs: [
            { url: old, number: 1 },
            { url: persisted, number: 3, baseRepo: " /target/app.git/ " },
          ],
        },
      });
      const beforeReport = await snapshot(initial);
      const artifacts = [
        { type: "pull_request", url: old, id: "old-id", baseRepo: "old/app" },
        {
          type: "merge_request",
          url: replacement,
          id: null,
          supersedes: ["old-id"],
          provider: { state: null },
          extra: null,
        },
      ];
      const items = [
        fact(old, { resolution: "rejected", disposition: "closed" }),
        fact(replacement, { resolution: "rejected", authorType: "agent", kind: "comment" }),
        fact(replacement, { resolution: "unknown", author_type: "automation", kind: "comment" }),
        fact(replacement, { reason: "  Merged with checks  ", author_type: "automation" }),
        fact(key, { authorType: null, kind: "comment" }),
      ];
      const staged = await record(
        argsFor(key, {
          artifacts,
          evidence: items,
          notes: "Final notes",
          run_id: "run-1",
          reporting_cycle_id: "2147483648",
          attempt: "2",
          workflow: "delivery",
          reported_by: "workflow",
          verified_at: "2024-03-01T00:30:00.123456+01:00",
        }),
      );
      const { outcome, ...task } = staged;
      assert.deepEqual(task, initial);
      const expected = {
        decision: "accepted",
        confidence: "conclusive",
        reason: "Merged with checks",
        reportedBy: "workflow",
        verifiedAt: "2024-02-29T23:30:00.123456+00:00",
        artifacts: [
          { ...artifacts[0], supersedes: [], artifactState: "obsolete" },
          {
            type: "merge_request",
            url: replacement,
            supersedes: ["old-id"],
            provider: { state: null },
          },
          { url: persisted, name: "PR #3", type: "pull_request" },
        ],
        evidence: [
          { ...items[0], kind: "state" },
          items[1],
          fact(replacement, { resolution: "unknown", authorType: "automation", kind: "comment" }),
          fact(replacement, {
            reason: "  Merged with checks  ",
            authorType: "automation",
            kind: "state",
          }),
          fact(key, { kind: "comment" }),
        ],
        canonicalRepositories: ["grüppe/sub/app", "old/app", "target/app"],
        notes: "Final notes",
        runId: "run-1",
        reportingCycleId: 2147483648,
        attempt: 2,
        workflow: "delivery",
        instanceId: key,
      };
      assert.deepEqual(outcome, { id: outcome.id, reportedAt: outcome.reportedAt, ...expected });
      assert.deepEqual(await snapshot(task), { ...beforeReport, outcome_report_id: outcome.id });
      // pg's JSON encoding may omit trailing zeroes in a fractional second.
      const timestamp = (value) => value.replace(/(\.\d*?[1-9])0+(?=\+)/, "$1");
      assert.deepEqual(await history(task), [
        {
          id: outcome.id,
          task_id: task.id,
          decision: expected.decision,
          confidence: expected.confidence,
          reason: expected.reason,
          reported_by: expected.reportedBy,
          reported_at: timestamp(outcome.reportedAt),
          verified_at: expected.verifiedAt,
          artifacts: expected.artifacts,
          evidence: expected.evidence,
          canonical_repositories: expected.canonicalRepositories,
          notes: expected.notes,
          run_id: expected.runId,
          reporting_cycle_id: expected.reportingCycleId,
          attempt: expected.attempt,
          workflow: expected.workflow,
          instance_id: expected.instanceId,
        },
      ]);
    });

    test("strict archive, correction and migration preserve lifecycle and append history", async () => {
      const key = "outcome-correction";
      const task = await addOutcomeTask(key, { status: "done" });
      const shadow = await addOutcomeTask(key, { source_type: "github", status: "done" });
      await toolError(name, argsFor("outcome-missing"), "Task outcome-missing not found");
      await toolError(
        name,
        argsFor(key, { correction: "yes" }),
        `Task ${key} is not archived; correction requires an archived task`,
      );
      const first = await record(argsFor(key));
      assert.deepEqual(
        await rest("DELETE", path(key), 409),
        archiveError(key, null, "Ambiguous task key; specify source_type."),
      );
      const shadowRow = await snapshot(shadow);
      assert.deepEqual(shadowRow, {
        ...shadowRow,
        status: "done",
        outcome_report_id: null,
        archived_at: null,
      });
      const archived = await strictArchive(key, "accepted", "conclusive");
      assert.deepEqual(archived, { ...first, status: "archived" });
      const archivedRow = await snapshot(task);
      assert.ok(archivedRow.archived_at);
      assert.deepEqual(await tool("task_remove", { external_key: key }), archived);
      const retry = await rest("DELETE", `${path(key)}?source_type=jira`);
      const { outcome: _outcome, ...archivedTask } = archived;
      assert.deepEqual(retry, {
        archived: true,
        external_key: key,
        task: {
          ...archivedTask,
          jira_key: key,
          created_at: task.created_at.replace(/Z$/, "+00:00"),
          last_addressed: task.last_addressed.replace(/Z$/, "+00:00"),
        },
      });
      await toolError(
        name,
        argsFor(key),
        `Task ${key} is archived; set correction=true to append a correction`,
      );
      const corrected = await record(
        argsFor(key, { correction: "TrUe", evidence: [fact(key, { resolution: "rejected" })] }),
        "task_outcome_corrected",
      );
      assert.equal(corrected.outcome.decision, "rejected");
      assert.deepEqual(await tool("task_remove", { external_key: key }), corrected);
      assert.deepEqual(await snapshot(task), {
        ...archivedRow,
        outcome_report_id: corrected.outcome.id,
      });
      const migrated = await record(
        argsFor(key, {
          reported_by: "migration",
          evidence: [],
          verified_at: "2024-02-29T04:00:00",
        }),
      );
      assert.equal(migrated.outcome.reason, "insufficient_evidence");
      assert.equal(migrated.outcome.verifiedAt, "2024-02-29T04:00:00+00:00");
      assert.deepEqual(await snapshot(task), {
        ...archivedRow,
        outcome_report_id: migrated.outcome.id,
      });
      assert.deepEqual(
        (await history(task)).map(({ id, decision }) => [id, decision]),
        [
          [first.outcome.id, "accepted"],
          [corrected.outcome.id, "rejected"],
          [migrated.outcome.id, "inconclusive"],
        ],
      );
      assert.deepEqual(await history(shadow), []);
    });

    test("unchanged metadata, bookkeeping and done preserve selection; changed evidence and reopening clear it", async () => {
      const key = "outcome-freshness";
      const task = await addOutcomeTask(key, {
        status: "pr_open",
        metadata: { evidence: { findings: [true, 1] } },
      });
      const first = await record(argsFor(key));
      const state = (status, category = "delivery") => ({ status, category, summary: null });
      await update(
        key,
        {
          status: "pr_open",
          metadata: { evidence: { findings: [true, 1] }, next_step: "archive" },
        },
        state("pr_open"),
      );
      await update(key, { category: "grooming" }, state("pr_open", "grooming"));
      await update(key, { status: "done" }, state("done", "grooming"));
      assert.equal((await snapshot(task)).outcome_report_id, first.outcome.id);
      await update(
        key,
        { metadata: { evidence: { findings: [1, 1] } }, status: "done" },
        state("done", "grooming"),
      );
      assert.equal((await snapshot(task)).outcome_report_id, null);
      assert.deepEqual(
        await rest("DELETE", path(key), 409),
        archiveError(key, "jira", requiresReport),
      );
      const fresh = await record(argsFor(key));
      await update(key, { status: "pr_changes" }, state("pr_changes", "grooming"));
      assert.equal((await snapshot(task)).outcome_report_id, null);
      const final = await record(argsFor(key));
      await strictArchive(key, "accepted", "conclusive");
      assert.ok((await snapshot(task)).archived_at);
      await update(key, { status: "done" }, state("done", "grooming"));
      const reopened = await snapshot(task);
      assert.deepEqual(reopened, {
        ...reopened,
        status: "done",
        outcome_report_id: null,
        archived_at: null,
      });
      assert.deepEqual(
        (await history(task)).map(({ id }) => id),
        [first.outcome.id, fresh.outcome.id, final.outcome.id],
      );
    });

    test("dashboard pause, resume, strict archive, manual archive and unarchive clear or retain the pointer", async () => {
      const key = "outcome-dashboard";
      const task = await addOutcomeTask(key, { status: "pr_changes" });
      const first = await record(argsFor(key));
      await transition(key, "pause", "paused", {
        status: "paused",
        summary: "Paused via dashboard",
      });
      assert.equal((await snapshot(task)).outcome_report_id, null);
      const paused = await record(argsFor(key));
      assert.equal(paused.status, "paused");
      await transition(key, "unpause", "unpaused", { status: "pr_changes" });
      assert.equal((await snapshot(task)).outcome_report_id, null);
      const fresh = await record(
        argsFor(key, { evidence: [fact(key, { disposition: "\u0085OBſOLETE " })] }),
      );
      assert.equal(fresh.outcome.decision, "obsolete");
      assert.equal((await rest("DELETE", path(key))).task.status, "archived");
      await events.expect("task_archived", { external_key: key, source_type: "jira" });
      const archived = await snapshot(task);
      assert.equal(archived.outcome_report_id, fresh.outcome.id);
      await rest("DELETE", `${path(key)}?manual=true`);
      await events.expect("task_archived", { external_key: key, source_type: "jira" });
      assert.deepEqual(await snapshot(task), { ...archived, outcome_report_id: null });
      assert.deepEqual(
        await rest("DELETE", path(key), 409),
        archiveError(key, "jira", requiresReport),
      );
      const corrected = await record(argsFor(key, { correction: true }), "task_outcome_corrected");
      await transition(key, "unarchive", "unarchived", { status: "in_progress" });
      const unarchived = await snapshot(task);
      assert.deepEqual(unarchived, {
        ...unarchived,
        status: "in_progress",
        outcome_report_id: null,
        archived_at: null,
      });
      assert.deepEqual(
        (await history(task)).map(({ id }) => id),
        [first.outcome.id, paused.outcome.id, fresh.outcome.id, corrected.outcome.id],
      );
    });

    test("invalid writes do not mutate selection; a whitespace reason stages but cannot be archived", async () => {
      const key = "outcome-invalid";
      const task = await addOutcomeTask(key, { status: "done" });
      const beforeReport = await snapshot(task);
      const base = argsFor(key);
      const { notes: _notes, ...withoutNotes } = base;
      for (const invalid of [
        withoutNotes,
        { ...base, decision: "accepted" },
        { ...base, evidence: [fact(key, { kind: "state", extra: true })] },
        { ...base, evidence: [fact(key, { author_type: "human", authorType: null })] },
        { ...base, artifacts: [{ type: "pr", supersedes: [4] }] },
      ]) {
        const response = await mcp.call(name, invalid);
        assert.equal(response.isError, true);
        assert.match(
          response.content[0].text,
          /^Invalid arguments for tool 'task_outcome_report': /,
        );
      }
      await toolError(
        name,
        { ...base, verified_at: "not-a-date" },
        "verified_at must be an ISO 8601 timestamp",
      );
      assert.deepEqual(await snapshot(task), beforeReport);
      assert.deepEqual(await history(task), []);
      const blank = await record({ ...base, evidence: [fact(key, { reason: " \u0085 " })] });
      assert.equal(blank.outcome.reason, "");
      assert.deepEqual(await rest("DELETE", path(key), 409), archiveError(key, "jira", badReport));
      assert.deepEqual(await snapshot(task), {
        ...beforeReport,
        outcome_report_id: blank.outcome.id,
      });
      const fresh = await record(base);
      await strictArchive(key, "accepted", "conclusive");
      assert.deepEqual(
        (await history(task)).map(({ id, reason }) => [id, reason]),
        [
          [blank.outcome.id, ""],
          [fresh.outcome.id, "Verified"],
        ],
      );
    });
  });
});
