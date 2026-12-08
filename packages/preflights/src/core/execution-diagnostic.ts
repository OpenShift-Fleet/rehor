/**
 * Log-safe execution details. Never include exception text, response bodies,
 * prompts, ledger contents, URLs, or configuration values in these records.
 */
const messages = {
  "execution-failed": "Preflight failed to execute",
  "execution-timeout": "Preflight execution timed out",
  "error-result": "Preflight returned an error without a safe diagnostic",
  "queue-failed": "Review queue could not be verified",
  "queue-proxy-unwired": "GitHub proxy is not wired",
  "queue-no-repositories": "No repositories in project-repos.json",
  "queue-duplicate-repositories": "Duplicate GitHub upstream in review config",
  "queue-identity": "GitHub proxy identity does not match the review bot",
  "queue-listing": "Could not list labeled pull requests",
  "queue-eligibility": "Could not verify review eligibility",
  "queue-label-event": "Could not verify review-label event",
  "queue-restore": "Could not restore review state",
  "queue-boundary": "Could not verify boundary feedback",
  "ledger-invalid": "Review ledger validation failed",
  "github-network": "GitHub queue request failed or timed out",
  "memory-network": "Memory server request failed or timed out",
  "memory-instance-missing": "Task listing requires a configured instanceId",
  "memory-invalid-task-page": "Invalid instance-scoped task page",
  "memory-incomplete-task-list": "Task listing ended before its reported total",
  "memory-task-page-limit": "Instance task listing exceeded its pagination limit",
  "jira-unwired": "jira client not wired in the run context",
  "proxy-unwired": "Auth proxy route is not wired for this run",
  "upstream-network": "Upstream request failed or timed out",
} as const;

export type PreflightExecutionDiagnostic = {
  readonly code:
    | keyof typeof messages
    | "ledger-finding-id"
    | "github-http"
    | "memory-http"
    | "upstream-http";
  readonly index?: number;
  readonly reason?: "format" | "duplicate";
  readonly status?: number;
  /** Configured GitHub upstream and PR number; never derived from a response body. */
  readonly pullRequest?: { readonly repository: string; readonly number: number };
};

export type RenderedExecutionDiagnostic = {
  readonly message: string;
  readonly pullRequest?: { readonly repository: string; readonly number: number };
};

/**
 * Render from a closed vocabulary and bounded structured values. The
 * repository is a configured GitHub identifier, not a URL or arbitrary text.
 */
function dataRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  try {
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const result: Record<string, unknown> = Object.create(null);
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (!("value" in descriptor) || !descriptor.enumerable) return undefined;
      result[key] = descriptor.value;
    }
    return result;
  } catch {
    return undefined;
  }
}

export function normalizeExecutionDiagnostic(
  value: unknown,
): PreflightExecutionDiagnostic | undefined {
  const item = dataRecord(value);
  if (!item) return undefined;
  if (typeof item.code !== "string") return undefined;
  const keys = Object.keys(item);
  if (keys.some((key) => !["code", "index", "reason", "status", "pullRequest"].includes(key)))
    return undefined;
  if (item.code === "ledger-finding-id") {
    if (
      !Number.isSafeInteger(item.index) ||
      (item.index as number) < 0 ||
      (item.index as number) > 999_999 ||
      "status" in item ||
      ("reason" in item && item.reason !== "format" && item.reason !== "duplicate")
    )
      return undefined;
  } else if (
    item.code === "github-http" ||
    item.code === "memory-http" ||
    item.code === "upstream-http"
  ) {
    if (
      !Number.isInteger(item.status) ||
      (item.status as number) < 100 ||
      (item.status as number) > 599 ||
      "index" in item ||
      "reason" in item
    )
      return undefined;
  } else {
    if (
      !Object.hasOwn(messages, item.code) ||
      "index" in item ||
      "reason" in item ||
      "status" in item
    )
      return undefined;
  }
  let pullRequest: PreflightExecutionDiagnostic["pullRequest"];
  if ("pullRequest" in item) {
    const context = dataRecord(item.pullRequest);
    if (
      !context ||
      Object.keys(context).length !== 2 ||
      typeof context.repository !== "string" ||
      !/^[a-z\d-]{1,39}\/[a-z\d_.-]{1,100}$/i.test(context.repository) ||
      /(?:gh[pousr]_|github_pat_|sk[-_]|xox[baprs]-)/i.test(context.repository) ||
      !Number.isSafeInteger(context.number) ||
      (context.number as number) < 1
    )
      return undefined;
    pullRequest = { repository: context.repository, number: context.number as number };
  }
  return {
    code: item.code as PreflightExecutionDiagnostic["code"],
    ...("index" in item ? { index: item.index as number } : {}),
    ...("reason" in item ? { reason: item.reason as "format" | "duplicate" } : {}),
    ...("status" in item ? { status: item.status as number } : {}),
    ...(pullRequest ? { pullRequest } : {}),
  };
}

export function renderExecutionDiagnostic(value: unknown): RenderedExecutionDiagnostic | undefined {
  const item = normalizeExecutionDiagnostic(value);
  if (!item) return undefined;
  let message: string;
  if (item.code === "ledger-finding-id") {
    if (item.reason === "duplicate") {
      message = `ledger[${item.index}].id must be unique`;
    } else if (item.reason === "format") {
      message = `ledger[${item.index}].id must use F1, F2, ... or C1, C2, ... format`;
    } else {
      message = `ledger[${item.index}].id must be unique and use F1, F2, ... or C1, C2, ... format`;
    }
  } else if (
    item.code === "github-http" ||
    item.code === "memory-http" ||
    item.code === "upstream-http"
  ) {
    const source =
      item.code === "github-http"
        ? "GitHub"
        : item.code === "memory-http"
          ? "Memory server"
          : "Upstream";
    message =
      item.status! >= 200 && item.status! < 300
        ? `${source} returned an invalid response (HTTP ${item.status})`
        : `${source} request failed (HTTP ${item.status})`;
  } else message = messages[item.code];
  return { message, ...(item.pullRequest ? { pullRequest: item.pullRequest } : {}) };
}

/** Match only exact reviewed literals; never copy a result's content to logs. */
export function knownExecutionDiagnostic(
  id: string,
  content: unknown,
): PreflightExecutionDiagnostic | undefined {
  if (content === "jira client not wired in the run context") return { code: "jira-unwired" };
  if (
    [
      "gh-pr-status",
      "gl-mr-status",
      "obsint-mintmaker-prs",
      "obsint-weekly-status-update",
    ].includes(id) &&
    content === `${id}: auth proxy route is not wired for this run (missing proxy base URL)`
  )
    return { code: "proxy-unwired" };
  if (
    id === "fabric-project-state" &&
    content === "fabric-project-state: Jira/GitHub proxy route is not wired"
  )
    return { code: "proxy-unwired" };
  return undefined;
}

/** Execution failures deliberately carry only closed-vocabulary data. */
export class PreflightExecutionError extends Error {
  constructor(readonly diagnostic: PreflightExecutionDiagnostic) {
    super(renderExecutionDiagnostic(diagnostic)?.message ?? "Preflight failed to execute");
  }
}
