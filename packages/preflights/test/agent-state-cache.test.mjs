import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createPreflightRunContext } from "../dist/index.js";
import { createPopulatedRegistry } from "../dist/preflights/index.js";
import { createAgentStateCache } from "../dist/shared/agent-state-cache.js";
import { fakeJira, fakeMemory } from "./obsint-fixtures.mjs";

const context = (agentId, extra = {}) =>
  createPreflightRunContext({
    instanceId: "same-instance",
    agentId,
    memory: fakeMemory(),
    ...extra,
  });

test("each preflight cache holds 100 agents; hits refresh LRU and other caches stay independent", async () => {
  const first = createAgentStateCache();
  const second = createAgentStateCache();
  for (let i = 0; i < 100; i++) await first(context(`agent-${i}`)).set("marker", i);
  await second(context("agent-1")).set("marker", "other preflight");
  assert.equal(await first(context("agent-0")).get("marker"), 0);
  await first(context("agent-100")).set("marker", 100);
  assert.equal(await first(context("agent-1")).get("marker"), undefined);
  assert.equal(await first(context("agent-0")).get("marker"), 0);
  assert.equal(await second(context("agent-1")).get("marker"), "other preflight");
  assert.equal(await createAgentStateCache()(context("agent-0")).get("marker"), undefined);
  assert.equal(
    await first(context("agent-0", { instanceId: "other-instance" })).get("marker"),
    undefined,
  );
});

test("four obs-int modules retain independent per-agent fallback state across runs", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-02T09:00:00Z") });
  const registry = createPopulatedRegistry();
  const jira = fakeJira({
    issues: [
      { key: "TEST-1", fields: { summary: "CVE-2026-1234", fixVersions: [{ name: "2026Q4" }] } },
    ],
  });
  const proxy = {
    baseUrl: "https://proxy.example",
    fetch: async (url) =>
      url.includes("open-prs.csv")
        ? new Response(
            "repo,pr_id,title,url,date_created,ci_status,author\nrepo,1,Test,https://example.test/1,2026-11-01,failed,app/dependabot",
          )
        : new Response("", { status: 404 }),
  };
  const cases = [
    ["obsint-backlog-scan", { label: "team", grooming_day: 0 }],
    ["obsint-cve-scan", { label: "team" }],
    ["obsint-mintmaker-prs", {}],
    ["obsint-weekly-status-update", {}],
  ];
  for (const [id, input] of cases) {
    const preflight = registry.get(id);
    const params = preflight.input.parse(input);
    const run = (agentId) => preflight.run(context(agentId, { jira, proxy }), params);
    assert.equal((await run("repository-a/profile")).status, "start", id);
    assert.equal((await run("repository-a/profile")).status, "skip", id);
    assert.equal((await run("repository-b/profile")).status, "start", id);
  }
  // Churning backlog agents must not evict CVE's same-agent marker.
  const backlog = registry.get("obsint-backlog-scan");
  const params = backlog.input.parse({ label: "team", grooming_day: 0 });
  for (let i = 0; i < 101; i++) {
    await backlog.run(context(`churn-${i}`, { jira }), params);
  }
  const cve = registry.get("obsint-cve-scan");
  assert.equal(
    (await cve.run(context("repository-a/profile", { jira }), cve.input.parse({ label: "team" })))
      .status,
    "skip",
  );
});

test("a fresh process starts with empty preflight state", async () => {
  const jira = fakeJira({
    issues: [
      { key: "TEST-1", fields: { summary: "CVE-2026-1234", fixVersions: [{ name: "2026Q4" }] } },
    ],
  });
  const preflight = createPopulatedRegistry().get("obsint-cve-scan");
  const params = preflight.input.parse({ label: "team" });
  const run = () => preflight.run(context("restart-agent", { jira }), params);
  assert.equal((await run()).status, "start");
  assert.equal((await run()).status, "skip");
  const script = `
    import { createPopulatedRegistry } from "./packages/preflights/dist/preflights/index.js";
    import { createPreflightRunContext } from "./packages/preflights/dist/index.js";
    import { fakeJira, fakeMemory } from "./packages/preflights/test/obsint-fixtures.mjs";
    const jira = fakeJira({ issues: [{ key: "TEST-1", fields: { summary: "CVE-2026-1234", fixVersions: [{ name: "2026Q4" }] } }] });
    const ctx = createPreflightRunContext({ instanceId: "same-instance", agentId: "restart-agent", memory: fakeMemory(), jira });
    const preflight = createPopulatedRegistry().get("obsint-cve-scan");
    const result = await preflight.run(ctx, preflight.input.parse({ label: "team" }));
    process.stdout.write(result.status);
  `;
  assert.equal(
    execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: fileURLToPath(new URL("../../..", import.meta.url)),
      encoding: "utf8",
    }),
    "start",
  );
});
