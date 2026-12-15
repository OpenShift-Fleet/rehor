import type { MemoryTask } from "./memory-server.js";

export interface PullRequestSnapshot {
  readonly external_key: string;
  readonly source_type: string;
  readonly host: "github" | "gitlab";
  readonly repository: string;
  readonly number: number;
  readonly url: string;
  readonly labels: readonly string[];
}

/** Dispatcher-owned best-effort write; never carries credentials in the payload. */
export type PullRequestSnapshotWriter = (
  snapshot: PullRequestSnapshot,
  signal?: AbortSignal,
) => Promise<void>;

export async function refreshPullRequestSnapshot(
  write: PullRequestSnapshotWriter | undefined,
  task: MemoryTask,
  host: PullRequestSnapshot["host"],
  repository: string,
  number: number,
  url: unknown,
  labels: unknown,
): Promise<void> {
  if (
    !write ||
    !task.external_key ||
    typeof task.source_type !== "string" ||
    !task.source_type ||
    typeof url !== "string" ||
    !url ||
    !Array.isArray(labels) ||
    labels.length > 100 ||
    !labels.every(
      (label) =>
        typeof label === "string" &&
        label.length > 0 &&
        Array.from(label).length <= 500 &&
        !label.includes("\0"),
    )
  )
    return;
  // Missing or invalid provider data is not an empty snapshot. A real empty
  // set is posted so removed labels disappear from search.
  await write({
    external_key: task.external_key,
    source_type: task.source_type,
    host,
    repository,
    number,
    url,
    labels,
  });
}
