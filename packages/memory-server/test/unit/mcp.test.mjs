import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { test } from "node:test";
import {
  CLIENT_CAPABILITIES_META_KEY,
  DEFAULT_MAX_REQUEST_BODY_SIZE,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import fastify from "fastify";
import { z } from "zod";
import { createEventBus } from "../../dist/events.js";
import { setupLogging } from "../../dist/log.js";
import { mountMcp } from "../../dist/mcp.js";
import { recordRequest, registry } from "../../dist/metrics.js";
import { registerProgressTools } from "../../dist/progress-tools.js";
import { mountTaskRoutes } from "../../dist/task-routes.js";
import { registerTaskTools } from "../../dist/task-tools.js";
import { coerceArgs } from "../../dist/tool-input.js";
import { createToolRegistry, resolveInstanceId } from "../../dist/tools.js";

const legacy = "2025-11-25";
const modern = "2026-07-28";
const fixture = "synthetic-private-mcp-input";
const handlerError = "Task example not found";
const instanceHeader = "x-bot-instance-id";
const fromWire = (text) => Buffer.from(text, "utf8").toString("latin1");

const rpc = (method, params) => ({ jsonrpc: "2.0", id: 1, method, params });
const init = rpc("initialize", {
  protocolVersion: legacy,
  capabilities: {},
  clientInfo: { name: "fixture", version: "0" },
});
const meta = { [PROTOCOL_VERSION_META_KEY]: modern, [CLIENT_CAPABILITIES_META_KEY]: {} };

async function post(url, body, headers = {}) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(3000),
  });
  const raw = await response.text();
  assert.ok(
    !raw.includes(fixture),
    `wire response echoed caller content: ${raw.replaceAll(fixture, "<fixture>")}`,
  );
  const sse = raw.split("\n").find((line) => line.startsWith("data: {"));
  return { response, message: raw ? JSON.parse(sse ? sse.slice(6) : raw) : undefined };
}

test("boolean argument coercion accepts agent spellings and leaves other fields alone", () => {
  const schema = z.toJSONSchema(z.strictObject({ flag: z.boolean(), label: z.string() }));
  for (const [flag, expected] of [
    ["true", true],
    ["YeS", true],
    [1, true],
    ["off", false],
    [0, false],
    [fixture, fixture],
  ]) {
    assert.deepEqual(coerceArgs({ flag, label: "true" }, schema), {
      flag: expected,
      label: "true",
    });
  }
});

test("integer argument coercion only accepts signed or unsigned digit strings for integer fields", () => {
  const schema = z.toJSONSchema(
    z.strictObject({
      id: z.int32().nullable().default(null),
      limit: z.int().default(5),
      label: z.string(),
      number: z.number(),
      union: z.union([z.string(), z.int()]),
    }),
    { io: "input" },
  );
  assert.deepEqual(
    coerceArgs({ id: "5", limit: "-1", label: "1", number: "2", union: "3" }, schema),
    {
      id: 5,
      limit: -1,
      label: "1",
      number: "2",
      union: "3",
    },
  );
  assert.deepEqual(coerceArgs({ id: "+5", limit: "0" }, schema), { id: 5, limit: 0 });
  for (const id of ["1_000", "1.0", " 5 ", "5\n", "٥", true, false, null]) {
    assert.deepEqual(coerceArgs({ id }, schema), { id });
  }
});

test("progress validates int4 bounds and timestamps before touching the database", async (t) => {
  const tools = createToolRegistry();
  const query = t.mock.fn();
  registerProgressTools(tools, { query }, createEventBus());
  const app = fastify();
  mountMcp(app, tools);
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());
  const url = `${address}/mcp`;
  const { response } = await post(url, init);
  const headers = { "mcp-session-id": response.headers.get("mcp-session-id") };
  for (const [name, field, value] of [
    ["progress_load", "task_id", "2147483648"],
    ["progress_store", "task_id", -2147483649],
    ["progress_store", "tool_calls", 2147483648],
    ["progress_store", "tokens_used", -2147483649],
    ["progress_store", "started_at", fixture],
    ["progress_store", "finished_at", "2024-W01-1T00:00:00Z"],
  ]) {
    const args = { ...(name === "progress_store" && { instance_id: "unit" }), [field]: value };
    const { message } = await post(url, rpc("tools/call", { name, arguments: args }), headers);
    assert.equal(message.result.isError, true);
    assert.ok(
      message.result.content[0].text.startsWith(`Invalid arguments for tool '${name}': ${field}:`),
    );
  }
  assert.equal(query.mock.callCount(), 0);
});

for (const [requested, negotiated] of [
  ["2025-11-25", "2025-11-25"],
  ["2025-06-18", "2025-06-18"],
  ["2025-03-26", "2025-03-26"],
  ["2024-11-05", "2024-11-05"],
  ["2023-01-01", "2025-11-25"],
  ["2024-10-07", "2025-11-25"],
]) {
  test(`legacy MCP negotiates ${requested} to ${negotiated} for the session`, async (t) => {
    const app = fastify();
    mountMcp(app, createToolRegistry());
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    t.after(() => app.close());
    const url = `${address}/mcp`;
    const { response, message } = await post(url, {
      ...init,
      params: { ...init.params, protocolVersion: requested },
    });
    assert.equal(response.status, 200);
    assert.equal(message.result.protocolVersion, negotiated);
    const session = response.headers.get("mcp-session-id");
    assert.ok(session);
    const headers = { "mcp-session-id": session, "mcp-protocol-version": negotiated };

    const initialized = await post(
      url,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      headers,
    );
    assert.equal(initialized.response.status, 202);

    const list = rpc("tools/list", {});
    const mismatchedHeaders = {
      ...headers,
      "mcp-protocol-version": negotiated === legacy ? "2025-03-26" : legacy,
    };
    const mismatch = await post(url, list, mismatchedHeaders);
    assert.equal(mismatch.response.status, 400);
    assert.deepEqual(mismatch.message.error, { code: -32000, message: "MCP request failed" });

    const listed = await post(url, list, headers);
    assert.equal(listed.response.status, 200);
    assert.deepEqual(listed.message.result.tools, []);

    const rejectedDelete = await fetch(url, {
      method: "DELETE",
      headers: mismatchedHeaders,
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(rejectedDelete.status, 400);
    assert.deepEqual((await rejectedDelete.json()).error, {
      code: -32000,
      message: "MCP request failed",
    });

    const deleted = await fetch(url, {
      method: "DELETE",
      headers,
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(deleted.status, 200);
    await deleted.text();
  });
}

test("both MCP eras sanitize tool and envelope errors and count protocol versions", {
  timeout: 10000,
}, async (t) => {
  registry.resetMetrics();
  const logs = [];
  for (const stream of [process.stdout, process.stderr]) {
    t.mock.method(stream, "write", (line) => {
      logs.push(String(line));
      return true;
    });
  }
  setupLogging(true);
  t.after(() => setupLogging(false));
  const tools = createToolRegistry();
  tools.register({
    name: "fixture",
    description: "Unit test only",
    schema: z.strictObject({
      count: z.number(),
      flavor: z.enum(["plain", "sweet"]).optional(),
      nested: z.strictObject({ flag: z.boolean() }),
      labels: z.record(z.string(), z.number()).optional(),
      title: z.string(),
      metadata: z.record(z.string(), z.unknown()).optional(),
      quantity: z.union([z.number(), z.null()]).optional(),
    }),
    handler(args, headers) {
      if (args.count === -1) throw new Error(handlerError);
      return { content: [{ type: "text", text: resolveInstanceId(headers) }] };
    },
  });
  const app = fastify();
  app.addHook("onResponse", async (request, reply) => {
    recordRequest(request.method, request.url, reply.statusCode, reply.elapsedTime / 1000);
  });
  mountMcp(app, tools);
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());
  const url = `${address}/mcp`;

  const { response, message } = await post(url, init);
  assert.equal(message.result.protocolVersion, legacy);
  assert.equal(message.result.serverInfo.name, "Bot Memory");
  const session = response.headers.get("mcp-session-id");
  assert.ok(session);
  const legacyHeaders = { "mcp-session-id": session };
  const modernHeaders = { "mcp-protocol-version": modern };

  for (const version of [legacy, modern]) {
    const call = (name, args, extra) =>
      post(
        url,
        rpc("tools/call", {
          name,
          arguments: args,
          ...(version === modern && { _meta: meta }),
        }),
        version === modern
          ? { ...modernHeaders, "mcp-method": "tools/call", "mcp-name": name, ...extra }
          : { ...legacyHeaders, ...extra },
      );
    const valid = { count: 1, nested: { flag: true }, title: "Fixture" };
    const ok = await call("fixture", valid, { [instanceHeader]: fromWire("記録") });
    assert.equal(ok.message.result.content[0].text, "記録");
    assert.equal(ok.response.headers.get("mcp-session-id"), version === legacy ? session : null);

    const bad = await call("fixture", {
      count: fixture,
      flavor: fixture,
      nested: { flag: fixture, [fixture]: fixture },
      labels: { [fixture]: fixture },
      metadata: fixture,
      quantity: fixture,
      [fixture]: fixture,
      [`${fixture}-second`]: fixture,
    });
    assert.equal(bad.response.status, 200);
    assert.equal(bad.message.result.isError, true);
    const detail = bad.message.result.content[0].text;
    assert.equal(
      detail,
      "Invalid arguments for tool 'fixture': " +
        [
          "count: expected number",
          "flavor: expected one of 'plain', 'sweet'",
          "nested: expected boolean",
          "<extra-key>: unexpected argument",
          "labels: expected number",
          "title: required",
          "metadata: expected object",
          "quantity: invalid value",
          "<extra-key>: unexpected argument",
          "<extra-key>: unexpected argument",
        ].join("; "),
    );
    const unknown = await call(fixture, valid);
    assert.deepEqual(unknown.message.error, {
      code: -32602,
      message: version === modern ? "Invalid params" : "Tool not found",
    });
    const threw = await call("fixture", { ...valid, count: -1 });
    assert.equal(threw.response.status, 200);
    assert.equal(threw.message.result.isError, true);
    assert.deepEqual(threw.message.result.content, [
      { type: "text", text: `Error calling tool 'fixture': ${handlerError}` },
    ]);

    const malformed = await post(
      url,
      rpc("tools/list", [fixture]),
      version === modern ? modernHeaders : legacyHeaders,
    );
    assert.equal(malformed.response.status, 400);
    assert.equal(malformed.message.id, 1);
    assert.equal(malformed.message.error.code, -32600);
  }

  const list = rpc("tools/list", { _meta: meta });
  const modernList = { ...modernHeaders, "mcp-method": "tools/list" };
  const stateless = await post(url, list, { ...modernList, "mcp-session-id": "unknown-session" });
  assert.equal(stateless.response.status, 200);
  assert.equal(stateless.response.headers.get("mcp-session-id"), null);
  assert.equal(stateless.message.result.tools[0].name, "fixture");
  for (const headers of [
    { ...modernList, "mcp-method": fixture },
    { ...modernList, "mcp-protocol-version": fixture },
  ]) {
    const rejection = await post(url, list, headers);
    assert.equal(rejection.response.status, 400);
    assert.deepEqual(rejection.message, {
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32020, message: "Bad Request: the request headers and body disagree" },
    });
  }
  const unsupportedModern = await post(
    url,
    rpc("tools/list", { _meta: { ...meta, [PROTOCOL_VERSION_META_KEY]: fixture } }),
    { ...modernList, "mcp-protocol-version": fixture },
  );
  assert.equal(unsupportedModern.response.status, 400);
  assert.deepEqual(unsupportedModern.message.error, {
    code: -32022,
    message: "Unsupported protocol version",
    data: { supported: [modern] },
  });
  const badMeta = {
    ...meta,
    [CLIENT_CAPABILITIES_META_KEY]: { extensions: { [fixture]: fixture } },
  };
  const { message: malformedMeta } = await post(
    url,
    rpc("tools/list", { _meta: badMeta }),
    modernList,
  );
  assert.deepEqual(malformedMeta.error, { code: -32602, message: "Invalid params" });

  const unsupported = await post(url, rpc("tools/list", {}), {
    ...legacyHeaders,
    "mcp-protocol-version": `1999-${fixture}`,
  });
  assert.equal(unsupported.response.status, 400);
  assert.deepEqual(unsupported.message.error, { code: -32000, message: "MCP request failed" });
  const missingEnvelope = await post(url, rpc("tools/list", {}), {
    "mcp-protocol-version": `2099-${fixture}`,
  });
  assert.equal(missingEnvelope.response.status, 400);
  assert.deepEqual(missingEnvelope.message.error, { code: -32602, message: "Invalid params" });
  const stray = await post(
    url,
    { jsonrpc: "2.0", id: 42, result: { marker: fixture } },
    legacyHeaders,
  );
  assert.equal(stray.response.status, 202);
  const unparsed = await post(url, `{"marker":"${fixture}",`);
  assert.equal(unparsed.response.status, 400);
  assert.deepEqual(unparsed.message.error, { code: -32700, message: "Parse error" });
  const nonJson = await post(url, fixture, { "content-type": "text/plain" });
  assert.equal(nonJson.response.status, 415);
  assert.deepEqual(nonJson.message.error, { code: -32000, message: "MCP request failed" });
  const oversized = request(url, {
    method: "POST",
    headers: { ...modernHeaders, "content-length": DEFAULT_MAX_REQUEST_BODY_SIZE + 1 },
    signal: AbortSignal.timeout(3000),
  });
  const adapterResponse = once(oversized, "response");
  oversized.end();
  const [rejected] = await adapterResponse;
  assert.equal(rejected.statusCode, 413);
  rejected.resume();
  const deleted = await fetch(url, { method: "DELETE", headers: legacyHeaders });
  assert.equal(deleted.status, 200);
  await deleted.text();
  const missing = await post(url, rpc("tools/list", {}), {
    ...legacyHeaders,
    "mcp-protocol-version": legacy,
  });
  assert.equal(missing.response.status, 404);

  const metrics = await registry.metrics();
  assert.match(metrics, /mcp_requests_total\{protocol_version="2025-11-25"\} 8\n/);
  assert.match(metrics, /mcp_requests_total\{protocol_version="2026-07-28"\} 14\n/);
  assert.match(metrics, /mcp_requests_total\{protocol_version="unknown"\} 2\n/);
  assert.match(metrics, /http_requests_total\{method="POST",path="\/mcp",code="400"\}/);
  assert.ok(
    logs.some((line) => line.includes("MCP SDK reported")),
    "test exercised SDK diagnostic logging",
  );
  const handlerLogs = logs
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line))
    .filter((line) => line.message === "Error calling tool 'fixture'");
  assert.equal(handlerLogs.length, 2);
  for (const log of handlerLogs) {
    assert.equal(log.level, "ERROR");
    assert.match(log.exc_info, /Error: Task example not found\s+at /);
  }
  assert.ok(
    logs.every((line) => !line.includes(fixture)),
    "logs echoed caller content",
  );
});

test("task failures log the original DB stack once per request without exposing it", async (t) => {
  const error = Object.assign(new Error("fixture DB failure"), { code: "XX000" });
  const pool = {
    async query() {
      throw error;
    },
  };
  const logs = [];
  const write = process.stdout.write;
  t.mock.method(process.stdout, "write", function (line, ...args) {
    if (typeof line !== "string" || !line.startsWith("{")) return write.call(this, line, ...args);
    logs.push(JSON.parse(line));
    return true;
  });
  const app = fastify();
  const bus = createEventBus();
  const tools = createToolRegistry();
  registerTaskTools(tools, pool, bus);
  mountMcp(app, tools);
  mountTaskRoutes(app, pool, bus);
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());

  const url = `${address}/mcp`;
  const { response } = await post(url, init);
  const { message } = await post(url, rpc("tools/call", { name: "task_list" }), {
    "mcp-session-id": response.headers.get("mcp-session-id"),
  });
  assert.equal(message.result.isError, true);
  assert.deepEqual(message.result.content, [
    { type: "text", text: "Error calling tool 'task_list': Internal Server Error" },
  ]);
  const rest = await app.inject("/api/tasks");
  assert.equal(rest.statusCode, 500);
  assert.equal(rest.headers["content-type"], "text/plain; charset=utf-8");
  assert.equal(rest.body, "Internal Server Error");
  assert.deepEqual(
    logs.filter((log) => log.level === "ERROR").map(({ logger, exc_info }) => [logger, exc_info]),
    [
      ["bot_memory_server.tools", error.stack],
      ["bot_memory_server.api", error.stack],
    ],
  );
});

test("shutdown drains an open legacy MCP session stream", { timeout: 5000 }, async (t) => {
  const app = fastify();
  const opened = Promise.withResolvers();
  app.addHook("onRequest", async (request, reply) => {
    if (request.method !== "GET") return;
    const writeHead = reply.raw.writeHead;
    t.mock.method(reply.raw, "writeHead", function (...args) {
      const result = writeHead.apply(this, args);
      opened.resolve(args[0]);
      return result;
    });
  });
  mountMcp(app, createToolRegistry());
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());
  const url = `${address}/mcp`;
  const { response } = await post(url, init);
  const session = response.headers.get("mcp-session-id");
  assert.ok(session);
  const stream = fetch(url, {
    headers: { accept: "text/event-stream", "mcp-session-id": session },
    signal: AbortSignal.timeout(3000),
  });
  // The adapter writes headers when the stream opens, but Node flushes them only with data or EOF.
  assert.equal(await opened.promise, 200);
  await app.close();
  const closed = await stream;
  assert.match(closed.headers.get("content-type"), /^text\/event-stream/);
  assert.equal(await closed.text(), "");
});

test("instance ID decodes UTF-8 from Latin-1 or keeps the original header", () => {
  for (const [value, expected] of [
    [undefined, undefined],
    ["", undefined],
    ["agent-1", "agent-1"],
    [fromWire("記録-é"), "記録-é"],
    [fromWire("\uFEFFbot"), "\uFEFFbot"],
    ["agent-é", "agent-é"],
  ]) {
    assert.equal(
      resolveInstanceId(new Headers(value === undefined ? {} : { [instanceHeader]: value })),
      expected,
    );
  }
});
