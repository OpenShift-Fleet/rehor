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
 * The stable identity of a recorded blocker set (REHOR-289): reworded prose
 * must not invalidate pacing, and no free text is ever parsed.
 *
 * - Array entries that are objects with a nonempty string `code` contribute
 *   that code (the writer-supplied stable identity of one blocker); any other
 *   array entry contributes only to a count.
 * - A bare string (a single free-text description) contributes a count of one.
 * - A non-array object contributes its keys, which are its structure; the
 *   values are prose.
 *
 * The identity is the sorted code multiset plus the count of uncoded entries.
 * Rewording, reordering, or reformatting the prose of the same blockers keeps
 * the identity; adding, removing, or recoding a blocker changes it, so a
 * distinct transition on the same task still wakes. Exact per-blocker
 * identity requires structured codes: text-only entries cannot distinguish a
 * same-count replacement from a rewording — that residual is bounded by the
 * retry interval and offer expiry, which always re-offer eventually.
 */
export function blockerIdentity(blockers: unknown): { codes: string[]; uncoded: number } {
  if (Array.isArray(blockers)) {
    const codes: string[] = [];
    let uncoded = 0;
    for (const entry of blockers) {
      const code =
        typeof entry === "object" && entry !== null && !Array.isArray(entry)
          ? (entry as { code?: unknown }).code
          : undefined;
      if (typeof code === "string" && code.trim() !== "") {
        codes.push(code.trim());
      } else {
        uncoded += 1;
      }
    }
    codes.sort();
    return { codes, uncoded };
  }
  if (typeof blockers === "string") {
    return { codes: [], uncoded: 1 };
  }
  if (typeof blockers === "object" && blockers !== null) {
    return { codes: Object.keys(blockers).sort(), uncoded: 0 };
  }
  return { codes: [], uncoded: 0 };
}

/** Options of {@link createBlockedRetry}. */
export interface BlockedRetryOptions {
  /**
   * Confined opt-in to the stable structured blocker identity: the
   * fingerprint covers {@link blockerIdentity} instead of the raw blocker
   * value, so reworded blockers stay paced. Default false keeps the
   * historical fingerprint over the blocker prose — production parity for
   * every instance that did not choose the new semantics (REHOR-289:
   * Framework runs blocked-retry pacing in production on both jira-sprint
   * and gh-pr-status). Exact per-blocker identity requires writers to record
   * structured `{code}` entries; text-only entries degrade to a count,
   * which cannot distinguish a same-count replacement from a rewording —
   * that residual is bounded by the retry interval and offer expiry.
   */
  readonly stableBlockerIdentity?: boolean;
}

/**
 * Pace identical signals for tasks with a current, structured blocker.
 * Record the offer, not an assumed run outcome. Expiry permits recovery
 * after missed launches and lets a new sandbox occasionally recheck a blocker.
 * The fingerprint covers the raw blocker value by default, or its stable
 * identity behind the explicit {@link BlockedRetryOptions.stableBlockerIdentity}
 * opt-in, plus the caller's evidence.
 */
export function createBlockedRetry(
  instanceId: string,
  preflightId: string,
  minutes: number | undefined,
  options: BlockedRetryOptions = {},
): BlockedRetry | undefined {
  if (minutes === undefined) return undefined;
  const stable = options.stableBlockerIdentity === true;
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
      .update(JSON.stringify([stable ? blockerIdentity(blockers) : blockers, evidence]))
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
