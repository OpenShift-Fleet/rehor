import type { PullRequestSnapshotWriter } from "@rehor/preflights";
import { PR_SNAPSHOT_ENV } from "./config.js";
import { createLifecycleLogger, type ErrorCategory } from "./logging.js";

const logger = createLifecycleLogger();

export interface PrSnapshotConfig {
  readonly endpoint: URL;
  readonly token: string;
}

/** Both values come from deployment configuration, never an instance profile. */
export function readPrSnapshotConfig(env: NodeJS.ProcessEnv): PrSnapshotConfig | undefined {
  const token = env[PR_SNAPSHOT_ENV.token];
  const originValue = env[PR_SNAPSHOT_ENV.origin];
  if (!token && !originValue) return undefined;
  const origin = URL.parse(originValue ?? "");
  if (!token || !/^[A-Za-z0-9._~+/=-]+$/.test(token) || !origin ||
      !["https:", "http:"].includes(origin.protocol) || origin.username || origin.password ||
      origin.href !== `${origin.origin}/`) {
    throw new Error("PR snapshot ingestion requires a token and a private memory-server origin");
  }
  return { endpoint: new URL("/api/internal/pull-requests", origin), token };
}

/** One writer per cycle: a service outage adds at most one failed wait. */
export function createPrSnapshotWriter(
  config: PrSnapshotConfig,
  request: typeof fetch = fetch,
  warn: (category: ErrorCategory) => void = (category) =>
    logger.log("preflight.pr_snapshot", "failure", { category }),
): PullRequestSnapshotWriter {
  let unavailable = false;
  let taskRejectionReported = false;
  return async (snapshot, signal) => {
    if (unavailable || signal?.aborted) return;
    try {
      const timeout = AbortSignal.timeout(2_000);
      const response = await request(config.endpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
        body: JSON.stringify(snapshot),
        redirect: "error",
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
      void response.body?.cancel().catch(() => {});
      if (response.status === 200 || signal?.aborted) return;
      const unauthorized = response.status === 401 || response.status === 403;
      unavailable = unauthorized || response.status === 429 || response.status >= 500;
      if (unavailable) {
        warn(unauthorized ? "authorization" : "internal");
      } else if (!taskRejectionReported) {
        // One stale/deleted association must not suppress later writes or
        // hide a service-wide failure in the same cycle.
        taskRejectionReported = true;
        warn("response");
      }
    } catch {
      if (signal?.aborted) return;
      unavailable = true;
      warn("network");
    }
  };
}
