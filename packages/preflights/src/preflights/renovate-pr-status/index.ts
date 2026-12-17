import { z } from "zod";
import type { PreflightExecutionResult } from "../../core/results.js";
import { defineGitHubPreflight } from "../../shared/github.js";
import { runGhPrStatus } from "../gh-pr-status/index.js";
import { enrichRenovateTask, RENOVATE_TASK_KEY_PREFIX } from "../renovate-common/index.js";

/**
 * `renovate-pr-status` — the port of the Renovate workflow's
 * `02-gh-pr-status.py`, the workflow-specific wrapper around the shared
 * `gh-pr-status` checks.
 *
 * Differences from the generic `gh-pr-status`:
 *
 * 1. CI failures always retry, even when the task was already addressed —
 *    a partially fixed CI run must get another session.
 * 2. A conflict on the Renovate PR alone is suppressed: Renovate rebases on
 *    its own. A fix-PR conflict stays visible (the bot must rebase it), and
 *    a Renovate-only conflict with new human feedback keeps the task.
 * 3. Once `metadata.fix_pr` exists, CI, conflicts, reviews, and comments
 *    come from the fix PR; the Renovate PR still drives MERGED/CLOSED.
 *
 * Active tasks remain the generic six-bucket view. The preflight starts when
 * there is any actionable active task; otherwise it
 * skips, so the dispatcher creates no session for a quiet cycle.
 */

export const RENOVATE_PR_STATUS_INPUT = z.strictObject({
  /** External-key prefix of this workflow's tasks. */
  task_key_prefix: z.string().trim().min(1).default(RENOVATE_TASK_KEY_PREFIX),
});

export type RenovatePrStatusParams = z.infer<typeof RENOVATE_PR_STATUS_INPUT>;

export const renovatePrStatus = defineGitHubPreflight({
  id: "renovate-pr-status",
  input: RENOVATE_PR_STATUS_INPUT,
  run: async (deps, params): Promise<PreflightExecutionResult> => {
    // Paused tasks are invisible here by design (REHOR-289): the shared
    // getTasks listing excludes them, so no paused task — not even one
    // with fresh human feedback — is promoted into a start; the only wake
    // path is a human unpause in the dashboard.
    return runGhPrStatus(deps, {
      taskKeyPrefix: params.task_key_prefix,
      enrichTask: enrichRenovateTask,
      // Partial CI fixes must get another session; ignore last_addressed.
      ciFailureNeedsSession: () => true,
    });
  },
});
