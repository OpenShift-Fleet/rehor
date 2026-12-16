import type { MemoryTask } from "./memory-server.js";

export interface PullRequestSnapshot {
  readonly external_key: string;
  readonly source_type: string;
  readonly host: "github" | "gitlab";
  readonly repository: string;
  readonly number: number;
  readonly url: string;
  readonly labels: readonly string[];
  readonly title?: string;
  readonly state?: string;
  readonly is_draft?: boolean;
}

/** Dispatcher-owned best-effort write; never carries credentials in the payload. */
export type PullRequestSnapshotWriter = (
  snapshot: PullRequestSnapshot,
  signal?: AbortSignal,
) => Promise<void>;

type ProviderSnapshot = Pick<PullRequestSnapshot, "host" | "repository" | "number"> & {
  readonly url: string | null | undefined;
  readonly labels: unknown;
  readonly title?: string | null | undefined;
  readonly state?: string | null | undefined;
  readonly isDraft?: boolean | null | undefined;
};

export async function refreshPullRequestSnapshot(
  write: PullRequestSnapshotWriter | undefined,
  task: MemoryTask,
  { host, repository, number, url, labels, title, state, isDraft }: ProviderSnapshot,
): Promise<void> {
  if (
    !write ||
    !task.external_key ||
    typeof task.source_type !== "string" ||
    !task.source_type ||
    !url ||
    !Array.isArray(labels) ||
    !labels.every((label) => typeof label === "string" && label.length > 0)
  )
    return;
  // This verifies a complete provider payload, not the storage limits (the
  // memory server owns those). Missing data must not clear known labels.
  await write({
    external_key: task.external_key,
    source_type: task.source_type,
    host,
    repository,
    number,
    url,
    labels,
    ...(typeof title === "string" ? { title } : {}),
    ...(typeof state === "string" ? { state } : {}),
    ...(typeof isDraft === "boolean" ? { is_draft: isDraft } : {}),
  });
}
