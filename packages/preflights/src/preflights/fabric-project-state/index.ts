import { createHash } from "node:crypto";
import { z } from "zod";
import { definePreflight } from "../../core/registry.js";
import { thrownMessage } from "../../core/results.js";
import { createBlockedRetry } from "../../shared/blocked-retry.js";
import { isPausedTask } from "../../shared/memory-server.js";
import type { ProjectReposMap } from "../../shared/repos.js";
import type { PreflightRunContext } from "../../shared/run-context.js";
import { pyTruthy } from "../jira-common/shapes.js";
import { catalogLocation, readCatalogRepositories } from "./catalog.js";
import {
  type IssueDelegations,
  implementationReleased,
  issueDelegation,
} from "./delegated-implementation.js";
import { mcpDescription, mcpSummaryText } from "./mcp.js";
import { descriptionText, linkedIssues, planChanges, planDigest, planSnapshot } from "./plan.js";
import {
  currentPlannerPlan,
  type PlannerPlan,
  type PlannerRequest,
  pendingPlannerRequest,
} from "./planner.js";
import { createProjectReads, issueKey, readError } from "./reads.js";
import {
  assertSnapshotField,
  COMPLETE,
  COORD_STATES,
  type CommentRecord,
  field,
  fingerprint,
  HUMAN_ONLY,
  isAssigned,
  isCoordinationFeedback,
  isPlacementCommand,
  isPlanningTicket,
  isPlanRepoLabel,
  issueComments,
  keyOf,
  labels,
  parentKey,
  placementMarker,
  plannerReceipt,
  REVIEW,
  type RecordData,
  record,
  requiresPlacement,
  resetControlComments,
  sorted,
  statusName,
  teamId,
  text,
} from "./snapshot.js";

const id = "fabric-project-state";
const jqlValue = z.string().regex(/^[A-Za-z0-9:_-]+$/);
const input = z.strictObject({
  project: jqlValue.default("RHCLOUD"),
  controlLabel: jqlValue,
  implementationLabel: jqlValue,
  teamFieldId: z.string().regex(/^customfield_\d+$/),
  // Retained for existing profiles; coordinator handoff no longer requires a sprint.
  includeBacklog: z.boolean().default(false),
  /** Reoffer an unanswered planner request with recorded blockers after this interval. */
  blocked_retry_minutes: z.number().int().positive().optional(),
  placement_required: z.boolean().default(false),
  repository_catalog: z
    .string()
    .refine((url) => catalogLocation(url) !== null, {
      message: "Expected a GitLab shared agent catalog file URL",
    })
    .optional(),
  triageCompletionLabel: jqlValue.default("triaged"),
  triageLabels: z.array(jqlValue).default(["triaged"]),
  triageTimeoutHours: z.number().int().min(1).max(168).default(24),
  triageAuthorHints: z.array(z.string().min(1)).default(["fullsend"]),
});

const PHASE = /^phase:\d{2}$/;
const CONTROL_TICKET_LABELS = new Set([
  "dev-bot-coordinator",
  "dev-bot-coordinator-test",
  ...COORD_STATES,
]);
const CLOSED_CONTROL_STATUSES = new Set(["done", "closed", "resolved"]);
const UNCLARIFIED_LABEL = "dev-bot-unclarified";
const NOT_STARTED = new Set(["new", "backlog", "refinement", "to do"]);
const repoLabels = (items: string[]) => items.filter(isPlanRepoLabel);
const repoNames = (items: string[]) => new Set(repoLabels(items).map((label) => label.slice(5)));
const baseFields = ["summary", "description", "status"];

function newCoordinationComments(
  controlKey: string,
  comments: readonly CommentRecord[],
  processed: unknown,
) {
  if (
    processed != null &&
    (!Array.isArray(processed) || processed.some((value) => typeof value !== "string"))
  ) {
    throw new Error(`Invalid processed comment IDs on task for ${controlKey}`);
  }
  const processedIds = new Set(Array.isArray(processed) ? processed : []);
  for (const comment of comments) {
    if (comment.botAuthor !== true) continue;
    const lastLine = comment.body.trim().split(/\r?\n/).at(-1)?.trim() ?? "";
    const receipt =
      /^Coordinator action: (?:reply|triage|list-(?:agents|tickets))-([1-9][0-9]*)$/.exec(lastLine);
    if (receipt) processedIds.add(receipt[1]);
  }
  return comments
    .filter(isCoordinationFeedback)
    .filter(({ id }) => !processedIds.has(id))
    .map(({ id, body, created }) => ({ id, body, created }));
}

const RESOLVER_JIRA_KEY = /\b[A-Z][A-Z0-9_]*-[1-9][0-9]*\b/g;
const RESOLVE_COMMAND = /^\/coord[ \t]+resolve(?:[ \t]+([A-Z][A-Z0-9_]*-[1-9][0-9]*)[ \t]+all)?$/i;
const ACCEPT_COMMAND =
  /^\/coord[ \t]+accept[ \t]+(all|R-[1-9][0-9]*(?:[ \t]*,[ \t]*R-[1-9][0-9]*)*)$/i;
const REJECT_COMMAND = /^\/coord[ \t]+reject[ \t]+(R-[1-9][0-9]*)[ \t]+(.{1,500})$/i;

function coordinatorCommandLine(body: string): string {
  const [first = ""] = body.trim().split(/\r\n|[\n\r]/);
  return first.replace(/^coordinator:[ \t]*/i, "").trim();
}

function resolverTicketSnapshot(issue: RecordData, teamFieldId: string): RecordData {
  return {
    key: issueKey(issue),
    summary: text(mcpSummaryText(field(issue, "summary"))).trim(),
    description: descriptionText(mcpDescription(field(issue, "description"))),
    status: statusName(issue),
    updated: field(issue, "updated") ?? null,
    labels: labels(issue),
    team_id: teamId(issue, teamFieldId),
    parent_key: parentKey(issue),
    issuelinks: field(issue, "issuelinks") ?? [],
    assignee: field(issue, "assignee") ?? null,
  };
}

async function buildResolverContext(
  reads: ReturnType<typeof createProjectReads>,
  control: RecordData,
  parentIssue: RecordData,
  directChildren: readonly RecordData[],
  rawControlComments: readonly RecordData[],
  plannerDocument: unknown,
  teamFieldId: string,
  repos: PreflightRunContext["repos"],
  botId: string,
  requestComment: CommentRecord | undefined,
  targetTicket?: string,
  startedAt = new Date().toISOString(),
): Promise<RecordData> {
  const controlKey = issueKey(control);
  const epicKey = issueKey(parentIssue);
  const state = record(plannerDocument);
  const data = record(state?.data) ?? state;
  const rawPlan = record(data?.plan);
  const plan = rawPlan ?? {};
  const planTickets = Array.isArray(plan.tickets)
    ? plan.tickets.map(record).filter((item): item is RecordData => item !== undefined)
    : [];
  const questions = Array.isArray(plan.questions)
    ? plan.questions.map(record).filter((item): item is RecordData => item !== undefined)
    : [];
  const resolutions = Array.isArray(plan.question_resolutions)
    ? plan.question_resolutions.map(record).filter((item): item is RecordData => item !== undefined)
    : [];
  const resolvedQuestionIds = new Set(resolutions.map((item) => String(item.question_id ?? "")));
  const openQuestions = questions.filter((item) => !resolvedQuestionIds.has(String(item.id ?? "")));
  const parked = Array.isArray(plan.parking)
    ? plan.parking.map(record).filter((item): item is RecordData => item !== undefined)
    : [];
  const parkedKeys = new Set(parked.map((item) => String(item.ticket_id ?? "")));
  const questionKeys = new Set<string>();
  const questionCriteria = new Set<string>();
  for (const question of openQuestions) {
    for (const value of Array.isArray(question.ticket_ids) ? question.ticket_ids : []) {
      if (typeof value === "string" && /^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/.test(value))
        questionKeys.add(value);
    }
    if (typeof question.criterion_id === "string") questionCriteria.add(question.criterion_id);
    // Scan only the question prose for Jira keys. Serializing the whole
    // question also swept structured ids (criterion_id "AC-4" matches the
    // Jira-key shape) and turned an unreadable criterion reference into a
    // failing Jira read for the whole scan.
    const prose = typeof question.question === "string" ? question.question : "";
    for (const match of prose.matchAll(RESOLVER_JIRA_KEY)) questionKeys.add(match[0]);
  }
  for (const ticket of planTickets) {
    if (!questionCriteria.size || !Array.isArray(ticket.criterion_ids)) continue;
    if (
      ticket.criterion_ids.some((id) => questionCriteria.has(String(id))) &&
      typeof ticket.id === "string"
    )
      questionKeys.add(ticket.id);
  }

  const issueByKey = new Map<string, RecordData>([
    [controlKey, control],
    [epicKey, parentIssue],
    ...directChildren.map((issue) => [issueKey(issue), issue] as const),
  ]);
  const plannedKeys = new Set(
    planTickets
      .map((item) => String(item.id ?? ""))
      .filter((key) => /^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/.test(key)),
  );
  const externalKeys = new Set<string>();
  for (const key of [...plannedKeys]) {
    let issue = issueByKey.get(key);
    if (!issue) {
      issue = await reads.issue(key, [
        ...baseFields,
        "updated",
        "parent",
        "labels",
        "issuelinks",
        "assignee",
        teamFieldId,
      ]);
      issueByKey.set(key, issue);
      if (parentKey(issue) !== epicKey) externalKeys.add(key);
    }
    for (const blocker of linkedIssues(issue).blockers) externalKeys.add(blocker);
  }
  // Direct children outside the plan still contribute their linked blockers,
  // so a resolve before the first plan or of an unplanned child sees the same
  // external blockers as a planned one (R-F3).
  for (const child of directChildren)
    for (const blocker of linkedIssues(child).blockers) externalKeys.add(blocker);
  for (const key of questionKeys) if (!issueByKey.has(key)) externalKeys.add(key);

  const sources: RecordData[] = [];
  const snapshots = new Map<string, RecordData>();
  const priorityFor = (key: string, role: string): number => {
    if (role === "epic") return 1;
    if (questionKeys.has(key)) return 2;
    if (parkedKeys.has(key)) return 3;
    if (role === "external") return 4;
    return 5;
  };
  const addSource = async (
    issue: RecordData,
    role: "epic" | "child" | "external",
  ) => {
    const key = issueKey(issue);
    if (sources.some((item) => item.ticket === key)) return;
    const fetched = await reads.comments(key);
    // R-F6 bounds each intake source to the latest 50 comments.
    const issueComments = fetched.slice(Math.max(0, fetched.length - 50));
    sources.push({
      key,
      ticket: key,
      role,
      priority: priorityFor(key, role),
      comments: issueComments,
    });
    snapshots.set(key, resolverTicketSnapshot(issue, teamFieldId));
  };

  // The control ticket is not a comment source: its comments are command
  // and receipt traffic, not work feedback, so the resolver never
  // classifies them and the manifest lists no control line. The newest 50
  // (R-F6 bound) still travel with the context for command, reset, and
  // watermark verification.
  const controlComments = [...rawControlComments].slice(Math.max(0, rawControlComments.length - 50));
  await addSource(parentIssue, "epic");
  for (const child of directChildren) await addSource(child, "child");
  for (const key of sorted(externalKeys)) {
    if (issueByKey.has(key) && parentKey(issueByKey.get(key)!) === epicKey) continue;
    let issue = issueByKey.get(key);
    if (!issue) {
      issue = await reads.issue(key, [
        ...baseFields,
        "updated",
        "parent",
        "labels",
        "issuelinks",
        "assignee",
        teamFieldId,
      ]);
      issueByKey.set(key, issue);
    }
    await addSource(issue, parentKey(issue) === epicKey ? "child" : "external");
  }

  const builtInVerdicts: RecordData[] = [];
  for (const comment of issueComments(rawControlComments, botId)) {
    const author = rawControlComments.find((item) => String(item.id ?? "") === comment.id)?.author;
    if (comment.botAuthor !== true || !author) continue;
    for (const line of comment.body.split(/\r\n|[\n\r]/)) {
      const match =
        /^\[triage-verdict\] ([A-Z][A-Z0-9_]*-[1-9][0-9]*): (ready|clarify|split|close) · ([^·]+) · (.+)$/.exec(
          line.trim(),
        );
      if (!match) continue;
      builtInVerdicts.push({
        key: match[1],
        verdict: match[2],
        reason: match[3].trim(),
        evidence: match[4].trim(),
        source: "builtin",
        extracted: false,
        citation: { ticket: controlKey, comment_id: comment.id, quote: line.trim() },
      });
    }
  }

  const requestLine = requestComment ? coordinatorCommandLine(requestComment.body) : "";
  const requestMatch = requestComment ? RESOLVE_COMMAND.exec(requestLine) : null;
  const publishedCommentId = text(data?.published_comment_id);
  const publishedComment = rawControlComments.find(
    (item) => String(item.id ?? "") === publishedCommentId,
  );
  return {
    control_key: controlKey,
    parent_key: epicKey,
    request_comment_id: requestComment?.id,
    target_ticket: targetTicket ?? requestMatch?.[1]?.toUpperCase() ?? null,
    control_comments: controlComments,
    sources,
    ticket_snapshots: [...snapshots.values()],
    plan,
    open_questions: openQuestions,
    parked_tickets: parked.map((item) => ({ ...item, key: item.ticket_id })),
    repository_catalog: repos,
    triage_verdicts: builtInVerdicts,
    published_comment_id: publishedCommentId || null,
    published_comment_created: publishedComment?.created ?? null,
    plan_application_already_applied: labels(control).includes("dev-bot-coordinator:active"),
    run_started: startedAt,
    read_errors: [],
  };
}

const DEFAULT_RESOLVE_SETTINGS: RecordData = {
  "resolve-answers": "auto-factual",
  "resolve-after-triage": "false",
  "resolve-on-unblock": "true",
  "resolve-on-comments": "false",
  "resolve-comment-limit": "30 20 10 5 100",
};

function resolverSettings(rawComments: readonly RecordData[], botId: string): RecordData {
  const settings = { ...DEFAULT_RESOLVE_SETTINGS };
  const normalized = issueComments(rawComments, botId);
  const receipts = normalized
    .flatMap((comment) => {
      if (comment.botAuthor !== true) return [];
      const lines = comment.body
        .trim()
        .split(/\r\n|[\n\r]/)
        .map((line) => line.trim());
      if (!lines[0]?.startsWith("COORDINATOR: Coordinator update - Step settings #")) return [];
      const action = /^Coordinator action: reply-([1-9][0-9]*)$/.exec(lines.at(-1) ?? "");
      const marker = lines.find((line) => line.startsWith("Coordinator step settings: "));
      if (!action || !marker) return [];
      try {
        const changes: unknown = JSON.parse(marker.slice("Coordinator step settings: ".length));
        const map = record(changes);
        return map ? [{ id: BigInt(action[1]), map }] : [];
      } catch {
        return [];
      }
    })
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  for (const { map } of receipts) {
    for (const key of Object.keys(DEFAULT_RESOLVE_SETTINGS)) {
      const value = map[key];
      if (typeof value === "string") settings[key] = value;
    }
  }
  return settings;
}

function latestResolverWatermark(
  rawControlComments: readonly RecordData[],
  botId: string,
  fallback: unknown,
  startedAt: string,
) {
  const normalized = issueComments(rawControlComments, botId);
  for (const comment of [...normalized].reverse()) {
    if (comment.botAuthor !== true || !comment.body.trim().startsWith("RESOLVER:")) continue;
    const match = /^\[resolve-watermark: (\d{4}-\d\d-\d\dT[^ ]+) · last-ids: ([0-9,]*)\]$/m.exec(
      comment.body,
    );
    if (!match) continue;
    const time = Date.parse(match[1]);
    if (Number.isFinite(time)) return { time, ids: new Set(match[2].split(",").filter(Boolean)) };
  }
  const fallbackTime = typeof fallback === "string" ? Date.parse(fallback) : Number.NaN;
  return {
    time: Number.isFinite(fallbackTime) ? fallbackTime : Date.parse(startedAt),
    ids: new Set<string>(),
  };
}

function resolverInputComment(raw: RecordData, botId: string): boolean {
  const comment = issueComments([raw], botId)[0];
  if (!comment) return false;
  const body = comment.body.trim();
  if (!body || comment.botAuthor === true) return false;
  const author = record(raw.author);
  const accountType = String(author?.accountType ?? author?.account_type ?? "").toLowerCase();
  const identity = [
    author?.accountId,
    author?.account_id,
    author?.name,
    author?.key,
    author?.displayName,
    author?.display_name,
  ]
    .filter((value) => typeof value === "string")
    .join(" ");
  if (
    ["app", "bot", "addon"].includes(accountType) ||
    /\b(?:bot|fullsend|triage|reviewer)\b/i.test(identity)
  )
    return false;
  const first = body
    .split(/\r\n|[\n\r]/, 1)[0]
    .replace(/^coordinator:[ \t]*/i, "")
    .trim();
  return (
    !/^\/coord\b/i.test(first) &&
    !body.startsWith("RESOLVER:") &&
    !body.startsWith("COORDINATOR: Coordinator update -")
  );
}

function publishedResolverRequest(
  rawControlComments: readonly RecordData[],
  botId: string,
  requestId: string,
) {
  return issueComments(rawControlComments, botId).some(
    (comment) =>
      comment.botAuthor === true &&
      comment.body.trim().startsWith("RESOLVER:") &&
      comment.body
        .split(/\r\n|[\n\r]/)
        .some((line) => line.trim().startsWith(`Resolver run: ${requestId} `)),
  );
}

function autoUnblockRequest(
  context: RecordData,
  rawControlComments: readonly RecordData[],
  botId: string,
) {
  const parked = Array.isArray(context.parked_tickets) ? context.parked_tickets : [];
  const blockers = new Set<string>();
  for (const item of parked
    .map(record)
    .filter((value): value is RecordData => value !== undefined)) {
    const reasons = Array.isArray(item.reasons) ? item.reasons : [];
    for (const reason of reasons
      .map(record)
      .filter((value): value is RecordData => value !== undefined)) {
      if (reason.type === "external_dependency" && typeof reason.blocker_key === "string")
        blockers.add(reason.blocker_key);
    }
  }
  const snapshots = Array.isArray(context.ticket_snapshots) ? context.ticket_snapshots : [];
  const completed = snapshots
    .map(record)
    .filter((item): item is RecordData => item !== undefined)
    .filter(
      (item) =>
        blockers.has(String(item.key)) && COMPLETE.has(String(item.status ?? "").toLowerCase()),
    );
  if (!completed.length) return undefined;
  const identity = completed
    .map((item) => `${item.key}:${item.status}:${item.updated ?? ""}`)
    .sort()
    .join("\n");
  const requestId = `auto-unblock-${createHash("sha256").update(identity).digest("hex").slice(0, 20)}`;
  return publishedResolverRequest(rawControlComments, botId, requestId)
    ? undefined
    : { requestId, triggerKind: "on_unblock" as const };
}

function hasCompletedExternalParking(
  parking: readonly RecordData[],
  issues: readonly RecordData[],
) {
  const blockerKeys = new Set<string>();
  for (const item of parking) {
    for (const reasonValue of Array.isArray(item.reasons) ? item.reasons : []) {
      const reason = record(reasonValue);
      if (reason?.type === "external_dependency" && typeof reason.blocker_key === "string")
        blockerKeys.add(reason.blocker_key);
    }
  }
  return issues.some(
    (issue) => blockerKeys.has(issueKey(issue)) && COMPLETE.has(statusName(issue).toLowerCase()),
  );
}

function autoCommentRequest(
  context: RecordData,
  rawControlComments: readonly RecordData[],
  botId: string,
  startedAt: string,
) {
  const state = latestResolverWatermark(
    rawControlComments,
    botId,
    context.published_comment_created,
    startedAt,
  );
  const newComments = (Array.isArray(context.sources) ? context.sources : [])
    .flatMap((sourceValue) => {
      const source = record(sourceValue);
      if (!source || !Array.isArray(source.comments)) return [];
      return source.comments
        .map(record)
        .filter((item): item is RecordData => item !== undefined)
        .filter((raw) => {
          const comment = issueComments([raw], botId)[0];
          if (!comment) return false;
          const created =
            typeof comment.created === "string" ? Date.parse(comment.created) : Number.NaN;
          return (
            comment.id !== "" &&
            !state.ids.has(comment.id) &&
            Number.isFinite(created) &&
            created >= state.time &&
            created < Date.parse(startedAt) &&
            resolverInputComment(raw, botId)
          );
        })
        .map((raw) => {
          const comment = issueComments([raw], botId)[0];
          return {
            ticket: String(source.key),
            id: comment?.id ?? "",
            created: String(comment?.created ?? ""),
          };
        });
    })
    .sort(
      (left, right) => left.created.localeCompare(right.created) || left.id.localeCompare(right.id),
    );
  if (!newComments.length) return undefined;
  const identity = newComments.map((item) => `${item.ticket}#${item.id}`).join("\n");
  const requestId = `auto-comments-${createHash("sha256").update(identity).digest("hex").slice(0, 20)}`;
  return publishedResolverRequest(rawControlComments, botId, requestId)
    ? undefined
    : { requestId, triggerKind: "on_comments" as const };
}

async function autoTriageRequest(
  context: RecordData,
  rawControlComments: readonly RecordData[],
  botId: string,
  controlKey: string,
  params: z.infer<typeof input>,
  startedAt: string,
  reads: ReturnType<typeof createProjectReads>,
) {
  const intentPrefix = `Coordinator triage request: ${controlKey}#`;
  const sources = Array.isArray(context.sources) ? context.sources : [];
  const batches = new Map<string, Map<string, RecordData>>();
  for (const sourceValue of sources) {
    const source = record(sourceValue);
    if (
      !source ||
      source.role !== "child" ||
      typeof source.key !== "string" ||
      !Array.isArray(source.comments)
    )
      continue;
    // A full bounded window (50 comments) can hide older queue markers, so
    // batch membership is determined from the complete history instead of
    // comment recency (R-G3): a member whose marker scrolled out must keep
    // an incomplete batch from looking finished. Smaller windows already
    // contain the entire history.
    let history: RecordData[];
    if (source.comments.length >= 50) {
      history = await reads.controlComments(source.key);
    } else {
      history = source.comments
        .map(record)
        .filter((item): item is RecordData => item !== undefined);
    }
    const windowIds = new Set(
      source.comments.map((item) => String(record(item)?.id ?? "")).filter(Boolean),
    );
    for (const raw of history) {
      const comment = issueComments([raw], botId)[0];
      if (!comment || comment.botAuthor !== true) continue;
      const line = comment.body.trim().split(/\r\n|[\n\r]/, 1)[0];
      if (!line.startsWith(intentPrefix)) continue;
      const match =
        /^Coordinator triage request: [A-Z][A-Z0-9_]*-[1-9][0-9]*#([A-Za-z0-9_-]+)\s+\S+/.exec(
          line,
        );
      if (!match) continue;
      // Pin a marker outside the bounded window back into the source so the
      // Python queue-source validation can still verify it.
      if (!windowIds.has(String(raw.id ?? ""))) {
        source.comments.push(raw);
        source.comments.sort(
          (left, right) =>
            Date.parse(String(record(left)?.created ?? "")) -
            Date.parse(String(record(right)?.created ?? "")),
        );
      }
      const created = typeof raw.created === "string" ? raw.created : "";
      const batch = batches.get(match[1]) ?? new Map<string, RecordData>();
      const current = batch.get(source.key);
      const currentCreated = String(current?.queued_at ?? "");
      if (!current || created < currentCreated)
        batch.set(source.key, {
          ticket: source.key,
          queue_comment_id: comment.id,
          queued_at: created,
        });
      batches.set(match[1], batch);
    }
  }
  const cutoff = params.triageTimeoutHours * 60 * 60 * 1000;
  const hints = params.triageAuthorHints.map((item) => item.toLowerCase());
  const candidates = [...batches.entries()]
    .map(([batchId, queued]) => {
      const items: RecordData[] = [...queued.values()].map((item): RecordData => {
        const source = sources.map(record).find((value) => value?.key === item.ticket);
        const rawComments =
          source && Array.isArray(source.comments)
            ? source.comments
                .map(record)
                .filter((value): value is RecordData => value !== undefined)
            : [];
        const ticket = (Array.isArray(context.ticket_snapshots) ? context.ticket_snapshots : [])
          .map(record)
          .find((value) => value?.key === item.ticket);
        const queuedAt = Date.parse(String(item.queued_at));
        const hasCompletionLabel =
          Array.isArray(ticket?.labels) && ticket.labels.includes(params.triageCompletionLabel);
        const hasFullsendComment = rawComments.some((raw) => {
          const created = typeof raw.created === "string" ? Date.parse(raw.created) : Number.NaN;
          const author = record(raw.author);
          const identity = [
            author?.displayName,
            author?.display_name,
            author?.accountId,
            author?.account_id,
          ]
            .filter((value) => typeof value === "string")
            .join(" ")
            .toLowerCase();
          return (
            Number.isFinite(created) &&
            created >= queuedAt &&
            hints.some((hint) => identity.includes(hint))
          );
        });
        const done = hasCompletionLabel && hasFullsendComment;
        const timedOut =
          !done && Number.isFinite(queuedAt) && Date.parse(startedAt) - queuedAt >= cutoff;
        const status = done ? "done" : timedOut ? "timed_out" : "pending";
        return {
          ...item,
          status,
          has_completion_label: hasCompletionLabel,
          has_fullsend_comment: hasFullsendComment,
          timed_out: timedOut,
        };
      });
      return {
        batchId,
        items,
        latestQueuedAt:
          items.map((item) => Date.parse(String(item.queued_at))).sort((a, b) => b - a)[0] ?? 0,
      };
    })
    .filter(
      (batch) => batch.items.length > 0 && batch.items.every((item) => item.status !== "pending"),
    )
    .sort((left, right) => right.latestQueuedAt - left.latestQueuedAt);
  const batch = candidates[0];
  if (!batch) return undefined;
  const requestId = `auto-triage-${createHash("sha256").update(batch.batchId).digest("hex").slice(0, 20)}`;
  if (publishedResolverRequest(rawControlComments, botId, requestId)) return undefined;
  return {
    requestId,
    triggerKind: "after_triage" as const,
    triageCompletion: {
      batch_id: batch.batchId,
      completion_label: params.triageCompletionLabel,
      timeout_hours: params.triageTimeoutHours,
      author_hints: params.triageAuthorHints,
      items: batch.items,
    },
  };
}

/** Evaluate the automatic resolver triggers (on_unblock, on_comments,
 * after_triage) for a scan without an unprocessed resolve request. Shared
 * by the full scan and the placement background path so automatic
 * resolution still wakes the coordinator when all control feedback is
 * already processed. The triggers verify their own wake conditions, so
 * unrelated Jira changes do not start a cycle. */
async function automaticResolverContext(
  reads: ReturnType<typeof createProjectReads>,
  control: RecordData,
  parentIssue: RecordData,
  directChildren: readonly RecordData[],
  rawControlComments: readonly RecordData[],
  plannerDocument: unknown,
  teamFieldId: string,
  repos: PreflightRunContext["repos"],
  botId: string,
  plannerPlan: RecordData,
  children: readonly RecordData[],
  prerequisites: readonly RecordData[],
  controlKey: string,
  params: z.infer<typeof input>,
): Promise<RecordData | undefined> {
  const resolveSettings = resolverSettings(rawControlComments, botId);
  const parked = Array.isArray(plannerPlan.parking) ? plannerPlan.parking : [];
  const hasCompletedParkedBlocker = hasCompletedExternalParking(parked, [
    ...children,
    ...prerequisites,
  ]);
  const shouldScan =
    resolveSettings["resolve-on-comments"] === "true" ||
    resolveSettings["resolve-after-triage"] === "true" ||
    (resolveSettings["resolve-on-unblock"] === "true" && hasCompletedParkedBlocker);
  if (!shouldScan) return undefined;
  const startedAt = new Date().toISOString();
  const context = await buildResolverContext(
    reads,
    control,
    parentIssue,
    directChildren,
    rawControlComments,
    plannerDocument,
    teamFieldId,
    repos,
    botId,
    undefined,
    undefined,
    startedAt,
  );
  const trigger =
    (resolveSettings["resolve-on-unblock"] === "true"
      ? autoUnblockRequest(context, rawControlComments, botId)
      : undefined) ??
    (resolveSettings["resolve-on-comments"] === "true"
      ? autoCommentRequest(context, rawControlComments, botId, startedAt)
      : undefined) ??
    (resolveSettings["resolve-after-triage"] === "true"
      ? await autoTriageRequest(
          context,
          rawControlComments,
          botId,
          controlKey,
          params,
          startedAt,
          reads,
        )
      : undefined);
  if (!trigger) return undefined;
  return {
    ...context,
    request_comment_id: trigger.requestId,
    trigger_kind: trigger.triggerKind,
    resolve_settings: resolveSettings,
    ...("triageCompletion" in trigger && trigger.triageCompletion
      ? { triage_completion: trigger.triageCompletion }
      : {}),
  };
}

function resolverDecisionContext(
  control: RecordData,
  rawComments: readonly RecordData[],
  requestComment: CommentRecord,
  plannerPlanCurrent: boolean,
  botId: string,
) {
  const line = coordinatorCommandLine(requestComment.body);
  const accept = ACCEPT_COMMAND.exec(line);
  const reject = REJECT_COMMAND.exec(line);
  if (!accept && !reject) return undefined;
  const normalized = issueComments(rawComments, botId);
  const latestRunHash = [...normalized].reverse().flatMap((comment) => {
    if (comment.botAuthor !== true || !comment.body.trim().startsWith("RESOLVER:")) return [];
    const match = /^Resolver run: [A-Za-z0-9-]+ ([0-9a-f]{64})$/m.exec(comment.body);
    return match ? [match[1]] : [];
  })[0];
  const raw = rawComments.find((item) => String(item.id ?? "") === requestComment.id);
  const author = record(raw?.author);
  if (!latestRunHash || !requestComment.authorId || !author) return undefined;
  const authorType = (text(author.accountType) || text(author.account_type)).toLowerCase();
  // The decision context is only built for human-authored commands: the
  // Python live re-check cannot see the account type through mcp-atlassian
  // (its comment shape omits it), so this raw-Jira gate is authoritative.
  if (authorType !== "atlassian" && authorType !== "customer") return undefined;
  return {
    control_key: issueKey(control),
    parent_key: parentKey(control),
    request_comment_id: requestComment.id,
    latest_resolver_run_hash: latestRunHash,
    author_id: requestComment.authorId,
    author_type: authorType,
    author_name: text(author.displayName) || text(author.display_name) || requestComment.authorId,
    created: requestComment.created,
    command: accept
      ? {
          kind: "accept",
          action_ids:
            accept[1].toLowerCase() === "all"
              ? "all"
              : accept[1].split(",").map((item) => item.trim().toUpperCase()),
        }
      : { kind: "reject", action_id: reject![1].toUpperCase(), reason: reject![2].trim() },
    plan_current: plannerPlanCurrent,
  };
}

type PlanRoute =
  | { planner: PlannerRequest }
  | { placement: { control_key: string; plan_comment_id: string; request_comment_id?: string } };

/** Undefined means placement is waiting and normal project assessment can proceed. */
function planRoute(
  planner: PlannerRequest,
  comments: readonly CommentRecord[],
  placementRequired: boolean,
  recoverAutomatic = false,
): PlanRoute | undefined {
  if (!placementRequired) return { planner };
  const requestId = planner.comment_id;
  const placement = { control_key: planner.control_key, plan_comment_id: requestId };
  const proposal = comments.findIndex(
    (item) => placementMarker(item) === `placement-proposal-${requestId}`,
  );
  const requestIndex = comments.findIndex((item) => item.id === requestId);
  const autoReady = comments.findIndex(
    (item, index) =>
      index > requestIndex && placementMarker(item) === `placement-ready-${requestId}-${requestId}`,
  );
  const anchor = proposal === -1 ? autoReady : proposal;
  if (anchor === -1) return { placement };
  const command = comments
    .slice(anchor + 1)
    .reverse()
    .find(isPlacementCommand);
  if (!command && autoReady === -1) return undefined;
  const operationId = `${requestId}-${command?.id ?? requestId}`;
  const ready = `placement-ready-${operationId}`;
  const rejected = `placement-result-${operationId}`;
  const result = comments
    .slice((command ? comments.indexOf(command) : requestIndex) + 1)
    .reverse()
    .map(placementMarker)
    .find((marker) => marker === ready || marker === rejected);
  if (result === ready || (recoverAutomatic && !command && autoReady !== -1)) return { planner };
  if (result === rejected || !command) return undefined;
  return { placement: { ...placement, request_comment_id: command.id } };
}

async function routePlan(
  ctx: PreflightRunContext,
  planner: PlannerRequest,
  comments: readonly CommentRecord[],
  placementRequired: boolean,
  hasTask: boolean,
): Promise<PlanRoute | undefined> {
  const route = planRoute(planner, comments, placementRequired);
  if (route || !hasTask) return route;
  const recovery = planRoute(planner, comments, placementRequired, true);
  if (!recovery) return;
  const document = await ctx.memory.getTaskDocument(
    planner.control_key,
    "coordinator-placement-v1",
    {
      scopeByInstance: true,
      sourceType: "jira",
    },
  );
  const draft = record(document?.data);
  if (draft?.request === planner.comment_id && draft.accepted === false && draft.command === null)
    return recovery;
}

// A run can fail before Jira or Bot Memory records its outcome.
const requestOffers = new Map<string, number>();

function requestRetry(
  instanceId: string,
  route: PlanRoute,
  comments: readonly CommentRecord[],
  minutes: number | undefined,
): { waiting: boolean; onSandboxProvisioned?: () => void } {
  if (minutes === undefined) return { waiting: false };
  const humanComments =
    "planner" in route
      ? comments
          .filter((comment) => comment.botAuthor === false && comment.authorId)
          .map(({ id }) => id)
          .sort()
      : [];
  const key = JSON.stringify([instanceId, route, humanComments]);
  const now = Date.now();
  for (const [offer, expiry] of requestOffers) {
    if (expiry <= now) requestOffers.delete(offer);
  }
  if (requestOffers.has(key)) return { waiting: true };
  return {
    waiting: false,
    onSandboxProvisioned: () => requestOffers.set(key, Date.now() + minutes * 60_000),
  };
}

function isPlannerActivity(comment: CommentRecord): boolean {
  const heading = comment.body.trimStart().split(/\r?\n/, 1)[0].replace(/^#+/, "").trim();
  return (
    plannerReceipt(comment) !== null ||
    (comment.botAuthor === true && /^PLANNER:\s*Planner update\b/i.test(heading))
  );
}

function blockedPlannerRequestCommentId(
  controlKey: string,
  metadata: RecordData | undefined,
  document: unknown,
): string | null {
  const state = record(document);
  const pendingReview = record(state?.pending_repository_review);
  if (
    metadata?.last_step !== "planner_publication_blocked" ||
    typeof metadata.planner_request_comment_id !== "string" ||
    !/^[1-9][0-9]*$/.test(metadata.planner_request_comment_id) ||
    !state ||
    state.schema_version !== 1 ||
    state.status !== "mapping" ||
    state.control_key !== controlKey ||
    state.task_key !== controlKey ||
    state.request_comment_id !== metadata.planner_request_comment_id ||
    !pendingReview ||
    pendingReview.request_comment_id !== state.request_comment_id ||
    typeof pendingReview.comment_id !== "string" ||
    !/^[1-9][0-9]*$/.test(pendingReview.comment_id)
  )
    return null;
  return state.request_comment_id;
}

function requireFields(issue: RecordData, names: readonly string[]): void {
  const fields = record(issue.fields);
  for (const name of names) {
    if (!fields || !Object.hasOwn(fields, name))
      throw new Error(`Missing Jira field ${name} on ${issueKey(issue)}`);
  }
}

function summarizeChild(
  issue: RecordData,
  implementationLabel: string,
  teamFieldId: string,
  controlTeamId: string,
  delegatedLabel?: string,
) {
  const items = labels(issue);
  const key = issueKey(issue);
  const status = statusName(issue);
  const assignee = field(issue, "assignee");
  if (!status || assignee === undefined)
    throw new Error(`Missing Jira status or assignee on ${key}`);
  const description = descriptionText(mcpDescription(field(issue, "description")));
  return {
    key,
    summary: mcpSummaryText(field(issue, "summary")),
    status,
    phase_labels: sorted(items.filter((label) => PHASE.test(label))),
    repo_labels: sorted(repoLabels(items)),
    implementation_labeled: implementationReleased(items, implementationLabel, delegatedLabel),
    team_id: teamId(issue, teamFieldId),
    suggested_team_id: teamId(issue, teamFieldId) ? "" : controlTeamId,
    blockers: linkedIssues(issue).blockers,
    assignee: isAssigned(assignee),
    description: [...description].slice(0, 2000).join(""),
  };
}

type Ticket = ReturnType<typeof summarizeChild>;

function cyclicDependencies(
  tickets: readonly Ticket[],
  byKey: ReadonlyMap<string, Ticket>,
): boolean {
  const pending = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  const ready: string[] = [];
  for (const ticket of tickets) {
    const internal = ticket.blockers.filter((key) => byKey.has(key));
    pending.set(ticket.key, internal.length);
    if (internal.length === 0) ready.push(ticket.key);
    for (const blocker of internal) {
      const children = dependents.get(blocker) ?? [];
      children.push(ticket.key);
      dependents.set(blocker, children);
    }
  }
  for (let i = 0; i < ready.length; i++) {
    for (const child of dependents.get(ready[i]) ?? []) {
      const count = (pending.get(child) ?? 0) - 1;
      pending.set(child, count);
      if (count === 0) ready.push(child);
    }
  }
  return ready.length !== tickets.length;
}

function hasUnfinishedPrerequisite(
  ticket: Ticket,
  byKey: ReadonlyMap<string, Pick<Ticket, "status" | "blockers">>,
): boolean {
  const pending = [...ticket.blockers];
  const visited = new Set<string>();
  for (const key of pending) {
    if (visited.has(key)) continue;
    visited.add(key);
    const blocker = byKey.get(key);
    if (!blocker || !COMPLETE.has(blocker.status.toLowerCase())) return true;
    pending.push(...blocker.blockers);
  }
  return false;
}

function assess(
  control: RecordData,
  children: readonly RecordData[],
  prerequisites: readonly RecordData[],
  repoMap: PreflightRunContext["repos"],
  params: z.infer<typeof input>,
  team: string,
  teamFieldId: string,
  plannerPlan: PlannerPlan,
  delegated: IssueDelegations,
  otherTeamChildren: readonly RecordData[],
) {
  const controlLabels = labels(control);
  const state = controlLabels.filter((label) => COORD_STATES.has(label));
  const gaps: string[] = [];
  if (state.length > 1) gaps.push("Control ticket has multiple coordinator state labels");
  if (controlLabels.some((label) => PHASE.test(label)))
    gaps.push("Phase labels belong on implementation tickets, not the control ticket");
  if (controlLabels.includes(params.implementationLabel))
    gaps.push("Control ticket has the implementation bot label");
  const deferred = new Set(plannerPlan.deferred_placement_keys);
  const placementChildren = params.placement_required
    ? children.filter((issue) => !deferred.has(issueKey(issue)) && requiresPlacement(issue))
    : children;
  const allowed = params.placement_required
    ? new Set(placementChildren.flatMap((issue) => [...repoNames(labels(issue))]))
    : repoNames(controlLabels);
  if (
    !params.placement_required &&
    !allowed.size &&
    (children.length || !plannerPlan.current || !plannerPlan.excluded_ticket_keys?.length)
  )
    gaps.push("Control ticket needs one or more allowed repo: labels");
  const unknown = sorted([...allowed].filter((name) => !Object.hasOwn(repoMap, name)));
  if (unknown.length) {
    const reason = params.placement_required
      ? "Unknown project repositories"
      : "Control ticket has unknown repos";
    gaps.push(`${reason}: ${unknown.join(", ")}`);
  }

  const tickets = children.map((issue) =>
    summarizeChild(
      issue,
      params.implementationLabel,
      teamFieldId,
      team,
      delegated.get(issueKey(issue))?.label,
    ),
  );
  const parked = new Set([
    ...children.filter((issue) => labels(issue).includes(UNCLARIFIED_LABEL)).map(issueKey),
    ...(plannerPlan.parking ?? []).flatMap((item) =>
      typeof item.ticket_id === "string" ? [item.ticket_id] : [],
    ),
  ]);
  const activeTickets = tickets.filter((ticket) => !parked.has(ticket.key));
  const scopedByKey = new Map(activeTickets.map((ticket) => [ticket.key, ticket]));
  const byKey = new Map<string, Pick<Ticket, "status" | "blockers">>(scopedByKey);
  for (const issue of prerequisites)
    byKey.set(issueKey(issue), {
      status: statusName(issue),
      blockers: linkedIssues(issue).blockers,
    });
  for (const issue of otherTeamChildren)
    byKey.set(issueKey(issue), {
      status: statusName(issue),
      blockers: linkedIssues(issue).blockers,
    });
  const phases = new Map<string, Ticket[]>();
  const complete = (ticket: Ticket) => COMPLETE.has(ticket.status.toLowerCase());
  const planningKeys = new Set(children.filter(isPlanningTicket).map(issueKey));
  for (const key of deferred) planningKeys.delete(key);
  for (const key of parked) planningKeys.delete(key);
  for (const ticket of tickets) {
    if (deferred.has(ticket.key) || parked.has(ticket.key) || complete(ticket)) continue;
    if (ticket.phase_labels.length === 1) {
      const [phase] = ticket.phase_labels;
      const phaseTickets = phases.get(phase) ?? [];
      phaseTickets.push(ticket);
      phases.set(phase, phaseTickets);
    } else if (planningKeys.has(ticket.key)) {
      const reason = ticket.phase_labels.length === 0 ? "no phase label" : "multiple phase labels";
      gaps.push(`${ticket.key} has ${reason}`);
    }
  }
  if (
    activeTickets.length > 0 &&
    (tickets.length || !plannerPlan.current || !plannerPlan.excluded_ticket_keys?.length) &&
    !phases.has("phase:01") &&
    planningKeys.size === activeTickets.length
  )
    gaps.push("No direct Epic child has phase:01");
  if (cyclicDependencies(activeTickets, scopedByKey))
    gaps.push("Implementation ticket dependency links form a cycle");
  const current = sorted(phases.keys()).find((phase) =>
    (phases.get(phase) ?? []).some((ticket) => !complete(ticket)),
  );

  const waiting: string[] = [];
  const blocked_tickets: { key: string; reasons: string[] }[] = [];
  const ready: { key: string; repo_candidates: string[] }[] = [];
  if (!gaps.length && (team || !params.placement_required)) {
    const humanOnly = new Set(
      children.filter((issue) => labels(issue).includes(HUMAN_ONLY)).map(issueKey),
    );
    for (const ticket of tickets) {
      if (
        deferred.has(ticket.key) ||
        parked.has(ticket.key) ||
        complete(ticket) ||
        ticket.implementation_labeled ||
        (params.placement_required && humanOnly.has(ticket.key))
      )
        continue;
      if (hasUnfinishedPrerequisite(ticket, byKey)) {
        waiting.push(ticket.key);
        continue;
      }
      const repos = repoNames(ticket.repo_labels);
      const reasons: string[] = [];
      if ([...repos].some((name) => !allowed.has(name) || !Object.hasOwn(repoMap, name))) {
        reasons.push("repo label is outside the control ticket's allowlist");
      }
      if (!NOT_STARTED.has(ticket.status.toLowerCase()))
        reasons.push(`status ${ticket.status} is not not-started`);
      if (ticket.assignee) reasons.push("ticket is not unassigned");
      const route = delegated.get(ticket.key);
      const assignment = record(plannerPlan.assignments[ticket.key]);
      const plannedDelegation = route && plannerPlan.current && assignment?.agent === route.agent;
      if (ticket.team_id !== team && !plannedDelegation) {
        reasons.push(
          ticket.team_id
            ? "ticket belongs to another Jira Team and must stay human-routed"
            : `ticket has no Jira Team; suggested team ID is ${team}`,
        );
      }
      if (reasons.length) blocked_tickets.push({ key: ticket.key, reasons });
      else {
        ready.push({ key: ticket.key, repo_candidates: sorted(repos.size ? repos : allowed) });
      }
    }
  }
  if (!team) {
    gaps.push(
      params.placement_required
        ? "Project has no Coordinator Jira Team ID"
        : "Control ticket has no Jira Team ID",
    );
  }
  return {
    state: state.length === 1 ? state[0] : null,
    allowed_repos: sorted(allowed),
    current_phase: current ?? null,
    gaps,
    ready: gaps.length ? [] : ready,
    waiting,
    blocked_tickets,
    tickets,
    parked: sorted(parked),
  };
}

async function continuationProgress(
  plan: PlannerPlan,
  assessment: ReturnType<typeof assess>,
  epicChildren: readonly RecordData[],
  project: string,
  reads: ReturnType<typeof createProjectReads>,
  capacitySearches: Map<string, Promise<RecordData[]>>,
): Promise<string | undefined> {
  if (!plan.current || !plan.applied || plan.questions?.length || assessment.gaps.length) return;
  if (assessment.state !== "dev-bot-coordinator:active") return;
  const issues = new Map(epicChildren.map((issue) => [issueKey(issue), issue]));
  const ready = assessment.ready.filter(({ key }) => {
    const issue = issues.get(key);
    if (!issue || record(plan.assignments[key])?.lane !== "agent") return false;
    const items = labels(issue);
    return items.includes("dev-bot-agent-ready") && !items.includes("dev-bot-needs-info");
  });
  if (!ready.length) return;
  const repos = new Set(
    ready
      .map(({ key }) => record(plan.assignments[key])?.repository)
      .filter((repository): repository is string => typeof repository === "string" && !!repository),
  );
  const pending = ready.flatMap(({ key }) => linkedIssues(issues.get(key) ?? {}).blockers);
  const prerequisites = new Set<string>();
  for (let i = 0; i < pending.length; i++) {
    const key = pending[i];
    if (prerequisites.has(key)) continue;
    prerequisites.add(key);
    const issue = issues.get(key);
    if (issue) pending.push(...linkedIssues(issue).blockers);
  }
  const milestones: Record<string, string> = {};
  for (const [key, issue] of issues) {
    const assignment = record(plan.assignments[key]);
    if (
      !prerequisites.has(key) &&
      !(
        assignment?.lane === "agent" &&
        typeof assignment.repository === "string" &&
        repos.has(assignment.repository)
      )
    )
      continue;
    const status = statusName(issue).trim().toLowerCase();
    if (COMPLETE.has(status)) milestones[key] = "complete";
    else if (REVIEW.has(status)) milestones[key] = "review";
  }
  if (repos.size) {
    const repoLabels = sorted(repos).map((repository) => JSON.stringify(`repo:${repository}`));
    const jql = `project = "${project}" AND labels IN (${repoLabels.join(", ")}) ORDER BY key ASC`;
    let search = capacitySearches.get(jql);
    if (!search) {
      search = reads.search(jql, ["labels", "status"]);
      capacitySearches.set(jql, search);
    }
    for (const issue of await search) {
      const key = issueKey(issue);
      if (issues.has(key) || key.split("-", 1)[0].toUpperCase() !== project.toUpperCase()) continue;
      requireFields(issue, ["labels", "status"]);
      const issueLabels = labels(issue);
      if (
        issueLabels.includes(HUMAN_ONLY) ||
        issueLabels.includes("dev-bot-human-ready") ||
        !issueLabels.some((label) => label.startsWith("repo:") && repos.has(label.slice(5)))
      )
        continue;
      // Comment-triggered agents cannot be identified from labels alone. A
      // milestone is only a wake-up hint; the handoff rechecks live capacity.
      const status = statusName(issue).trim().toLowerCase();
      if (!status) throw new Error(`Missing Jira status on ${key}`);
      if (COMPLETE.has(status)) milestones[key] = "complete";
      else if (REVIEW.has(status)) milestones[key] = "review";
    }
  }
  if (Object.keys(milestones).length) return planDigest({ plan: plan.comment_id, milestones });
}

export const fabricProjectState = definePreflight({
  id,
  input,
  async run(ctx: PreflightRunContext, params) {
    if (!ctx.proxy)
      return { status: "error", content: `${id}: Jira/GitHub proxy route is not wired` };
    let operation = "initialize gateway reads";
    try {
      const reads = createProjectReads(ctx.proxy);
      let catalogRepos: ProjectReposMap | undefined;
      const { project, controlLabel, implementationLabel, teamFieldId } = params;
      const blockedRetry = createBlockedRetry(ctx.instanceId, id, params.blocked_retry_minutes);
      // The resolver gate paces on the stable blocker identity: the
      // coordinator rewords its recorded blockers between blocked cycles,
      // and reworded prose must not defeat the pacing window (REHOR-289).
      // The planner gate keeps the historical raw-blocker fingerprint.
      const resolveRetry = createBlockedRetry(ctx.instanceId, id, params.blocked_retry_minutes, {
        stableBlockerIdentity: true,
      });
      operation = "search Jira controls";
      const candidates = await reads.search(
        `project = "${project}" AND labels = "${controlLabel}" ORDER BY key ASC`,
        ["key"],
      );
      let botId: string | undefined;
      // Check Bot Memory before routing any command. Planner requests still
      // take precedence over coordination and planner document reads.
      const scannedControls: {
        control: RecordData;
        comments: CommentRecord[];
        rawComments: RecordData[];
        task: Awaited<ReturnType<typeof ctx.memory.getTaskByKey>>;
      }[] = [];
      for (const candidate of candidates) {
        const controlKey = issueKey(candidate);
        operation = `read Jira control ${controlKey}`;
        const control = await reads.issue(controlKey, [
          ...baseFields,
          "parent",
          "labels",
          teamFieldId,
        ]);
        // Jira search can return stale candidates. Verify the control label again.
        if (!labels(control).includes(controlLabel)) continue;
        const controlStatus = statusName(control).trim().toLowerCase();
        const closed = CLOSED_CONTROL_STATUSES.has(controlStatus);
        if (!closed && COMPLETE.has(controlStatus)) continue;
        operation = `read coordinator task for ${controlKey}`;
        const task = await ctx.memory.getTaskByKey(controlKey, {
          scopeByInstance: true,
          sourceType: "jira",
        });
        if (task && task.instance_id !== ctx.instanceId)
          throw new Error("Memory returned a task outside this instance");
        if (task?.status === "archived") continue;
        if (closed) {
          if (!task) continue;
          return {
            status: "start",
            content: JSON.stringify({ archive_closed: { control_key: controlKey } }),
          };
        }
        if (isPausedTask(task)) continue;
        if (!botId) {
          operation = "verify Jira bot account";
          botId = await reads.botAccountId();
        }
        operation = `read Jira comments for ${controlKey}`;
        const rawComments = await reads.controlComments(controlKey);
        const comments = issueComments(rawComments, botId);
        scannedControls.push({ control, comments, rawComments, task });
      }

      const activeControls: typeof scannedControls = [];
      for (const scanned of scannedControls) {
        const route = resetControlComments(scanned.comments);
        if (!route.reset) {
          const currentIds = new Set(route.comments.map((comment) => comment.id));
          activeControls.push({
            ...scanned,
            comments: route.comments,
            rawComments: scanned.rawComments.filter((comment) =>
              currentIds.has(String(comment.id ?? "")),
            ),
          });
          continue;
        }
        const controlKey = issueKey(scanned.control);
        operation = "check Coordinator reset for " + controlKey;
        const task = await ctx.memory.getTaskByKey(controlKey, {
          scopeByInstance: true,
          sourceType: "jira",
        });
        if (task && task.instance_id !== ctx.instanceId)
          throw new Error("Memory returned a task outside this instance");
        if (task?.status === "archived" || task?.status === "paused" || task?.paused_reason)
          continue;
        return {
          status: "start",
          content: JSON.stringify({
            reset: { control_key: controlKey, request_comment_id: route.reset.id },
          }),
          ...(botId ? { runnerContext: { verifiedJiraAccountId: botId } } : {}),
        };
      }
      scannedControls.splice(0, scannedControls.length, ...activeControls);

      // Most controls can route immediately from comments. If bot comments
      // show earlier plan activity, defer that route until the task/document
      // check below can enforce the explicit missing-state recovery gate.
      // Controls whose request the blocked-retry gate paces here must not be
      // re-offered by that later route, so their keys are remembered.
      const pacedPlannerControls = new Set<string>();
      for (const { control, comments, task } of scannedControls) {
        const commentPlanActivity = comments.some(isPlannerActivity);
        if (commentPlanActivity) continue;
        operation = `route planner request for ${issueKey(control)}`;
        const planner = pendingPlannerRequest(control, comments, controlLabel);
        const route =
          planner && (await routePlan(ctx, planner, comments, params.placement_required, !!task));
        if (planner && route) {
          // Deliberate divergence from the legacy Python project_coordinator,
          // which routes a planner request before any memory read: when the
          // planner build fails while Jira writes are broken, nothing can
          // land the receipt that would clear the request, so the dispatcher
          // would re-offer the identical request on every scan forever. The
          // blocked-retry gate paces that identical failure (same planner
          // comment, same recorded task blockers) for the configured window,
          // while a new human comment or changed blockers still wakes
          // immediately through a different fingerprint.
          const { waiting, onSandboxProvisioned } = requestRetry(
            ctx.instanceId,
            route,
            comments,
            params.placement_required ? params.blocked_retry_minutes : undefined,
          );
          let paced = waiting;
          if (!paced && "planner" in route && blockedRetry) {
            paced =
              task !== undefined &&
              blockedRetry.check(
                task,
                `planner:${planner.comment_id}`,
                // New human comments on the control ticket are wake
                // evidence, like the jira-sprint triage timestamps.
                comments
                  .filter((comment) => comment.botAuthor !== true)
                  .map(({ id }) => id)
                  .sort(),
              ) === "waiting";
            blockedRetry.commit();
          }
          if (!paced)
            return {
              status: "start",
              content: JSON.stringify(route),
              ...(botId ? { runnerContext: { verifiedJiraAccountId: botId } } : {}),
              ...(onSandboxProvisioned ? { onSandboxProvisioned } : {}),
            };
          // Paced: fall through to the normal scan below so a changed project
          // snapshot or new coordination feedback on this control still
          // starts; an unchanged control yields no planner offer.
          pacedPlannerControls.add(issueKey(control));
        }
      }

      const controls: {
        control: RecordData;
        comments: CommentRecord[];
        rawComments: RecordData[];
        task: Awaited<ReturnType<typeof ctx.memory.getTaskByKey>>;
        plannerDocument: Awaited<ReturnType<typeof ctx.memory.getTaskDocument>>;
        newComments: ReturnType<typeof newCoordinationComments>;
      }[] = [];
      for (const { control, comments, rawComments, task } of scannedControls) {
        const controlKey = issueKey(control);
        operation = `read planner task document for ${controlKey}`;
        const plannerDocument = task
          ? await ctx.memory.getTaskDocument(controlKey, "planner-plan-v1", {
              scopeByInstance: true,
              sourceType: "jira",
            })
          : undefined;
        const taskMetadata = record(task?.metadata);
        if (task?.metadata != null && !taskMetadata)
          throw new Error("Invalid coordinator task metadata");
        const blockedRequestCommentId = blockedPlannerRequestCommentId(
          controlKey,
          taskMetadata,
          plannerDocument?.data,
        );
        const priorPlanActivity = Boolean(
          taskMetadata?.plan_snapshot ||
            taskMetadata?.approved_plan_snapshot_hash ||
            comments.some(isPlannerActivity),
        );
        let requestComments = comments;
        if (!plannerDocument && priorPlanActivity) {
          const marker = `Coordinator action: planner-state-reinit-${controlKey}-`;
          const reinitializationIds = comments
            .filter((comment) => comment.body.includes(marker) && /^[1-9][0-9]*$/.test(comment.id))
            .map((comment) => BigInt(comment.id));
          const latestReinitializationId = reinitializationIds.reduce(
            (latest, value) => (value > latest ? value : latest),
            0n,
          );
          // Existing plan history cannot be silently replaced. Only a human
          // planner request newer than the idempotent re-init marker can
          // create a fresh task document.
          requestComments = latestReinitializationId
            ? comments.filter(
                (comment) =>
                  /^[1-9][0-9]*$/.test(comment.id) && BigInt(comment.id) > latestReinitializationId,
              )
            : [];
        }
        operation = `route planner request for ${controlKey}`;
        // A request the blocked-retry gate paced in the planner-first pass is
        // not re-offered here; the control continues through the assessment.
        const planner = pacedPlannerControls.has(controlKey)
          ? undefined
          : pendingPlannerRequest(
              control,
              requestComments,
              controlLabel,
              blockedRequestCommentId ? new Set([blockedRequestCommentId]) : undefined,
              plannerDocument?.data,
            );
        if (planner) {
          const route = await routePlan(ctx, planner, comments, params.placement_required, !!task);
          if (route) {
            const { waiting, onSandboxProvisioned } = requestRetry(
              ctx.instanceId,
              route,
              comments,
              params.placement_required ? params.blocked_retry_minutes : undefined,
            );
            if (!waiting)
              return {
                status: "start",
                content: JSON.stringify(route),
                ...(botId ? { runnerContext: { verifiedJiraAccountId: botId } } : {}),
                ...(onSandboxProvisioned ? { onSandboxProvisioned } : {}),
              };
          }
        }
        const coordinationComments = params.placement_required
          ? comments.filter((comment) => !isPlacementCommand(comment))
          : comments;
        const newComments = newCoordinationComments(
          controlKey,
          coordinationComments,
          taskMetadata?.processed_comment_ids,
        );
        const hasPublishedPlan =
          record(plannerDocument?.data)?.status === "published" ||
          !!taskMetadata?.approved_plan_snapshot_hash ||
          comments.some((comment) => plannerReceipt(comment) !== null);
        if (
          !newComments.length &&
          ((!planner && blockedRequestCommentId) ||
            (params.placement_required && !hasPublishedPlan))
        )
          continue;
        controls.push({
          control,
          comments: coordinationComments,
          rawComments,
          task,
          plannerDocument,
          newComments,
        });
      }
      const projects: RecordData[] = [];
      const capacitySearches = new Map<string, Promise<RecordData[]>>();
      const hasNewFeedback = controls.some(({ newComments }) => newComments.length > 0);
      for (const {
        control,
        comments,
        rawComments,
        task,
        plannerDocument,
        newComments,
      } of controls) {
        const controlKey = issueKey(control);
        operation = `assess Jira control ${controlKey}`;
        requireFields(control, ["summary", "description", "status", "parent", teamFieldId]);
        for (const name of ["summary", "description"]) assertSnapshotField(control, name);
        // A resolve request the coordinator cannot complete re-offers on every
        // scan because nothing advances its watermark until a RESOLVER receipt
        // lands. Mirror the planner's blocked-retry gate: pace the identical
        // request (same comment, same recorded task blockers) for the
        // configured window, while a new human comment or changed blockers
        // still wakes it through a different fingerprint.
        const pendingResolveRequest = [...newComments]
          .reverse()
          .find((item) => RESOLVE_COMMAND.test(coordinatorCommandLine(item.body)));
        const resolvePaced =
          pendingResolveRequest != null &&
          task !== undefined &&
          resolveRetry?.check(
            task,
            `resolve:${pendingResolveRequest.id}`,
            comments
              .filter((comment) => comment.botAuthor !== true)
              .map(({ id }) => id)
              .sort(),
          ) === "waiting";
        resolveRetry?.commit();
        const actionableComments =
          resolvePaced && pendingResolveRequest
            ? newComments.filter((item) => item.id !== pendingResolveRequest.id)
            : newComments;
        let backgroundResolver: RecordData | undefined;
        const automaticOnly = params.placement_required && actionableComments.length === 0;
        if (
          automaticOnly &&
          (hasNewFeedback || !labels(control).includes("dev-bot-coordinator:active"))
        )
          continue;

        const jiraTeam = teamId(control, teamFieldId);
        const scopeTeam = jiraTeam;
        const planTeam = record(
          record(plannerDocument?.data)?.validation_manifest,
        )?.control_team_id;
        const team = typeof planTeam === "string" && planTeam.trim() ? planTeam : jiraTeam;
        const parent = parentKey(control);
        const metadata = record(task?.metadata);
        if (task?.metadata != null && !metadata)
          throw new Error("Invalid coordinator task metadata");
        const previous = metadata?.snapshot_hash;
        if (previous != null && typeof previous !== "string")
          throw new Error("Invalid coordinator task snapshot hash");
        const identity = { control_key: controlKey, team_id: team, team_field_id: teamFieldId };
        if (!parent) {
          if (automaticOnly) continue;
          const snapshot_hash = fingerprint({}, control, [], teamFieldId, comments);
          if (previous !== snapshot_hash)
            projects.push({
              ...identity,
              snapshot_hash,
              error: "Control ticket has no parent issue",
              new_comments: actionableComments,
            });
          continue;
        }

        if (params.repository_catalog && !catalogRepos) {
          operation = "read shared repository catalog";
          catalogRepos = await readCatalogRepositories(ctx.proxy, params.repository_catalog);
        }
        const repoMap = catalogRepos ?? ctx.repos;
        if (!Object.keys(repoMap).length) throw new Error("Project repository map is unavailable");
        operation = `read Jira parent and children for ${controlKey}`;
        issueKey(parent);
        const parentIssue = await reads.issue(parent, [...baseFields, "labels", teamFieldId]);
        requireFields(parentIssue, [...baseFields, "labels", teamFieldId]);
        for (const name of ["summary", "description"]) assertSnapshotField(parentIssue, name);
        const siblings = await reads.search(`parent = "${parent}" ORDER BY key ASC`, [
          ...baseFields,
          // The children digest hashes `updated`, and the v3 search endpoint
          // returns only requested fields, so it must be requested here.
          "updated",
          "parent",
          "labels",
          "issuelinks",
          "assignee",
          "priority",
          "issuetype",
          teamFieldId,
        ]);
        const excludedControlKeys = new Set<string>();
        const epicChildren = siblings.filter((issue) => {
          if (keyOf(issue) === controlKey) return false;
          const actualParent = parentKey(issue);
          if (!actualParent)
            throw new Error(`Missing parent field on Jira search result ${issueKey(issue)}`);
          if (actualParent !== parent) return false;
          if (
            labels(issue).some(
              (label) => label === controlLabel || CONTROL_TICKET_LABELS.has(label),
            )
          ) {
            excludedControlKeys.add(issueKey(issue));
            return false;
          }
          return true;
        });
        const directChildren = epicChildren;
        // A missing Team field is not the same as an explicitly unassigned
        // ticket: without it we cannot determine whether a child is in scope.
        for (const issue of epicChildren) requireFields(issue, [teamFieldId]);
        const children = scopeTeam
          ? epicChildren.filter((issue) => teamId(issue, teamFieldId) === scopeTeam)
          : epicChildren;
        const otherTeamChildren = scopeTeam
          ? epicChildren.filter((issue) => teamId(issue, teamFieldId) !== scopeTeam)
          : [];
        const allByKey = new Map(epicChildren.map((issue) => [issueKey(issue), issue]));
        const seen = new Set(children.map(issueKey));
        const pending = children.flatMap((issue) => linkedIssues(issue).blockers);
        const prerequisites: RecordData[] = [];
        for (let index = 0; index < pending.length; index++) {
          const key = pending[index];
          if (seen.has(key)) continue;
          const issue =
            allByKey.get(key) ??
            (await reads.issue(key, [
              ...baseFields,
              "updated",
              "priority",
              "issuetype",
              "labels",
              "issuelinks",
              "assignee",
              teamFieldId,
            ]));
          seen.add(key);
          prerequisites.push(issue);
          pending.push(...linkedIssues(issue).blockers);
        }
        for (const child of [...children, ...prerequisites]) {
          requireFields(child, [
            "summary",
            "status",
            "updated",
            "description",
            "priority",
            "issuetype",
            "labels",
            "issuelinks",
            "assignee",
            teamFieldId,
          ]);
          for (const name of [
            "summary",
            "description",
            "updated",
            "priority",
            "issuetype",
            "issuelinks",
          ])
            assertSnapshotField(child, name);
        }
        const planner_plan = currentPlannerPlan(
          plannerDocument?.data,
          controlKey,
          children,
          teamFieldId,
          repoMap,
          team,
          params.placement_required,
          comments,
        );
        const delegated = new Map(
          children.map((issue) => [issueKey(issue), issueDelegation(issue, teamFieldId, repoMap)]),
        );
        // Only an open Epic-scoped question freezes the excluded set: a
        // question without `scope` is treated as `epic` (R-A4) and any open
        // `epic` question blocks exclusion changes (R-A5), mirroring the
        // Python coordinator's `open_epic_questions`.
        const excluded = new Set(
          planner_plan.current &&
            !planner_plan.questions?.some((question) => record(question)?.scope !== "tickets")
            ? planner_plan.excluded_ticket_keys
            : [],
        );
        const executingChildren = children.filter((issue) => !excluded.has(issueKey(issue)));
        const assessment = assess(
          control,
          executingChildren,
          prerequisites,
          repoMap,
          params,
          team,
          teamFieldId,
          planner_plan,
          delegated,
          otherTeamChildren,
        );
        if (
          siblings.some(
            (issue) =>
              issueKey(issue) !== controlKey &&
              parentKey(issue) === parent &&
              labels(issue).includes(controlLabel) &&
              (params.placement_required
                ? !scopeTeam ||
                  !teamId(issue, teamFieldId) ||
                  teamId(issue, teamFieldId) === scopeTeam
                : teamId(issue, teamFieldId) === team) &&
              !COMPLETE.has(statusName(issue).toLowerCase()),
          )
        ) {
          assessment.gaps.push("Parent has multiple same-Team control tickets");
          assessment.ready = [];
        }
        if (automaticOnly) {
          operation = `read project capacity milestones for ${controlKey}`;
          const progressId = await continuationProgress(
            planner_plan,
            assessment,
            epicChildren,
            project,
            reads,
            capacitySearches,
          );
          if (progressId && metadata?.auto_continue_progress !== progressId) {
            return {
              status: "start",
              content: JSON.stringify({
                auto_continue: {
                  action: "auto-continue",
                  control_key: controlKey,
                  plan_comment_id: planner_plan.comment_id,
                  progress_id: progressId,
                },
              }),
              ...(botId ? { runnerContext: { verifiedJiraAccountId: botId } } : {}),
            };
          }
          // The background scan still evaluates the automatic resolver
          // triggers (R-F6, R-G3, R-D10): a new child comment, a cleared
          // external blocker, or a completed triage batch must wake the
          // coordinator without new control feedback. Unrelated Jira
          // changes still skip because the triggers verify their own wake
          // conditions against the resolver watermark.
          operation = `evaluate automatic resolver triggers for ${controlKey}`;
          backgroundResolver = await automaticResolverContext(
            reads,
            control,
            parentIssue,
            directChildren,
            rawComments,
            plannerDocument,
            teamFieldId,
            ctx.repos,
            botId ?? "",
            planner_plan,
            children,
            prerequisites,
            controlKey,
            params,
          );
          if (!backgroundResolver) continue;
        }
        operation = `read GitHub PR snapshot for ${controlKey}`;
        const pullRequests = await reads.prSnapshot(
          assessment.allowed_repos,
          executingChildren,
          implementationLabel,
          repoMap,
          delegated,
        );
        const snapshot_hash = fingerprint(
          parentIssue,
          control,
          [...children, ...prerequisites],
          teamFieldId,
          comments,
          pullRequests,
        );
        const deferredPlacement = new Set(planner_plan.deferred_placement_keys);
        const plannedChildren = children.filter((issue) => !deferredPlacement.has(issueKey(issue)));
        const plan_snapshot = planSnapshot(
          plannedChildren,
          teamFieldId,
          implementationLabel,
          delegated,
          new Set([...params.triageLabels, params.triageCompletionLabel]),
        );
        const plan_snapshot_hash = planDigest(plan_snapshot);
        const previousPlanSnapshot = record(metadata?.plan_snapshot);
        const planner_state_missing = plannerDocument === undefined;
        const prior_plan_activity = Boolean(
          previousPlanSnapshot ||
            metadata?.approved_plan_snapshot_hash ||
            comments.some(isPlannerActivity),
        );
        const planner_reinitialization_action_id = `planner-state-reinit-${controlKey}-${plan_snapshot_hash.slice(0, 12)}`;
        const reinitialization_already_requested = comments.some((comment) =>
          comment.body.includes(`Coordinator action: ${planner_reinitialization_action_id}`),
        );
        const planner_reinitialization_required =
          planner_state_missing && prior_plan_activity && !reinitialization_already_requested;
        Object.assign(planner_plan, {
          state_missing: planner_state_missing,
          reinitialization_required: planner_reinitialization_required,
          reinitialization_action_id: planner_reinitialization_action_id,
        });
        // A legacy snapshot may have treated a sibling control as work. Its
        // absence should not show up as a removed implementation ticket.
        const previousScope =
          previousPlanSnapshot && excludedControlKeys.size
            ? Object.fromEntries(
                Object.entries(previousPlanSnapshot).filter(
                  ([key]) => !excludedControlKeys.has(key),
                ),
              )
            : previousPlanSnapshot;
        const ticket_changes = planChanges(
          previousScope,
          plan_snapshot,
          implementationLabel,
          new Set([...params.triageLabels, params.triageCompletionLabel]),
        );
        const plan_approval_pending = pyTruthy(metadata?.pending_plan_approval);
        const approved = metadata?.approved_plan_snapshot_hash;
        if (approved != null && typeof approved !== "string")
          throw new Error(`Invalid approved plan hash on task for ${controlKey}`);
        let approvedHash = approved ?? null;
        let legacy_snapshot_migrated = false;
        const has_ticket_delta = [
          ticket_changes.added,
          ticket_changes.removed,
          ticket_changes.changed,
        ].some((items) => items.length > 0);
        // Existing tasks hashed runtime fields too. If that legacy hash
        // still matches the saved snapshot and its plan inputs are intact,
        // migrate it without making users reapprove an unchanged plan.
        if (
          !plan_approval_pending &&
          previousPlanSnapshot &&
          approvedHash === planDigest(previousPlanSnapshot as Record<string, RecordData>) &&
          !has_ticket_delta
        ) {
          approvedHash = plan_snapshot_hash;
          legacy_snapshot_migrated = true;
        }
        const approved_plan_snapshot_changed =
          typeof approvedHash === "string" && approvedHash !== plan_snapshot_hash;
        const plan_change_required =
          plan_approval_pending || approved_plan_snapshot_changed || has_ticket_delta;
        const unprocessedComments = newCoordinationComments(
          controlKey,
          comments,
          metadata?.processed_comment_ids,
        )
          .map((item) => comments.find((comment) => comment.id === item.id))
          .filter((item): item is CommentRecord => item !== undefined);
        const resolveRequest = [...unprocessedComments]
          .reverse()
          .find((comment) => RESOLVE_COMMAND.test(coordinatorCommandLine(comment.body)));
        const resolveMatch = resolveRequest
          ? RESOLVE_COMMAND.exec(coordinatorCommandLine(resolveRequest.body))
          : null;
        let resolver_context =
          !resolvePaced && resolveRequest
            ? await buildResolverContext(
                reads,
                control,
                parentIssue,
                directChildren,
                rawComments,
                plannerDocument,
                teamFieldId,
                ctx.repos,
                botId ?? "",
                resolveRequest,
                resolveMatch?.[1]?.toUpperCase(),
                new Date().toISOString(),
              )
            : backgroundResolver;
        if (!resolver_context)
          resolver_context = await automaticResolverContext(
            reads,
            control,
            parentIssue,
            directChildren,
            rawComments,
            plannerDocument,
            teamFieldId,
            ctx.repos,
            botId ?? "",
            planner_plan,
            children,
            prerequisites,
            controlKey,
            params,
          );
        const decisionRequest = [...unprocessedComments]
          .reverse()
          .find(
            (comment) =>
              ACCEPT_COMMAND.test(coordinatorCommandLine(comment.body)) ||
              REJECT_COMMAND.test(coordinatorCommandLine(comment.body)),
          );
        const resolver_decision = decisionRequest
          ? resolverDecisionContext(
              control,
              rawComments,
              decisionRequest,
              planner_plan.current,
              botId ?? "",
            )
          : undefined;
        if (
          previous !== snapshot_hash ||
          (params.placement_required && actionableComments.length > 0) ||
          (!params.placement_required && !assessment.state) ||
          planner_reinitialization_required ||
          resolver_context ||
          resolver_decision
        ) {
          projects.push({
            ...identity,
            parent_key: parent,
            planner_plan,
            planner_plan_current: planner_plan.current,
            snapshot_hash,
            plan_snapshot,
            plan_snapshot_hash,
            approved_plan_snapshot_hash: approvedHash,
            legacy_plan_snapshot_migrated: legacy_snapshot_migrated,
            ticket_changes,
            approved_plan_snapshot_changed,
            plan_change_required,
            plan_approval_pending,
            first_run: !previous,
            new_comments: actionableComments,
            ...(resolver_context ? { resolver_context } : {}),
            ...(resolver_decision ? { resolver_decision } : {}),
            open_pull_requests: pullRequests.tickets,
            github_pr_errors: pullRequests.errors,
            ...assessment,
          });
        }
      }
      if (projects.length)
        return {
          status: "start",
          content: JSON.stringify({ projects, implementation_label: implementationLabel }),
          ...(botId ? { runnerContext: { verifiedJiraAccountId: botId } } : {}),
        };
      return { status: "skip", content: `No changed ${project} control tickets` };
    } catch (error) {
      return {
        status: "error",
        content: `${id}: ${operation}: ${readError(error)}`,
        errorDetails: [thrownMessage(error)],
      };
    }
  },
});
