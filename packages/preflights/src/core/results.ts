import {
  type PreflightExecutionDiagnostic,
  renderExecutionDiagnostic,
} from "./execution-diagnostic.js";

/** Preserve thrown messages while handling values with hostile string conversions. */
export function thrownMessage(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return "Unable to stringify thrown value";
  }
}

/**
 * Execution results — the outcome of running a preflight after configuration
 * validation passed. Same semantics as the existing Python preflight protocol
 * (`{"status": "start"|"skip"|"error", "content": "..."}`).
 */

/**
 * Fixed diagnostics supplement error text in lifecycle logging.
 */
const PREFLIGHT_LOG_DIAGNOSTICS = [
  "jenkins_not_configured",
  "jenkins_partial_unavailable",
  "jenkins_unavailable",
  "jenkins_snapshot_ambiguous",
] as const;

export type PreflightLogDiagnostic =
  | (typeof PREFLIGHT_LOG_DIAGNOSTICS)[number]
  | PreflightExecutionDiagnostic;

/** Runtime guard for untrusted results; structured values contain only fixed codes and bounded context. */
export function isPreflightLogDiagnostic(value: unknown): value is PreflightLogDiagnostic {
  return typeof value === "string"
    ? PREFLIGHT_LOG_DIAGNOSTICS.some((code) => code === value)
    : renderExecutionDiagnostic(value) !== undefined;
}

interface PreflightResultMetadata {
  /** Fixed Jenkins code or structured execution issue, including partial failures. */
  readonly logDiagnostic?: PreflightLogDiagnostic;
  /** Caught error text only, never start/skip content. May contain sensitive data. */
  readonly errorDetails?: readonly string[];
}

/** Dispatcher-verified identity passed to the runner outside prompt text. */
export interface CoordinatorRunnerContext {
  /** Jira accountId returned by the authenticated dispatcher-side `/myself`. */
  readonly verifiedJiraAccountId: string;
}

/** The preflight found work; `content` is Markdown for the agent prompt. */
export interface PreflightStartResult extends PreflightResultMetadata {
  readonly status: "start";
  readonly content: string;
  /** Trusted, read-only values for runner helpers; never included in prompt text. */
  readonly runnerContext?: CoordinatorRunnerContext;
  /** Dispatcher-local notification after the sandbox is created and verified. */
  readonly onSandboxProvisioned?: () => void;
}

/** The preflight found no work; `content` is the reason, never prompt material. */
export interface PreflightSkipResult extends PreflightResultMetadata {
  readonly status: "skip";
  readonly content: string;
}

/**
 * The preflight failed to execute (network, timeout, upstream API); `content`
 * is the failure message. Retrying with backoff can heal an error.
 */
export interface PreflightErrorResult extends PreflightResultMetadata {
  readonly status: "error";
  readonly content: string;
}

/** Result of executing one preflight. */
export type PreflightExecutionResult =
  | PreflightStartResult
  | PreflightSkipResult
  | PreflightErrorResult;

/**
 * Pre-execution configuration failure (`invalid`). NOT an execution result:
 * it reports a `preflights:` entry in the agent's `instance.yaml` that failed
 * validation (unknown id, missing required parameter, unknown parameter name,
 * malformed entry). An invalid configuration never heals by retrying — the
 * dispatcher refuses to dispatch the instance and surfaces these stable
 * messages to the agent owner; the configuration is re-evaluated on the next
 * config sync.
 */
export interface InvalidPreflightEntry {
  /** Stable preflight id when one is recoverable from the entry, else null. */
  readonly id: string | null;
  /** Stable per-entry validation messages, e.g. `jira-kanban: missing required parameter "project"`. */
  readonly messages: readonly string[];
}
