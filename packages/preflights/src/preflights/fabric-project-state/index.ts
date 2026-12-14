import { z } from "zod";
import { definePreflight } from "../../core/registry.js";
import { thrownMessage } from "../../core/results.js";
import { createBlockedRetry } from "../../shared/blocked-retry.js";
import type { PreflightRunContext } from "../../shared/run-context.js";
import { pyTruthy } from "../jira-common/shapes.js";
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
});

const PHASE = /^phase:\d{2}$/;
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
  return comments
    .filter(isCoordinationFeedback)
    .filter(({ id }) => !processedIds.has(id))
    .map(({ id, body, created }) => ({ id, body, created }));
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
  if (proposal === -1) return { placement };
  const command = comments
    .slice(proposal + 1)
    .reverse()
    .find(isPlacementCommand);
  if (!command) return undefined;
  const operationId = `${requestId}-${command.id}`;
  const ready = `placement-ready-${operationId}`;
  const rejected = `placement-result-${operationId}`;
  const result = comments
    .slice(comments.indexOf(command) + 1)
    .reverse()
    .map(placementMarker)
    .find((marker) => marker === ready || marker === rejected);
  if (result === ready) return { planner };
  if (result === rejected) return undefined;
  return { placement: { ...placement, request_comment_id: command.id } };
}

// Placement offers can fail before either Jira or Bot Memory records the outcome.
const placementOffers = new Map<string, number>();

function placementRetry(
  instanceId: string,
  route: PlanRoute,
  minutes: number | undefined,
): { waiting: boolean; onSandboxProvisioned?: () => void } {
  if (!("placement" in route) || minutes === undefined) return { waiting: false };
  const { control_key, plan_comment_id, request_comment_id } = route.placement;
  const key = JSON.stringify([instanceId, control_key, plan_comment_id, request_comment_id]);
  const now = Date.now();
  for (const [offer, expiry] of placementOffers) {
    if (expiry <= now) placementOffers.delete(offer);
  }
  if (placementOffers.has(key)) return { waiting: true };
  return {
    waiting: false,
    onSandboxProvisioned: () => placementOffers.set(key, Date.now() + minutes * 60_000),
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

function assess(
  control: RecordData,
  children: readonly RecordData[],
  repoMap: PreflightRunContext["repos"],
  params: z.infer<typeof input>,
  team: string,
  teamFieldId: string,
  plannerPlan: PlannerPlan,
  delegated: IssueDelegations,
) {
  const controlLabels = labels(control);
  const state = controlLabels.filter((label) => COORD_STATES.has(label));
  const gaps: string[] = [];
  if (state.length > 1) gaps.push("Control ticket has multiple coordinator state labels");
  if (controlLabels.some((label) => PHASE.test(label)))
    gaps.push("Phase labels belong on implementation tickets, not the control ticket");
  if (controlLabels.includes(params.implementationLabel))
    gaps.push("Control ticket has the implementation bot label");
  const placementChildren = params.placement_required
    ? children.filter(requiresPlacement)
    : children;
  const allowed = params.placement_required
    ? new Set(placementChildren.flatMap((issue) => [...repoNames(labels(issue))]))
    : repoNames(controlLabels);
  if (!params.placement_required && !allowed.size)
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
  const phases = new Map<string, Ticket[]>();
  const complete = (ticket: Ticket) => COMPLETE.has(ticket.status.toLowerCase());
  for (const ticket of tickets) {
    if (params.placement_required && complete(ticket)) continue;
    const phase = ticket.phase_labels[0];
    if (ticket.phase_labels.length === 0) gaps.push(`${ticket.key} has no phase label`);
    else if (ticket.phase_labels.length > 1) gaps.push(`${ticket.key} has multiple phase labels`);
    else {
      const phaseTickets = phases.get(phase) ?? [];
      phaseTickets.push(ticket);
      phases.set(phase, phaseTickets);
    }
  }
  if (!phases.has("phase:01") && (!params.placement_required || !tickets.some(complete)))
    gaps.push("No direct Epic child has phase:01");
  if (cyclicDependencies(tickets, byKey))
    gaps.push("Implementation ticket dependency links form a cycle");
  const current = sorted(phases.keys()).find((phase) =>
    (phases.get(phase) ?? []).some((ticket) => !complete(ticket)),
  );

  const waiting: string[] = [];
  const blocked_tickets: { key: string; reasons: string[] }[] = [];
  const ready: { key: string; repo_candidates: string[] }[] = [];
  if (current && !gaps.length && (team || !params.placement_required)) {
    const humanOnly = new Set(
      children.filter((issue) => labels(issue).includes(HUMAN_ONLY)).map(issueKey),
    );
    for (const ticket of phases.get(current) ?? []) {
      if (
        complete(ticket) ||
        ticket.implementation_labeled ||
        (params.placement_required && humanOnly.has(ticket.key))
      )
        continue;
      if (
        ticket.blockers.some((key) => {
          const blocker = byKey.get(key);
          return !blocker || !complete(blocker);
        })
      ) {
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
    if (!ctx.proxy)
      return { status: "error", content: `${id}: Jira/GitHub proxy route is not wired` };
    let operation = "initialize gateway reads";
    try {
      const reads = createProjectReads(ctx.proxy);
      const { project, controlLabel, implementationLabel, teamFieldId } = params;
      const blockedRetry = createBlockedRetry(ctx.instanceId, id, params.blocked_retry_minutes);
      operation = "search Jira controls";
      const candidates = await reads.search(
        `project = "${project}" AND labels = "${controlLabel}" ORDER BY key ASC`,
        ["key"],
      );
      let botId: string | undefined;
      // Read every candidate's lightweight Jira control and comments first.
      // This lets a planner command on a later control preempt coordination
      // before any Bot Memory task/document reads or repository assessment.
      const scannedControls: {
        control: RecordData;
        comments: CommentRecord[];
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
        // Recheck the live issue before fetching comments. Closed controls
        // can keep their labels and Jira search can return stale candidates.
        if (
          !labels(control).includes(controlLabel) ||
          COMPLETE.has(statusName(control).toLowerCase())
        )
          continue;
        if (!botId) {
          operation = "verify Jira bot account";
          botId = await reads.botAccountId();
        }
        operation = `read Jira comments for ${controlKey}`;
        const comments = issueComments(await reads.comments(controlKey), botId);
        scannedControls.push({ control, comments });
      }

      // Most controls can route immediately from comments. If bot comments
      // show earlier plan activity, defer that route until the task/document
      // check below can enforce the explicit missing-state recovery gate.
      // Controls whose request the blocked-retry gate paces here must not be
      // re-offered by that later route, so their keys are remembered.
      const pacedPlannerControls = new Set<string>();
      for (const { control, comments } of scannedControls) {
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
          const { waiting, onSandboxProvisioned } = placementRetry(
            ctx.instanceId,
            route,
            params.blocked_retry_minutes,
          );
          let paced = waiting;
          if ("planner" in route && blockedRetry) {
            operation = `read coordinator task for ${issueKey(control)}`;
            const task = await ctx.memory.getTaskByKey(issueKey(control), {
              scopeByInstance: true,
              sourceType: "jira",
            });
            if (task && task.instance_id !== ctx.instanceId)
              throw new Error("Memory returned a task outside this instance");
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
      }[] = [];
      for (const { control, comments } of scannedControls) {
        const controlKey = issueKey(control);
        operation = `read coordinator task for ${controlKey}`;
        const task = await ctx.memory.getTaskByKey(controlKey, {
          scopeByInstance: true,
          sourceType: "jira",
        });
        if (task && task.instance_id !== ctx.instanceId)
          throw new Error("Memory returned a task outside this instance");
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
            const { waiting, onSandboxProvisioned } = placementRetry(
              ctx.instanceId,
              route,
              params.blocked_retry_minutes,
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
        if (
          !planner &&
          blockedRequestCommentId &&
          newCoordinationComments(
            controlKey,
            coordinationComments,
            taskMetadata?.processed_comment_ids,
          ).length === 0
        )
          continue;
        controls.push({ control, comments: coordinationComments, task, plannerDocument });
      }
      const projects: RecordData[] = [];
      for (const { control, comments, task, plannerDocument } of controls) {
        const controlKey = issueKey(control);
        operation = `assess Jira control ${controlKey}`;
        requireFields(control, ["summary", "description", "status", "parent", teamFieldId]);
        for (const name of ["summary", "description"]) assertSnapshotField(control, name);
        const planTeam = record(
          record(plannerDocument?.data)?.validation_manifest,
        )?.control_team_id;
        const team =
          params.placement_required && typeof planTeam === "string" && planTeam.trim()
            ? planTeam
            : teamId(control, teamFieldId);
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
              new_comments: newCoordinationComments(
                controlKey,
                comments,
                metadata?.processed_comment_ids,
              ),
            });
          continue;
        }

        operation = `read Jira parent and children for ${controlKey}`;
        if (!Object.keys(ctx.repos).length)
          throw new Error("Project repository map is unavailable");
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
          "updated",
          "priority",
          "issuetype",
          teamFieldId,
        ]);
        const excludedControlKeys = new Set<string>();
        const children = siblings.filter((issue) => {
          if (keyOf(issue) === controlKey) return false;
          const actualParent = parentKey(issue);
          if (!actualParent)
            throw new Error(`Missing parent field on Jira search result ${issueKey(issue)}`);
          if (actualParent !== parent) return false;
          if (labels(issue).includes(controlLabel)) {
            excludedControlKeys.add(issueKey(issue));
            return false;
          }
          return true;
        });
        for (const child of children) {
          requireFields(child, [
            "summary",
            "status",
            "updated",
            "description",
            "priority",
            "issuetype",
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
          ctx.repos,
          team,
          params.placement_required,
        );
        const delegated = new Map(
          children.map((issue) => [
            issueKey(issue),
            issueDelegation(issue, teamFieldId, ctx.repos),
          ]),
        );
        const assessment = assess(
          control,
          children,
          ctx.repos,
          params,
          team,
          teamFieldId,
          planner_plan,
          delegated,
        );
        if (
          siblings.some(
            (issue) =>
              issueKey(issue) !== controlKey &&
              parentKey(issue) === parent &&
              labels(issue).includes(controlLabel) &&
              (params.placement_required || teamId(issue, teamFieldId) === team) &&
              !COMPLETE.has(statusName(issue).toLowerCase()),
          )
        ) {
          assessment.gaps.push("Parent has multiple same-Team control tickets");
          assessment.ready = [];
        }
        operation = `read GitHub PR snapshot for ${controlKey}`;
        const pullRequests = await reads.prSnapshot(
          assessment.allowed_repos,
          children,
          implementationLabel,
          ctx.repos,
          delegated,
        );
        const snapshot_hash = fingerprint(
          parentIssue,
          control,
          children,
          teamFieldId,
          comments,
          pullRequests,
        );
        const plan_snapshot = planSnapshot(children, teamFieldId, implementationLabel, delegated);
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
        const ticket_changes = planChanges(previousScope, plan_snapshot, implementationLabel);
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
        if (previous !== snapshot_hash || !assessment.state || planner_reinitialization_required) {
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
            new_comments: newCoordinationComments(
              controlKey,
              comments,
              metadata?.processed_comment_ids,
            ),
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
