import { createHash } from "node:crypto";
import { pyTruthy } from "../jira-common/shapes.js";
import { stripCoordinatorUpdates } from "./coordinator-updates.js";
import type { IssueDelegations } from "./delegated-implementation.js";
import { mcpDescription, mcpSummaryText, pyScalarStr, simplifyLinks } from "./mcp.js";
import { issueKey } from "./reads.js";
import {
  field,
  isPlanRepoLabel,
  keyOf,
  labels,
  pythonJson,
  pythonString,
  type RecordData,
  record,
  sorted,
  teamId,
  text,
} from "./snapshot.js";

const PHASE = /^phase:\d{2}$/;
const PLANNER_OUTPUT_LABELS = new Set([
  "dev-bot-agent-ready",
  "dev-bot-human-ready",
  "dev-bot-needs-info",
]);

/**
 * Raw REST dependency links, used for execution gating only. This reads the
 * camelCase keys the REST API returns and fails closed on malformed entries,
 * so the coordinator keeps its real blocker/related checks even though the
 * hash-normalized plan snapshot cannot carry them (see mcpLinkedIssues).
 */
export function linkedIssues(issue: RecordData): { blockers: string[]; related: string[] } {
  // Python reads `value(issue, "issuelinks") or []`: both the REST enhanced
  // search and the MCP issue model omit empty collections, so a missing or
  // null field means no links. Any other non-list value is malformed.
  const links = field(issue, "issuelinks");
  if (links == null) return { blockers: [], related: [] };
  if (!Array.isArray(links)) throw new Error(`Invalid Jira links on ${issueKey(issue)}`);
  const blockers = new Set<string>();
  const related = new Set<string>();
  for (const item of links) {
    const link = record(item);
    const type = record(link?.type);
    if (!link || !type) throw new Error(`Invalid Jira link on ${issueKey(issue)}`);
    const inward = link.inwardIssue || link.inward_issue;
    const outward = link.outwardIssue || link.outward_issue;
    const other = inward || outward;
    if (!other) continue;
    const key = issueKey(other);
    const name = text(type.name).toLowerCase();
    if (name.includes("relate")) related.add(key);
    if (inward && (name.includes("block") || text(type.inward).toLowerCase().includes("block")))
      blockers.add(key);
  }
  return { blockers: sorted(blockers), related: sorted(related) };
}

/**
 * Match the coordinator's link extraction over both Jira REST camelCase and
 * mcp-atlassian snake_case link fields. `simplifyLinks` emits snake_case.
 */
export function mcpLinkedIssues(rawLinks: unknown): { blockers: string[]; related: string[] } {
  const simplified = simplifyLinks(rawLinks);
  const blockers = new Set<string>();
  const related = new Set<string>();
  for (const link of simplified) {
    const linkType = record(link.type) ?? {};
    const name = text(linkType.name).toLowerCase();
    const inward = link.inward_issue;
    const outward = link.outward_issue;
    const other = keyOf(inward || outward);
    if (!other) continue;
    if (name.includes("relate")) related.add(other);
    if (inward && (name.includes("block") || text(linkType.inward).toLowerCase().includes("block")))
      blockers.add(other);
  }
  return { blockers: sorted(blockers), related: sorted(related) };
}

/** Python str(value or "") over an emulated MCP description value. */
export function descriptionText(emulated: unknown): string {
  if (emulated == null) return "";
  if (typeof emulated === "string") return emulated;
  return pythonString(emulated);
}

// JiraPriority.from_api_response/to_simplified_dict collapse the REST value
// to {"name": ...} with the model default "None"; falsy values are omitted
// from the tool response, which the Python reads back as an empty priority.
function mcpPriorityName(raw: unknown): string {
  if (!pyTruthy(raw)) return "";
  const obj = record(raw);
  if (!obj) return "None";
  return Object.hasOwn(obj, "name")
    ? pyScalarStr(obj.name as string | number | boolean | null)
    : "None";
}

// JiraIssueType.from_api_response/to_simplified_dict, same pattern with the
// model default "Unknown".
function mcpIssueTypeName(raw: unknown): string {
  if (!pyTruthy(raw)) return "";
  const obj = record(raw);
  if (!obj) return "Unknown";
  return Object.hasOwn(obj, "name")
    ? pyScalarStr(obj.name as string | number | boolean | null)
    : "Unknown";
}

function mcpAssigneeIdentity(raw: unknown): string {
  const assignee = record(raw);
  if (assignee) return text(assignee.accountId) || text(assignee.name) || text(assignee.key);
  return typeof raw === "string" ? raw.trim() : "";
}

export function planSnapshot(
  children: readonly RecordData[],
  teamFieldId: string,
  implementationLabel: string,
  delegations?: IssueDelegations,
  // Defaults to Fabric's `configured_triage_labels()` fallback (`{"triaged"}`)
  // so a caller that passes no catalog labels still drops the default Fullsend
  // completion label from planning labels (R-G4).
  triageLabels: ReadonlySet<string> = new Set(["triaged"]),
): Record<string, RecordData> {
  const snapshot: Record<string, RecordData> = {};
  const byKey = new Map(children.map((issue) => [issueKey(issue), issue]));
  for (const key of sorted(byKey.keys())) {
    const issue = byKey.get(key);
    if (!issue) throw new Error(`Missing Jira issue ${key}`);
    const issueLabels = labels(issue);
    const delegatedLabel = delegations?.get(key)?.label;
    snapshot[key] = {
      // The Fabric Python digests mcp-atlassian output, so every field below
      // is normalized through the same server transformation before hashing:
      // descriptions flatten via adf_to_text, the team field arrives wrapped
      // as {"value": processed} (teamId emulates that), the summary is
      // str()-coerced by the model (null becomes "None"), priorities and
      // issue types collapse to their model name, and issue links are
      // simplified to the snake_case shape the Python extraction reads.
      ...ticketInputs(issue, teamFieldId),
      phase_labels: sorted(issueLabels.filter((label) => PHASE.test(label))),
      repo_labels: sorted(issueLabels.filter(isPlanRepoLabel)),
      planning_labels: sorted(
        issueLabels.filter(
          (label) =>
            !PHASE.test(label) &&
            !label.startsWith("repo:") &&
            !label.startsWith("dev-bot-coordinator:") &&
            !PLANNER_OUTPUT_LABELS.has(label) &&
            !label.startsWith("plan-ticket:") &&
            label !== implementationLabel &&
            label !== delegatedLabel &&
            !triageLabels.has(label),
        ),
      ),
    };
  }
  return snapshot;
}

/**
 * The scope-only inputs of project_coordinator.planner_ticket_snapshot:
 * planner-assigned phase/repo labels are outputs, not inputs, so the planner
 * input hash stays stable while the planner applies its own assignments.
 * Same MCP normalization as the plan snapshot; digest via planDigest.
 */
export function plannerTicketSnapshot(
  children: readonly RecordData[],
  teamFieldId: string,
): Record<string, RecordData> {
  const snapshot: Record<string, RecordData> = {};
  const byKey = new Map(children.map((issue) => [issueKey(issue), issue]));
  for (const key of sorted(byKey.keys())) {
    const issue = byKey.get(key);
    if (!issue) throw new Error(`Missing Jira issue ${key}`);
    snapshot[key] = ticketInputs(issue, teamFieldId);
  }
  return snapshot;
}

// The per-ticket fields both snapshots hash, already MCP-normalized.
function ticketInputs(issue: RecordData, teamFieldId: string) {
  const issueType = pyTruthy(field(issue, "issuetype"))
    ? field(issue, "issuetype")
    : field(issue, "issue_type");
  return {
    summary: mcpSummaryText(field(issue, "summary")).trim(),
    description: stripCoordinatorUpdates(
      descriptionText(mcpDescription(field(issue, "description"))),
    ),
    priority: mcpPriorityName(field(issue, "priority")),
    issue_type: mcpIssueTypeName(issueType),
    team_id: teamId(issue, teamFieldId),
    assignee: mcpAssigneeIdentity(field(issue, "assignee")),
    ...mcpLinkedIssues(field(issue, "issuelinks")),
  };
}

export function planDigest(snapshot: RecordData): string {
  return createHash("sha256").update(pythonJson(snapshot)).digest("hex");
}

// Python compares only these fields, in this (sorted) order. Routine status,
// update timestamps, and bot-generated labels do not force plan reapproval;
// assignee remains an input because it changes agent-versus-human routing.
const PLAN_FIELDS = [
  "blockers",
  "description",
  "issue_type",
  "phase_labels",
  "planning_labels",
  "priority",
  "related",
  "repo_labels",
  "summary",
  "team_id",
  "assignee",
] as const;

// Older task snapshots included the implementation bot label in
// planning_labels. Ignore that difference during the one-time snapshot
// format transition.
function legacyPlanningLabelsOnly(
  before: RecordData,
  after: RecordData,
  implementationLabel: string,
  triageLabels: ReadonlySet<string>,
): boolean {
  const oldLabels = before.planning_labels;
  const newLabels = after.planning_labels;
  if (!Array.isArray(oldLabels) || !Array.isArray(newLabels)) return false;
  const excluded = new Set([implementationLabel, ...triageLabels]);
  const userLabels = (items: unknown[]): string[] => {
    if (items.some((item) => typeof item !== "string"))
      throw new Error("Invalid stored planning labels");
    return sorted(
      items.filter((label): label is string => typeof label === "string" && !excluded.has(label)),
    );
  };
  const oldUser = userLabels(oldLabels);
  const newUser = userLabels(newLabels);
  return (
    oldUser.length === newUser.length && oldUser.every((label, index) => label === newUser[index])
  );
}

export function planChanges(
  previous: unknown,
  current: Record<string, RecordData>,
  implementationLabel: string,
  triageLabels: ReadonlySet<string> = new Set(["triaged"]),
) {
  const old = record(previous);
  if (!old) return { baseline_missing: true, added: [], removed: [], changed: [] };
  const oldKeys = new Set(Object.keys(old));
  const newKeys = new Set(Object.keys(current));
  const added = sorted([...newKeys].filter((key) => !oldKeys.has(key))).map((key) => ({
    key,
    ticket: current[key],
  }));
  const removed = sorted([...oldKeys].filter((key) => !newKeys.has(key))).map((key) => ({
    key,
    ticket: old[key],
  }));
  const changed = sorted([...oldKeys].filter((key) => newKeys.has(key))).flatMap((key) => {
    const before = record(old[key]);
    const after = current[key];
    if (!before) return [{ key, fields: { ticket: { before: old[key], after } } }];
    const fields: Record<string, { before: unknown; after: unknown }> = {};
    for (const field of PLAN_FIELDS) {
      const prior = before[field] ?? null;
      const next = after[field] ?? null;
      if (pythonJson(prior) !== pythonJson(next)) fields[field] = { before: prior, after: next };
    }
    if (legacyPlanningLabelsOnly(before, after, implementationLabel, triageLabels))
      delete fields.planning_labels;
    return Object.keys(fields).length ? [{ key, fields }] : [];
  });
  return { baseline_missing: false, added, removed, changed };
}
