import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../../dist/config.js";
import { registerKonfluxTools } from "../../dist/konflux-tools.js";

const cluster = "stone-prd-rh01.pg1f.p1.openshiftapps.com";
const { konfluxClusters } = loadConfig({ DATABASE_URL: "postgresql://localhost/memory" });
const detailsUrl = `https://konflux-ui.apps.${cluster}/ns/tenant/pipelinerun/build?test=1`;
const api = `https://kubearchive-api-server-product-kubearchive.apps.${cluster}`;
const taskRunsUrl = `${api}/apis/tekton.dev/v1/namespaces/tenant/taskruns?labelSelector=tekton.dev%2FpipelineRun%3Dbuild`;
const logUrl = (step) =>
  `${api}/api/v1/namespaces/tenant/pods/build-pod/log?container=step-${step}`;
const errorBody = "synthetic-private-error-body";
const failed = { type: "Succeeded", status: "False" };
const step = (name, exitCode) => ({ name, terminated: { exitCode } });

function setup(t, responses = [], token = "synthetic-token") {
  const fetchImpl = t.mock.fn(async () => {
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  });
  let tool;
  registerKonfluxTools(
    {
      register: (definition) => {
        tool = definition;
      },
    },
    konfluxClusters,
    token,
    fetchImpl,
  );
  return {
    async call(args) {
      const result = await tool.handler(tool.schema.parse({ details_url: detailsUrl, ...args }));
      assert.equal(result.isError, false);
      assert.deepEqual(result.content, [
        { type: "text", text: JSON.stringify(result.structuredContent) },
      ]);
      return result.structuredContent;
    },
    expectGets(...urls) {
      const requests = fetchImpl.mock.calls.map(({ arguments: [url, options] }) => {
        assert.equal(options.method ?? "GET", "GET");
        assert.deepEqual(options.headers, { Authorization: `Bearer ${token}` });
        assert.ok(options.signal instanceof AbortSignal);
        return url;
      });
      assert.deepEqual(requests, urls);
    },
  };
}

test("Konflux parses the details URL and fetches only failed steps, without echoing log error bodies", async (t) => {
  const items = [
    {
      status: { conditions: [{ type: "Succeeded", status: "True" }], steps: [step("ignored", 1)] },
    },
    {},
    {
      metadata: { labels: { "tekton.dev/pipelineTask": "build" } },
      status: {
        conditions: [
          { type: "Other", status: "False", message: "ignored" },
          { ...failed, message: "Build failed", reason: "Failed" },
        ],
        podName: "build-pod",
        steps: [{ name: "not-terminated" }, step("ok", 0), step("compile", 2), step("upload", 1)],
      },
    },
    { status: { conditions: [{ ...failed, reason: "NoPod" }], steps: [step("setup", 1)] } },
    { status: { conditions: [failed], podName: "build-pod", steps: [step("ok", 0)] } },
  ];
  const tool = setup(t, [
    Response.json({ items }),
    new Response("first\nsecond\nthird\nlast\n\n"),
    new Response(errorBody, { status: 503 }),
  ]);
  assert.deepEqual(await tool.call({ tail_lines: 2 }), {
    pipelinerun: "build",
    namespace: "tenant",
    total_tasks: 5,
    failed_tasks: [
      {
        task: "build",
        pod: "build-pod",
        reason: "Build failed",
        steps: [
          { name: "compile", exit_code: 2, logs: "... (2 lines truncated) ...\nthird\nlast" },
          { name: "upload", exit_code: 1, logs: "[log fetch failed: HTTP 503]" },
        ],
      },
      {
        task: "unknown",
        pod: "",
        reason: "NoPod",
        steps: [{ name: "setup", exit_code: 1, logs: "" }],
      },
      { task: "unknown", pod: "build-pod", reason: "Unknown", steps: [] },
    ],
    summary: [" OK  unknown", " OK  unknown", "FAIL build", "FAIL unknown", "FAIL unknown"],
  });
  tool.expectGets(taskRunsUrl, logUrl("compile"), logUrl("upload"));
});

test("Konflux rejects missing credentials without a request", async (t) => {
  const tool = setup(t, [], "");
  assert.deepEqual(await tool.call(), { error: "KUBEARCHIVE_TOKEN not configured" });
  tool.expectGets();
});

test("Konflux rejects empty and unparseable details URLs without echoing the input or making requests", async (t) => {
  const tool = setup(t);
  assert.deepEqual(await tool.call({ details_url: "" }), { error: "details_url is required" });
  assert.deepEqual(
    await tool.call({ details_url: "https://example.test/private-details-sentinel" }),
    {
      error: "could not parse details_url",
    },
  );
  tool.expectGets();
});

test("Konflux rejects clusters outside the allowlist without a request", async (t) => {
  const tool = setup(t, [Response.json({ items: [] })]);
  assert.deepEqual(
    await tool.call({ details_url: detailsUrl.replace(cluster, `unlisted.${cluster}`) }),
    { error: "unsupported Konflux cluster" },
  );
  tool.expectGets();
});

test("Konflux rejects invalid Kubernetes namespaces and PipelineRun names without a request", async (t) => {
  const tool = setup(t);
  for (const url of [
    detailsUrl.replace("/tenant/", "/Invalid/"),
    detailsUrl.replace("/tenant/", `/${"a".repeat(64)}/`),
    detailsUrl.replace("/tenant/", "/tenant.invalid/"),
    detailsUrl.replace("/build", "/_build"),
    detailsUrl.replace("/build", "/build."),
    detailsUrl.replace("/build", "/build%2Cother"),
    detailsUrl.replace("/build", `/${"a".repeat(64)}`),
  ]) {
    assert.deepEqual(await tool.call({ details_url: url }), {
      error: "could not parse details_url",
    });
  }
  tool.expectGets();
});

test("Konflux accepts a Kubernetes label value for PipelineRun and encodes its selector", async (t) => {
  const tool = setup(t, [Response.json({ items: [] })]);
  const name = `Build.extra_${"a".repeat(51)}`;
  assert.equal(name.length, 63);
  assert.deepEqual(await tool.call({ details_url: detailsUrl.replace("/build", `/${name}`) }), {
    pipelinerun: name,
    namespace: "tenant",
    error: "No TaskRuns found for this PipelineRun",
  });
  tool.expectGets(taskRunsUrl.replace(/build$/, name));
});

function failedRun(podName, stepName) {
  return Response.json({
    items: [{ status: { conditions: [failed], podName, steps: [step(stepName, 1)] } }],
  });
}

test("Konflux keeps pod and step identifier characters in their URL components", async (t) => {
  const tool = setup(t, [failedRun("build pod", "compile+upload"), new Response("failure")]);
  const result = await tool.call();
  assert.equal(result.failed_tasks[0].steps[0].logs, "failure");
  tool.expectGets(
    taskRunsUrl,
    `${api}/api/v1/namespaces/tenant/pods/build%20pod/log?container=step-compile%2Bupload`,
  );
});

test("Konflux rejects nonpositive tail lengths before fetching logs", async (t) => {
  const tool = setup(t);
  for (const tail_lines of [0, -1]) {
    await assert.rejects(tool.call({ tail_lines }), /tail_lines/);
  }
  tool.expectGets();
});

test("Konflux does not truncate to zero when one log line exceeds the output budget", async (t) => {
  const line = "a".repeat(8_000);
  const tool = setup(t, [failedRun("build-pod", "compile"), new Response(line)]);
  const result = await tool.call({ tail_lines: 1 });
  assert.equal(result.failed_tasks[0].steps[0].logs, line);
});

test("Konflux keeps the tail of an over-limit stream, even across UTF-8 chunks and trailing LFs", async (t) => {
  const encoder = new TextEncoder();
  const end = encoder.encode("\nolder\nsecond-to-last\nlast 🙂\n");
  const chunks = [
    encoder.encode("first\n"),
    new Uint8Array(2 * 1024 * 1024).fill(97),
    end.subarray(0, end.length - 3),
    end.subarray(end.length - 3),
    new Uint8Array(1024 * 1024 + 1).fill(10),
  ];
  const stream = new ReadableStream({
    pull(controller) {
      const chunk = chunks.shift();
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
  });
  const tool = setup(t, [failedRun("build-pod", "compile"), new Response(stream)]);
  const result = await tool.call({ tail_lines: 4 });
  assert.equal(
    result.failed_tasks[0].steps[0].logs,
    "... (2 lines truncated) ...\nolder\nsecond-to-last\nlast 🙂",
  );
});

test("Konflux matches allowlisted cluster hosts case-insensitively", async (t) => {
  const tool = setup(t, [Response.json({ items: [] })]);
  assert.deepEqual(
    await tool.call({ details_url: detailsUrl.replace(cluster, cluster.toUpperCase()) }),
    {
      pipelinerun: "build",
      namespace: "tenant",
      error: "No TaskRuns found for this PipelineRun",
    },
  );
  tool.expectGets(taskRunsUrl);
});

test("Konflux reports an empty run", async (t) => {
  const tool = setup(t, [Response.json({ items: [] })]);
  assert.deepEqual(await tool.call(), {
    pipelinerun: "build",
    namespace: "tenant",
    error: "No TaskRuns found for this PipelineRun",
  });
  tool.expectGets(taskRunsUrl);
});

test("Konflux reports an HTTP failure without echoing the body", async (t) => {
  const tool = setup(t, [new Response(errorBody, { status: 503 })]);
  assert.deepEqual(await tool.call(), { error: "HTTP 503", message: "" });
  tool.expectGets(taskRunsUrl);
});

test("Konflux maps a fetch TimeoutError to connection_failed without waiting", async (t) => {
  const tool = setup(t, [new DOMException("synthetic-private-client-message", "TimeoutError")]);
  assert.deepEqual(await tool.call(), { error: "connection_failed", message: "timed out" });
  tool.expectGets(taskRunsUrl);
});

for (const [name, lines, keep, truncated] of [
  ["keeps short logs unchanged", ["first", "second", "third"], 3, 0],
  [
    "stops after the first truncation pass for ASCII logs",
    Array.from({ length: 100 }, (_, i) => `${i + 1} ${"a".repeat(100)}`),
    50,
    50,
  ],
  [
    "applies both truncation passes for Unicode logs",
    Array.from({ length: 100 }, (_, i) => `${i + 1} ${"🙂".repeat(24)}`),
    30,
    21,
  ],
]) {
  test(`Konflux ${name}`, async (t) => {
    const tool = setup(t, [
      Response.json({
        items: [
          { status: { conditions: [failed], podName: "build-pod", steps: [step("compile", 1)] } },
        ],
      }),
      new Response(lines.join("\n")),
    ]);
    const result = await tool.call();
    const marker = truncated ? [`... (${truncated} lines truncated) ...`] : [];
    assert.equal(
      result.failed_tasks[0].steps[0].logs,
      [...marker, ...lines.slice(-keep)].join("\n"),
    );
    tool.expectGets(taskRunsUrl, logUrl("compile"));
  });
}
