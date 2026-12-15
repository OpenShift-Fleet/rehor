import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { isForwardedPreflightVariable, isSandboxEnvironmentVariable } from "../dist/preflight-env.js";
import { runTsPreflight } from "../dist/preflight-engine-ts.js";
import { createPrSnapshotWriter, readPrSnapshotConfig } from "../dist/pr-snapshot-writer.js";

const token = "fixture-snapshot-token";
const tokenKey = "PR_SNAPSHOT_WRITE_TOKEN";
const originKey = "AGENT_DISPATCHER_PR_SNAPSHOT_MEMORY_ORIGIN";
const ordinaryToken = "fixture-preflight-token";
const env = (origin) => ({ [tokenKey]: token, [originKey]: origin });
const snapshotPath = "/api/internal/pull-requests";

const snapshots = [
  { external_key: "GH-1", source_type: "jira", host: "github", repository: "org/demo", number: 3,
    url: "https://github.com/org/demo/pull/3", labels: ["ready-for-review"], state: "OPEN" },
  { external_key: "GL-2", source_type: "gitlab", host: "gitlab", repository: "team/sub/demo", number: 4,
    url: "https://gitlab.example/team/sub/demo/-/merge_requests/4", labels: [], state: "opened" },
];

const secondGithub = { ...snapshots[0], number: 5, url: "https://github.com/org/demo/pull/5" };
const tasks = snapshots.map((snapshot) => ({
  external_key: snapshot.external_key, source_type: snapshot.source_type, status: "pr_open",
  repo: snapshot.repository, metadata: { prs: (snapshot.host === "github" ? [snapshot, secondGithub] : [snapshot]).map(
    (pr) => ({ repo: pr.repository, host: pr.host, number: pr.number }),
  ) },
}));

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

async function serve(t, handler) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}`;
}

test("snapshot configuration is optional, deployment-only, and rejects unsafe origins", () => {
  assert.equal(readPrSnapshotConfig({}), undefined);
  for (const values of [
    { [tokenKey]: token }, { [originKey]: "http://memory" },
    env("https://user:password@memory"), env("file:///tmp"), env("http://memory/mcp"),
    env("https://memory?ignored=1"), { ...env("http://memory"), [tokenKey]: "new\nline" },
  ]) assert.throws(() => readPrSnapshotConfig(values), /requires a token and a private memory-server origin/);
  assert.equal(readPrSnapshotConfig(env("http://memory")).endpoint.href, `http://memory${snapshotPath}`);
  for (const key of [tokenKey, originKey]) {
    assert.equal(isForwardedPreflightVariable(key), false);
    assert.equal(isSandboxEnvironmentVariable(key), false);
  }
});

test("dispatcher preflights refresh complete GitHub and GitLab labels on skip, without exposing write credentials", async (t) => {
  const writes = [];
  const warnings = [];
  const log = (event, status, options) => warnings.push({ event, status, ...options });
  const failure = (category, snapshotHttpStatus, attempted, rejected, skipped) => ({
    event: "preflight.pr_snapshot", status: "failure", category, snapshotHttpStatus,
    snapshotCounts: { attempted, rejected, skipped },
  });
  let connection = { totalCount: 1, nodes: [{ name: "ready-for-review" }] };
  let gitlabLabels = [];
  let detailFailure = false;
  let writeStatuses = [];
  const origin = await serve(t, async (req, res) => {
    const path = req.url.split("?")[0];
    const expected = path === snapshotPath ? token : ordinaryToken;
    if (req.headers.authorization !== `Bearer ${expected}`) {
      return json(res, 403, {});
    }
    if (path === "/api/tasks") return json(res, 200, { items: tasks });
    if (path === "/api/tasks/capacity") return json(res, 200, { active: 2, max: 10 });
    if (path === "/github/graphql") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { query, variables: { number } } = JSON.parse(body);
      if (!/labels\(first: 100\)/.test(query)) return json(res, 400, {});
      if (detailFailure) return json(res, 503, {});
      return json(res, 200, { data: { repository: { pullRequest: {
        state: "OPEN", mergeable: "MERGEABLE", url: number === 5 ? secondGithub.url : snapshots[0].url, labels: connection,
      } } } });
    }
    if (path.startsWith("/github/")) return json(res, 200, []);
    if (path.endsWith("/merge_requests/4")) return json(res, 200, {
      state: "opened", web_url: snapshots[1].url, blocking_discussions_resolved: true, labels: gitlabLabels,
    });
    if (path.endsWith("/merge_requests/4/notes")) return json(res, 200, []);
    if (path === snapshotPath) {
      let body = "";
      for await (const chunk of req) body += chunk;
      writes.push(JSON.parse(body));
      const status = writeStatuses.shift() ?? 200;
      return json(res, status, { updated: status === 200 });
    }
    return json(res, 404, {});
  });
  const run = (enableWrites, preflights = ["gh-pr-status", "gl-mr-status"]) => {
    const snapshots = enableWrites ? createPrSnapshotWriter(readPrSnapshotConfig(env(origin)), fetch, log) : undefined;
    return runTsPreflight({
      profile: { name: "agent", workflow: "jira-sprint", preflights },
      wiring: {
        instanceId: "fixture", memory: { baseUrl: `${origin}/mcp`, token: ordinaryToken }, proxyBaseUrl: origin,
        writePullRequestSnapshot: snapshots?.write,
      },
    }).finally(() => snapshots?.report());
  };
  const disabled = await run(false);
  assert.equal(disabled.action, "skip");
  assert.deepEqual(writes, []);
  assert.deepEqual(await run(true), disabled);
  assert.deepEqual(writes.splice(0), [snapshots[0], secondGithub, snapshots[1]]);
  const renovate = [{ id: "renovate-pr-status", with: { task_key_prefix: "GH-" } }];
  assert.deepEqual(await run(true, renovate), await run(false, renovate));
  assert.deepEqual(writes.splice(0), [snapshots[0], secondGithub]);

  // Partial, missing, malformed and failed provider reads never erase a cache.
  gitlabLabels = undefined;
  for (const partial of [undefined, { totalCount: 101, nodes: [{ name: "incomplete" }] },
    { totalCount: 1, nodes: [null] }]) {
    connection = partial;
    assert.deepEqual(await run(true), disabled);
    assert.deepEqual(writes, []);
  }
  detailFailure = true;
  assert.equal((await run(true)).action, "skip");
  assert.deepEqual(writes, []);
  detailFailure = false;

  // Auth/network/server failure is observable but does not change the decision.
  connection = { totalCount: 0, nodes: [] };
  gitlabLabels = ["retry"];
  writeStatuses = [503];
  assert.deepEqual(await run(true), disabled);
  assert.deepEqual(warnings.splice(0), [failure("internal", 503, 1, 0, 2)]);
  assert.deepEqual(writes.splice(0), [{ ...snapshots[0], labels: [] }]);
  writeStatuses = [404, 409, 200];
  assert.deepEqual(await run(true), disabled);
  assert.deepEqual(warnings.splice(0), [failure("response", 404, 3, 2, 0)]);
  assert.deepEqual(writes.splice(0), [
    { ...snapshots[0], labels: [] }, { ...secondGithub, labels: [] }, { ...snapshots[1], labels: ["retry"] },
  ]);
  writeStatuses = [409, 503];
  assert.deepEqual(await run(true), disabled);
  assert.deepEqual(warnings, [failure("internal", 503, 2, 1, 1)]);
  assert.deepEqual(writes, [{ ...snapshots[0], labels: [] }, { ...secondGithub, labels: [] }]);
});

test("snapshot POST never follows redirects and a cancelled entry does not poison the cycle writer", async (t) => {
  const seen = [];
  const origin = await serve(t, (req, res) => {
    seen.push(req.url);
    res.writeHead(307, { location: "/unexpected-redirect" }).end();
  });
  const warnings = [];
  const { write, report } = createPrSnapshotWriter(readPrSnapshotConfig(env(origin)), fetch, (_, __, options) => warnings.push(options));
  await write(snapshots[0], AbortSignal.abort());
  report();
  assert.deepEqual(seen, []);
  assert.deepEqual(warnings, []);
  await write(snapshots[0]);
  await write(snapshots[1]);
  report();
  assert.deepEqual(seen, [snapshotPath]);
  assert.deepEqual(warnings, [{ category: "network", snapshotCounts: { attempted: 1, rejected: 0, skipped: 1 }, snapshotHttpStatus: undefined }]);
});
