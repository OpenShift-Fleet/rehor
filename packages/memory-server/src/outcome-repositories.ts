import { isObject, pythonTruthy } from "./artifacts.js";
import { strip } from "./text.js";

const targetKeys = [
  "baseRepo",
  "base_repo",
  "targetProject",
  "target_project",
  "targetRepo",
  "target_repo",
  "canonicalRepo",
  "canonical_repo",
];
const sourceKeys = [
  "headRepo",
  "head_repo",
  "headProject",
  "head_project",
  "sourceRepo",
  "source_repo",
  "sourceProject",
  "source_project",
  "forkRepo",
  "fork_repo",
];

const stripSlashes = (value: string) => value.replace(/^\/+|\/+$/g, "");
const stripQuery = (value: string) => value.split(/[?#]/, 1)[0];

function normalizeRepository(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const repo = strip(stripSlashes(strip(stripQuery(value)))).replace(/\.git$/, "");
  return strip(stripSlashes(strip(repo))) || undefined;
}

function repositoryFromUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return;
  const encoded = stripQuery(strip(value)).replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]*/, "");
  // Decode once, preserving invalid escapes and replacing malformed UTF-8 like unquote.
  const decoded = encoded.replace(/(?:%[0-9a-f]{2})+/gi, (sequence) =>
    Buffer.from(sequence.replaceAll("%", ""), "hex").toString("utf8"),
  );
  const path = stripSlashes(decoded.replaceAll("\0", "\ufffd"));
  const gitlab = /\/(?:-\/)?merge_requests\//.exec(path);
  if (gitlab) return normalizeRepository(path.slice(0, gitlab.index));
  const parts = path.split("/");
  if (parts.length >= 4 && (parts[2] === "pull" || parts[2] === "pulls")) {
    return normalizeRepository(parts.slice(0, 2).join("/"));
  }
}

const identityPart = (value: unknown) => (typeof value === "string" ? strip(value) : "");

// Keep in sync with outcome_canonical_repositories in the shared SQL schema.
export function canonicalRepositories(taskRepo: string | null, artifacts: unknown[]): string[] {
  const selected = new Map<string | number, { rank: number; repo: string }>();
  for (const [position, artifact] of artifacts.entries()) {
    if (!isObject(artifact)) continue;
    let rank = 0;
    let repo = targetKeys.map((key) => normalizeRepository(artifact[key])).find(Boolean);
    if (!repo) {
      rank = 1;
      repo = repositoryFromUrl(artifact.url);
    }
    if (!repo && !sourceKeys.some((key) => pythonTruthy(artifact[key]))) {
      rank = 2;
      repo = normalizeRepository(artifact.repo);
    }
    if (!repo) continue;
    const url = identityPart(artifact.url);
    const type = identityPart(artifact.type);
    const id = identityPart(artifact.id);
    const identity = url
      ? JSON.stringify([url])
      : type && id
        ? JSON.stringify([type, id])
        : position;
    const previous = selected.get(identity);
    if (!previous || rank <= previous.rank) selected.set(identity, { rank, repo });
  }
  const repositories = new Set([...selected.values()].map(({ repo }) => repo));
  const fallback = normalizeRepository(taskRepo);
  if (!repositories.size && fallback) repositories.add(fallback);
  return [...repositories].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}
