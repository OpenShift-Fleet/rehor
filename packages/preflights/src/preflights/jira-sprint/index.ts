import { z } from "zod";
import { definePreflight } from "../../core/registry.js";
import type { PreflightExecutionResult } from "../../core/results.js";
import { createBlockedRetry } from "../../shared/blocked-retry.js";
import type { JiraClient } from "../../shared/jira.js";
import { isPausedTask } from "../../shared/memory-server.js";
import { buildRepoLookup } from "../../shared/repos.js";
import type { PreflightRunContext } from "../../shared/run-context.js";
import { nonBlank } from "../../shared/strings.js";
import { resolveBotJiraEmail } from "../jira-common/bot-email.js";
import type { JiraCandidate } from "../jira-common/candidates.js";
import {
  CANDIDATE_SEARCH_FIELDS,
  createCandidateAccumulator,
  fmtCandidate,
  formatCandidates,
  pausedExclusionNote,
  quotedStatusList,
  splitPausedCandidates,
} from "../jira-common/candidates.js";
import { executionErrorResult, JIRA_CLIENT_NOT_WIRED } from "../jira-common/errors.js";
import {
  ACTIVE_TASK_STATUSES,
  cleanTaskLine,
  fmtJira,
  triageActiveTasks,
} from "../jira-common/triage.js";

/**
 * jira-sprint — the port of `jira_sprint_preflight.py`. Triage of active
 * tasks (new Jira feedback, interrupted work) plus new sprint/backlog
 * candidate search by team label, capacity-aware. Returns start only when
 * there is genuinely actionable work:
 *   - active tasks with Jira feedback or interrupted work → start
 *   - active tasks all clean + capacity + new candidates → start
 *   - no active tasks + new candidates → start
 *   - no active tasks + no candidates → skip
 *   - active tasks, all Jira-clean, no capacity or no candidates → skip
 *
 * Paused tasks never emit a start signal (REHOR-289, maintainer design):
 * paused state is an absolute veto on start. The shared `getTasks`
 * listing excludes paused tasks natively, and candidates are checked
 * against the all-status `getTaskByKey` lookup (`splitPausedCandidates`)
 * so a paused task's ticket — which keeps its not-started Jira status
 * and would be re-offered every cycle — is neither offered nor
 * registered as a new task. There is no fresh-feedback exception and no
 * fail-open fallback. The only wake path is a human unpause in the
 * dashboard: once the task is active again, the search offers it like
 * any other candidate.
 */

/** Statuses that count as not started for candidate search. */
const NOT_STARTED_STATUSES: readonly string[] = ["New", "Backlog", "Refinement", "To Do"];

const jiraSprintInput = z.strictObject({
  /**
   * Team label for candidate search (Python `BOT_LABEL`). Blank values fail
   * closed at validation — an unfiltered label cannot silently select work.
   */
  label: z.string().refine(nonBlank, { message: "label must not be blank" }),
  /** Search the backlog when the open sprint yields fewer candidates (`BOT_INCLUDE_BACKLOG`). */
  include_backlog: z.boolean().default(false),
  /**
   * Bot's Jira identity — the bot-assigned candidate fallback (`BOT_JIRA_EMAIL`).
   * Defaults to the deployment-provided identity when not declared; see
   * `resolveBotJiraEmail`.
   */
  email: z.string().optional(),
  /**
   * Interrupted-retry cooldown in minutes (`BOT_INTERRUPTED_RETRY_MINUTES`;
   * the Python `int()` read — whole minutes, any sign).
   */
  interrupted_retry_minutes: z.number().int().default(30),
  /** Reoffer unchanged interrupted tasks with recorded blockers after this interval. */
  blocked_retry_minutes: z.number().int().positive().optional(),
});

export type JiraSprintParams = z.infer<typeof jiraSprintInput>;

export const jiraSprint = definePreflight({
  id: "jira-sprint",
  input: jiraSprintInput,
  run: (ctx: PreflightRunContext, params) =>
    runJiraSprintPreflight(ctx, params).catch(executionErrorResult),
});

export async function runJiraSprintPreflight(
  ctx: PreflightRunContext,
  params: JiraSprintParams,
): Promise<PreflightExecutionResult> {
  const jira = ctx.jira;
  if (jira === undefined) {
    return { status: "error", content: JIRA_CLIENT_NOT_WIRED };
  }

  const tasks = await ctx.memory.getTasks();
  const capacity = await ctx.memory.getCapacity();
  // Decision-level veto, defense-in-depth (REHOR-289): the shared
  // getTasks listing already excludes paused tasks, and this filter
  // keeps the active-task triage paused-free even if that ever changes —
  // no feedback, interrupted, or blocked-retry path can emit a start for
  // a paused task (a lingering paused_reason counts as paused too). The
  // dashboard unpause is the only wake path.
  const active = tasks.filter(
    (task) => ACTIVE_TASK_STATUSES.includes(task.status ?? "") && !isPausedTask(task),
  );
  const done = tasks.filter((task) => task.status === "done");

  const lines: string[] = [
    `## Jira Sprint Preflight (capacity ${capacity.active}/${capacity.max})`,
    "",
  ];

  // Phase 1: triage active tasks for Jira feedback / interruptions.
  if (active.length > 0) {
    const blockedRetry = createBlockedRetry(
      ctx.instanceId,
      "jira-sprint",
      params.blocked_retry_minutes,
    );
    const triaged = await triageActiveTasks(active, {
      jira,
      repos: ctx.repos,
      retryMinutes: params.interrupted_retry_minutes,
      checkBlockedRetry: blockedRetry?.check,
      investigationStepExempt: true,
    });
    const feedback = triaged.filter((entry) => entry.kind === "feedback");
    const interrupted = triaged.filter((entry) => entry.kind === "interrupted");
    const clean = triaged.filter((entry) => entry.kind === "clean");

    if (feedback.length > 0) {
      lines.push(`### JIRA FEEDBACK (${feedback.length})`);
      for (const entry of feedback) {
        lines.push(fmtJira(entry.task, entry.jira, entry.jiraComments));
        lines.push("");
      }
    }
    if (interrupted.length > 0) {
      lines.push(`### INTERRUPTED (${interrupted.length})`);
      for (const entry of interrupted) {
        lines.push(fmtJira(entry.task, entry.jira, entry.jiraComments));
        lines.push("");
      }
    }
    if (clean.length > 0) {
      lines.push(`### CLEAN (${clean.length})`);
      for (const entry of clean) {
        lines.push(cleanTaskLine(entry.task));
      }
      lines.push("");
    }

    if (feedback.length + interrupted.length > 0) {
      blockedRetry?.commit();
      ctx.state.set("jira", { feedback: feedback.length, interrupted: interrupted.length });
      return { status: "start", content: lines.join("\n") };
    }
    // Active tasks but all Jira-clean — still search for new work below.
  }

  // Phase 2: search for new work candidates (capacity permitting).
  if (active.length === 0) {
    lines.push("No active tasks");
  }
  if (done.length > 0) {
    lines.push(`done pending archival: ${done.map((task) => task.external_key ?? "?").join(",")}`);
  }
  lines.push("");

  const repoLookup = buildRepoLookup(ctx.repos);

  // Paused-task veto over the candidate paths (REHOR-289): the shared
  // getTasks listing no longer contains paused tasks, so a candidate
  // matching one finds no task there — splitPausedCandidates checks the
  // unmatched keys with the all-status getTaskByKey lookup and withholds
  // the paused ones before any start decision (no paced offer, no
  // fresh-feedback exception, no fail-open fallback). Remaining eligible
  // work proceeds normally; the preflight skips when paused tasks are
  // the only candidates.
  const lookupTask = (externalKey: string) => ctx.memory.getTaskByKey(externalKey);

  if (capacity.active >= capacity.max) {
    const { eligible, excludedKeys } = await splitPausedCandidates(
      await getInvestigationCandidates(jira, params.label, repoLookup),
      tasks,
      lookupTask,
    );
    const note = pausedExclusionNote(excludedKeys);
    if (eligible.length === 0) {
      lines.push(`At capacity (${capacity.active}/${capacity.max}), no investigation tickets`);
      if (note !== undefined) lines.push(note);
      ctx.state.set("jira", { feedback: 0, interrupted: 0 });
      return { status: "skip", content: lines.join("\n") };
    }
    lines.push(`### Investigation Candidates (at capacity ${capacity.active}/${capacity.max})`);
    lines.push("");
    for (const candidate of eligible) {
      lines.push(fmtCandidate(candidate, sprintFormat(params.label)));
      lines.push("");
    }
    if (note !== undefined) lines.push(note);
    ctx.state.set("jira", { feedback: 0, interrupted: 0 });
    return { status: "start", content: lines.join("\n") };
  }

  const { eligible, excludedKeys } = await splitPausedCandidates(
    await getSprintCandidates(jira, params, repoLookup, resolveBotJiraEmail(params.email, ctx)),
    tasks,
    lookupTask,
  );
  const pausedNote = pausedExclusionNote(excludedKeys);
  const withRepos = eligible.filter((candidate) => candidate.repos.length > 0);
  const withoutRepos = eligible.filter((candidate) => candidate.repos.length === 0);

  if (withRepos.length === 0) {
    if (withoutRepos.length > 0) {
      lines.push(`No eligible work — ${withoutRepos.length} candidate(s) lack repo: labels`);
      for (const candidate of withoutRepos) {
        lines.push(`  ${candidate.key}: ${candidate.summary} (no repo: label)`);
      }
    } else {
      lines.push("No eligible work candidates in sprint/backlog");
    }
    if (pausedNote !== undefined) lines.push(pausedNote);
    ctx.state.set("jira", { feedback: 0, interrupted: 0 });
    return { status: "skip", content: lines.join("\n") };
  }

  lines.push(`### New Work Candidates (${withRepos.length})`);
  lines.push("");
  for (const candidate of withRepos) {
    lines.push(fmtCandidate(candidate, sprintFormat(params.label)));
    lines.push("");
  }
  lines.push(`-> ${withRepos.length} with matching repos, ${withoutRepos.length} without`);
  lines.push(`-> Top pick: ${withRepos[0].key} repos=${withRepos[0].repos.join(",")}`);
  if (pausedNote !== undefined) lines.push(pausedNote);

  ctx.state.set("jira", { feedback: 0, interrupted: 0 });
  return { status: "start", content: lines.join("\n") };
}

function sprintFormat(botLabel: string) {
  return { botLabel, noRepoNote: "(no repo: label)" };
}

/** Sprint candidates: open sprint (unassigned, then bot-assigned), then backlog. */
async function getSprintCandidates(
  jira: JiraClient,
  params: JiraSprintParams,
  repoLookup: Record<string, string>,
  email: string | undefined,
): Promise<JiraCandidate[]> {
  const statusList = quotedStatusList(NOT_STARTED_STATUSES);
  const accumulator = createCandidateAccumulator(jira, repoLookup);
  await accumulator.collect(
    `labels = ${params.label} AND sprint in openSprints() AND assignee is EMPTY ` +
      `AND status IN (${statusList}) ORDER BY priority DESC, created ASC`,
  );
  if (accumulator.count < 10 && email !== undefined) {
    await accumulator.collect(
      `labels = ${params.label} AND sprint in openSprints() AND assignee = "${email}" ` +
        `AND status IN (${statusList}) ORDER BY priority DESC, created ASC`,
    );
  }
  if (accumulator.count < 10 && params.include_backlog) {
    const assigneeFilter =
      email !== undefined
        ? `AND (assignee is EMPTY OR assignee = "${email}") `
        : "AND assignee is EMPTY ";
    await accumulator.collect(
      `labels = ${params.label} ${assigneeFilter}` +
        `AND status IN (${statusList}) AND (sprint is EMPTY OR sprint not in openSprints()) ` +
        `ORDER BY priority DESC, created ASC`,
    );
  }
  return accumulator.formatted();
}

/** needs-investigation tickets for at-capacity runs. */
async function getInvestigationCandidates(
  jira: JiraClient,
  label: string,
  repoLookup: Record<string, string>,
): Promise<JiraCandidate[]> {
  const statusList = quotedStatusList(NOT_STARTED_STATUSES);
  const issues = await jira.searchIssues(
    `labels = ${label} AND labels = needs-investigation AND assignee is EMPTY ` +
      `AND status IN (${statusList}) ORDER BY priority DESC, created ASC`,
    { fields: CANDIDATE_SEARCH_FIELDS, limit: 5 },
  );
  return formatCandidates(issues, repoLookup);
}
