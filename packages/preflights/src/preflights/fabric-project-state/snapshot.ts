import { createHash } from "node:crypto";
import { pyTruthy } from "../jira-common/shapes.js";
import { stripCoordinatorUpdatesFromDescription } from "./coordinator-updates.js";
import { mcpCustomField } from "./mcp.js";
import {
  assertNumber,
  assertNumberTree,
  assertSnapshotField,
  parsePythonCompatibleJson,
} from "./numbers.js";

export type RecordData = Record<string, unknown>;
export const record = (value: unknown): RecordData | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordData)
    : undefined;
export const text = (value: unknown): string => (typeof value === "string" ? value : "");
export const field = (issue: RecordData, name: string): unknown => {
  const fields = record(issue.fields);
  return fields && Object.hasOwn(fields, name) ? fields[name] : issue[name];
};
export const keyOf = (issue: unknown): string =>
  text(issue) || text(record(issue)?.key) || text(record(issue)?.issue_key);
export const isPlanRepoLabel = (label: string): boolean =>
  label.startsWith("repo:") && !label.includes("/");
export const parentKey = (issue: RecordData): string =>
  keyOf(field(issue, "parent")) || keyOf(field(issue, "epic_key"));
export const statusName = (issue: RecordData): string => {
  const status = field(issue, "status");
  if (status == null) return "";
  const name = record(status) ? record(status)?.name : status;
  if (typeof name !== "string") throw new Error("Invalid Jira status");
  return name;
};
export const labels = (issue: RecordData): string[] => {
  const value = field(issue, "labels");
  if (!Array.isArray(value) || value.some((label) => typeof label !== "string")) {
    throw new Error(`Missing or invalid Jira labels on ${keyOf(issue)}`);
  }
  return value;
};

export const COMPLETE = new Set(["done", "closed", "resolved", "release pending"]);
export const REVIEW = new Set(["code review", "in review", "review"]);
export function isStartedAgentWork(issue: RecordData, assignment: RecordData | undefined): boolean {
  const status = statusName(issue).trim().toLowerCase();
  const items = labels(issue);
  return (
    assignment?.lane === "agent" &&
    typeof assignment.phase === "string" &&
    items.includes(assignment.phase) &&
    items.includes("dev-bot-agent-ready") &&
    (status === "in progress" || REVIEW.has(status))
  );
}
export const isPlanningTicket = (issue: RecordData): boolean => {
  const status = statusName(issue).trim().toLowerCase();
  return (
    !COMPLETE.has(status) &&
    !REVIEW.has(status) &&
    !(status === "in progress" && isAssigned(field(issue, "assignee")))
  );
};
export const HUMAN_ONLY = "dev-bot-human-only";
export const requiresPlacement = (issue: RecordData): boolean =>
  !COMPLETE.has(statusName(issue).toLowerCase()) && !labels(issue).includes(HUMAN_ONLY);

export const COORD_STATES = new Set(
  ["needs-plan", "active", "blocked", "complete"].map((state) => `dev-bot-coordinator:${state}`),
);

// Number guards moved to numbers.ts (shared with the mcp-atlassian ports);
// re-exported because tests and sibling modules import them from here.
export { assertNumber, assertNumberTree, assertSnapshotField, parsePythonCompatibleJson };

function decodedContainer(value: string): unknown {
  if (!/^[{[]/.test(value.trimStart())) return undefined;
  try {
    return parsePythonCompatibleJson(value);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

function extractTeam(raw: unknown, allowScalar = true): string {
  if (Array.isArray(raw)) {
    const ids = new Set(
      raw
        .map((item, index) => {
          assertNumber(raw, String(index), item);
          return extractTeam(item, false);
        })
        .filter(Boolean),
    );
    return ids.size === 1 ? [...ids][0] : "";
  }
  const obj = record(raw);
  if (obj) {
    for (const name of ["id", "teamId", "team_id", "teamID"]) {
      const item = obj[name];
      // Python accepts any non-None, non-dict/list scalar and str()s it.
      if (item === null || item === undefined || typeof item === "object") continue;
      assertNumber(obj, name, item);
      const id = pythonString(item).trim();
      if (id) return id;
    }
    for (const name of ["team", "option", "value", "data"]) {
      const item = obj[name];
      if (typeof item === "number") assertNumber(obj, name, item);
      const id =
        record(item) || Array.isArray(item)
          ? extractTeam(item, false)
          : typeof item === "number" || /^[A-Za-z0-9_-]+$/.test(text(item).trim())
            ? String(item).trim()
            : "";
      if (id) return id;
    }
    return "";
  }
  if (typeof raw === "number") return String(raw);
  if (typeof raw !== "string") return "";
  const decoded = decodedContainer(raw);
  if (record(decoded) || Array.isArray(decoded)) return extractTeam(decoded, false);
  return allowScalar ? raw.trim() : "";
}

export const teamId = (issue: RecordData, fieldId: string): string => {
  const fields = record(issue.fields);
  const holder = fields && Object.hasOwn(fields, fieldId) ? fields : issue;
  // Child issues can omit an unset custom field from the Jira response. The
  // control ticket's Team field is required separately, but a missing child
  // Team is equivalent to unassigned and is surfaced with a suggested Team.
  if (!Object.hasOwn(holder, fieldId)) return "";
  assertNumber(holder, fieldId, holder[fieldId]);
  // The Fabric Python reads team fields from mcp-atlassian 0.23.1 output,
  // where every customfield_* value arrives wrapped as {"value": processed}
  // (select-like option ids are discarded). Emulating that wrapper makes a
  // REST read digest identically; already-simplified MCP shapes pass through
  // the same wrapper unchanged.
  return extractTeam(mcpCustomField(holder[fieldId]));
};

function codePointCompare(a: string, b: string): number {
  const left = [...a],
    right = [...b];
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const diff = (left[i].codePointAt(0) ?? 0) - (right[i].codePointAt(0) ?? 0);
    if (diff) return diff;
  }
  return left.length - right.length;
}

export const sorted = (items: Iterable<string>): string[] => [...items].sort(codePointCompare);

// Python json.dumps(..., sort_keys=True, ensure_ascii=True, separators=(",", ":"))
// for JSON data. JS numbers have already lost Python's int/float distinction.
export function pythonJson(value: unknown, spaced = false): string {
  const comma = spaced ? ", " : ",";
  const colon = spaced ? ": " : ":";
  if (typeof value === "string") {
    return JSON.stringify(value).replace(
      /[\u007f-\uffff]/g,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
  }
  if (Array.isArray(value)) return `[${value.map((item) => pythonJson(item, spaced)).join(comma)}]`;
  const obj = record(value);
  if (obj)
    return `{${sorted(Object.keys(obj))
      .map((key) => `${pythonJson(key)}${colon}${pythonJson(obj[key], spaced)}`)
      .join(comma)}}`;
  if (typeof value === "number" && !Number.isSafeInteger(value))
    throw new Error("Unsupported number in Jira snapshot");
  return JSON.stringify(value ?? null);
}

// Python str() is used by the legacy plan snapshot, including for ADF objects.
export function pythonString(value: unknown): string {
  function repr(item: unknown): string {
    if (typeof item === "string") {
      const quote = item.includes("'") && !item.includes('"') ? '"' : "'";
      const escaped = [...item]
        .map((char) => {
          if (char === "\\" || char === quote) return `\\${char}`;
          if (char === "\n") return "\\n";
          if (char === "\r") return "\\r";
          if (char === "\t") return "\\t";
          if (char !== " " && /[\p{C}\p{Z}]/u.test(char)) {
            const code = char.codePointAt(0) ?? 0;
            const width = code <= 0xff ? 2 : code <= 0xffff ? 4 : 8;
            return `\\${width === 2 ? "x" : width === 4 ? "u" : "U"}${code.toString(16).padStart(width, "0")}`;
          }
          return char;
        })
        .join("");
      return quote + escaped + quote;
    }
    if (item === null || item === undefined) return "None";
    if (typeof item === "boolean") return item ? "True" : "False";
    if (Array.isArray(item)) return `[${item.map(repr).join(", ")}]`;
    const obj = record(item);
    if (obj) {
      // JavaScript reorders array-index keys, whereas Python preserves input order.
      if (Object.keys(obj).some((key) => /^(?:0|[1-9]\d*)$/.test(key) && Number(key) < 0xffffffff))
        throw new Error("Unsupported numeric object key in Jira description");
      return `{${Object.entries(obj)
        .map(([key, val]) => `${repr(key)}: ${repr(val)}`)
        .join(", ")}}`;
    }
    if (typeof item === "number" && !Number.isSafeInteger(item))
      throw new Error("Unsupported number in Jira description");
    return String(item);
  }
  return typeof value === "string" ? value : repr(value);
}

const unassigned = new Set(["", "unassigned", "unassigned user"]);
export function isAssigned(value: unknown): boolean {
  if (value == null) return false;
  if (typeof value === "string") return !unassigned.has(value.trim().toLowerCase());
  if (Array.isArray(value)) return value.some(isAssigned);
  const obj = record(value);
  if (obj) {
    if (
      ["displayName", "display_name"].some(
        (key) =>
          typeof obj[key] === "string" && unassigned.has((obj[key] as string).trim().toLowerCase()),
      )
    )
      return false;
    const identifiers = ["accountId", "account_id", "name", "key", "username", "emailAddress", "id"]
      .map((key) => obj[key])
      .filter(
        (item) => (typeof item === "string" || typeof item === "number") && String(item).trim(),
      );
    if (identifiers.length)
      return identifiers.some((item) => !unassigned.has(String(item).trim().toLowerCase()));
    for (const key of ["value", "user", "assignee"])
      if (obj[key] != null) return isAssigned(obj[key]);
    return pyTruthy(obj);
  }
  return pyTruthy(value);
}

function commentBody(raw: unknown): string {
  if (raw != null && typeof raw !== "string" && typeof raw !== "object")
    throw new Error("Invalid Jira comment body");
  const decoded = typeof raw === "string" ? decodedContainer(raw) : undefined;
  if (typeof raw === "string" && !record(decoded) && !Array.isArray(decoded)) return raw;
  const body = decoded ?? raw ?? "";
  const parts: string[] = [];
  function collect(node: unknown): void {
    if (Array.isArray(node)) {
      node.forEach(collect);
      return;
    }
    const item = record(node);
    if (!item) return;
    if (item.type === "text") {
      parts.push(text(item.text));
      return;
    }
    const attrs = record(item.attrs);
    if (item.type === "mention") {
      parts.push(text(attrs?.text));
      return;
    }
    if (item.type === "codeBlock") {
      const language = text(attrs?.language);
      parts.push(`\`\`\`${/^[A-Za-z0-9_-]+$/.test(language) ? language : ""}\n`);
      if (Array.isArray(item.content)) collect(item.content);
      parts.push("\n```\n");
      return;
    }
    if (Array.isArray(item.content)) collect(item.content);
    else parts.push(text(item.text));
    if (["paragraph", "heading", "listItem", "blockquote"].includes(text(item.type)))
      parts.push("\n");
  }
  collect(body);
  const flattened = parts.join("").trim();
  if (flattened) return flattened;
  assertNumberTree(body);
  return pythonJson(body, true);
}

/** Python str.splitlines() boundaries, with \r\n counted as one break. */
function pySplitlines(body: string): string[] {
  const lines: string[] = [];
  let line = "";
  let index = 0;
  let endedWithBreak = false;
  while (index < body.length) {
    const character = String.fromCodePoint(body.codePointAt(index) ?? 0);
    const width = character.length;
    if (
      character === "\n" ||
      character === "\r" ||
      character === "\v" ||
      character === "\f" ||
      [0x1c, 0x1d, 0x1e, 0x85, 0x2028, 0x2029].includes(character.codePointAt(0) ?? 0)
    ) {
      lines.push(line);
      line = "";
      index += width;
      if (character === "\r" && body[index] === "\n") index += 1;
      endedWithBreak = true;
    } else {
      line += character;
      index += width;
      endedWithBreak = false;
    }
  }
  if (!endedWithBreak && body.length > 0) lines.push(line);
  return lines;
}

const COORDINATOR_UPDATES_START = "---- coordinator-updates:start ----";
const COORDINATOR_UPDATES_END = "---- coordinator-updates:end ----";
const COORDINATOR_UPDATES_TITLE = "Coordinator updates (managed by the bot, do not edit)";

function pythonStrip(value: string): string {
  const characters = Array.from(value);
  let start = 0;
  let end = characters.length;
  const whitespace = (character: string) => {
    const code = character.codePointAt(0);
    return (
      code !== undefined &&
      ((code >= 0x09 && code <= 0x0d) ||
        (code >= 0x1c && code <= 0x20) ||
        [0x85, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000].includes(code) ||
        (code >= 0x2000 && code <= 0x200a))
    );
  };
  while (start < end && whitespace(characters[start])) start += 1;
  while (end > start && whitespace(characters[end - 1])) end -= 1;
  return characters.slice(start, end).join("");
}

/** Remove Coordinator-managed description notes exactly as the Fabric Python helper does. */
export function stripCoordinatorUpdates(value: string): string {
  let lines = pySplitlines(value);
  while (true) {
    const starts = lines.flatMap((line, index) =>
      pythonStrip(line) === COORDINATOR_UPDATES_START ? [index] : [],
    );
    const ends = lines.flatMap((line, index) =>
      pythonStrip(line) === COORDINATOR_UPDATES_END ? [index] : [],
    );
    const titles = lines.flatMap((line, index) =>
      pythonStrip(line) === COORDINATOR_UPDATES_TITLE ? [index] : [],
    );
    if (starts.length || titles.length) {
      const first = starts[0] ?? titles[0];
      const end = ends.find((index) => index > first);
      lines = [...lines.slice(0, first), ...(end === undefined ? [] : lines.slice(end + 1))];
      continue;
    }
    if (ends.length) {
      lines = lines.filter((_line, index) => index !== ends.at(-1));
      continue;
    }
    break;
  }
  return pythonStrip(lines.join("\n"));
}

/** A control-ticket comment normalized the way the Fabric Python reads it. */
export type CommentRecord = {
  id: string;
  body: string;
  created: unknown;
  authorId?: string;
  botAuthor?: boolean;
};

const ACCOUNT_ID = /^[A-Za-z0-9:_-]{1,128}$/;

export function jiraAccountId(value: unknown): string | undefined {
  const author = record(value);
  const id = text(author?.accountId) || text(author?.account_id);
  return ACCOUNT_ID.test(id) ? id : undefined;
}

export function issueComments(comments: readonly RecordData[], botId?: string): CommentRecord[] {
  return comments.map((comment) => {
    assertNumber(comment, "id", comment.id);
    const authorId = jiraAccountId(comment.author);
    return {
      id: String(comment.id || ""),
      body: commentBody(comment.body),
      created: comment.created ?? null,
      ...(authorId === undefined ? {} : { authorId }),
      ...(botId === undefined ? {} : { botAuthor: authorId === botId }),
    };
  });
}

const OWN_COMMENT_PREFIX = "coordinator update";
const COORDINATOR_ROLE_PREFIX = "coordinator:";

/** project_coordinator.is_own_comment, including the COORDINATOR: persona prefix. */
export function isOwnComment(comment: CommentRecord): boolean {
  if (comment.botAuthor !== undefined) return comment.botAuthor;
  const lines = pySplitlines(comment.body)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return false;
  let heading = lines[0].replace(/^#+/, "").trim().toLowerCase();
  if (heading.startsWith(COORDINATOR_ROLE_PREFIX))
    heading = heading.slice(COORDINATOR_ROLE_PREFIX.length).trim();
  if (heading === OWN_COMMENT_PREFIX || heading.startsWith(`${OWN_COMMENT_PREFIX} -`)) return true;
  return lines.slice(-2).some((line) => line.startsWith("Coordinator action:"));
}

// PLANNER_COMMAND mirrors Python's re.IGNORECASE; the character classes stay
// literal space/tab so other whitespace cannot smuggle in a route.
const PLANNER_COMMAND =
  /^(?:planner:[ \t]*)?\/coord[ \t]+plan(?![ \t]+(?:approve|continue)(?:[ \t]|$))(?:[ \t]+(.+))?$/i;
const PLANNER_RECEIPT_HEADING = "planner: planner update -";
// Python's receipt marker is case-sensitive (no re.IGNORECASE on this one).
const PLANNER_RECEIPT_LINE = /^Planner request comment: ([1-9][0-9]*)$/;

/** A first-line /coord plan command requests a plan. */
export function plannerFocus(comment: CommentRecord): string | null {
  if (comment.botAuthor === true || (comment.botAuthor === false && !comment.authorId)) return null;
  const lines = pySplitlines(comment.body.trim());
  if (!lines.length) return null;
  const match = PLANNER_COMMAND.exec(lines[0].trim());
  return match ? [match[1] ?? "", ...lines.slice(1)].join("\n").trim() : null;
}

/** project_coordinator.planner_receipt: the answered-request marker id, if any. */
export function plannerReceipt(comment: CommentRecord): string | null {
  if (comment.botAuthor === false) return null;
  const lines = pySplitlines(comment.body.trim());
  if (
    !lines.length ||
    !lines[0].replace(/^#+/, "").trim().toLowerCase().startsWith(PLANNER_RECEIPT_HEADING)
  )
    return null;
  const marker = PLANNER_RECEIPT_LINE.exec(lines[lines.length - 1].trim());
  return marker ? marker[1] : null;
}

/** The Coordinator handles user comments by default. */
export function isCoordinationFeedback(comment: CommentRecord): boolean {
  return (
    !!comment.authorId &&
    !!comment.body.trim() &&
    !isOwnComment(comment) &&
    plannerFocus(comment) === null &&
    plannerReceipt(comment) === null
  );
}

/** Match Fabric's request_comment and coordinator_request_line for placement. */
export function isPlacementCommand(comment: CommentRecord): boolean {
  if (!/^[1-9][0-9]*$/.test(comment.id) || !isCoordinationFeedback(comment)) return false;
  const [first] = pySplitlines(comment.body.trim());
  const command = first
    .trim()
    .replace(/^coordinator:/i, "")
    .trim();
  return /^\/coord[ \t]+placement[ \t]+(?:approve|status|check)$/i.test(command);
}

/** A verified reset receipt retires the earlier Jira command history. */
export function resetControlComments(comments: readonly CommentRecord[]) {
  const number = (id: string) => (/^[1-9][0-9]*$/.test(id) ? BigInt(id) : 0n);
  let cutoff = 0n;
  for (const comment of comments) {
    if (comment.botAuthor !== true) continue;
    const lines = pySplitlines(comment.body.trim());
    if (lines[0] !== "COORDINATOR: Coordinator update - Reset") continue;
    const receipt = /^Coordinator reset completed: ([1-9][0-9]*)$/.exec(lines.at(-1)?.trim() ?? "");
    if (receipt) {
      const resetId = number(receipt[1]);
      if (resetId > cutoff && resetId < number(comment.id)) cutoff = resetId;
    }
  }
  const current =
    cutoff === 0n
      ? [...comments]
      : comments.filter((comment) => {
          if (number(comment.id) <= cutoff) return false;
          const receipt = plannerReceipt(comment);
          return receipt === null || number(receipt) > cutoff;
        });
  let reset: CommentRecord | undefined;
  for (const comment of current) {
    const [line, ...rest] = pySplitlines(comment.body.trim());
    if (
      rest.length === 0 &&
      comment.botAuthor === false &&
      comment.authorId &&
      /^\/coord[ \t]+reset$/i.test(line?.replace(/^coordinator:/i, "").trim() ?? "") &&
      number(comment.id) > (reset ? number(reset.id) : cutoff)
    ) {
      reset = comment;
    }
  }
  return { comments: current, reset };
}

/** Placement receipts are the last line of a verified Coordinator comment. */
export function placementMarker(comment: CommentRecord): string | undefined {
  if (comment.botAuthor !== true) return undefined;
  return /^Coordinator action: (placement-(?:proposal|ready|result)-[1-9][0-9]*(?:-[1-9][0-9]*)?)$/.exec(
    pySplitlines(comment.body.trim()).at(-1)?.trim() ?? "",
  )?.[1];
}

/** The newest planner receipt marker id on the control ticket, for wake detection. */
export function latestPlannerReceipt(comments: readonly CommentRecord[]): string | null {
  for (const comment of [...comments].reverse()) {
    const receipt = plannerReceipt(comment);
    if (receipt) return receipt;
  }
  return null;
}

export function fingerprint(
  parent: RecordData,
  control: RecordData,
  children: readonly RecordData[],
  teamFieldId: string,
  comments: readonly CommentRecord[],
  pullRequests: unknown = {},
) {
  const payload = {
    parent: {
      key: keyOf(parent),
      summary: field(parent, "summary"),
      description: field(parent, "description"),
      status: statusName(parent),
    },
    control: {
      key: keyOf(control),
      summary: field(control, "summary"),
      description: field(control, "description"),
      parent: parentKey(control),
      team: teamId(control, teamFieldId),
      labels: sorted(labels(control).filter((label) => !COORD_STATES.has(label))),
      // User feedback and the newest planner receipt wake the Coordinator.
      comments: comments.filter(isCoordinationFeedback).map(({ id, body }) => ({ id, body })),
      latest_planner_receipt: latestPlannerReceipt(comments),
    },
    children: [...children]
      .sort((a, b) => codePointCompare(keyOf(a), keyOf(b)))
      .map((child) => ({
        key: keyOf(child),
        summary: field(child, "summary"),
        description: stripCoordinatorUpdatesFromDescription(field(child, "description")),
        status: statusName(child),
        team: teamId(child, teamFieldId),
        priority: field(child, "priority"),
        issue_type: pyTruthy(field(child, "issuetype"))
          ? field(child, "issuetype")
          : field(child, "issue_type"),
        labels: sorted(labels(child)),
        links: field(child, "issuelinks") ?? [],
        assignee: isAssigned(field(child, "assignee")),
      })),
    open_pull_requests: pullRequests,
  };
  return createHash("sha256").update(pythonJson(payload)).digest("hex");
}
