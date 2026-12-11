import { z } from "zod";
import { isObject } from "./artifacts.js";
import { type createToolRegistry, toolResult } from "./tools.js";

const detailsPattern =
  /https?:\/\/konflux-ui\.apps\.([a-zA-Z0-9.-]+)\/ns\/([^/?#]+)\/pipelinerun\/([^/?#]+)/;
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const labelValue = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$/;
// Do not assume KubeArchive honors Kubernetes' tailLines for archived logs.
const maxLogBytes = 1024 * 1024;
const maxOutputChars = 8000;

type Condition = { type?: string; status?: string; message?: string; reason?: string };
type TaskRun = {
  metadata?: { labels?: Record<string, string> };
  status?: {
    conditions?: Condition[];
    podName?: string;
    steps?: { name: string; terminated?: { exitCode?: number } }[];
  };
};
type FailedTask = {
  task: string;
  pod: string;
  reason: string;
  steps: { name: string; exit_code: number; logs: string }[];
};

function encodeComponent(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

async function readLogTail(body: ReadableStream<Uint8Array>, limit: number) {
  // Keep one extra byte so we know whether the window starts mid-line.
  const window = Buffer.alloc(limit + 1);
  let end = 0;
  let size = 0;
  let trailingNewlines = 0;
  let newlines = 0;
  function append(chunk: Uint8Array | number) {
    const length = typeof chunk === "number" ? chunk : chunk.length;
    const keep = Math.min(length, window.length);
    const first = Math.min(keep, window.length - end);
    if (typeof chunk === "number") {
      window.fill(10, end, end + first);
      window.fill(10, 0, keep - first);
    } else {
      const start = length - keep;
      window.set(chunk.subarray(start, start + first), end);
      window.set(chunk.subarray(start + first), 0);
    }
    end = (end + keep) % window.length;
    size = Math.min(size + keep, window.length);
  }

  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const byte of value) if (byte === 10) newlines++;
      let last = value.length;
      while (last > 0 && value[last - 1] === 10) last--;
      if (last > 0) {
        // Delay writing trailing LFs: tail() ignores them if the stream ends here.
        append(trailingNewlines);
        trailingNewlines = 0;
        append(value.subarray(0, last));
      }
      trailingNewlines += value.length - last;
    }
  } finally {
    reader.releaseLock();
  }
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  if (size <= limit) return { text: decoder.decode(window.subarray(0, size)), skipped: 0 };
  const bytes = Buffer.concat([window.subarray(end), window.subarray(0, end)]);
  const boundary = bytes.indexOf(10);
  const text = boundary < 0 ? "" : decoder.decode(bytes.subarray(boundary + 1));
  let skipped = newlines - trailingNewlines + 1;
  if (text) {
    skipped--;
    for (const byte of bytes.subarray(boundary + 1)) if (byte === 10) skipped--;
  }
  return { text, skipped };
}

async function apiGet(
  url: string,
  token: string,
  fetchImpl: typeof fetch,
  tailLines?: number,
): Promise<unknown> {
  let raw: string;
  let contentType: string | null;
  try {
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { error: `HTTP ${response.status}`, message: "" };
    }
    contentType = response.headers.get("content-type");
    if (tailLines !== undefined && response.body) {
      const { text, skipped } = await readLogTail(response.body, maxLogBytes);
      if (skipped || !contentType?.includes("json")) return tail(text, tailLines, skipped);
      raw = text;
    } else {
      raw = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await response.arrayBuffer());
      if (tailLines !== undefined && !contentType?.includes("json")) return tail(raw, tailLines);
    }
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    return { error: "connection_failed", message: timedOut ? "timed out" : "Request failed" };
  }
  if (!contentType?.includes("json")) return raw;
  try {
    const data: unknown = JSON.parse(raw);
    return tailLines !== undefined && typeof data === "string" ? tail(data, tailLines) : data;
  } catch {
    throw new Error("Invalid JSON from KubeArchive");
  }
}

function tail(text: string, count: number, skipped = 0): string {
  const trimmed = text.replace(/\n+$/, "");
  const lines = trimmed.split("\n");
  const dropped = skipped + (trimmed ? Math.max(0, lines.length - count) : 0);
  if (!dropped) return trimmed;
  return `... (${dropped} lines truncated) ...\n${lines.slice(-count).join("\n")}`;
}

function exceedsOutputBudget(result: object): boolean {
  // Python json.dumps uses ASCII escapes and spaces after separators.
  const json = JSON.stringify(result).replace(/"(?:[^"\\]|\\.)*"|[:,]/g, (part) =>
    part.length === 1 ? `${part} ` : part.replace(/[^\x20-\x7e]/g, () => "\\u0000"),
  );
  return json.length > maxOutputChars;
}

export function registerKonfluxTools(
  tools: ReturnType<typeof createToolRegistry>,
  allowedClusters: ReadonlySet<string>,
  token?: string,
  fetchImpl: typeof fetch = fetch,
): void {
  tools.register({
    name: "konflux_get_build_logs",
    description: `Fetch Konflux CI pipeline failure logs from KubeArchive.

Use when a Konflux pipeline check fails on a PR. Provide the
details_url from the GitHub check's detailsUrl field (the Konflux UI URL).

Returns failed TaskRun details with step-level logs for diagnosis.`,
    schema: z.strictObject({ details_url: z.string(), tail_lines: z.int().min(1).default(100) }),
    async handler({ details_url, tail_lines }) {
      if (!token) return toolResult({ error: "KUBEARCHIVE_TOKEN not configured" });
      if (!details_url) return toolResult({ error: "details_url is required" });
      const match = detailsPattern.exec(details_url);
      if (!match) return toolResult({ error: "could not parse details_url" });
      const [, capturedCluster, namespace, pipelinerun] = match;
      const cluster = capturedCluster.toLowerCase();
      if (!allowedClusters.has(cluster)) {
        return toolResult({ error: "unsupported Konflux cluster" });
      }
      if (!dnsLabel.test(namespace) || !labelValue.test(pipelinerun)) {
        return toolResult({ error: "could not parse details_url" });
      }
      const base = `https://kubearchive-api-server-product-kubearchive.apps.${cluster}`;
      const ns = encodeComponent(namespace);
      const label = encodeComponent(`tekton.dev/pipelineRun=${pipelinerun}`);
      const data = await apiGet(
        `${base}/apis/tekton.dev/v1/namespaces/${ns}/taskruns?labelSelector=${label}`,
        token,
        fetchImpl,
      );
      if (isObject(data) && "error" in data) return toolResult(data);
      const items = (isObject(data) ? data.items : undefined) as TaskRun[] | undefined;
      if (!items?.length) {
        return toolResult({
          pipelinerun,
          namespace,
          error: "No TaskRuns found for this PipelineRun",
        });
      }

      const summary: string[] = [];
      const failed_tasks: FailedTask[] = [];
      for (const tr of items) {
        const task = tr.metadata?.labels?.["tekton.dev/pipelineTask"] ?? "unknown";
        const failure = tr.status?.conditions?.find(
          (c) => c.type === "Succeeded" && c.status === "False",
        );
        summary.push(`${failure ? "FAIL" : " OK "} ${task}`);
        if (!failure) continue;
        const pod = tr.status?.podName ?? "";
        const steps: FailedTask["steps"] = [];
        for (const step of tr.status?.steps ?? []) {
          const exit_code = step.terminated?.exitCode ?? 0;
          if (exit_code === 0) continue;
          let logs = "";
          // URL parsing normalizes dot segments even if percent-encoded.
          if (pod === "." || pod === "..") {
            logs = "[log fetch failed: invalid pod name]";
          } else if (pod) {
            const log = await apiGet(
              `${base}/api/v1/namespaces/${ns}/pods/${encodeComponent(pod)}/log?container=${encodeComponent(`step-${step.name}`)}`,
              token,
              fetchImpl,
              tail_lines,
            );
            if (typeof log === "string") logs = log;
            else if (isObject(log) && "error" in log) {
              logs = `[log fetch failed: ${log.message || log.error}]`;
            }
          }
          steps.push({ name: step.name, exit_code, logs });
        }
        const reason =
          failure.message === undefined ? (failure.reason ?? "Unknown") : failure.message;
        failed_tasks.push({ task, pod, reason, steps });
      }
      const result = { pipelinerun, namespace, total_tasks: items.length, failed_tasks, summary };
      // These passes reduce log line counts, not necessarily the overall response size.
      for (const count of [Math.max(1, Math.floor(tail_lines / 2)), 30]) {
        if (!exceedsOutputBudget(result)) break;
        for (const task of failed_tasks) {
          for (const step of task.steps) step.logs = tail(step.logs, count);
        }
      }
      return toolResult(result);
    },
  });
}
