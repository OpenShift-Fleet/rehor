import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { mainUrl } from "./urls.mjs";

const url = new URL("/mcp", mainUrl);
const client = new Client(
  { name: "memory-server-contract", version: "0.0.0" },
  { versionNegotiation: { mode: "legacy" }, supportedProtocolVersions: ["2025-11-25"] },
);
const transport = new StreamableHTTPClientTransport(url);
const golden = new URL("./golden/tools-list.json", import.meta.url);

before(() => client.connect(transport));
after(async () => {
  try {
    await transport.terminateSession();
  } finally {
    await client.close();
  }
});

function normalizeProperty(schema, root) {
  const resolve = (part) =>
    part.$ref
      ? part.$ref
          .slice(2)
          .split("/")
          .reduce((value, key) => value[key], root)
      : part;
  const property = resolve(schema);
  const branches = (property.anyOf ?? [property]).map(resolve);
  const types = branches.flatMap((branch) => branch.type ?? []);
  const nonNull = [...new Set(types.filter((type) => type !== "null"))].sort();
  const enumValues = branches.find((branch) => branch.enum)?.enum;
  const items = branches.find((branch) => branch.items)?.items;
  return {
    type: nonNull.length > 1 ? nonNull : (nonNull[0] ?? (types.length ? "null" : undefined)),
    nullable: nonNull.length && (types.includes("null") || property.nullable) ? true : undefined,
    enum: enumValues,
    default: Object.hasOwn(schema, "default") ? schema.default : property.default,
    items: items ? normalizeProperty(items, root).type : undefined,
  };
}

function normalizeTool({ name, description, inputSchema }) {
  return {
    name,
    description,
    inputSchema: {
      properties: Object.fromEntries(
        Object.entries(inputSchema.properties ?? {})
          .sort(([a], [b]) => a.localeCompare(b, "en"))
          .map(([key, value]) => [key, normalizeProperty(value, inputSchema)]),
      ),
      required: [...(inputSchema.required ?? [])].sort(),
    },
  };
}

test("MCP negotiates protocol version 2025-11-25", () => {
  assert.equal(transport.protocolVersion, "2025-11-25");
});

test("MCP tools/list matches the agent-facing golden", async () => {
  const { tools } = await client.listTools();
  const normalized = tools.map(normalizeTool).sort((a, b) => a.name.localeCompare(b.name, "en"));
  const json = `${JSON.stringify(normalized, null, 2)}\n`;
  if (process.env.UPDATE_GOLDEN === "1") writeFileSync(golden, json);
  assert.deepEqual(JSON.parse(json), JSON.parse(readFileSync(golden, "utf8")));
});

for (const [name, request, status] of [
  [
    "invalid tool argument",
    (sentinel) => ({
      method: "tools/call",
      params: {
        name: "task_document_get",
        arguments: { external_key: "contract-test", name: { value: sentinel } },
      },
    }),
    200,
  ],
  ["malformed envelope", (sentinel) => ({ method: "tools/list", params: [sentinel] }), 400],
]) {
  test(`MCP ${name} does not echo payload`, async () => {
    const sentinel = `contract-payload-${randomUUID()}`;
    const id = `contract-${randomUUID()}`;
    const headers = {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      "MCP-Protocol-Version": transport.protocolVersion,
    };
    if (transport.sessionId) headers["Mcp-Session-Id"] = transport.sessionId;
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, ...request(sentinel) }),
    });
    const text = await response.text();
    assert.equal(text.includes(sentinel), false, "MCP error response echoed the payload");
    assert.equal(response.status, status);
    const messages = response.headers.get("content-type")?.startsWith("text/event-stream")
      ? text
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => JSON.parse(line.slice(5)))
      : [JSON.parse(text)];
    const reply = messages.find((message) => message.id === id);
    if (status === 200) assert.equal(reply?.result?.isError, true);
    else assert.equal(typeof reply?.error?.code, "number");
  });
}

test("MCP accepts the preflights 2025-03-26 task document sequence", async () => {
  const revision = "2025-03-26";
  const headers = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    "X-Bot-Instance-Id": "contract-preflight",
  };
  const post = (payload) =>
    fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", ...payload }),
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
  const readReply = async (response) => {
    const text = await response.text();
    const data = text.split(/\r?\n/).findLast((line) => line.startsWith("data:"));
    return JSON.parse(data ? data.slice(5) : text);
  };

  // Use raw requests: SDK clients automatically replace the header with the server's reply.
  const init = await post({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: revision,
      capabilities: {},
      clientInfo: { name: "rehor-preflight", version: "1" },
    },
  });
  assert.equal(init.status, 200);
  const session = init.headers.get("mcp-session-id");
  assert.ok(session);
  const handshake = await readReply(init);
  headers["mcp-session-id"] = session;
  headers["mcp-protocol-version"] = revision;

  const initialized = await post({ method: "notifications/initialized" });
  assert.equal(initialized.status, 202, "preflights must be able to initialize the session");
  assert.equal(handshake.result.protocolVersion, revision);

  // No task fixture needed: a tool-level not-found reply proves the call reached the handler.
  const externalKey = `CONTRACT-${randomUUID()}`;
  const listed = await post({
    id: 2,
    method: "tools/call",
    params: {
      name: "task_document_list",
      arguments: { external_key: externalKey, source_type: "jira" },
    },
  });
  assert.equal(listed.status, 200);
  const reply = await readReply(listed);
  assert.equal(reply.id, 2);
  assert.equal(reply.result.isError, true);
  assert.ok(reply.result.content[0].text.includes(`Task ${externalKey} not found`));

  const deleted = await fetch(url, {
    method: "DELETE",
    headers,
    signal: AbortSignal.timeout(2000),
    redirect: "error",
  });
  assert.equal(deleted.status, 200);
  await deleted.text();
});

test("MCP stateless 2026-07-28 tools/list", async () => {
  const revision = "2026-07-28";
  const stateless = new Client(
    { name: "memory-server-contract", version: "0.0.0" },
    { versionNegotiation: { mode: { pin: revision } }, supportedProtocolVersions: [revision] },
  );
  const statelessTransport = new StreamableHTTPClientTransport(url);
  try {
    await stateless.connect(statelessTransport);
    const { tools } = await stateless.listTools();
    assert.ok(Array.isArray(tools));
    assert.equal(stateless.getServerVersion()?.name, "Bot Memory");
    assert.equal(statelessTransport.protocolVersion, revision);
    assert.equal(statelessTransport.sessionId, undefined);
  } finally {
    await stateless.close();
  }
});
