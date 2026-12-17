import { setTimeout as delay } from "node:timers/promises";

import { abortReason, boundedOperation, record, stringValue } from "../shared";

/**
 * MCP catalog readiness gate for OpenCode 2.1.2, where MCP server connection
 * and tool registration are asynchronous and no native HTTP surface exposes
 * the effective per-session tool catalog. The runner-owned policy plugin
 * registers an RPC (`verify_catalog`) that reports, from inside the native
 * process, whether the expected MCP tools are registered and effective for
 * the session's agent. Registration is the only accepted proof of readiness:
 * MCP status fields or sleeps are not evidence of the first-prompt catalog.
 *
 * Activation keys on the PR-label stage workflow. Cycles from other workflows
 * never wait on the gate. The PR-label profile requires Code Mode, so the
 * bot-memory tools must be effective inside the `execute` catalog; a
 * direct-only (codemode false) registration does not satisfy the gate.
 * Missing or misconfigured grants surface as permission denials from the
 * plugin and fail the gate closed instead of skipping it.
 */
export const CATALOG_GATE_RPC_ID = "rehor-policy";
export const CATALOG_GATE_RPC_METHOD = "verify_catalog";

/**
 * The bot-memory tools the PR-label work prompt depends on. The stage's
 * generated grant is the wildcard `mcp__bot-memory__*`, so activation cannot
 * derive from exact allowed-tool names; the plugin verifies these names
 * against the production wildcard and execute rules at runtime.
 */
export const CATALOG_GATE_MCP_TOOLS: readonly string[] = [
  "bot-memory_task_add",
  "bot-memory_task_check_capacity",
];

/** Actual PR-label stage workflow id, with tolerated spelling variants. */
export function isPrLabelWorkflow(workflowId: string | undefined): boolean {
  if (workflowId === undefined) return false;
  return /^(?:\.\/)?(?:workflows\/)?pr-label$/.test(workflowId);
}

export class OpenCodeCatalogGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpenCodeCatalogGateError";
  }
}

export interface CatalogGateToolStatus {
  readonly name: string;
  readonly registered: boolean;
  readonly allowed: boolean;
  readonly codemode: boolean;
}

export interface CatalogGateResult {
  readonly agent: string;
  readonly executeAvailable: boolean;
  readonly tools: readonly CatalogGateToolStatus[];
}

/** Input the gate builds for the native RPC client on each poll. */
export interface OpenCodeCatalogGateRpcInput {
  readonly rpcID: string;
  readonly method: string;
  readonly input: { readonly sessionID: string; readonly tools: string[] };
  readonly location: { readonly directory: string };
}

/** Call shape of the native RPC client method the gate polls. */
export type OpenCodeCatalogGateCall = (
  input: OpenCodeCatalogGateRpcInput,
  request?: { readonly signal?: AbortSignal },
) => Promise<{ readonly output?: unknown }>;

/** Expected tool names when this run must pass the catalog gate, else undefined. */
export function catalogGateExpectedTools(workflowId: string | undefined): string[] | undefined {
  return isPrLabelWorkflow(workflowId) ? [...CATALOG_GATE_MCP_TOOLS] : undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

/** Strictly shapes one plugin RPC response; never returns partial rows. */
export function parseCatalogGateResult(value: unknown): CatalogGateResult {
  const root = record(value);
  const agent = stringValue(root.agent);
  const execute = record(root.execute);
  const executeAvailable = booleanValue(execute.available);
  if (agent === undefined || executeAvailable === undefined) {
    throw new OpenCodeCatalogGateError("OpenCode catalog gate returned a malformed status");
  }
  if (!Array.isArray(root.tools)) {
    throw new OpenCodeCatalogGateError(
      "OpenCode catalog gate returned a malformed tool status list",
    );
  }
  const tools: CatalogGateToolStatus[] = [];
  for (const item of root.tools) {
    const row = record(item);
    const name = stringValue(row.name);
    const registered = booleanValue(row.registered);
    const allowed = booleanValue(row.allowed);
    const codemode = booleanValue(row.codemode);
    if (
      name === undefined ||
      registered === undefined ||
      allowed === undefined ||
      codemode === undefined
    ) {
      throw new OpenCodeCatalogGateError("OpenCode catalog gate returned a malformed tool status");
    }
    tools.push({ name, registered, allowed, codemode });
  }
  return { agent, executeAvailable, tools };
}

export function catalogGateReady(result: CatalogGateResult, expected: readonly string[]): boolean {
  if (!result.executeAvailable) return false;
  return expected.every((name) => {
    const row = result.tools.find((item) => item.name === name);
    // The profile requires Code Mode: bot-memory tools must be effective inside
    // the execute catalog. A direct-only registration never satisfies the gate.
    return row?.registered === true && row?.allowed === true && row?.codemode === true;
  });
}

/** True when registration finished but the result can never become ready. */
function catalogGateDenied(result: CatalogGateResult, expected: readonly string[]): boolean {
  for (const name of expected) {
    const row = result.tools.find((item) => item.name === name);
    if (row?.registered !== true) continue;
    // A registered tool the rules deny is a permanent configuration denial,
    // and a direct-only registration violates the Code Mode profile. Neither
    // can recover by waiting.
    if (!row.allowed || !row.codemode) return true;
  }
  // Once every expected tool is effective, an absent `execute` definition is
  // a permission denial: the native snapshot emits it whenever the rules do
  // not wholly deny it, regardless of the registered inventory.
  if (!result.executeAvailable) {
    return expected.every((name) => {
      const row = result.tools.find((item) => item.name === name);
      return row?.registered === true && row?.allowed === true && row?.codemode === true;
    });
  }
  return false;
}

function describeTool(row: CatalogGateToolStatus): string {
  return `${row.name}=${row.registered ? "registered" : "unregistered"},${row.allowed ? "allowed" : "denied"},codemode=${row.codemode}`;
}

/** Names and statuses only; the plugin result never carries tool data or credentials. */
export function describeCatalogGateResult(result: CatalogGateResult | undefined): string {
  if (result === undefined) return "no status was received";
  return [
    `agent=${result.agent}`,
    `execute=${result.executeAvailable ? "available" : "unavailable"}`,
    ...result.tools.map((row) => describeTool(row)),
  ].join("; ");
}

/**
 * Polls the policy plugin RPC until the effective catalog contains every
 * expected MCP tool and the CodeMode `execute` definition for the session's
 * agent, or until a bounded deadline. RPC transport failures retry inside the
 * deadline because registration itself is asynchronous; permission denials
 * fail immediately. Cancellation follows the caller's existing abort signal.
 * On failure the caller must not send the work prompt.
 */
export async function verifyOpenCodeCatalogGate(options: {
  readonly call: OpenCodeCatalogGateCall;
  readonly sessionId: string;
  readonly directory: string;
  readonly expected: readonly string[];
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly pollIntervalMs?: number;
}): Promise<CatalogGateResult> {
  const deadline = Date.now() + options.timeoutMs;
  const interval = options.pollIntervalMs ?? 25;
  let latest: CatalogGateResult | undefined;
  for (;;) {
    if (options.signal.aborted) throw abortReason(options.signal);
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new OpenCodeCatalogGateError(
        `OpenCode MCP catalog readiness gate did not verify before its deadline: ${describeCatalogGateResult(latest)}`,
      );
    }
    let response: { output?: unknown } | undefined;
    try {
      response = await boundedOperation(
        (requestSignal) =>
          options.call(
            {
              rpcID: CATALOG_GATE_RPC_ID,
              method: CATALOG_GATE_RPC_METHOD,
              input: { sessionID: options.sessionId, tools: [...options.expected] },
              location: { directory: options.directory },
            },
            { signal: requestSignal },
          ),
        options.signal,
        deadline,
        "OpenCode catalog gate RPC",
      );
    } catch {
      // The RPC appears only after the policy plugin's effect registers it and
      // one slow MCP connection can delay tool registration; retry transient
      // failures within the gate's own deadline. Caller aborts propagate.
      if (options.signal.aborted) throw abortReason(options.signal);
      if (deadline - Date.now() <= 0) {
        throw new OpenCodeCatalogGateError(
          `OpenCode MCP catalog readiness gate did not verify before its deadline: ${describeCatalogGateResult(latest)}`,
        );
      }
    }
    if (response !== undefined) {
      const result = parseCatalogGateResult(response.output);
      latest = result;
      if (catalogGateDenied(result, options.expected)) {
        throw new OpenCodeCatalogGateError(
          `OpenCode MCP catalog readiness gate denied required tools: ${describeCatalogGateResult(result)}`,
        );
      }
      if (catalogGateReady(result, options.expected)) return result;
    }
    await delay(Math.max(1, Math.min(interval, deadline - Date.now())), undefined, {
      signal: options.signal,
    });
  }
}
