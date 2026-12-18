import { z } from "zod";
import { definePreflight } from "../../core/registry.js";
import { thrownMessage } from "../../core/results.js";
import { createBlockedRetry } from "../../shared/blocked-retry.js";
import { isPausedTask } from "../../shared/memory-server.js";
import type { PreflightRunContext } from "../../shared/run-context.js";
import { pyTruthy } from "../jira-common/shapes.js";
import { catalogLocation, readCatalog, triageCatalogSettings } from "./catalog.js";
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
import { builtinTriageVerdicts, fullsendBatchProgress, readResolveSettings, readResolveWatermark, selectResolveComments, type ResolveSource } from "./resolve.js";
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
  type RecordData,
  record,
  requiresPlacement,
  resetControlComments,
  sorted,
  statusName,
  teamId,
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
});

const PHASE = /^phase:\d{2}$/;
const CONTROL_TICKET_LABELS = new Set([
  "dev-bot-coordinator",
  "dev-bot-coordinator-test",
  ...COORD_STATES,
]);
const CLOSED_CONTROL_STATUSES = new Set(["done", "closed", "resolved"]);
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

function isResolveRequest(body: string): boolean {
  const first = (body.trim().split(/\r?\n/)[0] ?? "").replace(/^coordinator:[ \t]*/i, "");
  return /^\/coord[ \t]+resolve(?:[ \t]+[A-Z][A-Z0-9_]*-[1-9][0-9]*[ \t]+all)?$/i.test(first);
}

function resolverIssue(issue: RecordData, teamFieldId: string) {
  const description = descriptionText(mcpDescription(field(issue, "description")));
  return {
    key: issueKey(issue),
    summary: mcpSummaryText(field(issue, "summary")),
    description: description.length <= 2048 ? description : `${description.slice(0, 2048)}\n[Description truncated]`,
    status: statusName(issue),
    team_id: teamId(issue, teamFieldId),
    labels: field(issue, "labels") == null ? [] : labels(issue),
    blockers: linkedIssues(issue).blockers,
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
  if (result === ready) return { planner };
  if (result === rejected || !command) return undefined;
  return { placement: { ...placement, request_comment_id: command.id } };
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
  const parked = new Set(
    children.filter((issue) => labels(issue).includes("dev-bot-unclarified")).map(issueKey),
  );
  const placementChildren = params.placement_required
    ? children.filter(
        (issue) =>
          !deferred.has(issueKey(issue)) &&
          !parked.has(issueKey(issue)) &&
          requiresPlacement(issue),
      )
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
  const byKey = new Map(tickets.map((ticket) => [ticket.key, ticket]));
  const prerequisites = new Map<string, Pick<Ticket, "status" | "blockers">>(byKey);
  for (const issue of otherTeamChildren)
    prerequisites.set(issueKey(issue), {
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
    (tickets.length || !plannerPlan.current || !plannerPlan.excluded_ticket_keys?.length) &&
    !phases.has("phase:01") &&
    planningKeys.size === tickets.length
  )
    gaps.push("No direct Epic child has phase:01");
  if (cyclicDependencies(tickets, byKey))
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
      if (parked.has(ticket.key)) {
        blocked_tickets.push({ key: ticket.key, reasons: ["ticket is parked"] });
        continue;
      }
      if (
        deferred.has(ticket.key) ||
        complete(ticket) ||
        ticket.implementation_labeled ||
        (params.placement_required && humanOnly.has(ticket.key))
      )
        continue;
      if (hasUnfinishedPrerequisite(ticket, prerequisites)) {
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
  };
}

export const fabricProjectState = definePreflight({
  id,
  input,
  async run(ctx: PreflightRunContext, params) {
    const runStartedAt = new Date().toISOString();
    if (!ctx.proxy)
      return { status: "error", content: `${id}: Jira/GitHub proxy route is not wired` };
    let operation = "initialize gateway reads";
    try {
      const reads = createProjectReads(ctx.proxy);
      let catalogData: Awaited<ReturnType<typeof readCatalog>> | undefined;
      const { project, controlLabel, implementationLabel, teamFieldId } = params;
      const blockedRetry = createBlockedRetry(ctx.instanceId, id, params.blocked_retry_minutes);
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
        const comments = issueComments(await reads.comments(controlKey), botId);
        scannedControls.push({ control, comments, task });
      }

      const activeControls: typeof scannedControls = [];
      for (const scanned of scannedControls) {
        const route = resetControlComments(scanned.comments);
        if (!route.reset) {
          activeControls.push({ ...scanned, comments: route.comments });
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
        const route = planner && planRoute(planner, comments, params.placement_required);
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
        task: Awaited<ReturnType<typeof ctx.memory.getTaskByKey>>;
        plannerDocument: Awaited<ReturnType<typeof ctx.memory.getTaskDocument>>;
        newComments: ReturnType<typeof newCoordinationComments>;
      }[] = [];
      for (const { control, comments, task } of scannedControls) {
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
          const route = planRoute(planner, comments, params.placement_required);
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
          task,
          plannerDocument,
          newComments,
        });
      }
      const projects: RecordData[] = [];
      for (const { control, comments, task, plannerDocument, newComments } of controls) {
        const controlKey = issueKey(control);
        operation = `assess Jira control ${controlKey}`;
        requireFields(control, ["summary", "description", "status", "parent", teamFieldId]);
        for (const name of ["summary", "description"]) assertSnapshotField(control, name);
        // Placement and Planner requests were routed above. A Planner publication
        // or a changed Jira/GitHub snapshot alone does not start a Coordinator run.
        if (params.placement_required && newComments.length === 0) continue;

        const jiraTeam = teamId(control, teamFieldId);
        const scopeTeam = params.placement_required ? jiraTeam : "";
        const planTeam = record(
          record(plannerDocument?.data)?.validation_manifest,
        )?.control_team_id;
        const team =
          params.placement_required && typeof planTeam === "string" && planTeam.trim()
            ? planTeam
            : jiraTeam;
        const parent = parentKey(control);
        const metadata = record(task?.metadata);
        if (task?.metadata != null && !metadata)
          throw new Error("Invalid coordinator task metadata");
        const previous = metadata?.snapshot_hash;
        if (previous != null && typeof previous !== "string")
          throw new Error("Invalid coordinator task snapshot hash");
        const identity = { control_key: controlKey, team_id: team, team_field_id: teamFieldId };
        if (!parent) {
          const snapshot_hash = fingerprint({}, control, [], teamFieldId, comments);
          if (previous !== snapshot_hash)
            projects.push({
              ...identity,
              snapshot_hash,
              error: "Control ticket has no parent issue",
              new_comments: newComments,
            });
          continue;
        }

        if (params.repository_catalog && !catalogData) {
          operation = "read shared repository catalog";
          catalogData = await readCatalog(ctx.proxy, params.repository_catalog);
        }
        const repoMap = catalogData?.repositories ?? ctx.repos;
        const triageSettings = catalogData?.triage ?? triageCatalogSettings(undefined);
        if (!Object.keys(repoMap).length) throw new Error("Project repository map is unavailable");
        operation = `read Jira parent and children for ${controlKey}`;
        issueKey(parent);
        const parentIssue = await reads.issue(parent, baseFields);
        requireFields(parentIssue, baseFields);
        for (const name of ["summary", "description"]) assertSnapshotField(parentIssue, name);
        const siblings = await reads.search(`parent = "${parent}" ORDER BY key ASC`, [
          ...baseFields,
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
        const children = scopeTeam
          ? epicChildren.filter((issue) => teamId(issue, teamFieldId) === scopeTeam)
          : epicChildren;
        const otherTeamChildren = scopeTeam
          ? epicChildren.filter((issue) => teamId(issue, teamFieldId) !== scopeTeam)
          : [];
        for (const child of children) {
          requireFields(child, ["summary", "status", "description", "priority", "issuetype"]);
          for (const name of ["summary", "description", "priority", "issuetype", "issuelinks"])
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
        operation = `read GitHub PR snapshot for ${controlKey}`;
        const pullRequests = await reads.prSnapshot(
          assessment.allowed_repos,
          executingChildren,
          implementationLabel,
          repoMap,
          delegated,
        );
        const siblingKeys = new Set(siblings.map(issueKey));
        const externalBlockers = new Set(
          children
            .filter((issue) => labels(issue).includes("dev-bot-unclarified"))
            .flatMap((issue) => linkedIssues(issue).blockers)
            .filter((key) => !siblingKeys.has(key)),
        );
        const parkedBlockerStatuses: Record<string, string> = {};
        for (const key of sorted(externalBlockers)) {
          operation = `read parked blocker ${key}`;
          const blocker = await reads.issue(key, ["status"]);
          requireFields(blocker, ["status"]);
          const status = statusName(blocker).trim();
          if (!status) throw new Error(`Missing Jira status for parked blocker ${key}`);
          parkedBlockerStatuses[key] = status;
        }
        const snapshot_hash = fingerprint(
          parentIssue,
          control,
          children,
          teamFieldId,
          comments,
          pullRequests,
          parkedBlockerStatuses,
        );
        const deferredPlacement = new Set(planner_plan.deferred_placement_keys);
        const plannedChildren = children.filter((issue) => !deferredPlacement.has(issueKey(issue)));
        const plan_snapshot = planSnapshot(
          plannedChildren,
          teamFieldId,
          implementationLabel,
          delegated,
          triageSettings.outputLabels,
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
        const ticket_changes = planChanges(previousScope, plan_snapshot, implementationLabel, triageSettings.outputLabels);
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
        if (
          previous !== snapshot_hash ||
          (params.placement_required && newComments.length > 0) ||
          (!params.placement_required && !assessment.state) ||
          planner_reinitialization_required
        ) {
          let resolveIntake: RecordData | undefined;
          let resolveEpicComments: RecordData | undefined;
          const resolveRequest = [...newComments].reverse().find((comment) => isResolveRequest(comment.body));
          if (resolveRequest && botId) {
            const state = record(plannerDocument?.data);
            const resolveSettings = readResolveSettings(comments);
            const published = typeof state?.published_comment_id === "string" ? state.published_comment_id : undefined;
            const watermark = readResolveWatermark(comments, published);
            const firstLine = (resolveRequest.body.trim().split(/\r?\n/)[0] ?? "").replace(/^coordinator:[ \t]*/i, "");
            const target = /^\/coord[ \t]+resolve[ \t]+([A-Z][A-Z0-9_]*-[1-9][0-9]*)[ \t]+all$/i.exec(firstLine)?.[1]?.toUpperCase();
            const questionKeys = new Set<string>();
            for (const value of planner_plan.questions ?? []) {
              const question = record(value);
              if (Array.isArray(question?.ticket_ids))
                for (const key of question.ticket_ids) if (typeof key === "string" && /^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/.test(key) && !/^(?:P|Q)-/.test(key)) questionKeys.add(key);
              if (typeof question?.question === "string")
                for (const key of question.question.match(/\b[A-Z][A-Z0-9_]*-[1-9][0-9]*\b/g) ?? []) if (!/^(?:P|Q)-/.test(key)) questionKeys.add(key);
            }
            const childKeys = new Set(epicChildren.map(issueKey));
            const planKeys = new Set((planner_plan.tickets ?? []).map((ticket) => String(ticket.id ?? "")));
            for (const key of Object.keys(planner_plan.assignments)) planKeys.add(key);
            const externalKeys = new Set([...questionKeys].filter((key) => !childKeys.has(key) && key !== controlKey && key !== parent));
            for (const child of epicChildren)
              if (planKeys.has(issueKey(child)))
                for (const key of linkedIssues(child).blockers) if (!childKeys.has(key) && key !== controlKey && key !== parent) externalKeys.add(key);
            const requested = [
              { key: controlKey, kind: "control" as const, priority: 0, limit: resolveSettings.limits[0] },
              { key: parent, kind: "epic" as const, priority: 1, limit: resolveSettings.limits[1] },
              ...epicChildren.map((child) => ({
                key: issueKey(child), kind: "child" as const,
                priority: questionKeys.has(issueKey(child)) ? 2 : labels(child).includes("dev-bot-unclarified") ? 3 : 5,
                limit: resolveSettings.limits[2],
              })),
              ...sorted(externalKeys).map((key) => ({ key, kind: "external" as const, priority: 4, limit: resolveSettings.limits[3] })),
            ];
            if (target && !requested.some((source) => source.key === target))
              throw new Error(`${target} is outside the resolver's Jira scope`);
            const pages: ResolveSource[] = [];
            for (let offset = 0; offset < requested.length; offset += 6) {
              operation = `read resolver comments for ${controlKey}`;
              pages.push(...await Promise.all(requested.slice(offset, offset + 6).map(async (source) => {
                // The Epic is deliberately bounded to its latest 50 comments.
                // Other sources must be complete so that limits and skipped
                // counts are calculated against all new comments.
                if (source.kind !== "epic") {
                  const all = await reads.comments(source.key);
                  return { ...source, limit: source.key === target ? Number.MAX_SAFE_INTEGER : source.limit,
                           comments: all, total: all.length };
                }
                return { ...source, limit: source.key === target ? 50 : source.limit,
                         ...await reads.latestComments(source.key, 50) };
              })));
            }
            const accountClasses = { ...catalogData?.authorClasses };
            const fullsendAccount = triageSettings.accountId || ctx.instanceEnv.BOT_FULLSEND_JIRA_ACCOUNT_ID;
            if (fullsendAccount && !/^[A-Za-z0-9:_-]{1,128}$/.test(fullsendAccount))
              throw new Error("Invalid Fullsend Jira account ID");
            if (fullsendAccount) accountClasses[fullsendAccount] = "triage";
            const selected = selectResolveComments(pages, watermark, runStartedAt, botId, accountClasses, resolveSettings.limits[4]);
            const fullsendBatches = fullsendBatchProgress(
              controlKey, comments, pages, Object.fromEntries(epicChildren.map((issue) => [issueKey(issue), labels(issue)])),
              botId, fullsendAccount, runStartedAt,
              triageSettings.completionLabel, triageSettings.timeoutHours,
            );
            const externalStatuses: Record<string, string> = {};
            for (const key of sorted(externalKeys)) {
              operation = `read resolver blocker ${key}`;
              const issue = await reads.issue(key, ["status"]);
              requireFields(issue, ["status"]);
              const status = statusName(issue).trim();
              if (!status) throw new Error(`Missing Jira status for resolver issue ${key}`);
              externalStatuses[key] = status;
            }
            const epicPage = pages.find((source) => source.kind === "epic");
            resolveEpicComments = {
              ticket: parent, started_at: runStartedAt, total: epicPage?.total ?? 0,
              comments: selected.comments.filter((comment) => comment.ticket === parent).map((comment) => ({
                id: comment.comment_id, body: comment.body, created: comment.created,
                authorId: comment.author_id, author_name: comment.author, author_type: comment.author_class,
              })),
            };
            resolveIntake = {
              request_comment_id: resolveRequest.id, started_at: runStartedAt, watermark, settings: resolveSettings,
              plan_details: planner_plan.comment_id === state?.published_comment_id ? {
                criteria: Array.isArray(record(state?.plan)?.criteria) ? record(state?.plan)?.criteria : [],
                parking: Array.isArray(record(state?.plan)?.parking) ? record(state?.plan)?.parking : [],
                question_resolutions: Array.isArray(record(state?.plan)?.question_resolutions)
                  ? record(state?.plan)?.question_resolutions : [],
              } : {},
              builtin_triage_verdicts: builtinTriageVerdicts(controlKey, comments, childKeys, runStartedAt),
              fullsend_account_id: fullsendAccount || null,
              fullsend_batches: fullsendBatches,
              epic: resolverIssue(parentIssue, teamFieldId),
              children: epicChildren.map((issue) => resolverIssue(issue, teamFieldId)),
              external_statuses: externalStatuses, ...selected,
            };
          }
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
            new_comments: newComments,
            ...(resolveEpicComments ? { resolve_epic_comments: resolveEpicComments } : {}),
            ...(resolveIntake ? { resolve_intake: resolveIntake } : {}),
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
