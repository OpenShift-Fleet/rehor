import type { PullRequestSnapshotWriter } from "@rehor/preflights";

export interface PrSnapshotConfig {
  readonly endpoint: URL;
  readonly token: string;
}

/** Both values come from deployment configuration, never an instance profile. */
export function readPrSnapshotConfig(env: NodeJS.ProcessEnv): PrSnapshotConfig | undefined {
  const token = env.PR_SNAPSHOT_WRITE_TOKEN;
  const originValue = env.AGENT_DISPATCHER_PR_SNAPSHOT_MEMORY_ORIGIN;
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
  warn: () => void = () => console.warn("PR/MR label snapshot write failed; cached labels may be stale"),
): PullRequestSnapshotWriter {
  let unavailable = false;
  let warned = false;
  const reportFailure = () => {
    if (warned) return;
    warned = true;
    warn();
  };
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
      // A task-specific error (e.g. a detached PR) must not suppress other writes.
      unavailable = response.status >= 500 || [401, 403, 429].includes(response.status);
      reportFailure();
    } catch {
      if (signal?.aborted) return;
      unavailable = true;
      reportFailure();
    }
  };
}
