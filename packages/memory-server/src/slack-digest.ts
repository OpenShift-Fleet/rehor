import { isObject, pythonTruthy } from "./artifacts.js";

export type DigestTask = {
  external_key: string;
  status: string;
  title: string | null;
  repo?: string | null;
  artifacts: unknown;
  metadata: unknown;
  created_at: string;
};

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function display(value: unknown): string {
  if (value === null) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  return String(value);
}

export function formatPrLabel(row: DigestTask): string {
  const artifacts = parseJson(row.artifacts);
  if (Array.isArray(artifacts)) {
    for (const { type, url, name = "PR" } of artifacts) {
      if ((type === "pull_request" || type === "merge_request") && pythonTruthy(url)) {
        return `${display(name)} — ${display(url)}`;
      }
    }
  }
  const metadata = parseJson(row.metadata);
  if (isObject(metadata) && Array.isArray(metadata.prs) && metadata.prs.length) {
    const { url, number = "?" } = metadata.prs[0];
    if (pythonTruthy(url))
      return `${display(row.repo === undefined ? "" : row.repo)}#${display(number)} — ${display(url)}`;
  }
  return "PR (no link)";
}

export function formatDigest(instanceId: string | null, rows: DigestTask[], now: Date): string {
  const instance = instanceId ? `Instance: ${instanceId}` : "All instances";
  const lines = [
    `Daily Bot Digest — ${instance} | ${now.toISOString().slice(0, 10)}`,
    "",
    `Open PRs (${rows.length}):`,
  ];
  for (const row of rows) {
    const title = row.title ? ` — ${row.title}` : "";
    const status =
      row.status === "pr_open"
        ? "open for"
        : row.status === "pr_changes"
          ? "changes requested ·"
          : row.status;
    const age = Math.floor((now.getTime() - Date.parse(row.created_at)) / 86_400_000);
    lines.push(`• ${formatPrLabel(row)}${title} - ${row.external_key} · ${status} ${age}d`);
  }
  return [...lines, ""].join("\n");
}
