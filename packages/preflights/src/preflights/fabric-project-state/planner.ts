// Planner-owned plan routing for the Fabric project coordinator preflight,
// ported from project_coordinator.py at Fabric d62cc55 (planner-owned
// coordinator plans). The preflight answers one `PLANNER: /coord plan`
// control-ticket comment per run and short-circuits the scan with a planner
// route before any memory read or project assessment.
//
// RUNNER HANDOFF (coordinated with Fabric #191): upstream, the Python
// preflight writes data/planner-requests/<KEY>-<COMMENT>.json with
// {control_label, parent_key, docs_base, docs_glob} into a working directory
// shared with the workflow agent, and the sandbox planner reads it back. The
// Rehor dispatcher preflight cannot share that filesystem with the agent
// sandbox, so this port keeps only the legacy top-level payload
// {"planner": {control_key, comment_id, parent_key}} and performs no file
// write. The Fabric companion change makes the sandbox side self-sufficient:
// it binds the routed parent_key to a live Jira read (same staleness checks
// planner.py applies today) and derives the docs settings from trusted
// runner env (BOT_PLANNER_DOCS_*), so docs settings never travel through
// the start prompt.

import { planDigest, plannerTicketSnapshot } from "./plan.js";
import { issueKey } from "./reads.js";
import {
  type CommentRecord,
  keyOf,
  labels,
  parentKey,
  plannerCoordination,
  plannerFocus,
  plannerReceipt,
  type RecordData,
  record,
} from "./snapshot.js";

const PHASE = /^phase:\d{2}$/;
const PROPOSAL_ID = /^P-[1-9][0-9]*$/;
const REMOVED_ID = /^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/;
const PLAN_TICKET_LABEL = "plan-ticket:";
const APPLICATION_PREFIX = "Coordinator plan application:";
// Comment ids are positive decimals without a sign or leading zeros; control
// keys use the strict uppercase project shape planner_request_path enforces.
const COMMENT_ID = /^[1-9][0-9]*$/;
const CONTROL_KEY = /^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/;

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

/** The newest planner assignment block and whether it covers current tickets. */
export type PlannerPlan = {
  comment_id: string | null;
  assignments: RecordData;
  current: boolean;
  input_snapshot_hash: unknown;
  current_snapshot_hash: string;
  plan_version?: unknown;
  diff?: unknown[];
  questions?: unknown[];
  assumptions?: unknown[];
  tickets?: RecordData[];
};

/** The planner route the workflow agent receives: one unanswered request. */
export type PlannerRequest = { control_key: string; comment_id: string; parent_key: string };

/**
 * project_coordinator.current_planner_plan: only the NEWEST planner receipt
 * counts, however invalid — an unreadable or stale newest block means the
 * coordinator must ask for a fresh plan, not fall back to an older one.
 */
export function currentPlannerPlan(
  comments: readonly CommentRecord[],
  children: readonly RecordData[],
  teamFieldId: string,
  repositoryNames: ReadonlySet<string>,
): PlannerPlan {
  const expected = new Set(children.map((issue) => issueKey(issue)));
  let currentHash = planDigest(plannerTicketSnapshot(children, teamFieldId));
  const stale = (comment: CommentRecord): PlannerPlan => ({
    comment_id: comment.id,
    assignments: {},
    current: false,
    input_snapshot_hash: null,
    current_snapshot_hash: currentHash,
  });
  for (const comment of [...comments].reverse()) {
    if (!plannerReceipt(comment)) continue;
    const proposal = plannerCoordination(comment);
    if (!proposal) return stale(comment);
    const marker = `${APPLICATION_PREFIX} ${comment.id} ${planDigest(proposal)}`;
    const applying = comments.some(
      (item) => item.botAuthor === true && item.body.split(/\r?\n/).includes(marker),
    );
    const assignments = record(proposal.ticket_assignments);
    const planTickets = Array.isArray(proposal.tickets)
      ? proposal.tickets.map(record).filter((item): item is RecordData => item !== undefined)
      : [];
    const proposals = new Set(
      planTickets.map((ticket) => String(ticket.id ?? "")).filter((key) => PROPOSAL_ID.test(key)),
    );
    const removed = new Set(
      planTickets
        .filter((ticket) => ticket.action === "remove_from_epic")
        .map((ticket) => String(ticket.id ?? ""))
        .filter((key) => REMOVED_ID.test(key)),
    );
    const generated = new Map<string, string>();
    for (const child of children) {
      for (const label of labels(child)) {
        if (label.startsWith(PLAN_TICKET_LABEL))
          generated.set(label.slice(PLAN_TICKET_LABEL.length), issueKey(child));
      }
    }
    const generatedKeys = new Set(generated.values());
    const originalChildren = children.filter((child) => !generatedKeys.has(issueKey(child)));
    const originalKeys = new Set(originalChildren.map((issue) => issueKey(issue)));
    const rawInputSnapshot = record(proposal.input_ticket_snapshot);
    const inputSnapshot = rawInputSnapshot ? ticketSnapshot(rawInputSnapshot) : undefined;
    const liveSnapshot = plannerTicketSnapshot(originalChildren, teamFieldId);
    currentHash = planDigest(liveSnapshot);
    const expectedPlanIds = new Set([...originalKeys, ...proposals, ...removed]);
    const keys = assignments ? Object.keys(assignments) : [];
    let valid =
      assignments != null &&
      keys.length === expectedPlanIds.size &&
      keys.every((key) => expectedPlanIds.has(key));
    if (rawInputSnapshot) {
      if (!inputSnapshot) {
        valid = false;
      } else {
        const sourceKeys = Object.keys(inputSnapshot);
        const expectedSourceKeys = new Set([...originalKeys, ...removed]);
        valid =
          valid &&
          sourceKeys.length === expectedSourceKeys.size &&
          sourceKeys.every((key) => expectedSourceKeys.has(key)) &&
          planDigest(inputSnapshot) === proposal.input_snapshot_hash;
        const ticketById = new Map(planTickets.map((ticket) => [String(ticket.id ?? ""), ticket]));
        for (const key of originalKeys) {
          const source = inputSnapshot[key];
          const live = record(liveSnapshot[key]);
          if (!source || !live) {
            valid = false;
            continue;
          }
          const assignment = record(assignments?.[key]);
          const planned = ticketById.get(key);
          const stableFields = ["priority", "issue_type", "team_id", "assignee", "related"];
          for (const field of stableFields) {
            if (JSON.stringify(live[field] ?? null) !== JSON.stringify(source[field] ?? null))
              valid = false;
          }
          const originalText =
            live.summary === source.summary && live.description === source.description;
          const refinedText =
            applying &&
            (planned?.action === "refine" || planned?.action === "split") &&
            live.summary === String(planned.summary ?? "").trim() &&
            live.description === String(planned.description ?? "").trim();
          if (!originalText && !refinedText) valid = false;
          const dependencies = Array.isArray(assignment?.dependencies)
            ? assignment.dependencies.map((item) => generated.get(String(item)) ?? String(item))
            : [];
          const expectedBlockers = new Set(dependencies.filter((key) => expected.has(key)));
          const sourceBlockers = new Set(
            Array.isArray(source.blockers) ? source.blockers.map(String) : [],
          );
          const liveBlockers = new Set(
            Array.isArray(live.blockers) ? live.blockers.map(String) : [],
          );
          const same = (left: Set<string>, right: Set<string>) =>
            left.size === right.size && [...left].every((item) => right.has(item));
          const approvedLinksOnly =
            applying &&
            [...sourceBlockers].every((key) => liveBlockers.has(key)) &&
            [...liveBlockers].every((key) => sourceBlockers.has(key) || expectedBlockers.has(key));
          if (!same(liveBlockers, sourceBlockers) && !approvedLinksOnly) valid = false;
        }
        for (const key of removed) {
          if (originalKeys.has(key)) continue;
          if (!Object.hasOwn(inputSnapshot, key)) valid = false;
        }
      }
    } else {
      valid = valid && proposal.input_snapshot_hash === currentHash;
    }
    if (valid && assignments) {
      for (const assignment of Object.values(assignments)) {
        const item = record(assignment);
        if (
          !item ||
          !PHASE.test(String(item.phase ?? "")) ||
          !repositoryNames.has(item.repository as string) ||
          !["agent", "human"].includes(String(item.lane ?? "agent"))
        ) {
          valid = false;
          break;
        }
      }
    }
    const mappedAssignments: RecordData = {};
    if (assignments) {
      for (const [planId, rawAssignment] of Object.entries(assignments)) {
        if (removed.has(planId) && !expected.has(planId)) continue;
        const ticketKey = generated.get(planId) ?? planId;
        const item = record(rawAssignment);
        if (!item) continue;
        mappedAssignments[ticketKey] = {
          ...item,
          dependencies: Array.isArray(item.dependencies)
            ? item.dependencies.map(
                (dependency) => generated.get(String(dependency)) ?? String(dependency),
              )
            : [],
        };
      }
    }
    return {
      comment_id: comment.id,
      assignments: mappedAssignments,
      current: valid,
      // Python dict.get emits null for a missing key; undefined here would
      // make JSON.stringify drop the field from the project payload.
      input_snapshot_hash: proposal.input_snapshot_hash ?? null,
      current_snapshot_hash: rawInputSnapshot
        ? String(proposal.input_snapshot_hash ?? "")
        : currentHash,
      plan_version: proposal.plan_version,
      diff: Array.isArray(proposal.diff) ? proposal.diff : [],
      questions: Array.isArray(proposal.questions) ? proposal.questions : [],
      assumptions: Array.isArray(proposal.assumptions) ? proposal.assumptions : [],
      tickets: planTickets,
    };
  }
  return {
    comment_id: null,
    assignments: {},
    current: false,
    input_snapshot_hash: null,
    current_snapshot_hash: currentHash,
  };
}

/**
 * project_coordinator.pending_planner_request: the oldest PLANNER-routed
 * comment without a matching receipt wins. Key and comment-id shapes are
 * validated before routing so a malformed key fails closed like the Python's
 * planner_request_path instead of emitting an unusable route.
 */
export function pendingPlannerRequest(
  control: RecordData,
  comments: readonly CommentRecord[],
  controlLabel: string,
): PlannerRequest | null {
  const parent = parentKey(control);
  if (!parent || !labels(control).includes(controlLabel)) return null;
  const handled = new Set(
    comments
      .map((comment) => plannerReceipt(comment))
      .filter((receipt): receipt is string => receipt !== null),
  );
  for (const comment of comments) {
    if (!COMMENT_ID.test(comment.id) || handled.has(comment.id)) continue;
    if (plannerFocus(comment) === null) continue;
    const controlKey = keyOf(control);
    // planner_request_path validated both shapes before routing; the comment
    // id already passed COMMENT_ID above, so only the key can still fail.
    if (!CONTROL_KEY.test(controlKey))
      throw new Error("Invalid control ticket key or planner comment ID");
    return { control_key: controlKey, comment_id: comment.id, parent_key: parent };
  }
  return null;
}
