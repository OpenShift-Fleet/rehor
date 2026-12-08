import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { connect } from "./client.mjs";

const external_key = "document-scenario";
const manual = { source_type: "manual" };
const sentinel = "synthetic-private-document-contents";
const rpc = (args, action = "create", version = "2.0") =>
  `{"jsonrpc":"${version}","id":"document-request","method":"tools/call","params":{"name":"task_document_${action}","arguments":${args}}}`;
const wireArgs = (name, data) =>
  `{"external_key":"${external_key}","name":"${name}","data":${data}}`;

function toolValue(result, wrap = false) {
  assert.equal(result.isError, false, JSON.stringify(result.content));
  const value = wrap ? result.structuredContent.result : result.structuredContent;
  assert.deepEqual(result._meta, wrap ? { fastmcp: { wrap_result: true } } : undefined);
  assert.deepEqual(
    result.content.map(({ type, text }) => [type, JSON.parse(text)]),
    Array.isArray(value) && !value.length ? [] : [["text", value]],
  );
  return value;
}

function errorText(result) {
  assert.equal(result.isError, true);
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, "text");
  assert.ok(!JSON.stringify(result).includes(sentinel));
  return result.content[0].text;
}

function assertRejected({ response, message, text }) {
  assert.ok(
    !response.ok || typeof message?.error?.code === "number" || message?.result?.isError === true,
  );
  assert.ok(!text.includes(sentinel));
}

function metadata({ id, name, revision, created_at, updated_at }) {
  assert.ok(Number.isInteger(id) && id > 0);
  for (const timestamp of [created_at, updated_at]) {
    assert.match(timestamp, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{6})?\+00:00$/);
  }
  return { id, name, revision, created_at, updated_at };
}

describe("task document scenarios", { skip: process.env.CONTRACT_WRITES !== "1" }, () => {
  let mcp;
  before(async () => {
    mcp = await connect();
  });
  after(async () => {
    await mcp?.close();
  });
  const call = (action, args) => mcp.call(`task_document_${action}`, { external_key, ...args });
  const doc = async (action, args) => toolValue(await call(action, args), action === "list");
  const fail = async (action, args, pattern) =>
    assert.match(errorText(await call(action, args)), pattern);

  test("CRUD returns exact metadata and arbitrary JSON; list and delete omit data", async () => {
    assert.deepEqual(await doc("list"), []);
    const data = { sentinel, nested: [null, false, { number: 1.25 }], text: "🙂 \\u0000" };
    const created = await doc("create", { name: "  zeta\u0085", data });
    const original = metadata(created);
    assert.deepEqual(created, {
      ...original,
      external_key,
      source_type: "jira",
      name: "zeta",
      revision: 1,
      data,
    });
    assert.equal(created.created_at, created.updated_at);
    assert.deepEqual(await doc("get", { name: "zeta" }), created);
    const scalar = await doc("create", { name: "alpha", data: "123" });
    assert.equal((await doc("get", { name: "alpha" })).data, "123");
    assert.deepEqual(await doc("list"), [metadata(scalar), original]);
    await fail("create", { name: " zeta ", data }, /already exists.*use task_document_update/);
    const updated = await doc("update", {
      name: "zeta",
      data: null,
      expected_id: created.id,
      expected_revision: 1,
    });
    assert.deepEqual(updated, {
      ...created,
      data: null,
      revision: 2,
      updated_at: updated.updated_at,
    });
    assert.ok(updated.updated_at > updated.created_at);
    assert.deepEqual(await doc("get", { name: "zeta" }), updated);
    assert.deepEqual(
      await doc("delete", { name: "zeta", expected_id: created.id, expected_revision: 2 }),
      {
        ...metadata(updated),
        external_key,
        source_type: "jira",
        deleted: true,
      },
    );
    await fail("get", { name: "zeta" }, /Task document 'zeta' not found/);
    await doc("delete", { name: "alpha" });
  });

  test("identities stay untrimmed, sources are isolated and archived tasks remain writable", async () => {
    const name = "🙂".repeat(200);
    const created = await doc("create", { ...manual, name: ` ${name} `, data: false });
    assert.equal(created.name, name);
    assert.equal(created.source_type, "manual");
    await fail("get", { name }, /not found/);
    await fail("get", { name, ...manual, external_key: ` ${external_key} ` }, /Task .* not found/);
    await fail("list", { source_type: " manual " }, /Task .* not found/);
    assert.equal((await doc("update", { ...manual, name, data: [] })).revision, 2);
    assert.ok((await doc("delete", { ...manual, name })).deleted);
  });

  test("parallel creates and revision-checked updates each have one winner", async () => {
    const name = "race";
    const race = async (action, options, loser, revision) => {
      const attempts = await Promise.all(
        [1, 2].map((index) => call(action, { name, ...options, data: { sentinel, index } })),
      );
      const winners = attempts.filter((attempt) => !attempt.isError);
      assert.equal(winners.length, 1);
      assert.match(errorText(attempts.find((attempt) => attempt.isError)), loser);
      const winner = toolValue(winners[0]);
      assert.equal(winner.revision, revision);
      assert.deepEqual(await doc("get", { name }), winner);
      return winner;
    };
    const original = await race("create", {}, /already exists/, 1);
    await race(
      "update",
      { expected_revision: 1, expected_id: original.id },
      /Revision conflict.*current revision is 2/,
      2,
    );
    await fail(
      "delete",
      { name, expected_revision: 1 },
      /Revision conflict.*current revision is 2/,
    );
    assert.ok((await doc("delete", { name })).deleted);
  });

  test("stale generation guards reject both writes even if revision matches after recreation", async () => {
    const name = "generation";
    const initial = await doc("create", { name, data: "old" });
    await doc("delete", { name, expected_id: initial.id, expected_revision: 1 });
    const recreated = await doc("create", { name, data: "recreated" });
    assert.notEqual(recreated.id, initial.id);
    assert.equal(recreated.revision, 1);
    const guards = { name, expected_id: initial.id, expected_revision: 1 };
    for (const action of ["update", "delete"]) {
      await fail(
        action,
        { ...guards, ...(action === "update" && { data: sentinel }) },
        /Document conflict.*deleted and recreated/,
      );
    }
    assert.deepEqual(await doc("get", { name }), recreated);
    // Revision alone does not guard generations.
    assert.equal(
      (await doc("update", { name, expected_id: null, expected_revision: "1", data: true }))
        .revision,
      2,
    );
    await doc("delete", { name, expected_id: `+${recreated.id}`, expected_revision: 2 });
  });

  test("invalid arguments are rejected without writing or echoing payloads", async () => {
    const name = "validation";
    for (const fields of [
      { name: "\u0085\u001c" },
      { name: "🙂".repeat(201) },
      { external_key: " " },
      { source_type: " " },
      { name: { sentinel } },
      { data: { [sentinel]: "\0" } },
      { [sentinel]: true },
      { data: undefined },
    ]) {
      assertRejected(
        await mcp.raw(rpc(JSON.stringify({ external_key, name, data: { sentinel }, ...fields }))),
      );
    }
    assertRejected(await mcp.raw(rpc(wireArgs(name, `[{"${sentinel}\\ud800":true}]`))));
    assert.deepEqual(await doc("list"), []);

    const created = await doc("create", { name, data: null });
    assertRejected(
      await mcp.raw(
        rpc(JSON.stringify({ external_key, name, data: sentinel, expected_revision: 0 }), "update"),
      ),
    );
    assertRejected(
      await mcp.raw(rpc(JSON.stringify({ external_key, name, expected_id: -1 }), "delete")),
    );
    assert.deepEqual(await doc("get", { name }), created);
    await doc("delete", { name });
  });

  test("raw decimal precision rejects lossy inputs without writing or echoing content", async () => {
    const name = "numbers";
    const accepted = await mcp.raw(
      rpc(wireArgs(name, '[0.1,1e3,-0.0,9007199254740992,"9007199254740993"]')),
    );
    assert.equal(accepted.response.status, 200);
    const created = toolValue(accepted.message.result);
    assert.deepEqual(created.data, [0.1, 1000, 0, 2 ** 53, "9007199254740993"]);
    for (const number of [
      "1e400",
      "1e-400",
      "9007199254740993.0",
      "1.00000000000000000001",
      "NaN",
    ]) {
      const rejected = await mcp.raw(
        rpc(wireArgs(name, `["${sentinel}",{"x":${number}}]`), "update"),
      );
      assertRejected(rejected);
      if (!/^1e[+-]?400$/.test(number)) assert.ok(!rejected.text.includes(number));
    }
    for (const field of ["expected_id", "expected_revision"]) {
      const rejected = await mcp.raw(
        rpc(`{"external_key":"${external_key}","name":"${name}","${field}":1e400}`, "delete"),
      );
      assertRejected(rejected);
    }
    assert.deepEqual(await doc("get", { name }), created);
    await doc("delete", { name });
    const existing = await mcp.raw(
      rpc(JSON.stringify({ external_key, ...manual, name: "python-number" }), "get"),
    );
    assert.equal(existing.response.status, 200);
    assert.match(existing.message.result.content[0].text, /"data":\s*9007199254740993\b/);
  });

  test("malformed HTTP envelopes and unknown sessions do not echo document payloads", async () => {
    const args = wireArgs("envelope", `{"private":"${sentinel}"}`);
    assertRejected(await mcp.raw(rpc(args, "create", "1.0")));
    for (const sessionId of [randomUUID(), ""]) {
      const unknown = await mcp.raw(rpc(args), { "mcp-session-id": sessionId });
      assertRejected(unknown);
      assert.equal(unknown.response.headers.get("mcp-session-id"), null);
    }
    assertRejected(await mcp.raw(rpc(args), { accept: "application/json" }));
    assertRejected(await mcp.raw(rpc(`["${sentinel}"]`)));
    await fail("get", { name: "envelope" }, /not found/);
  });
});
