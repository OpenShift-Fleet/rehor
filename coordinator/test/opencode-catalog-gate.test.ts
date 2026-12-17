import { describe, expect, it } from "vitest";
import type {
  OpenCodeCatalogGateCall,
  OpenCodeCatalogGateRpcInput,
} from "../src/runtimes/opencode/catalog-gate";
import {
  CATALOG_GATE_MCP_TOOLS,
  CATALOG_GATE_RPC_ID,
  CATALOG_GATE_RPC_METHOD,
  catalogGateExpectedTools,
  catalogGateReady,
  describeCatalogGateResult,
  OpenCodeCatalogGateError,
  parseCatalogGateResult,
  verifyOpenCodeCatalogGate,
} from "../src/runtimes/opencode/catalog-gate";

const READY_TOOLS = [
  { name: CATALOG_GATE_MCP_TOOLS[0], registered: true, allowed: true, codemode: true },
  { name: CATALOG_GATE_MCP_TOOLS[1], registered: true, allowed: true, codemode: true },
];

function fakeCall(responses: ((_: OpenCodeCatalogGateRpcInput) => Promise<unknown>)[]): {
  call: OpenCodeCatalogGateCall;
  inputs: OpenCodeCatalogGateRpcInput[];
} {
  const inputs: OpenCodeCatalogGateRpcInput[] = [];
  const call: OpenCodeCatalogGateCall = async (input) => {
    inputs.push(input);
    const response = responses.shift();
    if (response === undefined) throw new Error("unexpected extra catalog gate RPC call");
    return { output: await response(input) };
  };
  return { call, inputs };
}

function status(tools: unknown[], executeAvailable = true, agent = "build") {
  return { agent, execute: { available: executeAvailable }, tools };
}

describe("catalog gate activation", () => {
  it("keys on the actual PR-label workflow id, independent of allowed-tool scans", () => {
    // The stage's generated grant is the wildcard mcp__bot-memory__*, so
    // activation cannot derive from exact allowed-tool names, and a cycle with
    // missing or misconfigured grants sees allowed=false rows from the plugin
    // instead of silently skipping the gate.
    for (const workflowId of ["./workflows/pr-label", "pr-label", "workflows/pr-label"]) {
      expect(catalogGateExpectedTools(workflowId)).toEqual([...CATALOG_GATE_MCP_TOOLS]);
    }
  });

  it.each([
    ["unrelated workflow", "test-workflow"],
    ["jira workflow", "jira-sprint"],
    ["prefixed other workflow", "./workflows/onboarding"],
    ["absent", undefined],
  ])("never gates %s", (_name, workflowId) => {
    expect(catalogGateExpectedTools(workflowId)).toBeUndefined();
  });
});

describe("parseCatalogGateResult", () => {
  it("shapes a plugin response", () => {
    expect(parseCatalogGateResult(status(READY_TOOLS))).toEqual({
      agent: "build",
      executeAvailable: true,
      tools: READY_TOOLS,
    });
  });

  it.each([
    ["empty", undefined],
    ["missing execute availability", { agent: "build", tools: [] }],
    ["non-string agent", { agent: 7, execute: { available: true }, tools: [] }],
    ["non-array tools", { agent: "build", execute: { available: true }, tools: "none" }],
    [
      "malformed row",
      { agent: "build", execute: { available: true }, tools: [{ name: "tool", registered: true }] },
    ],
  ])("rejects %s", (_name, value) => {
    expect(() => parseCatalogGateResult(value)).toThrow(OpenCodeCatalogGateError);
  });
});

describe("catalogGateReady", () => {
  const expected = [...CATALOG_GATE_MCP_TOOLS];

  it("requires execute plus every expected CodeMode tool", () => {
    expect(catalogGateReady(parseCatalogGateResult(status(READY_TOOLS)), expected)).toBe(true);
  });

  it("rejects a missing execute definition", () => {
    expect(catalogGateReady(parseCatalogGateResult(status(READY_TOOLS, false)), expected)).toBe(
      false,
    );
  });

  it("rejects unpublished tools", () => {
    const tools = READY_TOOLS.map((row, index) =>
      index === 0 ? { ...row, registered: false } : row,
    );
    expect(catalogGateReady(parseCatalogGateResult(status(tools)), expected)).toBe(false);
  });

  it("does not silently accept a direct-only registration", () => {
    // The PR-label profile requires Code Mode; codemode false rows never satisfy.
    const tools = READY_TOOLS.map((row) => ({ ...row, codemode: false }));
    expect(catalogGateReady(parseCatalogGateResult(status(tools)), expected)).toBe(false);
  });
});

describe("verifyOpenCodeCatalogGate", () => {
  const base = {
    sessionId: "session-gate",
    directory: "/worktree",
    expected: [...CATALOG_GATE_MCP_TOOLS],
    signal: new AbortController().signal,
    timeoutMs: 500,
    pollIntervalMs: 1,
  };

  it("sends the plugin RPC request and resolves once ready", async () => {
    const { call, inputs } = fakeCall([
      async () => status(READY_TOOLS.map((row) => ({ ...row, registered: false }))),
      async () => status(READY_TOOLS),
    ]);
    const result = await verifyOpenCodeCatalogGate({ ...base, call });
    expect(result.tools).toEqual(READY_TOOLS);
    expect(inputs).toHaveLength(2);
    for (const input of inputs) {
      expect(input).toMatchObject({
        rpcID: CATALOG_GATE_RPC_ID,
        method: CATALOG_GATE_RPC_METHOD,
        input: { sessionID: "session-gate", tools: [...CATALOG_GATE_MCP_TOOLS] },
        location: { directory: "/worktree" },
      });
    }
  });

  it("fails with a status summary when the deadline expires", async () => {
    const { call } = fakeCall([
      async () => status(READY_TOOLS.map((row) => ({ ...row, registered: false }))),
    ]);
    await expect(verifyOpenCodeCatalogGate({ ...base, call, timeoutMs: 5 })).rejects.toThrow(
      /catalog readiness gate did not verify before its deadline:.*bot-memory_task_add=unregistered,allowed/s,
    );
  });

  it("fails immediately when a registered tool is denied", async () => {
    const { call, inputs } = fakeCall([
      async () =>
        status(READY_TOOLS.map((row, index) => (index === 0 ? { ...row, allowed: false } : row))),
    ]);
    await expect(verifyOpenCodeCatalogGate({ ...base, call })).rejects.toThrow(
      /denied required tools/,
    );
    expect(inputs).toHaveLength(1);
  });

  it("fails immediately when a registered tool is direct-only", async () => {
    const { call, inputs } = fakeCall([
      async () =>
        status(READY_TOOLS.map((row, index) => (index === 0 ? { ...row, codemode: false } : row))),
    ]);
    await expect(verifyOpenCodeCatalogGate({ ...base, call })).rejects.toThrow(
      /denied required tools/,
    );
    expect(inputs).toHaveLength(1);
  });

  it("fails immediately once every expected tool is effective but execute is denied", async () => {
    const { call, inputs } = fakeCall([async () => status(READY_TOOLS, false)]);
    await expect(verifyOpenCodeCatalogGate({ ...base, call })).rejects.toThrow(
      /denied required tools/,
    );
    expect(inputs).toHaveLength(1);
  });

  it("keeps polling transient RPC failures until the catalog verifies", async () => {
    const failing = async (): Promise<unknown> => {
      throw new Error("rpc.unavailable: RPC is unavailable: rehor-policy");
    };
    const { call, inputs } = fakeCall([failing, failing, async () => status(READY_TOOLS)]);
    const result = await verifyOpenCodeCatalogGate({ ...base, call });
    expect(result.executeAvailable).toBe(true);
    expect(inputs).toHaveLength(3);
  });

  it("rejects malformed plugin responses without retrying", async () => {
    const { call, inputs } = fakeCall([async () => ({ agent: "build" })]);
    await expect(verifyOpenCodeCatalogGate({ ...base, call })).rejects.toThrow(/malformed/);
    expect(inputs).toHaveLength(1);
  });

  it("propagates caller cancellation", async () => {
    const controller = new AbortController();
    const { call } = fakeCall([
      (_input) =>
        new Promise((_, reject) => {
          controller.signal.addEventListener("abort", () => reject(controller.signal.reason), {
            once: true,
          });
        }),
    ]);
    const pending = verifyOpenCodeCatalogGate({ ...base, call, signal: controller.signal });
    controller.abort("gate cancelled");
    await expect(pending).rejects.toThrow("gate cancelled");
  });

  it("reports names and statuses without tool payloads", () => {
    const result = parseCatalogGateResult(
      status(READY_TOOLS.map((row, index) => (index === 0 ? { ...row, registered: false } : row))),
    );
    expect(describeCatalogGateResult(result)).toBe(
      "agent=build; execute=available; bot-memory_task_add=unregistered,allowed,codemode=true; bot-memory_task_check_capacity=registered,allowed,codemode=true",
    );
    expect(describeCatalogGateResult(undefined)).toBe("no status was received");
  });
});
