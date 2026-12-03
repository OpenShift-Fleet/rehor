import { createHash } from "node:crypto";
import { object, type RecordData } from "./github.js";
import {
  decodeBody,
  ensurePublicContent,
  jsonEqual,
  LedgerError,
  type LedgerPayload,
  riskAssessmentFromBody,
  statusSummary,
} from "./ledger.js";

const MAX_ARTIFACT_BYTES = 1_500_000;
const ARTIFACT_NAMES = [
  "ledger",
  "inline_comments",
  "context_question_comments",
  "context_response_comments",
  "risk_assessment",
  "comment_links",
] as const;

/**
 * Fabric's publication_artifacts.canonical uses compact JSON with sorted
 * Unicode keys and unescaped non-ASCII text. The prepared review formats
 * use strings, booleans, null, and safe integers as their scalar values.
 */
function canonical(value: unknown): string {
  if (object(value)) {
    const keys = Object.keys(value).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string" ||
    Number.isSafeInteger(value)
  ) {
    return JSON.stringify(value);
  }
  throw new LedgerError("Pending publication contains an unsupported JSON value");
}

const digest = (encoded: string): string => createHash("sha256").update(encoded).digest("hex");

/**
 * Read-only integrity checks for the runner's --pending hand-off. The runner
 * still validates the live PR, task ownership, and artifacts before use.
 */
export function pendingLedger(
  pending: RecordData,
  revision: {
    repo: string;
    number: number;
    head_sha: string;
    base_sha: string;
  },
): LedgerPayload {
  const { repo, number, head_sha, base_sha } = revision;
  if (
    pending.repo !== repo ||
    pending.pr !== number ||
    pending.head_sha !== head_sha ||
    pending.base_sha !== base_sha ||
    (pending.operation !== "review" && pending.operation !== "verify")
  ) {
    throw new LedgerError("No matching pending publication for the selected revision");
  }
  const { publication_body: body, publication_json: publication } = pending;
  if (typeof body !== "string" || !object(publication) || publication.body !== body) {
    throw new LedgerError("Pending publication is missing its exact prepared body");
  }
  const encoded = canonical(publication);
  if (pending.publication_sha256 !== digest(encoded)) {
    throw new LedgerError("Pending prepared publication digest does not match");
  }
  const payload = decodeBody(body, repo, number);
  ensurePublicContent(encoded, "Pending publication JSON");
  ensurePublicContent(body, "Pending status review");
  if (
    payload.head_sha !== head_sha ||
    payload.base_sha !== base_sha ||
    pending.update_count !== payload.update_count
  ) {
    throw new LedgerError("Pending publication ledger does not match its revision or count");
  }

  const bundle = pending.publication_artifacts;
  if (
    !object(bundle) ||
    bundle.version !== 1 ||
    !object(bundle.artifacts) ||
    !object(bundle.sha256)
  ) {
    throw new LedgerError("Pending publication has no supported artifact bundle");
  }
  const { artifacts, sha256 } = bundle;
  if (
    Object.keys(artifacts).length !== ARTIFACT_NAMES.length ||
    Object.keys(sha256).length !== ARTIFACT_NAMES.length ||
    !ARTIFACT_NAMES.every((name) => Object.hasOwn(artifacts, name) && Object.hasOwn(sha256, name))
  ) {
    throw new LedgerError("Pending publication artifact bundle is incomplete");
  }
  let bytes = Buffer.byteLength(encoded);
  for (const name of ARTIFACT_NAMES) {
    const value = canonical(artifacts[name]);
    if (sha256[name] !== digest(value)) {
      throw new LedgerError("Pending publication artifact digest does not match");
    }
    bytes += Buffer.byteLength(value);
    ensurePublicContent(value, "Pending publication artifact");
  }
  if (bytes > MAX_ARTIFACT_BYTES) {
    throw new LedgerError("Sanitized publication bundle exceeds the recovery size limit");
  }
  const risk = riskAssessmentFromBody(body);
  if (
    !Array.isArray(artifacts.inline_comments) ||
    !risk ||
    risk.head_sha !== head_sha ||
    risk.base_sha !== base_sha ||
    !jsonEqual(artifacts.ledger, payload.findings) ||
    !jsonEqual(artifacts.risk_assessment, risk)
  ) {
    throw new LedgerError("Pending publication artifacts do not match the prepared review body");
  }
  payload.risk_assessment = risk;
  const summary = statusSummary(body);
  if (summary !== null) payload.status_summary = summary;
  return payload;
}
