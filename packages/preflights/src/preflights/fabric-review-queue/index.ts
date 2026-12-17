import { createHash } from "node:crypto";
import { z } from "zod";
import {
  type PreflightExecutionDiagnostic,
  PreflightExecutionError,
  renderExecutionDiagnostic,
} from "../../core/execution-diagnostic.js";
import { definePreflight } from "../../core/registry.js";
import type { PreflightExecutionResult } from "../../core/results.js";
import { thrownMessage as errorMessage } from "../../core/results.js";
import { PreflightHttpError } from "../../shared/http.js";
import { ACTIVE_TASK_STATUSES, type MemoryTask } from "../../shared/memory-server.js";
import type { PreflightRunContext } from "../../shared/run-context.js";
import {
  id,
  login,
  object,
  type Pull,
  QueueHttpError,
  type RecordData,
  type ReviewGitHub,
  reviewGitHub,
  timestamp,
} from "./github.js";

/**
 * Select review work and hand existing state to the runner from the
 * `review-ledger-v1` Bot Memory task document. This preflight reads comments
 * only for commands, approval replies, and idempotency markers; it never
 * restores findings or risk data from a status-review body. A missing task
 * document after prior review activity requires a member-approved re-review.
 */

const ID = "fabric-review-queue";
const PREFIX = "review-only:github:";
const EPOCH = "1970-01-01T00:00:00Z";
/** Python `REVIEWABLE_BOT_AUTHORS` — self-authored PRs this queue reviews. */
const ALLOWED_SELF_AUTHOR = "platex-rehor-bot";
const ACTIVE = new Set(ACTIVE_TASK_STATUSES);
const COMMANDABLE = new Set([...ACTIVE, "done"]);
const RESUMABLE = new Set(["in_progress", "pr_changes"]);
const FOOTER_START = "<!-- dev-review-bot:comment-footer:start -->";
const FOOTER_END = "<!-- dev-review-bot:comment-footer:end -->";
const MAX_COMMANDS_PER_CYCLE = 5;
const MAX_REQUEST_LENGTH = 4000;
const LEARNING_REQUEST = "learning-extraction";
const CAPACITY_MAX = 10;

const input = z.strictObject({
  review_label: z
    .string()
    .trim()
    .min(1)
    .max(50)
    .regex(/^[^,\r\n]+$/),
  bot_login: z.string().refine(login),
});

type Kind =
  | "review"
  | "resume"
  | "verify"
  | "feedback_check"
  | "command_reply"
  | "merge_complete"
  | "closed_unmerged"
  | "reconcile_open";
type Source = "issue" | "review-comment" | "review";
type ApprovalState = "waiting" | "declined" | "verification_unavailable" | "approved";

/** One contextual `/review-bot` request — Python `bot_command_requests` entry. */
interface CommandRequest {
  id: number;
  source: Source;
  feedback_id: string;
  login: string;
  created_at: string;
  url: string;
  request: string;
  too_long: boolean;
  action?: string;
}

/**
 * The emitted work object. Field set and insertion order follow Python's
 * `candidate()` dict plus its later mutations, so `JSON.stringify` produces
 * the same shape the Python `json.dumps` printed (key order is not semantic
 * to the runner; values are).
 */
interface Work {
  kind: Kind;
  task_key: string;
  task_exists: boolean;
  task_active: boolean;
  repo_key: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  head_sha: string;
  base_sha: string;
  /** Present on candidate()-built work; Python's lifecycle_work omits both. */
  head_branch?: string;
  pr_author?: string;
  updated_at: string;
  merged_at?: string;
  review_label_event_id?: number;
  review_authorization?: "label_added" | "approval_required" | "organization_member_approved";
  command_requests?: CommandRequest[];
  feedback_comment_ids?: string[];
  task_status?: string;
  /** Tracked review ID — on command_reply work like Python, and on every
   * ledger_restore start because the runner-restoration CLI requires it. */
  status_review_id?: number;
  verify_comment_ids?: number[];
  rereview_comment_ids?: number[];
  review_approval_id?: string;
  review_approval_response_comment_id?: number;
  review_approval_responder?: string;
  ledger_restore?: "runner";
  ledger_restore_pending?: true;
  update_count?: number;
  ignore_review_id?: true;
  /** Start an empty ledger only after the requested re-review was approved. */
  ledger_reinitialize?: true;
}

interface Candidate {
  priority: number;
  /** The tracked task's status (never emitted except on command_reply work). */
  status: string | undefined;
  listed: boolean;
  meta: RecordData;
  pull: Pull;
  work: Work;
  prior_bot_review_activity?: boolean;
}

function metadata(task?: MemoryTask): RecordData {
  const raw: unknown = task?.metadata;
  if (raw === undefined || raw === null) return {};
  const parsed: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!object(parsed)) throw new Error("Invalid review task metadata");
  return parsed;
}

function seen<T>(value: unknown, valid: (item: unknown) => item is T): Set<T> {
  if (value === undefined || value === null) return new Set();
  if (!Array.isArray(value) || !value.every(valid))
    throw new Error("Invalid review task watermark IDs");
  return new Set(value);
}

const string = (value: unknown): value is string => typeof value === "string";

/** Structured context supplements the raw error text. */
function executionDiagnostic(
  error: unknown,
  fallback: PreflightExecutionDiagnostic["code"],
  pullRequest?: { repository: string; number: number },
): PreflightExecutionDiagnostic {
  let detail: PreflightExecutionDiagnostic;
  if (error instanceof PreflightExecutionError && renderExecutionDiagnostic(error.diagnostic))
    detail = error.diagnostic;
  else if (
    error instanceof QueueHttpError &&
    Number.isInteger(error.status) &&
    error.status >= 100 &&
    error.status <= 599
  )
    detail = { code: "github-http", status: error.status };
  else if (error instanceof PreflightHttpError)
    detail =
      error.status !== null &&
      Number.isInteger(error.status) &&
      error.status >= 100 &&
      error.status <= 599
        ? { code: "memory-http", status: error.status }
        : { code: "memory-network" };
  else detail = { code: fallback };
  const contextual = pullRequest ? { ...detail, pullRequest } : detail;
  return renderExecutionDiagnostic(contextual) ? contextual : detail;
}

/** The newest `labeled` event for the configured label (Python `_latest_review_label_event`). */
function newerLabel(events: RecordData[], label: string, candidate: Candidate): boolean {
  const { meta, work } = candidate;
  const latest = events
    .flatMap((event) => {
      if (
        event.event !== "labeled" ||
        !object(event.label) ||
        typeof event.label.name !== "string" ||
        event.label.name.toLowerCase() !== label
      )
        return [];
      const at = timestamp(event.created_at);
      // A labeled event without a usable id or timestamp cannot be trusted to
      // authorize anything: fail closed instead of ignoring it (TS hardening).
      if (!id(event.id) || !Number.isFinite(at)) throw new Error("Invalid review label event");
      return [{ id: event.id, at }];
    })
    .sort((a, b) => b.at - a.at || b.id - a.id)[0];
  const saved = meta.review_label_event_id;
  if (saved !== undefined && saved !== null && !id(saved))
    throw new Error("Invalid stored review label event");
  if (latest) work.review_label_event_id = latest.id;
  else if (id(saved)) work.review_label_event_id = saved;
  if (!latest) return false;
  if (id(saved)) return latest.id > saved;
  return !meta.last_reviewed_sha || latest.at > timestamp(meta.last_reviewed_at);
}

interface Comment {
  source: Source;
  id: number;
  key: string;
  login: string;
  loginRaw: string;
  user: boolean;
  body: string;
  created: number;
  createdRaw: string;
  updated: number;
  original: boolean;
  htmlUrl: string | null;
}

function comments(rows: RecordData[], source: Source): Comment[] {
  if (source === "issue") {
    // A malformed issue-comment feed fails closed (TS hardening): a comment
    // that cannot be attributed or dated must not influence approval,
    // commands, or feedback.
    const ids = new Set<number>();
    for (const row of rows) {
      const created = timestamp(row.created_at);
      const updated = timestamp(row.updated_at);
      if (
        !id(row.id) ||
        ids.has(row.id) ||
        !object(row.user) ||
        !login(row.user.login) ||
        !["User", "Bot"].includes(String(row.user.type)) ||
        typeof row.body !== "string" ||
        !Number.isFinite(created) ||
        !Number.isFinite(updated) ||
        updated < created
      )
        throw new Error("Incomplete GitHub issue comment feed");
      ids.add(row.id);
    }
  }
  return rows.flatMap((row) => {
    if (
      !id(row.id) ||
      !object(row.user) ||
      !login(row.user.login) ||
      typeof row.body !== "string" ||
      (source === "review" &&
        !["COMMENTED", "APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(String(row.state)))
    )
      return [];
    const created = timestamp(source === "review" ? row.submitted_at : row.created_at);
    const updated = timestamp(row.updated_at ?? row.created_at ?? row.submitted_at);
    return [
      {
        source,
        id: row.id,
        key: `${source}:${row.id}`,
        login: row.user.login.toLowerCase(),
        loginRaw: row.user.login,
        user: row.user.type === "User",
        body: row.body,
        created,
        createdRaw: String(source === "review" ? row.submitted_at : row.created_at),
        updated,
        original:
          source === "review" ? row.state !== "DISMISSED" : row.created_at === row.updated_at,
        htmlUrl: typeof row.html_url === "string" ? row.html_url : null,
      },
    ];
  });
}

type Member = (repo: string, user: string) => Promise<boolean>;
function memberCheck(github: ReviewGitHub): Member {
  // Python's _ORG_MEMBER_CACHE: successes (member or not) are cached for the
  // run; a verification failure is not, so a later check retries it.
  const cache = new Map<string, Promise<boolean>>();
  return async (repo, user) => {
    const org = repo.split("/", 1)[0];
    const key = `${org.toLowerCase()}/${user}`;
    const cached = cache.get(key);
    if (cached) return cached;
    const check = github.member(org, user);
    cache.set(key, check);
    try {
      return await check;
    } catch (error) {
      cache.delete(key);
      throw error;
    }
  };
}

const chronological = (a: Comment, b: Comment) => a.created - b.created || a.id - b.id;
const byCommandOrder = (a: Comment, b: Comment) =>
  a.created - b.created || (a.source < b.source ? -1 : a.source > b.source ? 1 : 0) || a.id - b.id;
const within = (value: number, since: number, through: number) =>
  since <= value && value <= through;

function hasBotStatusReview(rows: readonly RecordData[], bot: string): boolean {
  return rows.some(
    (review) =>
      object(review.user) &&
      login(review.user.login) &&
      review.user.login.toLowerCase() === bot &&
      review.state === "COMMENTED" &&
      typeof review.body === "string" &&
      (/^## Review\s+[1-9][0-9]*/m.test(review.body) ||
        review.body.includes("dev-review-bot:review-ledger:") ||
        review.body.includes("dev-review-bot:risk-assessment:")),
  );
}

/** Python `parse_request` with `allow_special` derived from the source. */
function parseCommandRequest(
  comment: Comment,
  repo: string,
  number: number,
): CommandRequest | null {
  const match = /^\/review-bot(?=$|\s)([\s\S]*)$/i.exec(comment.body.trimStart());
  if (!match) return null;
  let request = match[1].trim();
  if (comment.source === "issue" && ["verify", "re-review"].includes(request.toLowerCase())) {
    return null;
  }
  let tooLong = false;
  if (request.length > MAX_REQUEST_LENGTH) {
    request = "";
    tooLong = true;
  }
  const prefix = `https://github.com/${repo}/pull/${number}#`;
  let url = comment.htmlUrl;
  if (url === null || !url.startsWith(prefix)) {
    url =
      comment.source === "issue"
        ? `${prefix}issuecomment-${comment.id}`
        : comment.source === "review-comment"
          ? `${prefix}discussion_r${comment.id}`
          : `${prefix}pullrequestreview-${comment.id}`;
  }
  const entry: CommandRequest = {
    id: comment.id,
    source: comment.source,
    feedback_id: comment.key,
    login: comment.loginRaw,
    created_at: comment.createdRaw,
    url,
    request,
    too_long: tooLong,
  };
  if (request.toLowerCase() === LEARNING_REQUEST) entry.action = LEARNING_REQUEST;
  return entry;
}

/** Python `_external_feedback_key`'s two issue-comment exclusions. */
function excludedFeedback(comment: Comment): boolean {
  if (comment.source !== "issue") return false;
  const stripped = comment.body.trim();
  return (
    /^\/review-bot\s+(?:re-review|verify)$/i.test(stripped) ||
    /^Review bot: no LR-[0-9a-f]{12}$/i.test(stripped)
  );
}

async function scanFeedback(
  candidate: Candidate,
  all: Comment[],
  bot: string,
  member: Member,
  contextOnly: boolean,
  labelAdded: boolean,
): Promise<boolean> {
  const { work, meta, status } = candidate;
  const blockedAt = publicationBlockedAt(candidate);
  const since = timestamp(meta.last_seen_updated_at || meta.last_reviewed_at || EPOCH);
  const through = timestamp(work.updated_at);
  if (!Number.isFinite(since) || since > through) throw new Error("Invalid review task watermark");
  const seenFeedback = seen(meta.seen_feedback_comment_ids, string);
  const humans = [
    ...new Map(all.filter((c) => c.user && c.login !== bot).map((c) => [c.key, c])).values(),
  ];

  const requests: CommandRequest[] = [];
  for (const c of [...humans].sort(byCommandOrder)) {
    if (!c.original || !within(c.created, since, Date.now()) || seenFeedback.has(c.key)) continue;
    const request = parseCommandRequest(c, work.repo, work.number);
    // Python membership-checks only parsed command authors, never every
    // commenter in the window.
    if (!request || !(await member(work.repo, c.login))) continue;
    requests.push(request);
    if (requests.length === MAX_COMMANDS_PER_CYCLE) break;
  }
  if (requests.length) {
    work.kind = "command_reply";
    candidate.priority = 1;
    work.command_requests = requests;
    work.feedback_comment_ids = requests.map((request) => request.feedback_id);
    work.task_status = status;
    if (id(meta.review_id)) work.status_review_id = meta.review_id;
    delete work.review_authorization;
    delete work.review_label_event_id;
    return true;
  }
  if (contextOnly) return false;

  const exact = async (
    command: string,
    seenValue: unknown,
    strictlyAfter?: number,
  ): Promise<number[]> => {
    const processed = seen(seenValue, id);
    const ids: number[] = [];
    for (const c of [...humans].sort(chronological)) {
      if (
        c.source === "issue" &&
        c.original &&
        within(c.created, since, through) &&
        (strictlyAfter === undefined || c.created > strictlyAfter) &&
        !processed.has(c.id) &&
        c.body.trim().toLowerCase() === `/review-bot ${command}` &&
        (await member(work.repo, c.login))
      )
        ids.push(c.id);
    }
    return ids;
  };
  if (
    blockedAt === undefined &&
    !labelAdded &&
    work.kind !== "resume" &&
    status === "pr_open" &&
    id(meta.review_id) &&
    (meta.last_reviewed_sha || meta.update_count)
  ) {
    const ids = await exact("verify", meta.seen_verify_comment_ids);
    if (ids.length) {
      work.verify_comment_ids = ids;
      work.kind = "verify";
      candidate.priority = 1;
      work.feedback_comment_ids = [];
      delete work.review_authorization;
      delete work.rereview_comment_ids;
      return true;
    }
  }
  const rereviewIds = await exact("re-review", meta.seen_rereview_comment_ids, blockedAt);
  if (rereviewIds.length) {
    work.rereview_comment_ids = rereviewIds;
    work.kind = "review";
    candidate.priority = 1;
    // An explicit re-review command supersedes an automatic same-SHA resume.
    // It still requires approval; the command itself never authorizes a review.
    work.review_authorization = "approval_required";
  }
  const feedback: string[] = [];
  if (work.kind === "review" || work.kind === "feedback_check") {
    for (const c of humans) {
      if (within(c.updated, since, through) && !seenFeedback.has(c.key) && !excludedFeedback(c))
        feedback.push(c.key);
    }
  }
  work.feedback_comment_ids = feedback;
  return !(work.kind === "feedback_check" && feedback.length === 0);
}

function decisionId(candidate: Candidate): string {
  const { work } = candidate;
  const ids = work.rereview_comment_ids;
  const parts = [
    work.repo,
    work.number,
    work.head_sha,
    work.base_sha,
    ids?.length ? `rereview:${[...ids].sort((a, b) => a - b).join(",")}` : "revision",
  ];
  return `RA-${createHash("sha256")
    .update(parts.map((part) => part || "").join("|"))
    .digest("hex")
    .slice(0, 12)}`;
}

/** A runner-recorded validation failure parks the current revision before dispatch. */
function publicationBlockedAt({ work, meta }: Candidate): number | undefined {
  const blocker = meta.publication_blocker;
  if (
    !object(blocker) ||
    blocker.reason !== "validation" ||
    (blocker.operation !== "review" && blocker.operation !== "verify") ||
    blocker.head_sha !== work.head_sha ||
    blocker.base_sha !== work.base_sha
  )
    return undefined;

  const pending = meta.pending_publication;
  if (object(pending) && pending.head_sha === work.head_sha && pending.base_sha === work.base_sha)
    return undefined;

  const failedAt = timestamp(blocker.failed_at);
  return Number.isFinite(failedAt) ? failedAt : undefined;
}

/** Python `_status_review_url`: the footer link only when metadata confirms it. */
function statusReviewUrl(meta: RecordData, repo: string, number: number): string | null {
  const ident = meta.review_id;
  const url = meta.review_url;
  const expected = id(ident)
    ? `https://github.com/${repo}/pull/${number}#pullrequestreview-${ident}`
    : null;
  return typeof url === "string" && url === expected ? url : null;
}

/** Python `with_footer` for freshly built bot request comments. */
function withFooter(body: string, reviewUrl: string | null): string {
  const steps: string[] = [];
  const question = /<!-- dev-review-bot:missing-context:(Q-[0-9a-f]{12}) -->/.exec(body);
  const approval = /<!-- dev-review-bot:review-approval:(RA-[0-9a-f]{12}) -->/.exec(body);
  if (question) steps.push(`- Answer this question with \`Answer ${question[1]}: ...\`.`);
  if (approval)
    steps.push(
      `- Approve with \`Review bot: yes ${approval[1]}\` or decline with \`Review bot: no ${approval[1]}\`.`,
    );
  steps.push(
    "- Comment `/review-bot <question or request>` for an answer based on the pinned PR and review context.",
  );
  steps.push(
    "- Comment `/review-bot learning-extraction` to ask for reusable lessons from this PR.",
  );
  if (reviewUrl) {
    steps.push("- After changes, comment `/review-bot verify` to recheck existing findings.");
    steps.push("- Comment `/review-bot re-review` to request a full review (approval required).");
  }
  const status = reviewUrl
    ? `**Status Comment:** [View review status](${reviewUrl})`
    : "**Status Comment:** Pending the first review.";
  const footer = [
    FOOTER_START,
    "---",
    "",
    status,
    "",
    "**Next steps:**",
    ...steps,
    FOOTER_END,
  ].join("\n");
  return `${body}\n\n${footer}`;
}

/** Python `_approval_request_body` for a revision-bound review approval. */
function botRequest(candidate: Candidate, key: string): string {
  const { work, meta } = candidate;
  const marker = `<!-- dev-review-bot:review-approval:${key} -->`;
  const body = `### Review approval required\n\n**Request:** \`${key}\`\n\n**Reason:** ${
    work.rereview_comment_ids?.length
      ? "A re-review was requested without a new review-label event."
      : meta.last_reviewed_sha
        ? "The PR head or base changed since the last review."
        : "The configured review label has no new label-add event."
  }\n\n**Target revision**\n- **Head:** \`${work.head_sha.slice(0, 12)}\`\n- **Base:** \`${work.base_sha.slice(0, 12)}\`\n\nNo review will run until an organization member approves this exact revision.\n\n**Reply with one option:**\n- \`Review bot: yes ${key}\` — approve and start the review.\n- \`Review bot: no ${key}\` — decline the review.\n\n${marker}`;
  return withFooter(body, statusReviewUrl(meta, work.repo, work.number));
}

/**
 * Request and evaluate one organization-member review approval. The request
 * comment is rebound in place with PATCH only when no existing request
 * carries the current decision id; a reply counts when it is strictly later
 * than the request's creation, carries exactly one decision, and comes from
 * a verified organization member; the latest reply by (created, id) wins;
 * and a membership-verification failure is a per-PR
 * `verification_unavailable` wait, never a run-wide error. Comment edits are
 * invisible to Python and to this port (see the README's reused-approval
 * note).
 */
async function decision(
  candidate: Candidate,
  github: ReviewGitHub,
  issue: Comment[],
  bot: string,
  member: Member,
  onVerificationError: (error: unknown) => void,
): Promise<ApprovalState> {
  const { work } = candidate;
  const key = decisionId(candidate);
  const marker = `<!-- dev-review-bot:review-approval:${key} -->`;
  const marked = issue
    .filter(
      (c) =>
        c.login === bot && /<!-- dev-review-bot:review-approval:RA-[0-9a-f]{12} -->/.test(c.body),
    )
    .sort(chronological);
  const matching = marked.filter((c) => c.body.includes(marker));
  const request = matching[0] ?? marked[0];
  const rebind = matching.length === 0 && marked.length > 0;
  if (!request || rebind) {
    await github.waitingLabel(work.repo, work.number, true);
    const body = botRequest(candidate, key);
    if (rebind) await github.updateRequest(work.repo, request.id, body);
    else await github.postRequest(work.repo, work.number, body);
    return "waiting";
  }
  const pattern = new RegExp(`Review bot:\\s*(yes|no)\\s+${key}(?![A-Za-z0-9_-])`, "gi");
  let reply: Comment | undefined;
  let yes = false;
  for (const c of issue.filter((c) => c.user && c.login !== bot).sort(chronological)) {
    if (c.created < request.created || (c.created === request.created && c.id <= request.id))
      continue;
    const decisions = new Set([...c.body.matchAll(pattern)].map((match) => match[1].toLowerCase()));
    if (decisions.size !== 1) continue;
    let isMember: boolean;
    try {
      isMember = await member(work.repo, c.login);
    } catch (error) {
      onVerificationError(error);
      return "verification_unavailable";
    }
    if (!isMember) continue;
    if (!reply || c.created > reply.created || (c.created === reply.created && c.id > reply.id)) {
      reply = c;
      yes = decisions.has("yes");
    }
  }
  if (!reply) {
    await github.waitingLabel(work.repo, work.number, true);
    return "waiting";
  }
  await github.waitingLabel(work.repo, work.number, false);
  if (!yes) return "declined";
  work.review_authorization = "organization_member_approved";
  work.review_approval_id = key;
  work.review_approval_response_comment_id = reply.id;
  work.review_approval_responder = reply.login;
  return "approved";
}

/** Read task-document availability and hand restoration to the runner. */
async function restoration(
  candidate: Candidate,
  github: ReviewGitHub,
  bot: string,
  memory: PreflightRunContext["memory"],
  issueComments: Comment[],
): Promise<boolean> {
  const { work, meta, status } = candidate;
  if (!["review", "resume", "feedback_check", "verify"].includes(work.kind)) return true;
  const document = work.task_exists
    ? await memory.getTaskDocument(work.task_key, "review-ledger-v1", {
        scopeByInstance: true,
        sourceType: "github",
      })
    : undefined;
  // The runner claims an in-progress task before the first publication
  // creates its ledger. The claim itself does not establish review history.
  const historical = Boolean(
    candidate.prior_bot_review_activity ||
      (meta.review_id !== undefined && meta.review_id !== null) ||
      meta.last_reviewed_sha ||
      meta.last_reviewed_base_sha ||
      meta.last_reviewed_at ||
      meta.last_verified_sha ||
      meta.last_verified_base_sha ||
      meta.update_count ||
      meta.pending_publication ||
      meta.pending_verification ||
      status === "pr_open" ||
      status === "pr_changes" ||
      status === "done",
  );
  if ((work.kind === "review" || work.kind === "resume") && !historical && !document) {
    work.update_count = 0;
    return true;
  }
  if (!document) {
    const approvedRereview =
      work.kind === "review" &&
      work.review_authorization === "organization_member_approved" &&
      (work.rereview_comment_ids?.length ?? 0) > 0;
    if (approvedRereview) {
      work.ledger_restore = "runner";
      work.ledger_reinitialize = true;
      work.ignore_review_id = true;
      return true;
    }

    const marker = "<!-- dev-review-bot:task-state-reinit:v1 -->";
    const alreadyAsked = issueComments.some(
      (comment) =>
        comment.source === "issue" && comment.login === bot && comment.body.includes(marker),
    );
    if (!alreadyAsked) {
      await github.postRequest(
        work.repo,
        work.number,
        [
          "The saved review task document is missing, so I cannot safely restore prior finding IDs, decisions, or verification state. I will not import review data from comments.",
          "",
          "To initialize a fresh review record, comment `/review-bot re-review`. The usual organization-member approval is still required.",
          "",
          marker,
        ].join("\n"),
      );
    }
    return false;
  }

  // The runner validates the document schema and semantic invariants before
  // using it. No ledger is decoded from the status-review comment here.
  work.ledger_restore = "runner";
  if (meta.review_id !== undefined && meta.review_id !== null && !id(meta.review_id))
    throw new Error("Tracked review ID is invalid");
  const trackedReviewId = id(meta.review_id) ? meta.review_id : undefined;
  if (trackedReviewId !== undefined) {
    const review = await github.review(work.repo, work.number, trackedReviewId);
    if (
      !object(review.user) ||
      !login(review.user.login) ||
      review.user.login.toLowerCase() !== bot
    ) {
      throw new Error("Tracked review was not authored by this bot account");
    }
    if (review.state === "PENDING") {
      if (typeof review.body !== "string" || review.body.trim() !== "") {
        throw new Error("Tracked pending review has content and cannot safely restore the ledger");
      }
      if ((await github.draftComments(work.repo, work.number, trackedReviewId)).length) {
        throw new Error("Tracked pending review has comments and cannot safely be reused");
      }
      if (review.commit_id !== work.head_sha) work.ignore_review_id = true;
    }
  }
  if (trackedReviewId !== undefined && !work.ignore_review_id)
    work.status_review_id = trackedReviewId;
  const pending = object(meta.pending_publication) ? meta.pending_publication : undefined;
  if (pending && pending.head_sha === work.head_sha && pending.base_sha === work.base_sha) {
    // The runner needs the pinned GitHub review to resume an interrupted
    // publication. Never emit a retry reference that cannot identify it.
    if (trackedReviewId === undefined || work.ignore_review_id) return false;
    work.ledger_restore_pending = true;
  }
  return true;
}

/**
 * Classify one PR — the Python `candidate()` ladder. `inListing` mirrors the
 * data boundary Python had: the labeled listing carried author/draft fields,
 * while the unlabeled task scan (`gh pr view` state fields) did not, so the
 * author and draft gates apply only to listed PRs. `pendingRereview` is
 * Python's `pending_rereview` probe flag.
 */
function classify(
  repo: string,
  repoKey: string,
  pr: Pull,
  task: MemoryTask | undefined,
  options: { inListing: boolean; pendingRereview: boolean; bot: string },
): Candidate | undefined {
  const meta = metadata(task);
  const status = task?.status;
  if (task && (!status || !COMMANDABLE.has(status))) {
    if (status === "paused" || status === "archived") return undefined;
    throw new Error("Unknown review task status");
  }
  const author = pr.author.toLowerCase();
  if (
    options.inListing &&
    author !== "" &&
    author === options.bot &&
    author !== ALLOWED_SELF_AUTHOR
  )
    return undefined;
  if (options.inListing && pr.draft) {
    if (!(status === "done" && !meta.merged_at)) return undefined;
    return withWork("reconcile_open", 3);
  }
  if (RESUMABLE.has(status ?? "")) {
    if (meta.active_head_sha === pr.head && meta.active_base_sha === pr.base) {
      return withWork("resume", 0);
    }
    return withWork("review", 1);
  }
  if (meta.last_reviewed_sha !== pr.head || meta.last_reviewed_base_sha !== pr.base) {
    if (meta.last_verified_sha === pr.head && meta.last_verified_base_sha === pr.base) {
      return withWork("feedback_check", 2);
    }
    return withWork("review", 1);
  }
  if (
    timestamp(pr.updated) > timestamp(meta.last_seen_updated_at ?? EPOCH) ||
    options.pendingRereview
  ) {
    return withWork("feedback_check", 2);
  }
  if (status === "done" && !meta.merged_at) return withWork("reconcile_open", 3);
  return undefined;

  function withWork(kind: Kind, priority: number): Candidate {
    return {
      priority,
      status,
      listed: options.inListing,
      meta,
      pull: pr,
      work: {
        kind,
        task_key: `${PREFIX}${repo}#${pr.number}`,
        task_exists: task !== undefined,
        task_active: ACTIVE.has(status ?? ""),
        repo_key: repoKey,
        repo,
        number: pr.number,
        title: pr.title,
        url: pr.url,
        head_sha: pr.head,
        base_sha: pr.base,
        head_branch: pr.headBranch,
        pr_author: pr.author,
        updated_at: pr.updated,
      },
    };
  }
}

/** Lifecycle-only work for tasks whose PR left the labeled listing (Python `lifecycle_work`). */
function lifecycleWork(
  repo: string,
  repoKey: string,
  pr: Pull,
  task: MemoryTask | undefined,
): Candidate | undefined {
  const meta = metadata(task);
  const status = task?.status;
  if (status === "paused") return undefined;
  let kind: Kind;
  let priority = 0;
  let mergedAt: string | undefined;
  if (pr.merged) {
    kind = "merge_complete";
    mergedAt = pr.merged;
  } else if (pr.state === "closed") {
    kind = "closed_unmerged";
  } else if (pr.state === "open" && status === "done" && !meta.merged_at) {
    kind = "reconcile_open";
    priority = 3;
  } else {
    return undefined;
  }
  return {
    priority,
    status,
    listed: false,
    meta,
    pull: pr,
    work: {
      kind,
      task_key: `${PREFIX}${repo}#${pr.number}`,
      task_exists: task !== undefined,
      task_active: ACTIVE.has(status ?? ""),
      repo_key: repoKey,
      repo,
      number: pr.number,
      title: pr.title || task?.title || "",
      url: pr.url || `https://github.com/${repo}/pull/${pr.number}`,
      head_sha: pr.head,
      base_sha: pr.base,
      updated_at: pr.updated,
      ...(mergedAt !== undefined ? { merged_at: mergedAt } : {}),
    },
  };
}

export const fabricReviewQueue = definePreflight({
  id: ID,
  input,
  async run(
    ctx: PreflightRunContext,
    params: z.infer<typeof input>,
  ): Promise<PreflightExecutionResult> {
    try {
      if (!ctx.proxy) throw new PreflightExecutionError({ code: "queue-proxy-unwired" });
      if (Object.keys(ctx.repos).length === 0) {
        throw new PreflightExecutionError({ code: "queue-no-repositories" });
      }
      const github = reviewGitHub(
        typeof ctx.proxy === "string" ? { baseUrl: ctx.proxy } : ctx.proxy,
      );
      const repos = new Map<string, string>();
      const identities = new Set<string>();
      for (const [key, entry] of Object.entries(ctx.repos)) {
        const match = /^https:\/\/github\.com\/([a-z\d-]+)\/([a-z\d_.-]+)\/*$/i.exec(
          entry.upstream ?? "",
        );
        if (!match) continue;
        const name = match[2].replace(/\.git$/i, "");
        if (!name || name === "." || name === "..") continue;
        const repo = `${match[1]}/${name}`;
        if (identities.has(repo.toLowerCase()))
          throw new PreflightExecutionError({ code: "queue-duplicate-repositories" });
        identities.add(repo.toLowerCase());
        repos.set(repo, key);
      }
      return await select(ctx, params, github, repos);
    } catch (error) {
      return {
        status: "error",
        content: errorMessage(error),
        logDiagnostic: executionDiagnostic(error, "queue-failed"),
      };
    }
  },
});

async function select(
  ctx: PreflightRunContext,
  params: z.infer<typeof input>,
  github: ReviewGitHub,
  repos: Map<string, string>,
): Promise<PreflightExecutionResult> {
  const memory = ctx.memory;
  const [bot, tasks] = await Promise.all([github.whoami(), memory.getAllTasks()]);
  if (bot !== params.bot_login.toLowerCase())
    throw new PreflightExecutionError({ code: "queue-identity" });
  const label = params.review_label.toLowerCase();
  const member = memberCheck(github);
  const owned = new Map<string, MemoryTask>();
  for (const task of tasks) {
    if (
      task.source_type === "github" &&
      task.instance_id === ctx.instanceId &&
      task.external_key?.startsWith(PREFIX)
    ) {
      owned.set(task.external_key, task);
    }
  }
  let activeCount = [...owned.values()].filter((task) => ACTIVE.has(task.status ?? "")).length;
  const errors: string[] = [];
  const pendingErrors: string[] = [];
  let logDiagnostic: PreflightExecutionDiagnostic | undefined;
  const recordDiagnostic = (
    error: unknown,
    fallback: PreflightExecutionDiagnostic["code"],
    repo?: string,
    number?: number,
  ) => {
    logDiagnostic ??= executionDiagnostic(
      error,
      fallback,
      repo !== undefined && number !== undefined ? { repository: repo, number } : undefined,
    );
  };
  const attachDiagnostics = (result: PreflightExecutionResult): PreflightExecutionResult => ({
    ...result,
    ...(logDiagnostic ? { logDiagnostic } : {}),
    ...(errors.length || pendingErrors.length
      ? { errorDetails: [...errors, ...pendingErrors] }
      : {}),
  });
  const candidates: Candidate[] = [];
  const boundary: Candidate[] = [];
  const approvalWaits: string[] = [];
  const reinitializationWaits: string[] = [];
  const publicationWaits: string[] = [];
  const issueCache = new Map<string, Promise<Comment[]>>();
  const issue = (work: Work) => {
    const pending =
      issueCache.get(work.task_key) ??
      github.issueComments(work.repo, work.number).then((rows) => comments(rows, "issue"));
    issueCache.set(work.task_key, pending);
    return pending;
  };

  /** Python `_inspect_labeled_pr` plus the unlabeled second-loop probe semantics. */
  async function inspect(candidate: Candidate): Promise<boolean> {
    const { work, meta, status } = candidate;
    let added = false;
    if (candidate.listed && work.kind !== "resume") {
      try {
        added = newerLabel(await github.events(work.repo, work.number), label, candidate);
      } catch (error) {
        // Lack of event proof cannot authorize a review. Existing SHA-change
        // work can still seek explicit approval.
        errors.push(
          `${work.repo}#${work.number}: cannot verify review-label event: ${errorMessage(error)}`,
        );
        recordDiagnostic(error, "queue-label-event", work.repo, work.number);
      }
      if (added) {
        work.kind = "review";
        candidate.priority = 1;
        work.review_authorization = "label_added";
      }
    }
    if (!status || !COMMANDABLE.has(status)) {
      // Python: no task (or nothing commandable) means no comment scan; the
      // item is still found, with empty feedback ids, unless it is a
      // feedback_check with nothing to check.
      if (work.kind !== "feedback_check") work.feedback_comment_ids = [];
      if (work.kind === "review")
        candidate.prior_bot_review_activity = hasBotStatusReview(
          await github.reviews(work.repo, work.number),
          bot,
        );
      return work.kind !== "feedback_check";
    }
    try {
      seen(meta.seen_feedback_comment_ids, string);
    } catch (error) {
      pendingErrors.push(`${work.repo}#${work.number}: ${errorMessage(error)}`);
      throw new Error("Invalid seen_feedback_comment_ids");
    }
    const [top, inline, reviews] = await Promise.all([
      issue(work),
      github.inlineComments(work.repo, work.number),
      github.reviews(work.repo, work.number),
    ]);
    const inlineComments = comments(inline, "review-comment");
    candidate.prior_bot_review_activity =
      hasBotStatusReview(reviews, bot) ||
      inlineComments.some(
        (comment) =>
          comment.login === bot &&
          /<!-- (?:dev-review-bot:)?fabric-access-finding:F[1-9][0-9]* -->/.test(comment.body),
      );
    return await scanFeedback(
      candidate,
      [...top, ...inlineComments, ...comments(reviews, "review")],
      bot,
      member,
      !candidate.listed,
      added,
    );
  }

  for (const [repo, repoKey] of repos) {
    let numbers: number[];
    try {
      numbers = await github.labeled(repo, params.review_label);
    } catch (error) {
      errors.push(`${repo}: ${errorMessage(error)}`);
      recordDiagnostic(error, "queue-listing");
      continue;
    }
    const listed = new Set(numbers);
    for (const key of owned.keys()) {
      if (!key.startsWith(`${PREFIX}${repo}#`)) continue;
      const number = Number(key.slice(`${PREFIX}${repo}#`.length));
      const task = owned.get(key);
      if (!listed.has(number) && id(number) && task?.status && COMMANDABLE.has(task.status))
        numbers.push(number);
    }
    for (const number of numbers) {
      const key = `${PREFIX}${repo}#${number}`;
      try {
        const cached = owned.get(key);
        // A key this instance owns is already in `owned`. Any other known task
        // for the key belongs to another instance (or an unattributed legacy
        // row) — never re-review work that is already tracked. The listing is
        // global, so this is the only cross-instance guard.
        if (!cached && (await memory.getTaskByKey(key, { sourceType: "github" }))) continue;
        const task = cached;
        if (task && (task.status === "paused" || task.status === "archived")) continue;
        const pr = await github.pr(repo, number);
        const meta = metadata(task);
        if (!listed.has(number)) {
          // Python's second loop: command probe first, then lifecycle work.
          if (pr.state === "closed") {
            const item = lifecycleWork(repo, repoKey, pr, task);
            if (item) candidates.push(item);
            continue;
          }
          const probe = classify(repo, repoKey, pr, task, {
            inListing: false,
            pendingRereview: true,
            bot,
          });
          if (!probe) continue;
          if (await inspect(probe)) {
            candidates.push(probe);
            continue;
          }
          const item = lifecycleWork(repo, repoKey, pr, task);
          if (item) candidates.push(item);
          continue;
        }
        const item = classify(repo, repoKey, pr, task, {
          inListing: true,
          pendingRereview: false,
          bot,
        });
        if (!item) {
          // Python's timestamp-boundary probe: a same-second command can share
          // the last-seen updatedAt and otherwise never enter feedback_check.
          if (
            task &&
            (task.status === "done" || task.status === "pr_open") &&
            meta.last_seen_updated_at
          ) {
            const probe = classify(repo, repoKey, pr, task, {
              inListing: true,
              pendingRereview: true,
              bot,
            });
            if (probe?.work.kind === "feedback_check") boundary.push(probe);
          }
          continue;
        }
        if (await inspect(item)) candidates.push(item);
      } catch (error) {
        errors.push(`${repo}#${number}: ${errorMessage(error)}`);
        recordDiagnostic(error, "queue-eligibility", repo, number);
      }
    }
  }

  const order = (a: Candidate, b: Candidate) =>
    a.priority - b.priority ||
    timestamp(a.pull.updated) - timestamp(b.pull.updated) ||
    (a.work.repo < b.work.repo ? -1 : a.work.repo > b.work.repo ? 1 : 0) ||
    a.work.number - b.work.number;

  /**
   * Process candidates in Python's `found.sort` order. Python re-picked one
   * candidate per pass and excluded consent waits; iterating the sorted list
   * with the same exclusion bookkeeping is equivalent. Hard failures of the
   * current candidate error the whole run, exactly like Python's
   * `output_result("error", …); return` paths. Consent waits and blocked
   * pending publications only exclude that PR and keep scanning.
   */
  async function choose(items: Candidate[]): Promise<PreflightExecutionResult | undefined> {
    for (const candidate of items.sort(order)) {
      const { work } = candidate;
      if (
        (work.kind === "review" || work.kind === "resume" || work.kind === "verify") &&
        publicationBlockedAt(candidate) !== undefined &&
        !work.rereview_comment_ids?.length
      ) {
        publicationWaits.push(`${work.repo}#${work.number}`);
        continue;
      }
      if (work.kind === "review" && !work.task_active && activeCount >= CAPACITY_MAX) {
        return {
          status: "skip",
          content: `Review instance at task capacity (${activeCount}/${CAPACITY_MAX})`,
        };
      }
      try {
        const onVerificationError = (error: unknown) => {
          pendingErrors.push(`${work.repo}#${work.number}: ${errorMessage(error)}`);
          recordDiagnostic(error, "queue-eligibility", work.repo, work.number);
        };
        if (work.kind === "review" && work.review_authorization !== "label_added") {
          const state = await decision(
            candidate,
            github,
            await issue(work),
            bot,
            member,
            onVerificationError,
          );
          if (state !== "approved") {
            if (work.task_active) activeCount -= 1;
            approvalWaits.push(`${work.repo}#${work.number} (${state})`);
            continue;
          }
        }
        const ready = await restoration(candidate, github, bot, ctx.memory, await issue(work));
        if (!ready) {
          reinitializationWaits.push(`${work.repo}#${work.number}`);
          continue;
        }
        return { status: "start", content: JSON.stringify({ work, discovery_errors: errors }) };
      } catch (error) {
        // The hard failure determines this result and outranks earlier partial errors.
        logDiagnostic = executionDiagnostic(error, "queue-restore", {
          repository: work.repo,
          number: work.number,
        });
        return {
          status: "error",
          content: `${work.task_key} (${work.repo}#${work.number}): ${errorMessage(error)}`,
        };
      }
    }
    return undefined;
  }

  const primary = await choose(candidates);
  if (primary) return attachDiagnostics(primary);
  // Only probe timestamp-boundary comments when no higher-priority work is
  // ready. These requests are independently authorized by the runner.
  for (const candidate of boundary.sort(order)) {
    try {
      if (await inspect(candidate)) {
        const result = await choose([candidate]);
        if (result) return attachDiagnostics(result);
      }
    } catch (error) {
      errors.push(`${candidate.work.repo}#${candidate.work.number}: ${errorMessage(error)}`);
      recordDiagnostic(error, "queue-boundary", candidate.work.repo, candidate.work.number);
    }
  }
  let detail = errors.length
    ? errors.join("; ")
    : "No labeled PR needs review or feedback handling";
  if (approvalWaits.length) {
    detail = `Waiting for organization-member review approvals on ${approvalWaits.join(", ")}; ${detail}`;
  }
  if (reinitializationWaits.length) {
    detail = `Asked for a fresh /review-bot re-review before restoring missing task state on ${reinitializationWaits.join(", ")}; ${detail}`;
  }
  if (publicationWaits.length) {
    detail = `Review publication blocked on ${publicationWaits.join(", ")}. Request a fresh /review-bot re-review; ${detail}`;
  }
  return attachDiagnostics({ status: errors.length ? "error" : "skip", content: detail });
}
