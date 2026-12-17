import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

// This writes fixture tasks. Run only against a disposable, seeded server.
const base = process.env.MEMORY_SERVER_URL ?? "http://127.0.0.1:8080";
const seconds = Number(process.env.LOAD_SECONDS ?? 60);
const rate = Number(process.env.LOAD_RPS ?? 16);
assert.ok(Number.isInteger(seconds) && seconds >= 1 && seconds <= 300, "LOAD_SECONDS: 1–300");
assert.ok(
  Number.isInteger(rate) && rate >= 4 && rate <= 100 && rate % 4 === 0,
  "LOAD_RPS: 4–100, multiple of 4",
);
const timeout = 5000;
const client = new Client(
  { name: "memory-server-load", version: "1.0.0" },
  { versionNegotiation: { mode: "legacy" }, supportedProtocolVersions: ["2025-11-25"] },
);

async function rest(path, nonempty) {
  const response = await fetch(new URL(path, base), { signal: AbortSignal.timeout(timeout) });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.ok(nonempty(body), `Unexpected or empty response from ${path}; load the fixture first`);
}

async function tool(name, args) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout });
  assert.equal(result.isError, false, `${name} failed`);
  const task = result.structuredContent?.result ?? result.structuredContent;
  assert.equal(task?.external_key, args.external_key, `${name}: fixture task not found`);
}

const entries = [
  [
    "GET /api/tasks",
    () =>
      rest(
        "/api/tasks?instance_id=load",
        (body) => body.total === 1000 && body.items?.length === 20,
      ),
  ],
  [
    "GET /api/memories/search",
    (i) =>
      rest(
        `/api/memories/search?q=embedding+search+fixture+${i % 50}`,
        (body) => Array.isArray(body) && body.length > 0,
      ),
  ],
  ["MCP task_get", (i) => tool("task_get", { external_key: `LOAD-${(i % 1000) + 1}` })],
  [
    "MCP task_update",
    (i) =>
      tool("task_update", {
        external_key: `LOAD-${(i % 1000) + 1}`,
        summary: `Updated fixture ${i % 1000}`,
      }),
  ],
];

function percentile(sorted, p) {
  return sorted.length ? Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(2)) : null;
}

try {
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", base)), { timeout });
  const samples = entries.map(() => ({ ms: [], errors: 0, firstError: undefined }));
  const pending = [];
  const start = performance.now();
  for (let i = 0; i < seconds * rate; i++) {
    const due = start + (i * 1000) / rate;
    await sleep(Math.max(0, due - performance.now()));
    const index = i % entries.length;
    const sample = samples[index];
    if (performance.now() >= start + seconds * 1000) {
      sample.errors++;
      sample.firstError ??= "Missed dispatch window";
      continue;
    }
    const began = performance.now();
    pending.push(
      entries[index][1](i).then(
        () => {
          sample.ms.push(performance.now() - began);
        },
        (error) => {
          sample.errors++;
          sample.firstError ??= error.message;
        },
      ),
    );
  }
  await Promise.all(pending);
  const results = Object.fromEntries(
    entries.map(([name], index) => {
      const { ms, errors, firstError } = samples[index];
      ms.sort((a, b) => a - b);
      return [
        name,
        {
          ok: ms.length,
          errors,
          firstError,
          p50_ms: percentile(ms, 0.5),
          p95_ms: percentile(ms, 0.95),
        },
      ];
    }),
  );
  console.log(JSON.stringify({ seconds, rate, results }, null, 2));
  if (samples.some(({ errors }) => errors)) process.exitCode = 1;
} finally {
  await client.close();
}
