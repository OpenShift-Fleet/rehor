import { z } from "zod";
import { isObject } from "./artifacts.js";
import { type createToolRegistry, toolResult } from "./tools.js";

const detailsPattern =
  /https?:\/\/konflux-ui\.apps\.([a-zA-Z0-9.-]+)\/ns\/([^/?#]+)\/pipelinerun\/([^/?#]+)/;
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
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

async function apiGet(
  url: string,
  token: string,
  fetchImpl: typeof fetch,
  byteLimit?: number,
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
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    if (byteLimit !== undefined && response.body) {
      const reader = response.body.getReader();
      let bytes = 0;
      raw = "";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > byteLimit) {
            await reader.cancel();
            return { error: "log exceeds byte limit", message: "" };
          }
          raw += decoder.decode(value, { stream: true });
        }
        raw += decoder.decode();
      } finally {
        reader.releaseLock();
      }
    } else {
      raw = decoder.decode(await response.arrayBuffer());
    }
    contentType = response.headers.get("content-type");
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    return { error: "connection_failed", message: timedOut ? "timed out" : "Request failed" };
  }
  if (!contentType?.includes("json")) return raw;
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("Invalid JSON from KubeArchive");
  }
}

function tail(text: string, count: number): string {
  const trimmed = text.replace(/\n+$/, "");
  const lines = trimmed.split("\n");
  if (lines.length <= count) return trimmed;
  return `... (${lines.length - count} lines truncated) ...\n${lines.slice(-count).join("\n")}`;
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
      if (!dnsLabel.test(namespace) || !dnsLabel.test(pipelinerun)) {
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
              maxLogBytes,
            );
            if (typeof log === "string") logs = tail(log, tail_lines);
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
