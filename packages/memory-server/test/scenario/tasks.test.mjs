import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { connect, normalizeTask, rest, subscribe } from "./client.mjs";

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

  async function transition(key, action, flag, event, body) {
    const result = await rest("POST", `${path(key)}/${action}`, 200, body);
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
      { status: "in_progress", category: "grooming", summary: "Review requested" },
    );
    assert.equal(response.id, initial.id);
    assert.equal(response.created_at, initial.created_at);
    assert.equal(response.last_addressed, "2024-03-04T04:06:07.123456Z");
    assert.deepEqual(
      normalizeTask(response),
      expectedTask(key, {
        title: "Renamed",
        summary: "Review requested",
        category: "grooming",
        paused_reason: "hold",
      }),
    );
    assert.deepEqual(await get(), response);
    assert.equal((await get({ source_type: "github" })).title, "Other");
    const categoryOnly = await update(
      key,
      { category: "monitoring", summary: null },
      { status: "in_progress", category: "monitoring", summary: "Review requested" },
    );
    assert.deepEqual(categoryOnly, { ...response, category: "monitoring" });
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
      (await transition(key, "unarchive", "unarchived", { status: "pr_changes" })).status,
      "pr_changes",
    );
    assert.deepEqual(await rest("POST", `${path(key)}/unarchive`, 404), {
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
    for (const query of [
      "limit=bad",
      "limit=-1",
      "offset=1.5",
      "offset=-1",
      "status=invalid",
      "limit=",
    ]) {
      assert.equal(await rest("GET", `?${query}`, 500), "Internal Server Error");
    }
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
});
