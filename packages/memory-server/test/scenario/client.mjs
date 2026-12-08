import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { mainUrl } from "../contract/urls.mjs";

export async function connect(headers) {
  const client = new Client(
    { name: "memory-server-scenario", version: "0.0.0" },
    { versionNegotiation: { mode: "legacy" }, supportedProtocolVersions: ["2025-11-25"] },
  );
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", mainUrl), {
    requestInit: { headers },
  });
  await client.connect(transport);
  return {
    call: (name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 3000 }),
    async raw(body, headers = {}) {
      const response = await fetch(new URL("/mcp", mainUrl), {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-protocol-version": transport.protocolVersion,
          ...(transport.sessionId && { "mcp-session-id": transport.sessionId }),
          ...headers,
        },
        body,
        signal: AbortSignal.timeout(3000),
      });
      const text = await response.text();
      const sse = text.split(/\r?\n/).find((line) => line.startsWith("data: {"));
      const json = sse
        ? sse.slice(6)
        : response.headers.get("content-type")?.includes("application/json")
          ? text
          : undefined;
      return { response, text, message: json ? JSON.parse(json) : undefined };
    },
    async close() {
      try {
        await transport.terminateSession();
      } finally {
        await client.close();
      }
    },
  };
}

export async function subscribe(wants = (type) => type.startsWith("task_")) {
  const socket = new WebSocket(new URL("/ws", mainUrl));
  const signal = new EventEmitter();
  const events = [];
  socket.addEventListener("message", ({ data }) => {
    const event = JSON.parse(data);
    if (!wants(event.type)) return;
    events.push(event);
    signal.emit("message");
  });
  await once(socket, "open", { signal: AbortSignal.timeout(3000) });
  return {
    async expect(type, data) {
      if (!events.length) await once(signal, "message", { signal: AbortSignal.timeout(3000) });
      const event = events.shift();
      assert.ok(Number.isFinite(event.timestamp) && event.timestamp > 0);
      assert.deepEqual(
        { ...event, timestamp: "<timestamp>" },
        { type, data, timestamp: "<timestamp>" },
      );
    },
    close: () => socket.close(),
  };
}

export async function rest(method, path, status = 200, body) {
  return api(method, `/api/tasks${path}`, status, body);
}

export async function api(method, path, status = 200, body) {
  const response = await fetch(new URL(path, mainUrl), {
    method,
    ...(body !== undefined && {
      body: typeof body === "string" ? body : JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
    signal: AbortSignal.timeout(3000),
  });
  assert.equal(response.status, status, `${method} ${path}`);
  return status === 500 ? response.text() : response.json();
}

export function normalizeTask(task, rest = false) {
  assert.ok(Number.isInteger(task.id) && task.id > 0);
  const zone = rest ? String.raw`\+00:00` : "Z";
  const timestamp = new RegExp(String.raw`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{6})?${zone}$`);
  assert.match(task.created_at, timestamp);
  assert.match(task.last_addressed, timestamp);
  return { ...task, id: "<id>", created_at: "<timestamp>", last_addressed: "<timestamp>" };
}
