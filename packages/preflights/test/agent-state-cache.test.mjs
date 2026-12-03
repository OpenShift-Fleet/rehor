import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createPreflightRunContext } from "../dist/index.js";
import { createPopulatedRegistry } from "../dist/preflights/index.js";
import { createAgentStateCache } from "../dist/shared/agent-state-cache.js";
import { fakeJira, fakeMemory, fakePersistentState } from "./obsint-fixtures.mjs";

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
  const get = (cache, ctx) => cache(ctx, (store) => store.get("marker"));
  const set = (cache, ctx, value) => cache(ctx, (store) => store.set("marker", value));
  for (let i = 0; i < 100; i++) await set(first, context(`agent-${i}`), i);
  await set(second, context("agent-1"), "other preflight");
  assert.equal(await get(first, context("agent-0")), 0);
  await set(first, context("agent-100"), 100);
  assert.equal(await get(first, context("agent-1")), undefined);
  assert.equal(await get(first, context("agent-0")), 0);
  assert.equal(await get(second, context("agent-1")), "other preflight");
  assert.equal(await get(createAgentStateCache(), context("agent-0")), undefined);
  assert.equal(await get(first, context("agent-0", { instanceId: "other-instance" })), undefined);
});

test("active entries are pinned under LRU pressure and same-agent operations are rejected", async () => {
  const cache = createAgentStateCache();
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const first = cache(context("active"), async (store) => {
    entered.resolve();
    await gate.promise;
    await store.set("marker", 1);
    return "started";
  });
  await entered.promise;
  for (let i = 0; i < 99; i++) {
    await cache(context(`idle-${i}`), (store) => store.set("marker", i));
  }
  await cache(context("new"), (store) => store.set("marker", "new"));
  let invoked = false;
  await assert.rejects(
    cache(context("active"), async () => {
      invoked = true;
    }),
    /busy/,
  );
  assert.equal(await cache(context("idle-0"), (store) => store.get("marker")), undefined);
  gate.resolve();
  assert.equal(await first, "started");
  assert.equal(invoked, false);
  assert.equal(await cache(context("active"), (store) => store.get("marker")), 1);
});

test("100 active agents block admission without an unbounded overflow queue", async () => {
  const cache = createAgentStateCache();
  const gate = Promise.withResolvers();
  const runs = Array.from({ length: 100 }, (_, i) =>
    cache(context(`busy-${i}`), async (store) => {
      await gate.promise;
      await store.set("marker", i);
    }),
  );
  await assert.rejects(
    cache(context("overflow"), async () => {}),
    /busy/,
  );
  gate.resolve();
  await Promise.all(runs);
  await cache(context("overflow"), (store) => store.set("marker", "admitted"));
  assert.equal(await cache(context("busy-0"), (store) => store.get("marker")), undefined);
});

test("a failed cache-backed operation releases the agent for retry", async () => {
  const cache = createAgentStateCache();
  const gate = Promise.withResolvers();
  const first = cache(context("agent"), async () => {
    await gate.promise;
    throw new Error("failure");
  });
  await assert.rejects(
    cache(context("agent"), async () => "unexpected"),
    /busy/,
  );
  gate.resolve();
  await assert.rejects(first, /failure/);
  assert.equal(await cache(context("agent"), async () => "retried"), "retried");
});

test("explicit state stores bypass cache serialization", async () => {
  const cache = createAgentStateCache();
  const explicit = fakePersistentState();
  const ctx = context("explicit-agent", { persistentState: explicit });
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const first = cache(ctx, async (store) => {
    assert.equal(store, explicit);
    entered.resolve();
    await gate.promise;
  });
  await entered.promise;
  assert.equal(await cache(ctx, async (store) => store === explicit), true);
  gate.resolve();
  await first;
});

test("concurrent weekly runs send once per agent without blocking another agent or preflight", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-30T09:00:00Z") });
  const registry = createPopulatedRegistry();
  const weekly = registry.get("obsint-weekly-status-update");
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let sent = 0;
  const slack = {
    send: async () => true,
    sendTo: async () => {
      sent++;
      if (sent === 1) {
        entered.resolve();
        await gate.promise;
      }
      return true;
    },
  };
  const proxy = { baseUrl: "https://proxy.example", fetch: async () => new Response("Report") };
  const run = (agent) => weekly.run(context(agent, { proxy, slack }), weekly.input.parse({}));
  const first = run("active-weekly");
  await entered.promise;
  const second = await run("active-weekly");
  assert.equal(second.status, "error");
  assert.match(second.content, /busy; retry later/);
  const other = await run("other-weekly");
  assert.equal(other.status, "skip");
  assert.equal(sent, 2);

  const cve = registry.get("obsint-cve-scan");
  const jira = fakeJira({
    issues: [
      { key: "TEST-1", fields: { summary: "CVE-2026-1234", fixVersions: [{ name: "2026Q4" }] } },
    ],
  });
  assert.equal(
    (await cve.run(context("active-weekly", { jira }), cve.input.parse({ label: "team" }))).status,
    "start",
  );
  gate.resolve();
  assert.equal((await first).status, "skip");
  assert.match((await run("active-weekly")).content, /already announced/);
  assert.equal(sent, 2);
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
