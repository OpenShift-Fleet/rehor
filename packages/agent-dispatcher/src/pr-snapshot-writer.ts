import type { PullRequestSnapshotWriter } from "@rehor/preflights";
import { createLifecycleLogger, type LifecycleLogger, type ErrorCategory } from "./logging.js";
import { PR_SNAPSHOT_ENV } from "./pr-snapshot-env.js";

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
  log: LifecycleLogger["log"] = logger.log,
) {
  let unavailable: ErrorCategory | undefined;
  let httpStatus: number | undefined;
  let taskStatus: number | undefined;
  let attempted = 0;
  let rejected = 0;
  let skipped = 0;
  const write: PullRequestSnapshotWriter = async (snapshot, signal) => {
    if (signal?.aborted) return;
    if (unavailable) {
      skipped++;
      return;
    }
    attempted++;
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
      if (response.status === 401 || response.status === 403) {
        unavailable = "authorization";
        httpStatus = response.status;
      } else if (response.status === 429 || response.status >= 500) {
        unavailable = "internal";
        httpStatus = response.status;
      } else {
        rejected++;
        taskStatus ??= response.status;
      }
    } catch {
      if (signal?.aborted) return;
      unavailable = "network";
    }
  };
  return {
    write,
    report() {
      if (unavailable || rejected) {
        log("preflight.pr_snapshot", "failure", {
          category: unavailable ?? "response",
          snapshotCounts: { attempted, rejected, skipped },
          snapshotHttpStatus: unavailable ? httpStatus : taskStatus,
        });
      }
    },
  };
}
