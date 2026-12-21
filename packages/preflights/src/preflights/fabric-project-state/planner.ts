// Planner request detection reads only the lightweight request receipt in
// Jira comments. The current plan and routing data come from the validated
// planner-plan-v1 Bot Memory task document; old YAML/JSON comment payloads
// are ignored.

import type { ProjectReposMap } from "../../shared/repos.js";
import { delegatedImplementation } from "./delegated-implementation.js";
import { mcpDescription } from "./mcp.js";
import { descriptionText, planDigest, plannerTicketSnapshot } from "./plan.js";
import { issueKey } from "./reads.js";
import {
  COMPLETE,
  type CommentRecord,
  field,
  HUMAN_ONLY,
  isPlanningTicket,
  isPlanRepoLabel,
  isStartedAgentWork,
  keyOf,
  labels,
  parentKey,
  plannerFocus,
  plannerReceipt,
  type RecordData,
  record,
  requiresPlacement,
  statusName,
  teamId,
} from "./snapshot.js";

const PHASE = /^phase:\d{2}$/;
const PROPOSAL_ID = /^P-[1-9][0-9]*$/;
const REMOVED_ID = /^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/;
const PLAN_TICKET_LABEL = "plan-ticket:";
const COMMENT_ID = /^[1-9][0-9]*$/;
const CONTROL_KEY = /^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/;
const JIRA_REFERENCE = /(?<![A-Za-z0-9_/-])([A-Z][A-Z0-9_]+-\d+(?:-\d+)*)(?![A-Za-z0-9_/-])/;

function refinementSearchText(description: string): string {
  // The Jira Markdown converter splits automatic issue links into their own
  // nodes, and the MCP search response flattens them with line separators.
  if (["\n", "`", "[", "*", "_", "<"].some((mark) => description.includes(mark)))
    return description;
  return description.split(JIRA_REFERENCE).filter(Boolean).join("\n").trim();
}

function ticketSnapshot(value: unknown): Record<string, RecordData> | undefined {
  const candidate = record(value);
  if (!candidate) return undefined;
  const snapshot: Record<string, RecordData> = {};
  for (const [key, rawTicket] of Object.entries(candidate)) {
    const ticket = record(rawTicket);
    if (!ticket) return undefined;
    snapshot[key] = ticket;
  }
  return snapshot;
}

/** The planner routing state read from Bot Memory task_document_get. */
export type PlannerPlan = {
  comment_id: string | null;
  assignments: RecordData;
  current: boolean;
  applied?: boolean;
  input_snapshot_hash: unknown;
  current_snapshot_hash: string;
  plan_version?: unknown;
  diff?: unknown[];
  questions?: unknown[];
  assumptions?: unknown[];
  tickets?: RecordData[];
  excluded_ticket_keys?: string[];
  deferred_placement_keys?: string[];
  parking?: RecordData[];
  state_missing?: boolean;
  reinitialization_required?: boolean;
  reinitialization_action_id?: string;
};

/** The planner route the workflow agent receives: one unanswered request. */
export type PlannerRequest = { control_key: string; comment_id: string; parent_key: string };

/** Validate the stored plan projection against all direct Epic child tickets. */
export function currentPlannerPlan(
  document: unknown,
  controlKey: string,
  children: readonly RecordData[],
  teamFieldId: string,
  repos: ProjectReposMap,
  controlTeamId = "",
  placementEnabled = false,
  comments: readonly CommentRecord[] = [],
): PlannerPlan {
  const expected = new Set(children.map((issue) => issueKey(issue)));
  let currentHash = planDigest(plannerTicketSnapshot(children, teamFieldId));
  const empty = (): PlannerPlan => ({
    comment_id: null,
    assignments: {},
    current: false,
    input_snapshot_hash: null,
    current_snapshot_hash: currentHash,
  });
  const state = record(document);
  if (
    state?.schema_version !== 1 ||
    state.status !== "published" ||
    state.task_key !== controlKey ||
    state.control_key !== controlKey ||
    typeof state.parent_key !== "string" ||
    typeof state.request_comment_id !== "string" ||
    !COMMENT_ID.test(state.request_comment_id) ||
    typeof state.published_comment_id !== "string" ||
    !COMMENT_ID.test(state.published_comment_id) ||
    typeof state.plan_version !== "number" ||
    !Number.isSafeInteger(state.plan_version) ||
    typeof state.input_snapshot_hash !== "string"
  )
    return empty();
  const validationManifest = record(state.validation_manifest);
  const placementRequired = placementEnabled && validationManifest?.placement_required === true;
  const splitRecommendations = record(validationManifest?.split_recommendations) ?? {};
  const plan = record(state.plan);
  const sourceSnapshot = ticketSnapshot(state.ticket_snapshot);
  if (
    !plan ||
    !sourceSnapshot ||
    plan.schema_version !== 1 ||
    plan.plan_version !== state.plan_version ||
    plan.epic_key !== state.parent_key ||
    plan.input_snapshot_hash !== state.input_snapshot_hash ||
    planDigest(sourceSnapshot) !== state.input_snapshot_hash
  )
    return empty();
  const planTickets = Array.isArray(plan.tickets)
    ? plan.tickets.map(record).filter((item): item is RecordData => item !== undefined)
    : [];
  const byId = new Map(planTickets.map((ticket) => [String(ticket.id ?? ""), ticket]));
  // Parked tickets leave the executable DAG but stay in inventory (R-D2): drop
  // them from assignments and the expected-id set, matching the Python
  // `current_planner_plan` (`plan_ids - parked`, keyed on `ticket_id`).
  const parking = Array.isArray(plan.parking) ? plan.parking : [];
  const parked = new Set(parking.map((entry) => String(record(entry)?.ticket_id ?? "")));
  if ([...parked].some((key) => !key || !byId.has(key))) return empty();
  const phaseCache = new Map<string, number>();
  const phaseOf = (id: string, visiting = new Set<string>()): number => {
    const cached = phaseCache.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 1;
    const next = new Set(visiting);
    next.add(id);
    const ticket = byId.get(id);
    const dependencies = Array.isArray(ticket?.dependencies) ? ticket.dependencies.map(String) : [];
    const phase =
      1 +
      Math.max(
        0,
        ...dependencies
          .filter((dependency) => byId.has(dependency))
          .map((dependency) => phaseOf(dependency, next)),
      );
    phaseCache.set(id, phase);
    return phase;
  };
  const assignments: RecordData = {};
  const excluded = new Set<string>();
  for (const ticket of planTickets) {
    const id = String(ticket.id ?? "");
    const routing = record(ticket.routing);
    if (!id || !routing) continue;
    if (routing.lane === "excluded") {
      if (
        !expected.has(id) ||
        ticket.action !== "keep" ||
        !Array.isArray(ticket.criterion_ids) ||
        ticket.criterion_ids.length !== 0 ||
        !Array.isArray(ticket.dependencies) ||
        ticket.dependencies.length !== 0 ||
        ticket.parent_id ||
        routing.repository != null ||
        routing.agent != null ||
        typeof routing.reason !== "string" ||
        !routing.reason.trim()
      )
        return empty();
      excluded.add(id);
      continue;
    }
    if (parked.has(id)) continue;
    assignments[id] = {
      phase: `phase:${String(phaseOf(id)).padStart(2, "0")}`,
      repository: routing.repository ?? "",
      lane: routing.lane,
      ...(routing.lane === "agent" && routing.agent ? { agent: routing.agent } : {}),
      dependencies: Array.isArray(ticket.dependencies) ? ticket.dependencies.map(String) : [],
      criterion_ids: Array.isArray(ticket.criterion_ids) ? ticket.criterion_ids : [],
      definition_of_done: Array.isArray(ticket.definition_of_done) ? ticket.definition_of_done : [],
      touched_modules: Array.isArray(ticket.touched_modules) ? ticket.touched_modules : [],
    };
  }
  const appliedPlanDigest = planDigest({
    input_snapshot_hash: state.input_snapshot_hash,
    input_ticket_snapshot: sourceSnapshot,
    ticket_assignments: assignments,
    plan_version: state.plan_version,
    diff: plan.diff ?? [],
    questions: plan.questions ?? [],
    question_resolutions: plan.question_resolutions ?? [],
    assumptions: plan.assumptions ?? [],
    tickets: planTickets,
  });
  const applicationMarker = `Coordinator plan application: ${state.published_comment_id} ${appliedPlanDigest}`;
  const appliedMarker = new RegExp(`^Coordinator plan applied: ${appliedPlanDigest} [0-9a-f]{64}$`);
  const botLines = new Set(
    comments
      .filter((comment) => comment.botAuthor === true)
      .flatMap((comment) => comment.body.split(/\r?\n/)),
  );
  const applied =
    botLines.has(applicationMarker) && [...botLines].some((line) => appliedMarker.test(line));
  const proposals = new Set(
    planTickets.map((ticket) => String(ticket.id ?? "")).filter((id) => PROPOSAL_ID.test(id)),
  );
  const removed = new Set(
    planTickets
      .filter((ticket) => ticket.action === "remove_from_epic")
      .map((ticket) => String(ticket.id ?? ""))
      .filter((id) => REMOVED_ID.test(id)),
  );
  const planningKeys = new Set(children.filter(isPlanningTicket).map(issueKey));
  const placementTeams = record(validationManifest?.placement_teams);
  const deferredAtDraft = new Set(
    Array.isArray(validationManifest?.deferred_placement_keys)
      ? validationManifest.deferred_placement_keys
      : [],
  );
  const deferred = new Set<string>();
  if (placementRequired) {
    for (const child of children) {
      const key = issueKey(child);
      if (Object.hasOwn(sourceSnapshot, key)) continue;
      if (deferredAtDraft.has(key)) {
        deferred.add(key);
        continue;
      }
      if (!planningKeys.has(key) || !requiresPlacement(child)) continue;
      const repositories = labels(child).filter(isPlanRepoLabel);
      const team = teamId(child, teamFieldId);
      const repository = repositories[0]?.slice(5) ?? "";
      if (
        !team ||
        repositories.length !== 1 ||
        !Object.hasOwn(repos, repository) ||
        (placementTeams && !Object.hasOwn(record(placementTeams[repository]) ?? {}, team))
      )
        deferred.add(key);
    }
  }
  const generated = new Map<string, string>();
  for (const child of children) {
    const key = issueKey(child);
    if (Object.hasOwn(sourceSnapshot, key) || deferred.has(key)) continue;
    for (const label of labels(child)) {
      if (!label.startsWith(PLAN_TICKET_LABEL)) continue;
      const proposalId = label.slice(PLAN_TICKET_LABEL.length);
      if (!proposals.has(proposalId)) continue;
      const marker = `Coordinator proposal: ${controlKey}#${state.published_comment_id} ${proposalId}`;
      if (
        planningKeys.has(key) ||
        descriptionText(mcpDescription(field(child, "description")))
          .split(/\r?\n/)
          .includes(marker)
      )
        generated.set(proposalId, key);
    }
  }
  const generatedKeys = new Set(generated.values());
  const originalChildren = children.filter((child) => {
    const key = issueKey(child);
    return (
      !generatedKeys.has(key) &&
      !deferred.has(key) &&
      (Object.hasOwn(sourceSnapshot, key) || planningKeys.has(key))
    );
  });
  const originalByKey = new Map(originalChildren.map((issue) => [issueKey(issue), issue]));
  const originalKeys = new Set(originalByKey.keys());
  const liveSnapshot = plannerTicketSnapshot(originalChildren, teamFieldId);
  currentHash = planDigest(liveSnapshot);
  const expectedPlanIds = new Set([...originalKeys, ...proposals, ...removed]);
  for (const key of excluded) expectedPlanIds.delete(key);
  for (const key of parked) expectedPlanIds.delete(key);
  const assignmentKeys = Object.keys(assignments);
  let valid =
    assignmentKeys.length === expectedPlanIds.size &&
    assignmentKeys.every((key) => expectedPlanIds.has(key));
  const snapshotKeys = Object.keys(sourceSnapshot);
  valid =
    valid &&
    snapshotKeys.length === new Set([...originalKeys, ...removed]).size &&
    snapshotKeys.every((key) => originalKeys.has(key) || removed.has(key));
  const plannedDependencies = (id: string): Set<string> => {
    const assignment = record(assignments[id]);
    const dependencies = Array.isArray(assignment?.dependencies)
      ? assignment.dependencies.map(String)
      : [];
    return new Set(
      dependencies
        .map((dependency) => generated.get(dependency) ?? dependency)
        .filter((dependency) => expected.has(dependency)),
    );
  };
  const finishedKeys = new Set(
    children.filter((issue) => COMPLETE.has(statusName(issue).toLowerCase())).map(issueKey),
  );
  for (const key of originalKeys) {
    if (applied && finishedKeys.has(key)) continue;
    const source = record(sourceSnapshot[key]);
    const live = record(liveSnapshot[key]);
    const planned = byId.get(key);
    if (!source || !live) {
      valid = false;
      continue;
    }
    const normalized = { ...source };
    const issue = originalByKey.get(key);
    if (applied && issue && isStartedAgentWork(issue, record(assignments[key]))) {
      normalized.assignee = live.assignee;
    }
    if (
      planned &&
      !parked.has(key) &&
      (planned.action === "refine" || planned.action === "split")
    ) {
      if (typeof planned.summary === "string") normalized.summary = planned.summary.trim();
      if (typeof planned.description === "string") {
        const description = planned.description.trim();
        normalized.description =
          live.description === refinementSearchText(description) ? live.description : description;
      }
    }
    const stableFields = [
      "summary",
      "description",
      "priority",
      "issue_type",
      "team_id",
      "assignee",
      "related",
    ];
    if (
      stableFields.some(
        (field) =>
          JSON.stringify(normalized[field] ?? null) !== JSON.stringify(live[field] ?? null),
      )
    )
      valid = false;
    if (placementRequired && !excluded.has(key) && !parked.has(key)) {
      const issue = originalByKey.get(key);
      const assignment = record(assignments[key]);
      const split = record(splitRecommendations[key]);
      if (issue && split) {
        const assigned = record(split.assignment)?.repos;
        const liveRepos = labels(issue)
          .filter(isPlanRepoLabel)
          .map((label) => label.slice(5))
          .sort();
        if (
          !Array.isArray(assigned) ||
          JSON.stringify([...assigned].sort()) !== JSON.stringify(liveRepos) ||
          assignment?.lane !== "human" ||
          assignment.repository !== ""
        )
          valid = false;
      } else if (issue && requiresPlacement(issue)) {
        const repos = labels(issue).filter(isPlanRepoLabel);
        if (repos.length !== 1 || repos[0] !== `repo:${assignment?.repository}`) valid = false;
      } else if (issue && labels(issue).includes(HUMAN_ONLY) && assignment?.lane !== "human") {
        valid = false;
      }
    }
    const sourceBlockers = new Set(
      Array.isArray(source.blockers) ? source.blockers.map(String) : [],
    );
    const liveBlockers = new Set(Array.isArray(live.blockers) ? live.blockers.map(String) : []);
    const allowedBlockers = new Set([...sourceBlockers, ...plannedDependencies(key)]);
    if (
      (applied &&
        [...plannedDependencies(key)].some(
          (blocker) => !finishedKeys.has(blocker) && !liveBlockers.has(blocker),
        )) ||
      [...sourceBlockers].some((blocker) => !liveBlockers.has(blocker)) ||
      [...liveBlockers].some((blocker) => !allowedBlockers.has(blocker))
    )
      valid = false;
  }
  for (const key of removed)
    if (!originalKeys.has(key) && !Object.hasOwn(sourceSnapshot, key)) valid = false;
  for (const [ticketId, assignment] of Object.entries(assignments)) {
    const item = record(assignment);
    const original = originalByKey.get(ticketId);
    if (
      Array.isArray(item?.dependencies) &&
      item.dependencies.some((key) => excluded.has(String(key)))
    )
      return empty();
    const noRepository =
      placementRequired &&
      original &&
      (Object.hasOwn(splitRecommendations, ticketId) || !requiresPlacement(original)) &&
      item?.lane === "human" &&
      item.repository === "";
    if (
      !item ||
      !PHASE.test(String(item.phase ?? "")) ||
      typeof item.repository !== "string" ||
      (!Object.hasOwn(repos, item.repository) && !noRepository) ||
      !["agent", "human"].includes(String(item.lane ?? ""))
    ) {
      valid = false;
      break;
    }
    const source = record(sourceSnapshot[ticketId]);
    const route = delegatedImplementation(repos, item.repository);
    const delegation = route?.team_id === source?.team_id ? route : undefined;
    if (item.lane === "agent" && (delegation || (placementRequired && item.agent !== undefined))) {
      const savedRoutes = record(validationManifest?.delegated_implementations);
      const saved =
        savedRoutes && Object.hasOwn(savedRoutes, item.repository)
          ? record(savedRoutes[item.repository])
          : undefined;
      if (
        !delegation ||
        source?.assignee ||
        item.agent !== delegation.agent ||
        saved?.agent !== delegation.agent ||
        saved.team_id !== delegation.team_id ||
        saved.label !== delegation.label
      )
        valid = false;
      continue;
    }
    if (
      source &&
      item.lane === "agent" &&
      controlTeamId &&
      String(source.team_id ?? "") !== controlTeamId
    ) {
      valid = false;
      break;
    }
  }
  const mappedAssignments: RecordData = {};
  for (const [planId, raw] of Object.entries(assignments)) {
    if (removed.has(planId) && !expected.has(planId)) continue;
    const item = record(raw);
    if (!item) continue;
    mappedAssignments[generated.get(planId) ?? planId] = {
      ...item,
      dependencies: Array.isArray(item.dependencies)
        ? item.dependencies.map(
            (dependency) => generated.get(String(dependency)) ?? String(dependency),
          )
        : [],
    };
  }
  return {
    comment_id: state.published_comment_id,
    assignments: mappedAssignments,
    current: valid,
    ...(applied ? { applied: true } : {}),
    input_snapshot_hash: state.input_snapshot_hash,
    current_snapshot_hash: state.input_snapshot_hash,
    plan_version: state.plan_version,
    diff: Array.isArray(plan.diff) ? plan.diff : [],
    questions: Array.isArray(plan.questions) ? plan.questions : [],
    assumptions: Array.isArray(plan.assumptions) ? plan.assumptions : [],
    tickets: planTickets,
    ...(excluded.size ? { excluded_ticket_keys: [...excluded].sort() } : {}),
    ...(deferred.size ? { deferred_placement_keys: [...deferred].sort() } : {}),
    parking: Array.isArray(plan.parking)
      ? plan.parking.map(record).filter((item): item is RecordData => item !== undefined)
      : [],
  };
}

/**
 * Recover a prepared publication before considering the latest Planner
 * command. An acknowledged or suppressed latest command leaves no route.
 */
export function pendingPlannerRequest(
  control: RecordData,
  comments: readonly CommentRecord[],
  controlLabel: string,
  suppressedCommentIds: ReadonlySet<string> = new Set(),
  plannerDocument?: unknown,
): PlannerRequest | null {
  const parent = parentKey(control);
  if (!parent || !labels(control).includes(controlLabel)) return null;
  const controlKey = keyOf(control);
  const state = record(plannerDocument);
  const handled = new Set<string>();
  let recoveryRequestId: string | undefined;
  for (const comment of comments) {
    const requestId = plannerReceipt(comment);
    if (!requestId) continue;
    const lines = comment.body
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const publicationInput = /^Planner publication input: ([0-9a-f]{64})$/.exec(
      lines.at(-2) ?? "",
    )?.[1];
    const matchesDraft =
      publicationInput !== undefined &&
      state?.control_key === controlKey &&
      state.task_key === controlKey &&
      state.request_comment_id === requestId &&
      state.publication_input === publicationInput;
    if (
      matchesDraft &&
      state?.status === "prepared" &&
      state.schema_version === 1 &&
      state.parent_key === parent &&
      comment.botAuthor === true &&
      COMMENT_ID.test(comment.id)
    ) {
      recoveryRequestId = requestId;
    }
    // An input-bound Jira comment only completes a request after Bot Memory
    // commits this publication. A superseded writer can still post a candidate.
    if (
      !publicationInput ||
      (matchesDraft && state?.status === "published" && state.published_comment_id === comment.id)
    ) {
      handled.add(requestId);
    }
  }
  const isCommand = (comment: CommentRecord) =>
    COMMENT_ID.test(comment.id) && plannerFocus(comment) !== null;
  const recovery = comments.find(
    (comment) => comment.id === recoveryRequestId && isCommand(comment),
  );
  const request = recovery ?? [...comments].reverse().find(isCommand);
  if (!request || (!recovery && (handled.has(request.id) || suppressedCommentIds.has(request.id))))
    return null;
  if (!CONTROL_KEY.test(controlKey))
    throw new Error("Invalid control ticket key or planner comment ID");
  return { control_key: controlKey, comment_id: request.id, parent_key: parent };
}
