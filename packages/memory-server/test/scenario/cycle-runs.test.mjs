import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { readonlyUrl } from "../contract/urls.mjs";
import {
  assertRequestMetrics,
  assertRestTimestamp,
  connect,
  request,
  subscribe,
} from "./client.mjs";

const path = "/api/cycle-runs";
const transcript = Buffer.from(
  '{"role":"assistant","text":"Příliš žluťoučký kůň"}\n{"role":"user"}\n',
);
// Produced by Python zstandard with a checksum, with and without write_content_size.
const frames = [
  "KLUv/SRMYQIAeyJyb2xlIjoiYXNzaXN0YW50IiwidGV4dCI6IlDFmcOtbGnFoSDFvmx1xaVvdcSNa8O9IGvFr8WIIn0KeyJyb2xlIjoidXNlciJ9CiwBKBM=",
  "KLUv/QQAYQIAeyJyb2xlIjoiYXNzaXN0YW50IiwidGV4dCI6IlDFmcOtbGnFoSDFvmx1xaVvdcSNa8O9IGvFr8WIIn0KeyJyb2xlIjoidXNlciJ9CiwBKBM=",
];

async function json(method, route, status, body, headers) {
  const response = await request(method, route, body, headers);
  assert.equal(response.status, status, `${method} ${route}`);
  assert.equal(response.headers.get("content-type"), "application/json");
  return response.json();
}

const list = (query = "") => json("GET", `${path}${query}`, 200);
const scoped = (instance) => list(`?instance_id=${encodeURIComponent(instance)}`);
const transcriptPath = (id) => `${path}/${id}/transcript`;

async function expectBytes(route, type, bytes) {
  const response = await request("GET", route);
  assert.equal(response.status, 200, route);
  assert.equal(response.headers.get("content-type"), type);
  assert.equal(response.headers.get("content-length"), String(bytes.length));
  assert.equal(response.headers.get("content-encoding"), null);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
}

describe("cycle-run REST scenarios", { skip: process.env.CONTRACT_WRITES !== "1" }, () => {
  let mcp, events;
  before(async () => {
    mcp = await connect();
    events = await subscribe((type) => type === "cycle_run_added");
  });
  after(async () => {
    events?.close();
    await mcp?.close();
  });

  async function expectEvent({ id, task_id, cycle_type, instance_id }) {
    await events.expect("cycle_run_added", { id, task_id, cycle_type, instance_id });
  }

  async function post(body, headers) {
    const run = await json("POST", path, 201, body, headers);
    await expectEvent(run);
    assert.ok(Number.isInteger(run.id) && run.id > 0);
    assertRestTimestamp(run.created_at);
    assertRestTimestamp(run.started_at);
    if (run.finished_at !== null) assertRestTimestamp(run.finished_at);
    return run;
  }

  async function taskId(external_key, source_type = "jira") {
    const result = await mcp.call("task_get", { external_key, source_type });
    assert.equal(result.isError, false);
    const { id } = result.structuredContent.result;
    assert.ok(Number.isInteger(id) && id > 0);
    return id;
  }

  test("inserts defaults, filters by last query value, and paginates newest first", async () => {
    const instance_id = "cycle list 🚀";
    const first = await post({ task_id: 0, instance_id }, { "content-type": "text/plain" });
    assert.deepEqual(first, {
      id: first.id,
      task_id: null,
      cycle_type: "task_work",
      instance_id,
      started_at: first.created_at,
      finished_at: null,
      tool_calls: null,
      tokens_used: null,
      progress: {},
      input_prompt: null,
      created_at: first.created_at,
      has_transcript: false,
    });
    const task_id = await taskId("cycle-github-only", "github");
    const second = await post({
      instance_id: "cycle list other",
      task_id: String(task_id),
      cycle_type: "custom",
      progress: '{"last_step":"done"}',
      started_at: "2025-01-01T01:00:00.123456+01:00",
      finished_at: "2025-01-01T00:01:00Z",
      input_prompt: "Do the work",
      tool_calls: 0,
      tokens_used: 0,
    });
    assert.deepEqual(second, {
      ...first,
      id: second.id,
      task_id,
      instance_id: "cycle list other",
      cycle_type: "custom",
      started_at: "2025-01-01T00:00:00.123456+00:00",
      finished_at: "2025-01-01T00:01:00+00:00",
      progress: { last_step: "done" },
      input_prompt: "Do the work",
      tool_calls: 0,
      tokens_used: 0,
      created_at: second.created_at,
    });
    const all = await list();
    assert.equal(all.limit, 50);
    assert.equal(all.offset, 0);
    assert.deepEqual(all.items.slice(0, 2), [second, first]);
    assert.deepEqual(await list("?limit=1&offset=1"), {
      items: [first],
      total: all.total,
      limit: 1,
      offset: 1,
    });
    assert.deepEqual(await list("?limit=0"), { items: [], total: all.total, limit: 0, offset: 0 });
    assert.deepEqual(await list("?limit=1&offset=100000"), {
      items: [],
      total: all.total,
      limit: 1,
      offset: 100000,
    });
    assert.deepEqual(
      await list(
        `?instance_id=missing&instance_id=cycle+list+other&cycle_type=custom&task_id=${task_id}`,
      ),
      {
        items: [second],
        total: 1,
        limit: 50,
        offset: 0,
      },
    );
    assert.deepEqual(
      (await list(`?task_id=none&instance_id=${encodeURIComponent(instance_id)}`)).items,
      [first],
    );
    assert.deepEqual(
      (await list(`?task_id=${task_id}&instance_id=${encodeURIComponent(instance_id)}`)).items,
      [],
    );
    assert.deepEqual((await list("?instance_id=&cycle_type=")).items, all.items);
    assert.deepEqual(await json("GET", `${path}?task_id=&instance_id=&cycle_type=`, 400), {
      error: "task_id and run_id must be positive integers (task_id also accepts none)",
    });
  });

  test("completion merges into the latest eligible check-in without changing its identity", async () => {
    const instance_id = "cycle-merge";
    const task_id = await taskId("cycle-shared");
    const other_id = await taskId("cycle-github-only", "github");
    const args = {
      instance_id,
      task_id,
      cycle_type: "triage_only",
      tool_calls: 7,
      tokens_used: 20,
      started_at: "2025-03-01T01:00:00.100000Z",
      progress: { notes: "keep", nested: { old: true } },
    };
    const check = await mcp.call("progress_store", args);
    assert.equal(check.isError, false);
    const checkIn = check.structuredContent;
    await expectEvent(checkIn);
    const [open, expired] = (await scoped(instance_id)).items;
    assert.equal(open.id, checkIn.id);
    assert.equal(expired.progress.last_step, "expired");
    assert.notEqual(open.id, expired.id);

    const finalized = await post({
      instance_id,
      task_id: other_id,
      cycle_type: "idle",
      tool_calls: 0,
      tokens_used: 0,
      started_at: "2025-03-01T02:00:00Z",
      input_prompt: "Check this",
      progress: { nested: { new: true } },
    });
    assert.deepEqual(finalized, {
      ...open,
      finished_at: finalized.finished_at,
      progress: { notes: "keep", nested: { new: true } },
      input_prompt: "Check this",
    });
    assertRestTimestamp(finalized.finished_at);
    assert.deepEqual(await post({ instance_id, input_prompt: null }), finalized);
    const completed = await post({
      instance_id,
      cycle_type: "error",
      transcript_b64: frames[0],
      started_at: "2025-03-01T01:30:00.000001+01:00",
      finished_at: "2025-03-01T03:00:00Z",
      tool_calls: 8,
      tokens_used: 30,
    });
    assert.deepEqual(completed, {
      ...finalized,
      cycle_type: "error",
      has_transcript: true,
      started_at: "2025-03-01T00:30:00.000001+00:00",
      finished_at: "2025-03-01T03:00:00+00:00",
      tool_calls: 8,
      tokens_used: 30,
    });
    const next = await post({ instance_id });
    assert.equal(next.finished_at, null);
    assert.equal(next.has_transcript, false);
    assert.notEqual(next.id, completed.id);
    assert.deepEqual((await scoped(instance_id)).items, [next, completed, expired]);
    await expectBytes(
      transcriptPath(completed.id),
      "application/zstd",
      Buffer.from(frames[0], "base64"),
    );
  });

  test("unknown task IDs preserve the transcript and only fall back to Jira external_key", async () => {
    const instance_id = "cycle-fallback";
    const task_id = await taskId("cycle-shared");
    const missing = 2147483647;
    const orphan = await post({
      instance_id,
      task_id: String(missing),
      transcript_b64: frames[1],
      progress: { external_key: "cycle-github-only", supplied_task_id: 1 },
    });
    assert.equal(orphan.task_id, null);
    assert.equal(orphan.supplied_task_id, missing);
    assert.deepEqual(orphan.progress, {
      external_key: "cycle-github-only",
      supplied_task_id: missing,
    });
    await expectBytes(
      `${transcriptPath(orphan.id)}?decompress=true`,
      "application/x-ndjson",
      transcript,
    );
    const restored = await post({
      task_id: missing,
      transcript_b64: frames[0],
      instance_id,
      progress: JSON.stringify({ external_key: "cycle-shared" }),
    });
    assert.equal(restored.task_id, task_id);
    assert.equal(restored.supplied_task_id, missing);
    assert.deepEqual(restored.progress, {
      external_key: "cycle-shared",
      supplied_task_id: missing,
    });
    const noProgress = await post({ task_id: missing, instance_id, transcript_b64: frames[0] });
    assert.equal(noProgress.task_id, null);
    assert.equal(noProgress.supplied_task_id, missing);
    assert.deepEqual(noProgress.progress, {});
    const legacyKey = await post({ instance_id, progress: { jira_key: "cycle-shared" } });
    assert.equal(legacyKey.task_id, null);
    const { items } = await scoped(instance_id);
    assert.deepEqual(items, [
      legacyKey,
      ...[noProgress, restored, orphan].map(({ supplied_task_id, ...row }) => row),
    ]);
  });

  test("retries an FK race unlinked, keeping progress and the transcript", async () => {
    const task_id = await taskId("cycle-fk-race");
    const run = await post({
      task_id,
      instance_id: "cycle-race",
      transcript_b64: frames[0],
      progress: { summary: "done" },
    });
    assert.equal(run.task_id, null);
    assert.equal(run.supplied_task_id, task_id);
    assert.deepEqual(run.progress, { summary: "done", supplied_task_id: task_id });
    const { supplied_task_id, ...stored } = run;
    assert.deepEqual((await scoped("cycle-race")).items, [stored]);
    await expectBytes(transcriptPath(run.id), "application/zstd", Buffer.from(frames[0], "base64"));
  });

  test("groups linked, orphan, and no-key runs with SQL sums, ordering, and Jira-only resolution", async () => {
    const instance_id = "cycle-groups";
    const task_id = await taskId("cycle-shared");
    await post({
      instance_id,
      task_id,
      transcript_b64: frames[0],
      tool_calls: 2,
      tokens_used: 17,
      started_at: "2025-01-01T00:03:00.000001Z",
      progress: { external_key: "not-the-task-key" },
    });
    const groups = (query = "") => json("GET", `${path}/by-task${query}`, 200);
    const empty = {
      task_id: null,
      external_key: null,
      source_type: null,
      title: null,
      task_status: null,
      repo: null,
      cycle_count: 1,
      transcript_count: 0,
      total_tool_calls: null,
      total_tokens: null,
      first_cycle: "2025-01-01T00:02:00+00:00",
      last_cycle: "2025-01-01T00:02:00+00:00",
    };
    assert.deepEqual(await groups("?instance_id=missing&instance_id=cycle-groups"), {
      total: 3,
      items: [
        {
          task_id,
          external_key: "cycle-shared",
          source_type: "jira",
          title: "Jira task",
          task_status: "done",
          repo: "org/jira",
          cycle_count: 2,
          transcript_count: 1,
          total_tool_calls: 2147483649,
          total_tokens: 17,
          first_cycle: "2025-01-01T00:00:00+00:00",
          last_cycle: "2025-01-01T00:03:00.000001+00:00",
        },
        empty,
        {
          ...empty,
          external_key: "cycle-github-only",
          repo: "org/orphan",
          first_cycle: "2025-01-01T00:01:00+00:00",
          last_cycle: "2025-01-01T00:01:00+00:00",
        },
      ],
    });
    assert.deepEqual(await groups("?instance_id=missing"), { items: [], total: 0 });
    const all = await groups();
    assert.equal(all.total, all.items.length);
    assert.equal(all.items.filter((item) => item.external_key === "cycle-shared").length, 1);
  });

  test("serves exact raw bytes and decompresses Python frames with or without a content size", async () => {
    for (const frame of frames) {
      const run = await post({ transcript_b64: frame });
      const route = transcriptPath(run.id);
      for (const query of [
        "",
        "?decompress=off",
        "?decompress=on",
        "?decompress=true&decompress=no",
      ]) {
        await expectBytes(`${route}${query}`, "application/zstd", Buffer.from(frame, "base64"));
      }
      for (const token of ["TrUe", "1", "YES"]) {
        await expectBytes(`${route}?decompress=${token}`, "application/x-ndjson", transcript);
      }
      await assertRequestMetrics([["GET", `${path}/:id/transcript`, 200]]);
    }
  });

  test("round-trips a multi-megabyte transcript upload", async () => {
    const lines = Array.from({ length: 1024 }, () =>
      JSON.stringify({ role: "tool", text: randomBytes(4096).toString("base64") }),
    );
    const bytes = Buffer.from(`${lines.join("\n")}\n`);
    const frame = zstdCompressSync(bytes);
    const transcript_b64 = frame.toString("base64");
    assert.ok(transcript_b64.length > 5 * 1024 * 1024);
    const { id } = await post({ transcript_b64 });
    await expectBytes(transcriptPath(id), "application/zstd", frame);
    await expectBytes(`${transcriptPath(id)}?decompress=true`, "application/x-ndjson", bytes);
  });

  test("serves corrupt transcript bytes but rejects decompression", async () => {
    const invalid = Buffer.from("not a frame");
    const { id } = await post({ transcript_b64: invalid.toString("base64") });
    await expectBytes(transcriptPath(id), "application/zstd", invalid);
    const result = await json("GET", `${transcriptPath(id)}?decompress=true`, 500);
    assert.deepEqual(Object.keys(result), ["error"]);
    assert.match(result.error, /^Decompression failed: .+$/);
  });

  test("rejects invalid requests without creating rows or emitting successful write events", async () => {
    const instance_id = "cycle-errors";
    const missing = "002147483647";
    assert.deepEqual(await json("GET", transcriptPath(missing), 404), {
      error: `Cycle run ${missing} not found`,
    });
    assert.deepEqual(await json("GET", `${path}?task_id=no`, 400), {
      error: "task_id and run_id must be positive integers (task_id also accepts none)",
    });
    for (const [method, route, body] of [
      ["GET", transcriptPath("not-an-id")],
      ...["limit=", "limit=-1", "offset=-1", "offset=1.5"].map((query) => [
        "GET",
        `${path}?${query}`,
      ]),
      ["POST", path, "{"],
      ...[
        { task_id: "not-an-id" },
        { started_at: "not-a-date" },
        { progress: "{" },
        { tool_calls: 2147483648 },
        { cycle_type: null },
        { transcript_b64: "x" },
      ].map((fields) => ["POST", path, { instance_id, ...fields }]),
    ]) {
      const response = await request(method, route, body);
      assert.equal(response.status, 500, `${method} ${route} ${JSON.stringify(body)}`);
      assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
      assert.equal(await response.text(), "Internal Server Error");
    }
    assert.deepEqual((await scoped(instance_id)).items, []);
    const run = await post({ instance_id });
    assert.deepEqual(await json("GET", transcriptPath(run.id), 404), {
      error: `Cycle run ${run.id} has no transcript`,
    });
    await assertRequestMetrics([
      ["POST", path, 201],
      ["POST", path, 500],
      ["GET", path, 200],
      ["GET", path, 400],
      ["GET", path, 500],
      ["GET", `${path}/by-task`, 200],
      ["GET", `${path}/:id/transcript`, 404],
    ]);
    for (const [method, route] of [
      ["GET", path],
      ["POST", path],
      ["GET", `${path}/by-task`],
      ["GET", transcriptPath(run.id)],
    ]) {
      const response = await fetch(new URL(route, readonlyUrl), {
        method,
        headers: { "x-api-key": process.env.READONLY_API_KEY },
        signal: AbortSignal.timeout(3000),
      });
      assert.equal(response.status, 404, `${method} ${route}`);
      assert.deepEqual(await response.json(), { error: "not found" });
    }
  });
});
