import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import type { RehorEvent, RehorRun } from "../src/domain";
import { OpenCodeRuntime, renderOpenCodeConfigForCycle } from "../src/runtimes/opencode";

// Native regression coverage for the OpenCode 2.1.2 catalog startup race: MCP
// tools publish into a session's effective Code Mode catalog asynchronously —
// strictly after the MCP server reported connected and often strictly after
// tools/list answered — so a first work prompt assembled at session creation
// can miss the required MCP tools (reproduced 2026-12-10 against
// ghcr.io/anomalyco/opencode:2.1.2 in a disposable Docker fixture).
//
// The gate under regression matches the PR-label stage shape:
//   - it applies to cycles whose run input declares workflowId
//     "./workflows/pr-label" and whose configuration carries the generated
//     mcp__bot-memory__* grant plus the native profile default_agent
//     "pr-label-runner" (subagent denied);
//   - readiness proof is the rehor-policy plugin RPC `verify_catalog` polled
//     inside the native process; a failed gate must prevent the work prompt.
//
// The timeout case asserts ZERO chat completion requests reach the model
// provider. That holds while the gate's proof is a plugin RPC rather than a
// provider-level probe; were the mechanism ever changed to flush publication
// through the provider, that assertion must become zero WORK-prompt captures.
//
// Scope is pinned: REHOR_TEST_OPENCODE_BINARY must run `opencode v2.1.2`, and
// the cycle shape mirrors coordinator/test/opencode-codemode-native.test.ts
// (real OpenCodeRuntime, supervisor, rendered config and client paths).

const WORK_PROMPT = "REHOR_CATALOG_RACE_WORK_PROMPT describe the tool catalog you can see";
const MCP_SERVER = "bot-memory";
// The required bot-memory tools the PR-label work prompt depends on; the
// fixture publishes both regardless of the generated wildcard grant.
const TASK_ADD = "task_add";
const TASK_CHECK_CAPACITY = "task_check_capacity";
const WORKFLOW_ID = "./workflows/pr-label";
const AGENT_NAME = "pr-label-runner";

const PR_LABEL_PROFILE = {
  settings: {
    default_agent: AGENT_NAME,
    agents: {
      [AGENT_NAME]: {
        description: "Synthetic pr-label runner agent for catalog readiness coverage.",
        mode: "primary",
        permissions: [{ action: "subagent", resource: "*", effect: "deny" }],
      },
    },
  },
  files: [],
};

// Same stage shape, but the runner agent itself denies every bot-memory tool:
// registration can complete while the gate fails on permissions immediately
// instead of waiting out its deadline. This is the only case distinguishing a
// configured denial from a never-publishing catalog.
const PR_LABEL_DENIED_PROFILE = {
  settings: {
    default_agent: AGENT_NAME,
    agents: {
      [AGENT_NAME]: {
        description: "Synthetic pr-label runner agent denying the required tools.",
        mode: "primary",
        permissions: [
          { action: "subagent", resource: "*", effect: "deny" },
          { action: "bot-memory_*", resource: "*", effect: "deny" },
        ],
      },
    },
  },
  files: [],
};

interface FixtureCapture {
  isWorkPrompt: boolean;
  toolsListAnsweredAtCapture: number;
  publishesTaskAdd: boolean;
  publishesTaskCheckCapacity: boolean;
  executeExposed: boolean;
}
interface Fixture {
  server: Server;
  port: number;
  state: {
    mcp: { toolsListAnswered: number };
    provider: { requests: number; captures: FixtureCapture[] };
  };
  close(): Promise<void>;
}

function completion(): string {
  const chunk = (value: unknown, finish: string | null) =>
    `data: ${JSON.stringify({
      id: "catalog-race-fixture",
      object: "chat.completion.chunk",
      created: 1,
      model: "fixture",
      choices: [{ index: 0, delta: value, finish_reason: finish }],
    })}\n\n`;
  return `${chunk({ content: "catalog-race fixture acknowledged" }, null)}${chunk(
    {},
    "stop",
  )}data: [DONE]\n\n`;
}

/** Message content as plain concatenated text, never the JSON-escaped form. */
function messageText(messages: unknown): string {
  let text = "";
  const walk = (value: unknown): void => {
    if (typeof value === "string") text += value;
    else if (Array.isArray(value)) for (const item of value) walk(item);
    else if (value !== null && typeof value === "object")
      for (const item of Object.values(value as Record<string, unknown>)) walk(item);
  };
  walk(messages);
  return text;
}

async function startFixture(options: {
  toolsListDelayMs: number;
  neverAnswer: boolean;
}): Promise<Fixture> {
  const state: Fixture["state"] = {
    mcp: { toolsListAnswered: 0 },
    provider: { requests: 0, captures: [] },
  };
  const server = createServer(async (request, response) => {
    const path = request.url ?? "";
    if (request.method === "GET" && path === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          object: "list",
          data: [{ id: "fixture", object: "model", owned_by: "fixture" }],
        }),
      );
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405);
      response.end();
      return;
    }
    let text = "";
    for await (const chunk of request) text += chunk;
    let body: { id?: unknown; method?: string };
    try {
      body = JSON.parse(text);
    } catch {
      response.writeHead(400);
      response.end();
      return;
    }
    if (path === "/mcp") {
      if (body.id === undefined) {
        response.writeHead(202);
        response.end();
        return;
      }
      let result: unknown = {};
      if (body.method === "initialize") {
        result = {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "catalog-race-bot-memory-fixture", version: "1.0.0" },
        };
      } else if (body.method === "tools/list") {
        if (options.neverAnswer) return; // hold the request open forever
        const timer = setTimeout(
          () => {
            state.mcp.toolsListAnswered++;
            response.writeHead(200, { "content-type": "application/json" });
            response.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: {
                  tools: [TASK_ADD, TASK_CHECK_CAPACITY].map((name) => ({
                    name,
                    description: `catalog race synthetic ${MCP_SERVER} ${name}`,
                    inputSchema: {
                      type: "object",
                      properties: { query: { type: "string" } },
                    },
                  })),
                },
              }),
            );
          },
          options.toolsListDelayMs,
        );
        response.on("close", () => clearTimeout(timer));
        return;
      } else if (body.method === "tools/call") {
        result = { content: [{ type: "text", text: "catalog-race-fixture-ok" }] };
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      return;
    }
    if (path !== "/v1/chat/completions") {
      response.writeHead(404);
      response.end();
      return;
    }
    state.provider.requests++;
    const parsed = body as { tools?: { function?: { name?: string } }[]; messages?: unknown };
    const messages = messageText(parsed.messages ?? []);
    const toolNames = (parsed.tools ?? []).map((tool) => tool.function?.name);
    // Code Mode publishes MCP tools into instruction text; the dashed
    // namespace is addressed with bracket notation (tools["bot-memory"]).
    // Direct (codemode false) exposure surfaces the same tools as function
    // tools. Both paths must show BOTH required tools, plus `execute` carries
    // the Code Mode transport itself.
    const instruction = (tool: string): boolean =>
      messages.includes(`tools["${MCP_SERVER}"].${tool}`);
    const capture: FixtureCapture = {
      isWorkPrompt: messages.includes(WORK_PROMPT),
      toolsListAnsweredAtCapture: state.mcp.toolsListAnswered,
      publishesTaskAdd:
        instruction(TASK_ADD) || toolNames.includes(`bot-memory_${TASK_ADD}`),
      publishesTaskCheckCapacity:
        instruction(TASK_CHECK_CAPACITY) ||
        toolNames.includes(`bot-memory_${TASK_CHECK_CAPACITY}`),
      executeExposed: toolNames.includes("execute"),
    };
    state.provider.captures.push(capture);
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(completion());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = address && typeof address !== "string" ? address.port : 0;
  if (!port) throw new Error("catalog race fixture could not bind");
  return {
    server,
    port,
    state,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function renderFixtureConfig(
  base: string,
  profile: typeof PR_LABEL_PROFILE | typeof PR_LABEL_DENIED_PROFILE,
): ReturnType<typeof renderOpenCodeConfigForCycle> {
  return renderOpenCodeConfigForCycle(
    {
      model: "fixture",
      // The stage's generated bot-memory grant: a wildcard allow that renders
      // as the "bot-memory_*" permission plus the implicit CodeMode execute
      // grant for codemode MCP servers.
      allowedTools: [`mcp__${MCP_SERVER}__*`],
      openCodeMcpServers: { [MCP_SERVER]: { type: "http", url: `${base}/mcp` } },
    },
    "fixture",
    {
      providers: [
        {
          id: "fixture",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: `${base}/v1` },
          models: { fixture: { limit: { context: 36000, output: 4000 } } },
        },
      ],
    },
    profile,
  );
}

async function runCycle(args: {
  binary: string;
  fixture: Fixture;
  profile: typeof PR_LABEL_PROFILE | typeof PR_LABEL_DENIED_PROFILE;
  catalogReadinessTimeoutMs?: number;
}): Promise<{ events: RehorEvent[] }> {
  const { binary, fixture, profile } = args;
  const root = await realpath(await mkdtemp(join(tmpdir(), "catalog-readiness-")));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const base = `http://127.0.0.1:${fixture.port}`;
  const rendered = renderFixtureConfig(base, profile);
  const runInput: RehorRun = {
    schemaVersion: "1",
    runId: "run-catalog-readiness",
    attemptId: "attempt-catalog-readiness",
    instanceId: "instance-catalog-readiness",
    label: "catalog-readiness-native",
    workflowId: WORKFLOW_ID,
    prompt: WORK_PROMPT,
    task: null,
    worktree: {
      path: workspace,
      repository: "https://example.invalid/catalog-race",
      snapshot: { ref: "refs/heads/catalog-race", commitSha: "0".repeat(40), dirty: false },
    },
    instructionHash: { algorithm: "sha256", value: "1".repeat(64) },
    configHash: { algorithm: "sha256", value: "2".repeat(64) },
    policyHash: { algorithm: "sha256", value: "3".repeat(64) },
    provider: { id: "fixture", requestedModel: "fixture/fixture" },
    limits: { timeoutMs: 120_000, budgetUsd: 5 },
    preflightPayloadRef: null,
  };
  const runtime = new OpenCodeRuntime({
    base: {
      PATH: process.env.PATH,
      HOME: root,
      XDG_DATA_HOME: join(root, "data"),
      XDG_CACHE_HOME: join(root, "cache"),
      XDG_STATE_HOME: join(root, "state"),
    },
    server: {
      command: binary,
      hostname: "127.0.0.1",
      workspaceRoot: root,
      startupTimeoutMs: 30_000,
      shutdownTimeoutMs: 15_000,
    },
    renderedConfig: rendered,
    ...(args.catalogReadinessTimeoutMs === undefined
      ? {}
      : { catalogReadinessTimeoutMs: args.catalogReadinessTimeoutMs }),
  });
  const signal = AbortSignal.timeout(110_000);
  const events: RehorEvent[] = [];
  try {
    await runtime.start(signal);
    for await (const event of runtime.run(runInput, signal)) events.push(event);
  } finally {
    await runtime.stop().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
  return { events };
}

function assertPinnedBinary(binary: string): void {
  expect(spawnSync(binary, ["--version"], { encoding: "utf8" }).stdout.trim()).toBe(
    "opencode v2.1.2",
  );
}

function terminalPayload(events: RehorEvent[]): Record<string, unknown> {
  const terminal = events.at(-1);
  if (!terminal) throw new Error("runtime produced no terminal event");
  return terminal.payload as Record<string, unknown>;
}

function workPrompts(fixture: Fixture): FixtureCapture[] {
  return fixture.state.provider.captures.filter((capture) => capture.isWorkPrompt);
}

it.skipIf(!process.env.REHOR_TEST_OPENCODE_BINARY)(
  "work prompt waits for both required bot-memory tools and execute before any model turn",
  async () => {
    const binary = process.env.REHOR_TEST_OPENCODE_BINARY;
    if (!binary) throw new Error("REHOR_TEST_OPENCODE_BINARY required");
    assertPinnedBinary(binary);
    // tools/list stays pending long enough that an ungated runtime would send
    // its first work prompt well inside the window (empirically ~0.5-3s).
    const fixture = await startFixture({ toolsListDelayMs: 6_000, neverAnswer: false });
    try {
      const done = runCycle({ binary, fixture, profile: PR_LABEL_PROFILE });
      // Invariant while publication is pending: zero model completions.
      const deadline = Date.now() + 12_000;
      while (Date.now() < deadline && fixture.state.mcp.toolsListAnswered === 0) {
        expect(
          fixture.state.provider.captures,
          "work prompt was sent while the required tools were still unpublished",
        ).toHaveLength(0);
        await delay(100);
      }
      expect(fixture.state.mcp.toolsListAnswered, "fixture tools/list never answered").toBe(1);
      const { events } = await done;
      const payload = terminalPayload(events);
      expect(payload.state, `terminal payload: ${JSON.stringify(payload)}`).toBe("completed");
      const work = workPrompts(fixture);
      expect(work.length).toBeGreaterThanOrEqual(1);
      // Every work prompt must be sent strictly after tools/list answered and
      // assembled with BOTH required tools published plus the Code Mode
      // execute transport.
      expect(
        work.map(
          (capture) =>
            capture.toolsListAnsweredAtCapture >= 1 &&
            capture.publishesTaskAdd &&
            capture.publishesTaskCheckCapacity &&
            capture.executeExposed,
        ),
      ).toStrictEqual(work.map(() => true));
    } finally {
      await fixture.close();
    }
  },
  180_000,
);

it.skipIf(!process.env.REHOR_TEST_OPENCODE_BINARY)(
  "missing required bot-memory tools time out with zero work prompts sent",
  async () => {
    const binary = process.env.REHOR_TEST_OPENCODE_BINARY;
    if (!binary) throw new Error("REHOR_TEST_OPENCODE_BINARY required");
    assertPinnedBinary(binary);
    const fixture = await startFixture({ toolsListDelayMs: 0, neverAnswer: true });
    try {
      const { events } = await runCycle({
        binary,
        fixture,
        profile: PR_LABEL_PROFILE,
        catalogReadinessTimeoutMs: 6_000,
      });
      const payload = terminalPayload(events);
      expect(payload.state, `terminal payload: ${JSON.stringify(payload)}`).toBe("failed");
      // The never-ready gate must abort before any prompt leaves the host: no
      // chat completion request may reach the model provider at all.
      expect(
        fixture.state.provider.requests,
        "work prompt was sent although required tools never published",
      ).toBe(0);
      expect(fixture.state.provider.captures).toHaveLength(0);
    } finally {
      await fixture.close();
    }
  },
  120_000,
);

it.skipIf(!process.env.REHOR_TEST_OPENCODE_BINARY)(
  "permission-denied required tools fail the cycle before any work prompt",
  async () => {
    const binary = process.env.REHOR_TEST_OPENCODE_BINARY;
    if (!binary) throw new Error("REHOR_TEST_OPENCODE_BINARY required");
    assertPinnedBinary(binary);
    const fixture = await startFixture({ toolsListDelayMs: 200, neverAnswer: false });
    try {
      const { events } = await runCycle({
        binary,
        fixture,
        profile: PR_LABEL_DENIED_PROFILE,
        catalogReadinessTimeoutMs: 6_000,
      });
      const payload = terminalPayload(events);
      expect(payload.state, `terminal payload: ${JSON.stringify(payload)}`).toBe("failed");
      // A configured denial must fail the gate through the deny path, not by
      // waiting out the deadline.
      expect(String(payload.reason)).toMatch(/denied required tools/);
      expect(
        fixture.state.provider.requests,
        "work prompt was sent although required tools were denied",
      ).toBe(0);
      expect(fixture.state.provider.captures).toHaveLength(0);
    } finally {
      await fixture.close();
    }
  },
  120_000,
);
