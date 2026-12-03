import { createHash } from "node:crypto";
import type { MemoryTask } from "./memory-server.js";

interface RetryOffer {
  readonly fingerprint: string;
  readonly expiresAt: number;
}

// Per dispatcher process, partitioned by instance and preflight. A restart
// deliberately allows another offer, as does the bounded retry interval.
const processOffers = new Map<string, RetryOffer>();

type RetryCheck = (
  task: MemoryTask,
  signal: string,
  evidence?: readonly unknown[] | null,
) => "untracked" | "waiting" | "due";

export interface BlockedRetry {
  readonly check: RetryCheck;
  commit(): void;
}

/**
 * Pace identical signals for tasks with a current, structured blocker.
 * Record the offer, not an assumed run outcome. Expiry permits recovery
 * after missed launches and lets a new sandbox occasionally recheck a blocker.
 */
export function createBlockedRetry(
  instanceId: string,
  preflightId: string,
  minutes: number | undefined,
): BlockedRetry | undefined {
  if (minutes === undefined) return undefined;
  const pending = new Map<string, RetryOffer>();
  const check: RetryCheck = (task, signal, evidence) => {
    const blockers = task.metadata?.blockers;
    const hasBlockers =
      (typeof blockers === "string" && blockers.trim() !== "") ||
      (typeof blockers === "object" && blockers !== null && Object.keys(blockers).length > 0);
    const identity = task.id ?? task.external_key;
    if (identity === undefined) return "untracked";

    const key = JSON.stringify([instanceId, preflightId, identity, task.source_type, signal]);
    if (!hasBlockers || evidence === null) {
      processOffers.delete(key);
      return "untracked";
    }
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([blockers, evidence]))
      .digest("hex");
    const previous = processOffers.get(key);
    const now = Date.now();
    if (previous?.fingerprint === fingerprint && now < previous.expiresAt) {
      return "waiting";
    }
    pending.set(key, { fingerprint, expiresAt: now + minutes * 60_000 });
    return "due";
  };
  return {
    check,
    commit() {
      if (pending.size === 0) return;
      const now = Date.now();
      for (const [key, entry] of processOffers) {
        if (entry.expiresAt <= now) processOffers.delete(key);
      }
      for (const [key, entry] of pending) processOffers.set(key, entry);
    },
  };
}
