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
    url: "https://github.com/org/demo/pull/3", labels: ["ready-for-review"] },
  { external_key: "GL-2", source_type: "gitlab", host: "gitlab", repository: "team/sub/demo", number: 4,
    url: "https://gitlab.example/team/sub/demo/-/merge_requests/4", labels: [] },
];

const tasks = snapshots.map((snapshot) => ({
  external_key: snapshot.external_key, source_type: snapshot.source_type, status: "pr_open",
  repo: snapshot.repository, metadata: { prs: [{ repo: snapshot.repository, host: snapshot.host, number: snapshot.number }] },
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
  let connection = { totalCount: 1, nodes: [{ name: "ready-for-review" }] };
  let gitlabLabels = [];
  let detailFailure = false;
  let writeStatus = 200;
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
      if (!/labels\(first: 100\)/.test(JSON.parse(body).query)) return json(res, 400, {});
      if (detailFailure) return json(res, 503, {});
      return json(res, 200, { data: { repository: { pullRequest: {
        state: "OPEN", mergeable: "MERGEABLE", url: snapshots[0].url, labels: connection,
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
      return json(res, writeStatus, { updated: writeStatus === 200 });
    }
    return json(res, 404, {});
  });
  const run = (enableWrites) => runTsPreflight({
    profile: { name: "agent", workflow: "jira-sprint", preflights: ["gh-pr-status", "gl-mr-status"] },
    wiring: {
      instanceId: "fixture", memory: { baseUrl: `${origin}/mcp`, token: ordinaryToken }, proxyBaseUrl: origin,
      ...(enableWrites ? { writePullRequestSnapshot: createPrSnapshotWriter(readPrSnapshotConfig(env(origin)), fetch, () => warnings.push("failed")) } : {}),
    },
  });
  const disabled = await run(false);
  assert.equal(disabled.action, "skip");
  assert.deepEqual(writes, []);
  assert.deepEqual(await run(true), disabled);
  assert.deepEqual(writes.splice(0), snapshots);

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
  writeStatus = 503;
  assert.deepEqual(await run(true), disabled);
  assert.deepEqual(warnings, ["failed"]);
  assert.deepEqual(writes.splice(0), [{ ...snapshots[0], labels: [] }]);
  writeStatus = 409;
  assert.deepEqual(await run(true), disabled);
  assert.deepEqual(writes, [{ ...snapshots[0], labels: [] }, { ...snapshots[1], labels: ["retry"] }]);
});

test("snapshot POST never follows redirects and a cancelled entry does not poison the cycle writer", async (t) => {
  const seen = [];
  const origin = await serve(t, (req, res) => {
    seen.push(req.url);
    res.writeHead(307, { location: "/unexpected-redirect" }).end();
  });
  const warnings = [];
  const writer = createPrSnapshotWriter(readPrSnapshotConfig(env(origin)), fetch, () => warnings.push("failed"));
  await writer(snapshots[0], AbortSignal.abort());
  assert.deepEqual(seen, []);
  assert.deepEqual(warnings, []);
  await writer(snapshots[0]);
  await writer(snapshots[1]);
  assert.deepEqual(seen, [snapshotPath]);
  assert.deepEqual(warnings, ["failed"]);
});
