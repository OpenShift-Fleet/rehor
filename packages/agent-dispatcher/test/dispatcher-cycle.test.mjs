import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { runDispatcherCycle } from "../dist/dispatcher-cycle.js";
import { SessionDispatcher } from "../dist/dispatch-sessions.js";
import { createLifecycleLogger } from "../dist/logging.js";
import { renderSecretTemplates } from "../dist/secret-rendering.js";
import { runTsPreflight } from "../dist/preflight-engine-ts.js";
import { createPreflightRegistry, definePreflight } from "@rehor/preflights";
import { z } from "zod";

const urls = ["https://example.test/one.git", "https://example.test/two.git"];
const start = (prompt = "secret-prompt") => ({ action: "start", prompt, scripts: [] });
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Parse a lifecycle record, requiring an ISO 8601 timestamp, and strip it. */
const parsed = (line) => {
  const { time, ...record } = JSON.parse(line);
  assert.match(time, ISO_TIME);
  return record;
};
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const tick = () => new Promise((resolve) => setImmediate(resolve));
const profile = (name, root) => ({ name, botRoot: root, workflow: name, instanceDir: `${root}/${name}` });
// Weekday window in Europe/Prague; 2026-11-23 is a Monday, 2026-11-29 a Sunday.
const weekdayWindow = { timezone: "Europe/Prague", start: "0 8 * * 1-5", end: "0 18 * * 1-5" };
const monday = () => new Date("2026-11-23T10:00:00Z");
const sunday = () => new Date("2026-11-29T10:00:00Z");
const options = (extra = {}) => ({
  repositoriesJson: JSON.stringify(urls), cacheRoot: "/cache", env: { BOT_INSTANCE_ID: "secret-instance", BOT_MEMORY_URL: "https://memory.example/mcp" },
  memoryCredential: async () => "fixture-token", dispatcher: new SessionDispatcher(), launch: async () => "gone", ...extra,
});

test("launch receives agent ID, original start decision and script metadata with mock-only dependencies", async () => {
  const decision = {
    action: "start", prompt: "sensitive prompt",
    scripts: [{ name: "gh-pr-status", status: "start", content: "sensitive content" }],
  };
  const selected = profile("agent", "one");
  const calls = [];
  const opts = options({
    repositoriesJson: JSON.stringify([urls[0]]),
    launch: async (...args) => { calls.push(args); return "gone"; },
    dependencies: {
      syncRepositories: async () => [{ name: "one", path: "one", revision: "abc" }],
      discoverProfiles: async () => [selected],
      preflight: async () => decision,
    },
  });
  const result = await runDispatcherCycle(opts);
  await opts.dispatcher.drain();
  assert.equal(result.repositories[0].profiles[0].status, "started");
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], selected);
  assert.match(calls[0][1], /^[0-9a-f]{64}$/);
  assert.equal(calls[0][2], decision.prompt);
  assert.equal(calls[0][3], decision);
  assert.deepEqual(calls[0][3].scripts, decision.scripts);
  assert.doesNotMatch(JSON.stringify(result), /sensitive|gh-pr-status/);
});

test("each agent waits five minutes between checks, including skip and error", async () => {
  let now = 0;
  const calls = [];
  const opts = options({
    now: () => now,
    dependencies: {
      syncRepositories: async (_root, [repo]) => [{ name: repo.name, path: repo.name, revision: "abc" }],
      discoverProfiles: async (root) => [profile("same", root)],
      preflight: async ({ repositoryUrl, wiring }) => {
        calls.push(repositoryUrl);
        return { action: repositoryUrl.endsWith("/one.git") ? "skip" : "error", transcript: "", scripts: [] };
      },
    },
  });
  const statuses = async () => (await runDispatcherCycle(opts)).repositories.map((r) => r.profiles[0].status);
  assert.deepEqual(await statuses(), ["skip", "error"]);
  now = 299_999;
  assert.deepEqual(await statuses(), ["throttled", "throttled"]);
  now = 300_000;
  assert.deepEqual(await statuses(), ["skip", "error"]);
  assert.deepEqual(calls, [urls[0], urls[1], urls[0], urls[1]]);
});

test("same-named profiles in different repositories keep separate preflight state across cycles", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-02T09:00:00Z") });
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    return new Response(JSON.stringify({ issues: [{ key: "TEST-1", fields: { summary: "Backlog" } }], isLast: true }), {
      headers: { "Content-Type": "application/json" },
    });
  });
  let now = 0;
  const opts = options({
    now: () => now,
    serviceGatewayUrl: new URL("https://proxy.example"),
    logger: createLifecycleLogger({ write: () => {} }),
    dependencies: {
      syncRepositories: async (_root, [repo]) => [{ name: repo.name, path: repo.name, revision: "abc" }],
      discoverProfiles: async (root) => [{
        ...profile("same", root),
        preflightEnv: {},
        preflights: [{ id: "obsint-backlog-scan", with: { label: "team", grooming_day: 0 } }],
      }],
    },
  });
  const statuses = async () => (await runDispatcherCycle(opts)).repositories.map((r) => r.profiles[0].status);
  assert.deepEqual(await statuses(), ["started", "started"]);
  await opts.dispatcher.drain();
  now += 300_000;
  assert.deepEqual(await statuses(), ["skip", "skip"]);
  assert.equal(requests, 2);
});

test("per-agent preflight environment overrides shared instance identity", async () => {
  const seen = [];
  const opts = options({
    env: { BOT_INSTANCE_ID: "shared", BOT_LABEL: "shared", BOT_MEMORY_URL: "https://memory.example/mcp" },
    dependencies: {
      syncRepositories: async (_root, [repo]) => [{ name: repo.name, path: repo.name, revision: "abc" }],
      discoverProfiles: async (root) => [{ ...profile("same", root), preflightEnv: { BOT_INSTANCE_ID: `${root}-例`, BOT_LABEL: `${root}-label` } }],
      preflight: async ({ wiring }) => { seen.push(wiring); return { action: "skip", transcript: "", scripts: [] }; },
    },
  });
  await runDispatcherCycle(opts);
  assert.deepEqual(seen.map((wiring) => wiring.instanceId), ["one-例", "two-例"]);
});

test("deployment bot Jira identity defaults into preflight wiring", async () => {
  const seen = [];
  const lines = [];
  const opts = options({
    env: {
      BOT_INSTANCE_ID: "fixture",
      BOT_MEMORY_URL: "https://memory.example/mcp",
      BOT_JIRA_EMAIL: "bot@example.invalid",
    },
    logger: createLifecycleLogger({ write: (line) => lines.push(line) }),
    dependencies: {
      syncRepositories: async (_root, [repo]) => [{ name: repo.name, path: repo.name, revision: "abc" }],
      discoverProfiles: async (root) => [profile("same", root)],
      preflight: async ({ wiring }) => { seen.push(wiring); return { action: "skip", transcript: "", scripts: [] }; },
    },
  });
  const result = await runDispatcherCycle(opts);
  assert.equal(result.repositories[0].profiles[0].status, "skip");
  assert.deepEqual(seen.map((wiring) => wiring.jiraEmail), ["bot@example.invalid", "bot@example.invalid"]);
  // The identity is wiring only: it never enters cycle results or logs.
  assert.doesNotMatch(JSON.stringify([result, lines]), /bot@example\.invalid/);
});

test("absent bot Jira identity leaves the wiring without one", async () => {
  const seen = [];
  const opts = options({
    env: { BOT_INSTANCE_ID: "fixture", BOT_MEMORY_URL: "https://memory.example/mcp" },
    dependencies: {
      syncRepositories: async (_root, [repo]) => [{ name: repo.name, path: repo.name, revision: "abc" }],
      discoverProfiles: async (root) => [profile("same", root)],
      preflight: async ({ wiring }) => { seen.push(wiring); return { action: "skip", transcript: "", scripts: [] }; },
    },
  });
  await runDispatcherCycle(opts);
  assert.ok(seen.length > 0);
  for (const wiring of seen) assert.ok(!("jiraEmail" in wiring));
});

test("per-profile preflight environment overrides the deployment bot Jira identity", async () => {
  // Same layering as BOT_INSTANCE_ID: a profile may carry its own identity,
  // and an explicit `with.email` declaration still wins above both.
  const seen = [];
  const opts = options({
    env: { BOT_INSTANCE_ID: "shared", BOT_MEMORY_URL: "https://memory.example/mcp", BOT_JIRA_EMAIL: "deployed@example.invalid" },
    dependencies: {
      syncRepositories: async (_root, [repo]) => [{ name: repo.name, path: repo.name, revision: "abc" }],
      discoverProfiles: async (root) => [{ ...profile("same", root), preflightEnv: { BOT_JIRA_EMAIL: `${root}-bot@example.invalid` } }],
      preflight: async ({ wiring }) => { seen.push(wiring.jiraEmail); return { action: "skip", transcript: "", scripts: [] }; },
    },
  });
  await runDispatcherCycle(opts);
  assert.deepEqual(seen, ["one-bot@example.invalid", "two-bot@example.invalid"]);
});

test("each profile's approved settings reach the wiring as their own instance env unit", async () => {
  // The wiring carries the profile's preflightEnv verbatim — never the
  // merged environment, so deployment-only settings (the shared identity,
  // the Jira identity, the memory route) stay out of the unit.
  const seen = [];
  const opts = options({
    env: { BOT_INSTANCE_ID: "shared", BOT_MEMORY_URL: "https://memory.example/mcp", BOT_JIRA_EMAIL: "deployed@example.invalid" },
    dependencies: {
      syncRepositories: async (_root, [repo]) => [{ name: repo.name, path: repo.name, revision: "abc" }],
      discoverProfiles: async (root) => [
        { ...profile("same", root), preflightEnv: { BOT_INSTANCE_ID: `${root}-例`, BOT_LABEL: `${root}-label`, BOT_MAX_PRS: "5" } },
      ],
      preflight: async ({ wiring }) => { seen.push(wiring.instanceEnv); return { action: "skip", transcript: "", scripts: [] }; },
    },
  });
  await runDispatcherCycle(opts);
  assert.deepEqual(seen, [
    { BOT_INSTANCE_ID: "one-例", BOT_LABEL: "one-label", BOT_MAX_PRS: "5" },
    { BOT_INSTANCE_ID: "two-例", BOT_LABEL: "two-label", BOT_MAX_PRS: "5" },
  ]);
});

test("deployment memory URL cannot be replaced by profile in preflight wiring", async () => {
  for (const deploymentUrl of [undefined, "", "https://memory.example/mcp"]) {
    const seen = [];
    const opts = options({
      env: { BOT_INSTANCE_ID: "fixture", BOT_MEMORY_URL: deploymentUrl, JIRA_MCP_URL: "http://jira.internal/mcp", EXECUTOR_ADDR: "executor.internal:9090" },
      dependencies: {
        syncRepositories: async (_root, [repo]) => [{ name: repo.name, path: repo.name, revision: "abc" }],
        discoverProfiles: async (root) => [{ ...profile("same", root), preflightEnv: { BOT_MEMORY_URL: "https://untrusted.example/mcp" } }],
        preflight: async ({ wiring }) => { seen.push(wiring.memory.baseUrl); return { action: "skip", transcript: "", scripts: [] }; },
      },
    });
    await runDispatcherCycle(opts);
    assert.deepEqual(seen, deploymentUrl ? [deploymentUrl, deploymentUrl] : []);
  }
});

test("required wiring failures identify every profile without exposing values or running work", async () => {
  const valid = { BOT_INSTANCE_ID: "identity-例", BOT_MEMORY_URL: "https://memory.example/mcp" };
  for (const [field, value, reason] of [
    ["BOT_INSTANCE_ID", undefined, "configuration"], ["BOT_INSTANCE_ID", "", "configuration"], ["BOT_INSTANCE_ID", " \t", "configuration"],
    ["BOT_MEMORY_URL", undefined, "configuration"], ["BOT_MEMORY_URL", "", "configuration"], ["BOT_MEMORY_URL", " \t", "configuration"],
    ["memory credential", undefined, "configuration"], ["memory credential", "", "configuration"], ["memory credential", " \t", "configuration"],
    ["memory credential", "throw", "execution"],
  ]) {
    const lines = [];
    let calls = 0;
    const env = field === "memory credential" ? valid : { ...valid, [field]: value };
    const credential = field === "memory credential"
      ? value === undefined ? undefined : async () => { if (value === "throw") throw new Error("private-mint-error"); return value; }
      : async () => "private-minted-credential";
    const opts = options({ env, memoryCredential: credential, now: () => 0,
      logger: createLifecycleLogger({ write: (line) => lines.push(line) }),
      launch: async () => { calls++; return "gone"; },
      dependencies: {
        syncRepositories: async (_root, [repo]) => [{ name: repo.name, path: repo.name, revision: "abc" }],
        discoverProfiles: async (root) => [{ ...profile("profile", root), preflights: [] }],
        preflight: async () => { calls++; return start(); },
      },
    });
    const result = await runDispatcherCycle(opts);
    assert.deepEqual(result.repositories.map((repo) => repo.profiles[0].status), ["error", "error"]);
    assert.equal(calls, 0);
    assert.deepEqual(lines.map(parsed).filter((record) => record.event === "preflight.error"), result.repositories.map((repo, i) => ({
      level: 50, event: "preflight.error", status: "failure", reason, profile: "profile", repository: urls[i],
      agentId: repo.profiles[0].agentId, configurationField: field,
      ...(value === "throw" ? { message: "private-mint-error" } : {}),
    })));
    assert.deepEqual(lines.map(parsed).filter((record) => record.event === "preflight.cycle"), result.repositories.map((repo, i) => ({
      level: 30, event: "preflight.cycle", status: "success", decision: "error", durationMs: 0, reason,
      profile: "profile", repository: urls[i], agentId: repo.profiles[0].agentId,
    })));
    assert.doesNotMatch(JSON.stringify([result, lines]), /identity-例|memory\.example/);
  }
});

test("invalid profile identity does not use deployment fallback and can recover without cooldown", async () => {
  let profileId = " ";
  let calls = 0;
  const opts = options({ repositoriesJson: JSON.stringify([urls[0]]), now: () => 0,
    env: { BOT_INSTANCE_ID: "shared", BOT_MEMORY_URL: "https://memory.example/mcp" },
    dependencies: {
      syncRepositories: async () => [{ name: "one", path: "one", revision: "abc" }],
      discoverProfiles: async () => [{ ...profile("agent", "one"), preflightEnv: { BOT_INSTANCE_ID: profileId } }],
      preflight: async ({ wiring }) => { calls++; assert.equal(wiring.instanceId, "identity-例"); return start(); },
    },
  });
  assert.equal((await runDispatcherCycle(opts)).repositories[0].profiles[0].status, "error");
  profileId = "identity-例";
  assert.equal((await runDispatcherCycle(opts)).repositories[0].profiles[0].status, "started");
  await opts.dispatcher.drain();
  assert.equal(calls, 1);
});

test("mint failures are reported even while a profile is busy", async () => {
  const session = deferred();
  const lines = [];
  const opts = options({ repositoriesJson: JSON.stringify([urls[0]]),
    logger: createLifecycleLogger({ write: (line) => lines.push(line) }),
    launch: async () => { await session.promise; return "gone"; },
    dependencies: {
      syncRepositories: async () => [{ name: "one", path: "one", revision: "abc" }],
      discoverProfiles: async () => [profile("agent", "one")],
      preflight: async () => start(),
    },
  });
  assert.equal((await runDispatcherCycle(opts)).repositories[0].profiles[0].status, "started");
  opts.memoryCredential = async () => { throw new Error("private-exception"); };
  const result = await runDispatcherCycle(opts);
  assert.equal(result.repositories[0].profiles[0].status, "error");
  const error = lines.map(parsed).find((record) => record.event === "preflight.error");
  assert.equal(error.reason, "execution");
  assert.equal(error.configurationField, "memory credential");
  const cycle = lines.map(parsed).find((record) => record.event === "preflight.cycle" && record.decision === "error");
  assert.equal(cycle.reason, "execution");
  assert.equal(error.message, "private-exception");
  session.resolve();
  await opts.dispatcher.drain();
});

test("preflight errors identify Unicode profiles and sanitize SSH userinfo", async () => {
  const lines = [];
  const opts = options({ repositoriesJson: JSON.stringify(["ssh://private-user@example.test/config.git"]), env: {}, now: () => 0,
    logger: createLifecycleLogger({ write: (line) => lines.push(line) }),
    dependencies: {
      syncRepositories: async () => [{ name: "config", path: "one", revision: "abc" }],
      discoverProfiles: async () => [profile("unicode-例", "one")],
      preflight: async () => { throw new Error("must not run"); },
    },
  });
  const result = await runDispatcherCycle(opts);
  assert.deepEqual(parsed(lines[0]), {
    level: 50, event: "preflight.error", status: "failure", reason: "configuration",
    profile: "unicode-例", repository: "ssh://example.test/config.git",
    agentId: result.repositories[0].profiles[0].agentId, configurationField: "BOT_INSTANCE_ID",
  });
  assert.deepEqual(parsed(lines[1]), {
    level: 30, event: "preflight.cycle", status: "success", decision: "error", reason: "configuration", durationMs: 0,
    profile: "unicode-例", repository: "ssh://example.test/config.git",
    agentId: result.repositories[0].profiles[0].agentId,
  });
  assert.doesNotMatch(lines.join("\n"), /private-user/);
});

test("owner identifiers are sanitized before reaching an injected logger", async () => {
  const logs = [];
  const opts = options({ repositoriesJson: JSON.stringify(["ssh://private-user@example.test/config.git"]), now: () => 0,
    logger: { log: (event, status, fields) => logs.push({ event, status, ...fields }), start: () => ({ success: () => {}, failure: () => {} }) },
    dependencies: {
      syncRepositories: async () => [{ name: "config", path: "one", revision: "abc" }],
      discoverProfiles: async () => [profile("profile-例\n\u001b", "one")],
      preflight: async () => ({ action: "error", reason: "execution", transcript: "private-transcript", scripts: [] }),
    },
  });
  const result = await runDispatcherCycle(opts);
  assert.deepEqual(logs, [
    { event: "preflight.error", status: "failure", reason: "execution", logDiagnostic: { code: "execution-failed" },
      profile: "profile-例\\u{a}\\u{1b}", repository: "ssh://example.test/config.git",
      agentId: result.repositories[0].profiles[0].agentId },
    { event: "preflight.cycle", status: "success", decision: "error", reason: "execution", durationMs: 0,
      profile: "profile-例\\u{a}\\u{1b}", repository: "ssh://example.test/config.git",
      agentId: result.repositories[0].profiles[0].agentId },
  ]);
  assert.doesNotMatch(JSON.stringify(logs), /private-user|private-transcript/);
});

test("invalid owner identifiers retain opaque agent identity", async () => {
  const lines = [];
  const opts = options({ repositoriesJson: JSON.stringify([urls[0]]), env: {}, now: () => 0,
    logger: createLifecycleLogger({ write: (line) => lines.push(line) }),
    dependencies: {
      syncRepositories: async () => [{ name: "one", path: "one", revision: "abc" }],
      discoverProfiles: async () => [profile("x".repeat(2049), "one")],
    },
  });
  const result = await runDispatcherCycle(opts);
  assert.deepEqual(parsed(lines[0]), {
    level: 50, event: "preflight.error", status: "failure", reason: "configuration",
    repository: urls[0], agentId: result.repositories[0].profiles[0].agentId, configurationField: "BOT_INSTANCE_ID",
  });
  assert.deepEqual(parsed(lines[1]), {
    level: 30, event: "preflight.cycle", status: "success", decision: "error", reason: "configuration", durationMs: 0,
    repository: urls[0], agentId: result.repositories[0].profiles[0].agentId,
  });
});

test("cycle wiring threads the minted credential, services gateway, and instance repos", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dispatcher-wiring-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const instanceDir = join(root, "instance", "agent");
  await mkdir(instanceDir, { recursive: true });
  await writeFile(join(instanceDir, "project-repos.json"), JSON.stringify({ "my-repo": { upstream: "https://github.com/org/my-repo.git" } }));
  const seen = [];
  const opts = (extra = {}) => options({
    repositoriesJson: JSON.stringify([urls[0]]),
    env: { BOT_INSTANCE_ID: "fixture-instance", BOT_MEMORY_URL: "https://memory.example/mcp" },
    memoryCredential: async () => "fixture-token",
    serviceGatewayUrl: new URL("https://services.example/"),
    dependencies: {
      syncRepositories: async () => [{ name: "one", path: "one", revision: "abc" }],
      discoverProfiles: async () => [{ ...profile("agent", "one"), instanceDir, preflightEnv: {} }],
      preflight: async (invocation) => { seen.push(invocation); return { action: "skip", transcript: "", scripts: [] }; },
    },
    ...extra,
  });
  await runDispatcherCycle(opts());
  assert.equal(seen.length, 1);
  assert.equal(seen[0].profile.instanceDir, instanceDir);
  assert.equal(seen[0].repositoryUrl, urls[0]);
  assert.deepEqual(seen[0].wiring, {
    instanceId: "fixture-instance",
    memory: { baseUrl: "https://memory.example/mcp", token: "fixture-token" },
    proxyBaseUrl: "https://services.example/",
    repos: { "my-repo": { upstream: "https://github.com/org/my-repo.git" } },
    instanceEnv: {},
  });
  // No services gateway: no proxy route is invented and repos are omitted
  // when the instance directory has no project-repos.json.
  seen.length = 0;
  const bare = join(root, "instance", "bare");
  await mkdir(bare, { recursive: true });
  const second = opts({ serviceGatewayUrl: undefined, dependencies: {
    syncRepositories: async () => [{ name: "one", path: "one", revision: "abc" }],
    discoverProfiles: async () => [{ ...profile("bare", "one"), instanceDir: bare, preflightEnv: {} }],
    preflight: async (invocation) => { seen.push(invocation); return { action: "skip", transcript: "", scripts: [] }; },
  }, dispatcher: new SessionDispatcher() });
  await runDispatcherCycle(second);
  // No services gateway and no project-repos.json: no proxy route or repos
  // are invented; the instance identity and memory wiring still apply.
  assert.deepEqual(seen[0].wiring, {
    instanceId: "fixture-instance",
    memory: { baseUrl: "https://memory.example/mcp", token: "fixture-token" },
    instanceEnv: {},
  });
});

test("sequential preflights, parallel sessions, busy check and stable unique identities", async () => {
  const events = [];
  const waiting = deferred();
  const dispatcher = new SessionDispatcher();
  const opts = options({ dispatcher, launch: async (p, _agentId, prompt) => {
    events.push(`launch:${prompt}`);
    await waiting.promise;
    return "gone";
  }, dependencies: {
    syncRepositories: async (_root, [repo]) => [{ name: repo.name, path: repo.name, revision: "abc" }],
    discoverProfiles: async (root) => [profile("same", root)],
    preflight: async ({ wiring, signal, repositoryUrl }) => {
      assert.equal(wiring.instanceId, "secret-instance");
      assert.equal(signal, undefined);
      const which = repositoryUrl.endsWith("/one.git") ? "one" : "two";
      events.push(`preflight:${which}`);
      return start(which);
    },
  } });
  const first = await runDispatcherCycle(opts);
  await tick();
  assert.deepEqual(events, ["preflight:one", "launch:one", "preflight:two", "launch:two"]);
  assert.deepEqual(first.repositories.map((r) => r.profiles[0].status), ["started", "started"]);
  const ids = first.repositories.map((r) => r.profiles[0].agentId);
  assert.notEqual(ids[0], ids[1]);
  assert.equal(dispatcher.size, 2);
  const second = await runDispatcherCycle(opts);
  assert.deepEqual(second.repositories.map((r) => r.profiles[0].status), ["busy", "busy"]);
  assert.deepEqual(second.repositories.map((r) => r.profiles[0].agentId), ids);
  assert.equal(events.length, 4);
  assert.doesNotMatch(JSON.stringify(first), /secret|example|one|two/);
  waiting.resolve();
  await dispatcher.drain();
});

test("overlapping cycles do not repeat a preflight within the cooldown", async () => {
  const waiting = deferred();
  const session = deferred();
  const entered = deferred();
  const dispatcher = new SessionDispatcher();
  let calls = 0;
  const opts = options({ repositoriesJson: JSON.stringify([urls[0]]), dispatcher,
    launch: async () => { await session.promise; return "gone"; },
    dependencies: {
      syncRepositories: async () => [{ name: "one", path: "one", revision: "abc" }],
      discoverProfiles: async () => [profile("same", "one")],
      preflight: async () => { calls++; entered.resolve(); await waiting.promise; return start(); },
    },
  });
  const first = runDispatcherCycle(opts);
  await entered.promise;
  const second = runDispatcherCycle(opts);
  await tick();
  assert.equal(calls, 1);
  waiting.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.repositories[0].profiles[0].status, "started");
  // The second cycle hits the five-minute cooldown rather than repeating the check.
  assert.equal(b.repositories[0].profiles[0].status, "throttled");
  assert.equal(calls, 1);
  session.resolve();
  await dispatcher.drain();
});

test("busy cycles carry the fixed reason and full identity", async () => {
  const logs = [];
  const waiting = deferred();
  const opts = options({ repositoriesJson: JSON.stringify([urls[0]]), now: () => 0,
    logger: { log: (event, status, details) => logs.push({ event, status, ...details }), start: () => ({ success: () => {}, failure: () => {} }) },
    launch: async () => { await waiting.promise; return "gone"; },
    dependencies: {
      syncRepositories: async () => [{ name: "one", path: "one", revision: "abc" }],
      discoverProfiles: async () => [profile("busy-profile", "one")],
      preflight: async () => start(),
    },
  });
  await runDispatcherCycle(opts);
  const second = await runDispatcherCycle(opts);
  assert.equal(second.repositories[0].profiles[0].status, "busy");
  const agentId = second.repositories[0].profiles[0].agentId;
  assert.deepEqual(logs.filter((log) => log.event === "preflight.cycle"), [
    { event: "preflight.cycle", status: "success", decision: "start", durationMs: 0, profile: "busy-profile", repository: urls[0], agentId },
    { event: "preflight.cycle", status: "success", decision: "busy", durationMs: 0, reason: "session in progress", profile: "busy-profile", repository: urls[0], agentId },
  ]);
  assert.equal(logs.filter((log) => log.event === "preflight.run").length, 0, "a busy profile runs no preflight entries");
  waiting.resolve();
  await opts.dispatcher.drain();
});

test("an inactive schedule skips preflight and launch with an off-schedule record", async () => {
  const lines = [];
  let preflights = 0;
  let launches = 0;
  const opts = options({ repositoriesJson: JSON.stringify([urls[0]]), now: () => 0, scheduleClock: sunday,
    logger: createLifecycleLogger({ write: (line) => lines.push(line) }),
    launch: async () => { launches++; return "gone"; },
    dependencies: {
      syncRepositories: async () => [{ name: "one", path: "one", revision: "abc" }],
      discoverProfiles: async () => [{ ...profile("scheduled", "one"), schedule: { triggers: [weekdayWindow] } }],
      preflight: async () => { preflights++; return start(); },
    },
  });
  const result = await runDispatcherCycle(opts);
  assert.equal(result.repositories[0].profiles[0].status, "off-schedule");
  assert.equal(preflights, 0);
  assert.equal(launches, 0);
  assert.deepEqual(lines.map(parsed), [{
    level: 30, event: "preflight.cycle", status: "success", decision: "off-schedule", durationMs: 0,
    profile: "scheduled", repository: urls[0], agentId: result.repositories[0].profiles[0].agentId,
  }]);
});

test("an active schedule runs the normal preflight flow", async () => {
  let calls = 0;
  const opts = options({ repositoriesJson: JSON.stringify([urls[0]]), now: () => 0, scheduleClock: monday,
    dependencies: {
      syncRepositories: async () => [{ name: "one", path: "one", revision: "abc" }],
      discoverProfiles: async () => [{ ...profile("scheduled", "one"), schedule: { triggers: [weekdayWindow] } }],
      preflight: async () => { calls++; return { action: "skip", transcript: "", scripts: [] }; },
    },
  });
  const result = await runDispatcherCycle(opts);
  assert.equal(result.repositories[0].profiles[0].status, "skip");
  assert.equal(calls, 1);
});

test("an off-schedule cycle consumes no preflight cooldown", async () => {
  let clock = sunday();
  let calls = 0;
  const opts = options({ repositoriesJson: JSON.stringify([urls[0]]), now: () => 0, scheduleClock: () => clock,
    dependencies: {
      syncRepositories: async () => [{ name: "one", path: "one", revision: "abc" }],
      discoverProfiles: async () => [{ ...profile("scheduled", "one"), schedule: { triggers: [weekdayWindow] } }],
      preflight: async () => { calls++; return { action: "skip", transcript: "", scripts: [] }; },
    },
  });
  assert.equal((await runDispatcherCycle(opts)).repositories[0].profiles[0].status, "off-schedule");
  // The window opens between cycles; the same monotonic clock must not
  // throttle the first eligible cycle after it.
  clock = monday();
  assert.equal((await runDispatcherCycle(opts)).repositories[0].profiles[0].status, "skip");
  assert.equal(calls, 1);
});

test("a busy session outranks an inactive schedule", async () => {
  const waiting = deferred();
  let clock = monday();
  const opts = options({ repositoriesJson: JSON.stringify([urls[0]]), now: () => 0, scheduleClock: () => clock,
    launch: async () => { await waiting.promise; return "gone"; },
    dependencies: {
      syncRepositories: async () => [{ name: "one", path: "one", revision: "abc" }],
      discoverProfiles: async () => [{ ...profile("scheduled", "one"), schedule: { triggers: [weekdayWindow] } }],
      preflight: async () => start(),
    },
  });
  assert.equal((await runDispatcherCycle(opts)).repositories[0].profiles[0].status, "started");
  clock = sunday();
  assert.equal((await runDispatcherCycle(opts)).repositories[0].profiles[0].status, "busy");
  waiting.resolve();
  await opts.dispatcher.drain();
});

test("a profile without a schedule ignores the wall clock", async () => {
  const opts = options({ repositoriesJson: JSON.stringify([urls[0]]), now: () => 0, scheduleClock: sunday,
    dependencies: {
      syncRepositories: async () => [{ name: "one", path: "one", revision: "abc" }],
      discoverProfiles: async () => [profile("unscheduled", "one")],
      preflight: async () => ({ action: "skip", transcript: "", scripts: [] }),
    },
  });
  assert.equal((await runDispatcherCycle(opts)).repositories[0].profiles[0].status, "skip");
});

test("repository sync failures produce a cycle record with repository identity only", async () => {
  const logs = [];
  const opts = options({ repositoriesJson: JSON.stringify([urls[0]]), now: () => 0,
    logger: { log: (event, status, details) => logs.push({ event, status, ...details }), start: () => ({ success: () => {}, failure: () => {} }) },
    dependencies: { syncRepositories: async () => { throw new Error("secret-sync"); } },
  });
  const result = await runDispatcherCycle(opts);
  assert.equal(result.repositories[0].status, "sync-error");
  assert.deepEqual(logs, [{ event: "preflight.cycle", status: "failure", decision: "sync-error", durationMs: 0, repository: urls[0] }]);
  assert.ok(!JSON.stringify(logs).includes("secret-sync"));
});

test("throttled and no-scripts profiles produce cycle records without preflight runs", async () => {
  const logs = [];
  const calls = [];
  let now = 0;
  const opts = options({ repositoriesJson: JSON.stringify([urls[0]]), now: () => now,
    logger: { log: (event, status, details) => logs.push({ event, status, ...details }), start: () => ({ success: () => {}, failure: () => {} }) },
    dependencies: {
      syncRepositories: async () => [{ name: "one", path: "one", revision: "abc" }],
      discoverProfiles: async (root) => [profile("throttled-profile", root), { ...profile("empty-profile", root), preflights: [] }],
      preflight: async ({ profile: selected }) => {
        calls.push(selected.name);
        return selected.preflights?.length === 0
          ? { action: "no-scripts", scripts: [] }
          : { action: "skip", transcript: "secret-transcript", scripts: [] };
      },
    },
  });
  const first = await runDispatcherCycle(opts);
  now = 299_999;
  const second = await runDispatcherCycle(opts);
  assert.deepEqual(first.repositories[0].profiles.map((item) => item.status), ["skip", "no-scripts"]);
  assert.deepEqual(second.repositories[0].profiles.map((item) => item.status), ["throttled", "throttled"]);
  assert.deepEqual(calls, ["throttled-profile", "empty-profile"]);
  const cycles = logs.filter((log) => log.event === "preflight.cycle");
  assert.deepEqual(cycles.map(({ decision, profile }) => [decision, profile]), [
    ["skip", "throttled-profile"], ["no-scripts", "empty-profile"],
    ["throttled", "throttled-profile"], ["throttled", "empty-profile"],
  ]);
  assert.ok(cycles.every((log) => log.status === "success" && log.repository === urls[0] && /^[a-f0-9]{64}$/.test(log.agentId) && !("reason" in log)));
  assert.equal(logs.filter((log) => log.event === "preflight.run").length, 0);
  assert.ok(!JSON.stringify(logs).includes("secret-transcript"));
});

test("decisions, thrown failures and rejected launch stay isolated and redact results", async () => {
  const dispatcher = new SessionDispatcher();
  const launched = [];
  const names = ["skip", "error", "none", "throws", "resolver", "reject", "start"];
  const opts = options({ dispatcher,
    repositoriesJson: JSON.stringify(["https://example.test/sync.git", "https://example.test/discovery.git", urls[0], urls[1]]),
    env: (p) => { if (p.name === "resolver") throw new Error("secret-resolver"); return { BOT_INSTANCE_ID: p.name, BOT_MEMORY_URL: "https://memory.example/mcp" }; },
    launch: async (p) => { launched.push(p.name); if (p.name === "reject") throw new Error("secret-launch"); return "gone"; },
    dependencies: {
      syncRepositories: async (_root, [repo]) => {
        if (repo.name === "sync") throw new Error("secret-sync");
        return [{ name: repo.name, path: repo.name, revision: "secret-revision" }];
      },
      discoverProfiles: async (root) => {
        if (root === "discovery") throw new Error("secret-discovery");
        return (root === "one" ? names : ["other"]).map((name) => profile(name, root));
      },
      preflight: async ({ wiring }) => {
        assert.equal(wiring.instanceId.length > 0, true);
        if (wiring.instanceId === "throws") throw new Error("secret-preflight");
        if (wiring.instanceId === "skip" || wiring.instanceId === "error") return { action: wiring.instanceId, transcript: "secret-transcript", scripts: [] };
        if (wiring.instanceId === "none") return { action: "no-scripts", scripts: [] };
        return start();
      },
    },
  });
  const result = await runDispatcherCycle(opts);
  await tick();
  assert.deepEqual(result.repositories.map((r) => r.status), ["sync-error", "discovery-error", "processed", "processed"]);
  assert.deepEqual(result.repositories[2].profiles.map((p) => p.status), ["skip", "error", "no-scripts", "error", "error", "started", "started"]);
  assert.equal(result.repositories[3].profiles[0].status, "started");
  assert.deepEqual(launched, ["reject", "start", "other"]);
  assert.equal(dispatcher.status(result.repositories[2].profiles[5].agentId), "retained");
  assert.doesNotMatch(JSON.stringify(result), /secret|example|sync\.git|transcript|prompt|BOT_LABEL/);
});

test("invalid repository configuration fails safely before sync", async () => {
  let syncs = 0;
  const lines = [];
  for (const repositoriesJson of ["secret-not-json", JSON.stringify(["https://user:secret@example.test/repo"]), JSON.stringify([urls[0], urls[0]])]) {
    const result = await runDispatcherCycle(options({ repositoriesJson, logger: createLifecycleLogger({ write: (line) => lines.push(line) }), dependencies: { syncRepositories: async () => { syncs++; return []; } } }));
    assert.deepEqual(result, { status: "invalid-config", repositories: [] });
  }
  assert.equal(syncs, 0);
  assert.deepEqual(lines.map(parsed), Array.from({ length: 3 }, () => ({
    level: 50, event: "preflight.cycle", status: "failure", decision: "invalid-config",
  })));
  assert.ok(lines.every((line) => !line.includes("secret")));
});

/** Minimal config-repo checkout: one instance declaring `preflights:`. */
async function checkoutFixture(t, instanceYaml) {
  const root = await mkdtemp(join(tmpdir(), "dispatcher-cycle-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bot = join(root, "dev-bot");
  const agent = join(root, "instance", "onboard", "agent");
  await Promise.all([
    mkdir(agent, { recursive: true }),
    mkdir(join(bot, "presets", "workflows", "onboarding"), { recursive: true }),
    mkdir(join(bot, "presets", "workflows", "jira-sprint"), { recursive: true }),
  ]);
  await writeFile(join(agent, "instance.yaml"), instanceYaml);
  return { root, agent };
}

async function memoryServer(t, authorize = true) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization });
    if (authorize && req.headers.authorization !== "Bearer fixture-token") {      res.writeHead(401, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ items: [] }));
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  return { requests, port: server.address().port };
}

test("real discovery and TS engine dispatch a declared preflight with hermetic services", async (t) => {
  const { root } = await checkoutFixture(t, "workflow: onboarding\nimage: { repository: registry.example/team/name }\npreflights:\n  - jira-triage\n");
  const { requests, port } = await memoryServer(t);
  const calls = [];
  let now = 0;
  const opts = options({ repositoriesJson: JSON.stringify([urls[0]]), now: () => now,
    env: { BOT_MEMORY_URL: `http://127.0.0.1:${port}`, BOT_INSTANCE_ID: "fixture-instance", BOT_LABEL: "fixture-label" },
    memoryCredential: async () => "fixture-token",
    serviceGatewayUrl: new URL("https://services.example/"),
    launch: async (p, _agentId, prompt) => { calls.push([p.name, prompt]); return "gone"; },
    dependencies: { syncRepositories: async () => [{ name: "one", path: root, revision: "abc" }] },
  });
  const result = await runDispatcherCycle(opts);
  await opts.dispatcher.drain();
  assert.equal(result.repositories[0].profiles[0].status, "started");
  assert.deepEqual(calls.map(([name]) => [name]), [["onboard"]]);
  assert.match(calls[0][1], /No active tasks/);
  // jira-triage fetches tasks and capacity once each, authenticated and
  // instance-filtered; the jira client is wired but never called (no tasks).
  assert.equal(requests.length, 2);
  assert.ok(requests.every((request) => request.url.startsWith("/api/tasks?") && request.url.includes("instance_id=fixture-instance")));
  assert.doesNotMatch(JSON.stringify(result), /fixture|onboard|No active tasks/);
});

test("workflow defaults inherit; a profile with neither defaults nor declarations errors loudly", async (t) => {
  const { root, agent } = await checkoutFixture(t, "workflow: jira-sprint\nimage: { repository: registry.example/team/name }\n");
  const config = join(agent, "instance.yaml");
  const { port } = await memoryServer(t);
  let now = 0;
  const cycle = () => {
    const dispatcher = new SessionDispatcher();
    const opts = options({ repositoriesJson: JSON.stringify([urls[0]]), now: () => now, dispatcher,
      env: { BOT_MEMORY_URL: `http://127.0.0.1:${port}`, BOT_INSTANCE_ID: "fixture-instance" },
      memoryCredential: async () => "fixture-token",
      serviceGatewayUrl: new URL("https://services.example/"),
      launch: async () => "gone",
      dependencies: { syncRepositories: async () => [{ name: "one", path: root, revision: "abc" }] },
    });
    return { opts, dispatcher, status: async () => (await runDispatcherCycle(opts)).repositories[0].profiles[0].status };
  };
  // jira-sprint inherits the central default set (gh-pr-status, gl-mr-status);
  // with no active tasks both skip, so nothing is dispatched.
  const inherited = cycle();
  assert.equal(await inherited.status(), "skip");
  await inherited.dispatcher.drain();
  // A workflow without a default set and without declared preflights is a
  // loud error — never a silent skip (the migration contract, REHOR-232).
  now = 300_000;
  await writeFile(config, "workflow: onboarding\nimage: { repository: registry.example/team/name }\n");
  const missing = cycle();
  assert.equal(await missing.status(), "error");
  // An explicit empty declaration is a deliberate no-preflights profile.
  now = 600_000;
  await writeFile(config, "workflow: onboarding\nimage: { repository: registry.example/team/name }\npreflights: []\n");
  const empty = cycle();
  assert.equal(await empty.status(), "no-scripts");
});

test("memory authorization failures are errors and the minted credential is required", async (t) => {
  const { root } = await checkoutFixture(t, "workflow: onboarding\nimage: { repository: registry.example/team/name }\npreflights:\n  - jira-triage\n");
  const { requests, port } = await memoryServer(t);
  let now = 0;
  const opts = (extra = {}) => options({ repositoriesJson: JSON.stringify([urls[0]]), now: () => now,
    env: { BOT_MEMORY_URL: `http://127.0.0.1:${port}`, BOT_INSTANCE_ID: "fixture-instance", BOT_LABEL: "fixture-label" },
    serviceGatewayUrl: new URL("https://services.example/"),
    launch: async () => "gone",
    dependencies: { syncRepositories: async () => [{ name: "one", path: root, revision: "abc" }] },
    ...extra,
  });
  // Without a credential provider the engine refuses to run unauthenticated.
  const unauthenticated = await runDispatcherCycle(opts({ memoryCredential: undefined }));
  assert.equal(unauthenticated.repositories[0].profiles[0].status, "error");
  assert.equal(requests.length, 0);
  // A minting failure also fails the profile instead of running unauthenticated.
  now = 300_000;
  const unminted = await runDispatcherCycle(opts({ memoryCredential: async () => { throw new Error("mint-secret"); }, dispatcher: new SessionDispatcher() }));
  assert.equal(unminted.repositories[0].profiles[0].status, "error");
  // With the credential, memory fetches authenticate; the preflight starts.
  now = 600_000;
  const authenticatedOpts = opts({ memoryCredential: async () => "fixture-token", dispatcher: new SessionDispatcher() });
  const authenticated = await runDispatcherCycle(authenticatedOpts);
  await authenticatedOpts.dispatcher.drain();
  assert.equal(authenticated.repositories[0].profiles[0].status, "started");
  assert.ok(requests.length > 0);
  assert.ok(requests.every((request) => request.authorization === "Bearer fixture-token"));
  assert.doesNotMatch(JSON.stringify([unauthenticated, unminted, authenticated]), /fixture-token|mint-secret|127\.0\.0\.1/);
});

test("abort signal is forwarded to the preflight engine", async () => {
  const controller = new AbortController();
  const seen = [];
  const opts = options({ repositoriesJson: JSON.stringify([urls[0]]), signal: controller.signal,
    dependencies: {
      syncRepositories: async () => [{ name: "one", path: "one", revision: "abc" }],
      discoverProfiles: async () => [profile("same", "one")],
      preflight: async (invocation) => { seen.push(invocation.signal); return { action: "skip", transcript: "", scripts: [] }; },
    },
  });
  await runDispatcherCycle(opts);
  assert.deepEqual(seen, [controller.signal]);
});

test("a validation failure on a named profile logs and reports the instance identity", async (t) => {
  const { root } = await checkoutFixture(t, "workflow: onboarding\nimage: { repository: registry.example/team/name }\npreflights:\n  - nope-unknown-id\n");
  const logs = [];
  let now = 0;
  const opts = options({ repositoriesJson: JSON.stringify([urls[0]]), now: () => now,
    logger: { log: (event, status, details) => logs.push({ event, status, ...details }), start: () => ({ success: () => {}, failure: () => {} }) },
    env: { BOT_INSTANCE_ID: "fixture-instance", BOT_MEMORY_URL: "https://memory.example/mcp" },
    memoryCredential: async () => "fixture-token",
    dependencies: { syncRepositories: async () => [{ name: "one", path: root, revision: "abc" }] },
  });
  const result = await runDispatcherCycle(opts);
  const [record] = result.repositories[0].profiles;
  assert.equal(record.status, "error");
  assert.equal(logs.length, 2);
  assert.deepEqual(logs[0], {
    event: "preflight.error",
    status: "failure",
    reason: "configuration",
    profile: "onboard",
    repository: urls[0],
    agentId: record.agentId,
    diagnostics: [
      { path: "preflights[0].id", code: "unknown_preflight", message: "nope-unknown-id: unknown preflight id", received: '"nope-unknown-id"' },
    ],
  });
  assert.deepEqual(logs[1], {
    event: "preflight.cycle",
    status: "success",
    decision: "error",
    reason: "configuration",
    durationMs: 0,
    profile: "onboard",
    repository: urls[0],
    agentId: record.agentId,
  });
  assert.match(record.agentId, /^[a-f0-9]{64}$/);
  // Transcripts never enter the log record.
  assert.ok(!("transcript" in logs[0]) && !("transcript" in logs[1]));
});

test("preflight error reasons reach lifecycle logs, including missing reasons and exceptions", async () => {
  const lines = [];
  const names = ["configuration", "execution", "missing", "throws", "resolver"];
  const opts = options({
    repositoriesJson: JSON.stringify([urls[0]]),
    logger: createLifecycleLogger({ write: (line) => lines.push(line) }),
    env: (p) => { if (p.name === "resolver") throw new Error("secret-resolver"); return { BOT_INSTANCE_ID: p.name, BOT_MEMORY_URL: "https://memory.example/mcp" }; },
    dependencies: {
      syncRepositories: async () => [{ name: "one", path: "one", revision: "abc" }],
      discoverProfiles: async () => names.map((name) => profile(name, "one")),
      preflight: async ({ profile: selected }) => {
        if (selected.name === "throws") throw new Error("secret-exception");
        return { action: "error", transcript: "secret-transcript", scripts: [], ...(selected.name === "missing" ? {} : { reason: selected.name }) };
      },
    },
  });
  const result = await runDispatcherCycle(opts);
  const profiles = result.repositories[0].profiles;
  assert.deepEqual(profiles.map((item) => item.status), names.map(() => "error"));
  assert.deepEqual(lines.map(parsed).filter((record) => record.event === "preflight.error"), names.map((name, index) => ({
    level: 50, event: "preflight.error", status: "failure",
    reason: name === "configuration" ? "configuration" : "execution",
    profile: name, repository: urls[0], agentId: profiles[index].agentId,
    ...(name !== "configuration" ? { message: name === "throws" ? "secret-exception" : name === "resolver" ? "secret-resolver" : "Preflight failed to execute" } : {}),
  })));
  assert.ok(lines.every((line) => !line.includes("secret-transcript")));
});

test("non-Error throws and context creation errors reach cluster logs", async () => {
  const lines = [];
  const registry = createPreflightRegistry([
    definePreflight({ id: "throws", input: z.strictObject({}), run: async () => { throw "thrown https://example.test/body"; } }),
    definePreflight({ id: "hostile", input: z.strictObject({}), run: async () => { throw { toString() { throw new Error("bad conversion"); } }; } }),
  ]);
  const opts = options({
    repositoriesJson: JSON.stringify([urls[0]]),
    logger: createLifecycleLogger({ write: (line) => lines.push(line) }),
    env: (p) => ({ BOT_INSTANCE_ID: p.name, BOT_MEMORY_URL: p.name === "context" ? "not a url" : "https://memory.example" }),
    dependencies: {
      syncRepositories: async () => [{ name: "one", path: "one", revision: "abc" }],
      discoverProfiles: async () => ["context", "thrown", "wiring"].map((name) => ({ ...profile(name, "one"), preflights: ["throws", "hostile"] })),
      preflight: async (args) => {
        if (args.profile.name === "wiring") throw 42;
        return runTsPreflight({ ...args, registry });
      },
    },
  });
  const result = await runDispatcherCycle(opts);
  assert.deepEqual(result.repositories[0].profiles.map((p) => p.status), ["error", "error", "error"]);
  const errors = lines.map(parsed).filter((item) => item.event === "preflight.error");
  assert.equal(errors[0].reason, "configuration");
  assert.match(errors[0].errorDetails[0], /Invalid URL/);
  assert.deepEqual(errors.slice(1).map((item) => item.message), ["thrown https://example.test/body", "Unable to stringify thrown value", "42"]);
});

test("malformed preflight declarations log identity and full diagnostics before the fail-closed discovery error", async (t) => {
  const image = "image: { repository: registry.example/team/name }\n";
  const cases = [
    [`workflow: onboarding\n${image}preflights:\n  - id: 5\n`, [
      { path: "preflights[0].id", code: "invalid_type", message: "Invalid input: expected string, received number", received: "5" },
    ]],
    [`workflow: onboarding\n${image}preflights: 7\n`, [
      { path: "preflights", code: "invalid_type", message: "preflights must be a list of preflight entries", received: "7" },
    ]],
    [`workflow: onboarding\n${image}preflights:\n  - id: jira-triage\n    with:\n      label: { nested: object }\n`, [
      { path: "preflights[0].with.label", code: "invalid_union", message: "Invalid input: expected one of string, number, boolean, array", received: "object" },
    ]],
  ];
  for (const [yaml, diagnostics] of cases) {
    const { root } = await checkoutFixture(t, yaml);
    const logs = [];
    const opts = options({ repositoriesJson: JSON.stringify([urls[0]]), now: () => 0,
      logger: { log: (event, status, details) => logs.push({ event, status, ...details }), start: () => ({ success: () => {}, failure: () => {} }) },
      env: { BOT_INSTANCE_ID: "fixture-instance", BOT_MEMORY_URL: "https://memory.example/mcp" },
      memoryCredential: async () => "fixture-token",
      dependencies: { syncRepositories: async () => [{ name: "one", path: root, revision: "abc" }] },
    });
    const result = await runDispatcherCycle(opts);
    assert.equal(result.repositories[0].status, "discovery-error", yaml);
    assert.equal(logs.length, 2, yaml);
    assert.deepEqual(logs[0], {
      event: "preflight.error", status: "failure", reason: "configuration",
      profile: "onboard", repository: urls[0],
      agentId: createHash("sha256").update(JSON.stringify([urls[0], "onboard"])).digest("hex"),
      diagnostics,
    }, yaml);
    assert.deepEqual(logs[1], {
      event: "preflight.cycle", status: "failure", decision: "discovery-error", durationMs: 0,
      profile: "onboard", repository: urls[0],
      agentId: createHash("sha256").update(JSON.stringify([urls[0], "onboard"])).digest("hex"),
    }, yaml);
    // The cycle envelope keeps statuses only; diagnostics live in the log.
    assert.ok(!JSON.stringify(result).includes("diagnostics"));
  }
});

test("duplicate YAML logs its profile and safe source location", async (t) => {
  const { root } = await checkoutFixture(t, "preflights: []\npreflights: [fixture-sensitive-text]\n");
  const lines = [];
  const revision = "a".repeat(40);
  const result = await runDispatcherCycle(options({
    repositoriesJson: JSON.stringify([urls[0]]),
    logger: createLifecycleLogger({ write: (line) => lines.push(line) }),
    dependencies: { syncRepositories: async () => [{ name: "one", path: root, revision }] },
  }));
  assert.equal(result.repositories[0].status, "discovery-error");
  assert.equal(lines.length, 1);
  const record = parsed(lines[0]);
  assert.equal(record.profile, "onboard");
  assert.deepEqual(record.discovery, { file: "instance.yaml", category: "duplicate-yaml-key", revision, line: 2 });
  assert.doesNotMatch(lines[0], /fixture-sensitive-text/);
});

test("malformed sandbox egress prevents preflights and launch", async (t) => {
  const { root } = await checkoutFixture(t, `workflow: onboarding
image: { repository: registry.example/team/name }
sandbox:
  egress: [{ host: "*.example.com", port: 443 }]
`);
  const preflight = t.mock.fn(async () => start());
  const launch = t.mock.fn(async () => "gone");
  const opts = options({ repositoriesJson: JSON.stringify([urls[0]]), launch,
    dependencies: { syncRepositories: async () => [{ name: "one", path: root, revision: "abc" }], preflight },
  });
  const result = await runDispatcherCycle(opts);
  await opts.dispatcher.drain();
  assert.equal(result.repositories[0].status, "discovery-error");
  assert.equal(preflight.mock.callCount(), 0);
  assert.equal(launch.mock.callCount(), 0);
});

test("semantic parameter failures preserve every engine diagnostic through the real engine", async (t) => {
  const image = "image: { repository: registry.example/team/name }\n";
  const cases = [
    [`workflow: onboarding\n${image}preflights:\n  - id: jira-sprint\n    with:\n      label: 123\n      interrupted_retry_minutes: soon\n      bogus: true\n`, [
      { path: "preflights[0].with.label", code: "invalid_type", message: "Invalid input: expected string, received number", received: "123" },
      { path: "preflights[0].with.interrupted_retry_minutes", code: "invalid_type", message: "Invalid input: expected number, received string", received: '"soon"' },
      { path: "preflights[0].with", code: "unrecognized_keys", message: 'Unrecognized key: "bogus"', received: "object" },
    ]],
    [`workflow: onboarding\n${image}preflights:\n  - jira-sprint\n`, [
      { path: "preflights[0].with.label", code: "invalid_type", message: "Invalid input: expected string, received undefined", received: "undefined" },
    ]],
  ];
  for (const [yaml, diagnostics] of cases) {
    const { root } = await checkoutFixture(t, yaml);
    const logs = [];
    const opts = options({ repositoriesJson: JSON.stringify([urls[0]]), now: () => 0,
      logger: { log: (event, status, details) => logs.push({ event, status, ...details }), start: () => ({ success: () => {}, failure: () => {} }) },
      env: { BOT_INSTANCE_ID: "fixture-instance", BOT_MEMORY_URL: "https://memory.example/mcp" },
      memoryCredential: async () => "fixture-token",
      dependencies: { syncRepositories: async () => [{ name: "one", path: root, revision: "abc" }] },
    });
    const result = await runDispatcherCycle(opts);
    const [record] = result.repositories[0].profiles;
    assert.equal(record.status, "error", yaml);
    assert.equal(logs.length, 2, yaml);
    assert.deepEqual(logs[0], {
      event: "preflight.error", status: "failure", reason: "configuration",
      profile: "onboard", repository: urls[0], agentId: record.agentId, diagnostics,
    }, yaml);
    assert.deepEqual(logs[1], {
      event: "preflight.cycle", status: "success", decision: "error", reason: "configuration", durationMs: 0,
      profile: "onboard", repository: urls[0], agentId: record.agentId,
    }, yaml);
    assert.ok(!("transcript" in logs[0]) && !("transcript" in logs[1]));
  }
});

test("engine configuration diagnostics reach the log once and malformed items are dropped", async () => {
  const logs = [];
  const valid = { path: "preflights[0].with.label", code: "invalid_type", message: "Invalid input: expected string, received number", received: "123" };
  const opts = options({ repositoriesJson: JSON.stringify([urls[0]]), now: () => 0,
    logger: { log: (event, status, details) => logs.push({ event, status, ...details }), start: () => ({ success: () => {}, failure: () => {} }) },
    dependencies: {
      syncRepositories: async () => [{ name: "one", path: "one", revision: "abc" }],
      discoverProfiles: async () => [profile("agent", "one")],
      preflight: async () => ({
        action: "error", transcript: "secret-transcript", scripts: [], reason: "configuration",
        diagnostics: [valid, { path: 7, code: "evil", message: "secret", received: {} }],
      }),
    },
  });
  const result = await runDispatcherCycle(opts);
  assert.equal(result.repositories[0].profiles[0].status, "error");
  assert.deepEqual(logs, [{
    event: "preflight.error", status: "failure", reason: "configuration",
    profile: "agent", repository: urls[0], agentId: result.repositories[0].profiles[0].agentId,
    diagnostics: [valid],
  }, {
    event: "preflight.cycle", status: "success", decision: "error", reason: "configuration", durationMs: 0,
    profile: "agent", repository: urls[0], agentId: result.repositories[0].profiles[0].agentId,
  }]);
  assert.ok(!JSON.stringify([logs, result]).includes("secret"));
});

test("errored entries log per-preflight execution failures while the aggregate decision wins", async () => {
  const logs = [];
  const prompts = [];
  const decisions = {
    "mixed-start": { action: "start", prompt: "start-only-prompt", scripts: [
      { name: "gh-pr-status", status: "start", content: "start-content" },
      { name: "jira-sprint", status: "error", content: "secret-error-content" },
    ] },
    "mixed-skip": { action: "skip", transcript: "secret-transcript", scripts: [
      { name: "gl-mr-status", status: "skip", content: "skip-content" },
      { name: "jira-triage", status: "error", content: "secret-error-content" },
    ] },
  };
  const opts = options({ repositoriesJson: JSON.stringify([urls[0]]), now: () => 0,
    logger: { log: (event, status, details) => logs.push({ event, status, ...details }), start: () => ({ success: () => {}, failure: () => {} }) },
    launch: async (_profile, _agentId, prompt) => { prompts.push(prompt); return "gone"; },
    dependencies: {
      syncRepositories: async () => [{ name: "one", path: "one", revision: "abc" }],
      discoverProfiles: async (root) => Object.keys(decisions).map((name) => profile(name, root)),
      preflight: async ({ profile: selected }) => decisions[selected.name],
    },
  });
  const result = await runDispatcherCycle(opts);
  await opts.dispatcher.drain();
  const statuses = result.repositories[0].profiles;
  assert.deepEqual(statuses.map((item) => item.status), ["started", "skip"]);
  // The prompt carries start content only.
  assert.deepEqual(prompts, ["start-only-prompt"]);
  const identity = (name, index) => ({ profile: name, repository: urls[0], agentId: statuses[index].agentId });
  assert.deepEqual(logs, [
    { event: "preflight.run", status: "success", preflightId: "gh-pr-status", decision: "start", ...identity("mixed-start", 0) },
    { event: "preflight.run", status: "success", preflightId: "jira-sprint", decision: "error", ...identity("mixed-start", 0) },
    { event: "preflight.error", status: "failure", reason: "execution", preflightId: "jira-sprint", preflightMessage: "secret-error-content", logDiagnostic: { code: "error-result" }, ...identity("mixed-start", 0) },
    { event: "preflight.cycle", status: "success", decision: "start", durationMs: 0, ...identity("mixed-start", 0) },
    { event: "preflight.run", status: "success", preflightId: "gl-mr-status", decision: "skip", ...identity("mixed-skip", 1) },
    { event: "preflight.run", status: "success", preflightId: "jira-triage", decision: "error", ...identity("mixed-skip", 1) },
    { event: "preflight.error", status: "failure", reason: "execution", preflightId: "jira-triage", preflightMessage: "secret-error-content", logDiagnostic: { code: "error-result" }, ...identity("mixed-skip", 1) },
    { event: "preflight.cycle", status: "success", decision: "skip", durationMs: 0, ...identity("mixed-skip", 1) },
  ]);
  assert.doesNotMatch(JSON.stringify([logs, result]), /start-only-prompt|start-content|skip-content|secret-transcript/);
});

test("an all-error decision logs every failed entry and no redundant aggregate record", async (t) => {
  const failingJira = createServer((req, res) => {
    res.writeHead(500, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise((resolve, reject) => { failingJira.once("error", reject); failingJira.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise((resolve) => failingJira.close(() => resolve())));
  const { port: memoryPort } = await memoryServer(t);
  const { root } = await checkoutFixture(t, `workflow: onboarding
image: { repository: registry.example/team/name }
preflights:
  - id: jira-sprint
    with:
      label: fixture-label
  - id: jira-sprint
    with:
      label: other-label
`);
  const logs = [];
  const opts = options({ repositoriesJson: JSON.stringify([urls[0]]),
    logger: { log: (event, status, details) => logs.push({ event, status, ...details }), start: () => ({ success: () => {}, failure: () => {} }) },
    env: { BOT_MEMORY_URL: `http://127.0.0.1:${memoryPort}`, BOT_INSTANCE_ID: "fixture-instance", BOT_LABEL: "fixture-label" },
    memoryCredential: async () => "fixture-token",
    serviceGatewayUrl: new URL(`http://127.0.0.1:${failingJira.address().port}`),
    launch: async () => "gone",
    dependencies: { syncRepositories: async () => [{ name: "one", path: root, revision: "abc" }] },
  });
  const result = await runDispatcherCycle(opts);
  const [record] = result.repositories[0].profiles;
  assert.equal(record.status, "error");
  // Every failed entry names its preflight; the aggregate execution record
  // is suppressed because the entry records already describe the failure.
  const errors = logs.filter((log) => log.event === "preflight.error");
  assert.equal(errors.length, 2);
  assert.ok(errors.every((log) => log.status === "failure"
    && log.reason === "execution" && log.profile === "onboard" && log.agentId === record.agentId
    && log.preflightId === "jira-sprint" && !("diagnostics" in log) && !("transcript" in log)));
  // One run record per declared entry, both errored against the failing route.
  const runs = logs.filter((log) => log.event === "preflight.run");
  assert.deepEqual(runs.map((log) => [log.preflightId, log.decision]), [["jira-sprint", "error"], ["jira-sprint", "error"]]);
  assert.ok(runs.every((log) => log.status === "success" && log.profile === "onboard" && log.agentId === record.agentId));
  const cycle = logs.find((log) => log.event === "preflight.cycle");
  assert.equal(cycle.decision, "error");
  assert.ok(!("transcript" in cycle));
});

test("a configuration with many issues logs every diagnostic with identity", async (t) => {
  const entries = Array.from({ length: 34 }, () => "  - jira-sprint").join("\n");
  const { root } = await checkoutFixture(t, `workflow: onboarding\nimage: { repository: registry.example/team/name }\npreflights:\n${entries}\n`);
  const lines = [];
  const opts = options({ repositoriesJson: JSON.stringify([urls[0]]),
    logger: createLifecycleLogger({ write: (line) => lines.push(line) }),
    env: { BOT_INSTANCE_ID: "fixture-instance", BOT_MEMORY_URL: "https://memory.example/mcp" },
    memoryCredential: async () => "fixture-token",
    dependencies: { syncRepositories: async () => [{ name: "one", path: root, revision: "abc" }] },
  });
  const result = await runDispatcherCycle(opts);
  const [record] = result.repositories[0].profiles;
  assert.equal(record.status, "error");
  assert.equal(lines.length, 2);
  const log = parsed(lines[0]);
  assert.equal(log.reason, "configuration");
  assert.equal(log.profile, "onboard");
  assert.equal(log.agentId, record.agentId);
  assert.equal(log.diagnostics.length, 34);
  assert.deepEqual(log.diagnostics[33], {
    path: "preflights[33].with.label", code: "invalid_type",
    message: "Invalid input: expected string, received undefined", received: "undefined",
  });
  const cycle = parsed(lines[1]);
  assert.equal(cycle.event, "preflight.cycle");
  assert.equal(cycle.decision, "error");
  assert.equal(cycle.reason, "configuration");
  assert.equal(cycle.profile, "onboard");
  assert.equal(cycle.agentId, record.agentId);
});

test("long invalid declaration values retain full received detail", async (t) => {
  const unknown = `nope-${"x".repeat(400)}`;
  const { root } = await checkoutFixture(t, `workflow: onboarding\nimage: { repository: registry.example/team/name }\npreflights:\n  - ${unknown}\n`);
  const lines = [];
  const opts = options({ repositoriesJson: JSON.stringify([urls[0]]),
    logger: createLifecycleLogger({ write: (line) => lines.push(line) }),
    env: { BOT_INSTANCE_ID: "fixture-instance", BOT_MEMORY_URL: "https://memory.example/mcp" },
    memoryCredential: async () => "fixture-token",
    dependencies: { syncRepositories: async () => [{ name: "one", path: root, revision: "abc" }] },
  });
  const result = await runDispatcherCycle(opts);
  const [record] = result.repositories[0].profiles;
  assert.equal(record.status, "error");
  const log = JSON.parse(lines[0]);
  assert.deepEqual(log.diagnostics, [{
    path: "preflights[0].id", code: "unknown_preflight",
    message: `${unknown}: unknown preflight id`, received: JSON.stringify(unknown),
  }]);
  assert.equal(log.diagnostics[0].received.length, unknown.length + 2);
});

test("real engine mixed decisions emit per-preflight failures while aggregation is preserved", async (t) => {
  const failingJira = createServer((req, res) => {
    res.writeHead(500, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise((resolve, reject) => { failingJira.once("error", reject); failingJira.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise((resolve) => failingJira.close(() => resolve())));
  const { port: memoryPort } = await memoryServer(t);
  const image = "image: { repository: registry.example/team/name }\n";
  const cycle = async (yaml) => {
    const { root } = await checkoutFixture(t, yaml);
    const logs = [];
    const opts = options({ repositoriesJson: JSON.stringify([urls[0]]),
      logger: { log: (event, status, details) => logs.push({ event, status, ...details }), start: () => ({ success: () => {}, failure: () => {} }) },
      env: { BOT_MEMORY_URL: `http://127.0.0.1:${memoryPort}`, BOT_INSTANCE_ID: "fixture-instance", BOT_LABEL: "fixture-label" },
      memoryCredential: async () => "fixture-token",
      serviceGatewayUrl: new URL(`http://127.0.0.1:${failingJira.address().port}`),
      launch: async () => "gone",
      dependencies: { syncRepositories: async () => [{ name: "one", path: root, revision: "abc" }] },
    });
    const result = await runDispatcherCycle(opts);
    await opts.dispatcher.drain();
    return { status: result.repositories[0].profiles[0].status, logs };
  };
  // Start + error: jira-triage starts on the empty memory server while
  // jira-sprint's Jira search fails against the failing route.
  const started = await cycle(`workflow: onboarding\n${image}preflights:\n  - jira-triage\n  - id: jira-sprint\n    with:\n      label: fixture-label\n`);
  assert.equal(started.status, "started");
  const startedErrors = started.logs.filter((log) => log.event === "preflight.error");
  assert.deepEqual(startedErrors.map(({ reason, profile, preflightId }) => ({ reason, profile, preflightId })), [
    { reason: "execution", profile: "onboard", preflightId: "jira-sprint" },
  ]);
  assert.deepEqual(started.logs.filter((log) => log.event === "preflight.run").map((log) => [log.preflightId, log.decision]), [
    ["jira-triage", "start"], ["jira-sprint", "error"],
  ]);
  assert.equal(started.logs.find((log) => log.event === "preflight.cycle").decision, "start");
  // Skip + error: gh-pr-status has nothing to attempt (no tasks) while
  // jira-sprint still fails; the skip wins the aggregate decision.
  const skipped = await cycle(`workflow: onboarding\n${image}preflights:\n  - gh-pr-status\n  - id: jira-sprint\n    with:\n      label: fixture-label\n`);
  assert.equal(skipped.status, "skip");
  const skippedErrors = skipped.logs.filter((log) => log.event === "preflight.error");
  assert.deepEqual(skippedErrors.map(({ reason, profile, preflightId }) => ({ reason, profile, preflightId })), [
    { reason: "execution", profile: "onboard", preflightId: "jira-sprint" },
  ]);
  assert.deepEqual(skipped.logs.filter((log) => log.event === "preflight.run").map((log) => [log.preflightId, log.decision]), [
    ["gh-pr-status", "skip"], ["jira-sprint", "error"],
  ]);
  assert.equal(skipped.logs.find((log) => log.event === "preflight.cycle").decision, "skip");
  assert.ok(startedErrors[0].preflightMessage.includes("127.0.0.1"));
  assert.ok(skippedErrors[0].preflightMessage.includes("127.0.0.1"));
});

test("GitHub and GitLab status preflights log actual HTTP error content", async (t) => {
  const server = createServer((_req, res) => {
    res.writeHead(503, { "content-type": "text/plain" });
    res.end("secret upstream response body");
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  const { root } = await checkoutFixture(t, `workflow: onboarding
image: { repository: registry.example/team/name }
preflights:
  - gh-pr-status
  - gl-mr-status
`);
  const lines = [];
  let decision;
  const address = `http://127.0.0.1:${server.address().port}`;
  const opts = options({
    repositoriesJson: JSON.stringify([urls[0]]),
    logger: createLifecycleLogger({ write: (line) => lines.push(line) }),
    env: { BOT_MEMORY_URL: address, BOT_INSTANCE_ID: "fixture-instance" },
    serviceGatewayUrl: new URL(address),
    dependencies: {
      syncRepositories: async () => [{ name: "one", path: root, revision: "abc" }],
      preflight: async (args) => { decision = await runTsPreflight(args); return decision; },
    },
  });
  const result = await runDispatcherCycle(opts);
  assert.equal(result.repositories[0].profiles[0].status, "error");
  assert.deepEqual(decision.scripts.map(({ name, status, logDiagnostic }) => [name, status, logDiagnostic]), [
    ["gh-pr-status", "error", { code: "upstream-http", status: 503 }],
    ["gl-mr-status", "error", { code: "upstream-http", status: 503 }],
  ]);
  assert.ok(decision.scripts.every(({ content }) => content.includes("secret upstream response body")));
  const errors = lines.map(parsed).filter((item) => item.event === "preflight.error");
  assert.deepEqual(errors.map(({ preflightId, message }) => [preflightId, message]), decision.scripts.map(({ name, content }) => [name, content]));
  assert.ok(errors.every(({ message }) => message.includes(address) && message.includes("secret upstream response body")));
  assert.doesNotMatch(JSON.stringify(lines), /fixture-token/);
});

test("deployed fabric queue restores existing review state from its task document", async (t) => {
  const repo = "project-kessel/insights-rbac";
  const number = 3687;
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const findings = [
    { id: "F1", status: "addressed" },
    { id: "F2", status: "addressed" },
    { id: "C1", status: "rejected", status_note: "secret-ledger-content" },
    { id: "C1", status: "addressed" },
    ...Array.from({ length: 18 }, (_, index) => ({ id: `C${index + 2}`, status: "addressed" })),
  ];
  const payload = deflateSync(Buffer.from(JSON.stringify({ version: 1, repo, pr: number, head_sha: head, base_sha: base, update_count: 1, findings }))).toString("base64url");
  const body = `## Review 2\n\nSummary\n\n<!-- dev-review-bot:fabric-access-review:${head}:${base} -->\n<!-- dev-review-bot:review-ledger:v1:${payload} -->`;
  const task = {
    external_key: `review-only:github:${repo}#${number}`, source_type: "github", instance_id: "fixture-instance",
    status: "in_progress", metadata: { review_id: 42, active_head_sha: head, active_base_sha: base },
  };
  const requests = [];
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    requests.push(`${req.method} ${path}`);
    if (path === "/mcp" && req.method === "DELETE") {
      res.writeHead(202);
      res.end();
      return;
    }
    if (path === "/mcp" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const request = JSON.parse(body);
      if (request.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      const response = request.method === "initialize"
        ? { result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "memory", version: "1" } } }
        : {
            result: {
              content: [{
                type: "text",
                text: JSON.stringify(request.params.name === "task_document_list"
                  ? [{ id: 7, name: "review-ledger-v1", revision: 1 }]
                  : {
                      id: 7,
                      name: "review-ledger-v1",
                      revision: 1,
                      external_key: task.external_key,
                      source_type: "github",
                      data: { schema_version: 1, findings },
                    }),
              }],
            },
          };
      res.writeHead(200, {
        "content-type": "application/json",
        "mcp-session-id": "fixture-session",
      });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...response }));
      return;
    }
    let value;
    if (path === "/api/tasks") value = { items: [task], total: 1 };
    else if (path === "/github/user") value = { login: "platex-rehor-bot" };
    else if (path === `/github/repos/${repo}/issues`) value = [{ number, pull_request: {} }];
    else if (path === `/github/repos/${repo}/pulls/${number}`) value = {
      number, state: "open", draft: false, user: { login: "author" },
      head: { sha: head, ref: "branch" }, base: { sha: base }, updated_at: "2026-11-23T12:00:00Z",
      merged_at: null, labels: [{ name: "dev-bot-review" }],
    };
    else if (path === `/github/repos/${repo}/pulls/${number}/reviews/42`)
      value = { id: 42, user: { login: "platex-rehor-bot" }, state: "COMMENTED", body };
    else if (path.endsWith("/comments") || path.endsWith("/reviews")) value = [];
    else { res.writeHead(500); res.end("secret upstream body"); return; }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  const { root, agent } = await checkoutFixture(t, `workflow: onboarding
image: { repository: registry.example/team/name }
preflights:
  - id: fabric-review-queue
    with:
      review_label: dev-bot-review
      bot_login: platex-rehor-bot
`);
  await writeFile(join(agent, "project-repos.json"), JSON.stringify({ repo: { upstream: `https://github.com/${repo}.git` } }));
  const lines = [];
  const launches = [];
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const opts = options({
    repositoriesJson: JSON.stringify([urls[0]]),
    logger: createLifecycleLogger({ write: (line) => lines.push(line) }),
    env: { BOT_MEMORY_URL: baseUrl, BOT_INSTANCE_ID: "fixture-instance" },
    serviceGatewayUrl: new URL(baseUrl),
    launch: async (...args) => { launches.push(args); return "gone"; },
    dependencies: { syncRepositories: async () => [{ name: "one", path: root, revision: "abc" }] },
  });
  const result = await runDispatcherCycle(opts);
  await opts.dispatcher.drain();
  assert.equal(result.repositories[0].profiles[0].status, "started", `${lines.join("")}\n${requests.join("\n")}`);
  assert.equal(launches.length, 1);
  const reviewScript = launches[0][3].scripts.find(({ name }) => name === "fabric-review-queue");
  assert.equal(reviewScript.status, "start");
  const work = JSON.parse(reviewScript.content).work;
  assert.equal(work.ledger_restore, "runner");
  assert.equal(work.status_review_id, 42);
  const errors = lines.map(parsed).filter((item) => item.event === "preflight.error");
  assert.equal(errors.length, 0);
  assert.doesNotMatch(JSON.stringify(lines), /secret|fixture-token|C1|127\.0\.0\.1/);
});

test("fabric queue partial errors survive engine and logger without logging start content", async (t) => {
  const repo = "org/repo";
  const requests = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    requests.push(`${req.method} ${path}`);
    let data;
    if (path === "/api/tasks") data = { items: [], total: 0 };
    else if (path === "/github/user") data = { login: "review-bot" };
    else if (path === `/github/repos/${repo}/issues`) data = [1, 2].map((number) => ({ number, pull_request: {} }));
    else if (path === `/github/repos/${repo}/pulls/1`) { res.writeHead(403); res.end("body discarded by queue HTTP client"); return; }
    else if (path === `/github/repos/${repo}/pulls/2`) data = {
      number: 2, state: "open", draft: false, user: { login: "author" }, head: { sha: "a".repeat(40), ref: "branch" },
      base: { sha: "b".repeat(40) }, updated_at: "2026-11-23T12:00:00Z", merged_at: null, labels: [{ name: "dev-bot-review" }],
      title: "private prompt material",
    };
    else if (path.endsWith("/comments")) data = [];
    else if (path.endsWith("/events")) data = [{ id: 2, event: "labeled", label: { name: "dev-bot-review" }, created_at: "2026-11-23T12:00:00Z" }];
    else if (path.endsWith("/reviews")) data = [];
    else if (path === "/api/tasks/by-key") data = null;
    else { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(data));
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { root, agent } = await checkoutFixture(t, `workflow: onboarding
image: { repository: registry.example/team/name }
preflights:
  - id: fabric-review-queue
    with: { review_label: dev-bot-review, bot_login: review-bot }
`);
  await writeFile(join(agent, "project-repos.json"), JSON.stringify({ repo: { upstream: `https://github.com/${repo}.git` } }));
  const lines = [];
  const address = `http://127.0.0.1:${server.address().port}`;
  const opts = options({
    repositoriesJson: JSON.stringify([urls[0]]), logger: createLifecycleLogger({ write: (line) => lines.push(line) }),
    env: { BOT_INSTANCE_ID: "fixture", BOT_MEMORY_URL: address }, serviceGatewayUrl: new URL(address),
    dependencies: { syncRepositories: async () => [{ name: "one", path: root, revision: "abc" }] },
  });
  const result = await runDispatcherCycle(opts);
  await opts.dispatcher.drain();
  assert.equal(result.repositories[0].profiles[0].status, "started", `${lines.join("")}\n${requests.join("\n")}`);
  const [error] = lines.map(parsed).filter((item) => item.event === "preflight.error");
  assert.equal(error.preflightId, "fabric-review-queue");
  assert.deepEqual(error.errorDetails, ["org/repo#1: GitHub queue request failed (HTTP 403)"]);
  assert.doesNotMatch(lines.join(""), /private prompt material/);
});

test("GitHub and GitLab partial fetch failures reach logs for start and skip decisions", async (t) => {
  let actionable = true;
  const tasks = [
    { external_key: "gh-fail", status: "pr_open", repo: "gone", metadata: { prs: [{ repo: "gone", number: 7, host: "github" }] } },
    { external_key: "gh-ok", status: "pr_open", repo: "demo", title: "private prompt marker", metadata: { prs: [{ repo: "demo", number: 9, host: "github" }] } },
    { external_key: "gl-fail", status: "pr_open", repo: "glgone", metadata: { prs: [{ repo: "team/gone", number: 7, host: "gitlab" }] } },
    { external_key: "gl-ok", status: "pr_open", repo: "glok", title: "private prompt marker", metadata: { prs: [{ repo: "team/ok", number: 9, host: "gitlab" }] } },
  ];
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    let data;
    if (path === "/api/tasks") data = { items: tasks, total: tasks.length };
    else if (path === "/github/graphql") {
      let body = ""; for await (const chunk of req) body += chunk;
      if (JSON.parse(body).variables.number === 7) { res.writeHead(503); res.end("GitHub failure body"); return; }
      data = { data: { repository: { pullRequest: {
        state: actionable ? "MERGED" : "OPEN", mergeable: "MERGEABLE", reviewDecision: null,
        url: null, title: null, isDraft: false, reviews: { nodes: [] }, statusCheckRollup: { contexts: { nodes: [] } },
      } } } };
    } else if (path.includes("/gitlab/api/v4/projects/") && path.endsWith("/merge_requests/7")) {
      res.writeHead(503); res.end("GitLab failure body"); return;
    } else if (path.includes("/gitlab/api/v4/projects/") && path.endsWith("/merge_requests/9")) {
      data = { state: actionable ? "merged" : "opened", has_conflicts: false, blocking_discussions_resolved: true };
    } else if (path.endsWith("/comments") || path.endsWith("/notes")) data = [];
    else { res.writeHead(404); res.end("unexpected request"); return; }
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(data));
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { root, agent } = await checkoutFixture(t, `workflow: onboarding
image: { repository: registry.example/team/name }
preflights: [gh-pr-status, gl-mr-status]
`);
  await writeFile(join(agent, "project-repos.json"), JSON.stringify({
    gone: { upstream: "https://github.com/org/gone" }, demo: { upstream: "https://github.com/org/demo" },
    glgone: { upstream: "https://gitlab.example/team/gone" }, glok: { upstream: "https://gitlab.example/team/ok" },
  }));
  for (const expected of ["started", "skip"]) {
    actionable = expected === "started";
    const lines = [];
    const address = `http://127.0.0.1:${server.address().port}`;
    const opts = options({
      repositoriesJson: JSON.stringify([urls[0]]), logger: createLifecycleLogger({ write: (line) => lines.push(line) }),
      env: { BOT_INSTANCE_ID: "fixture", BOT_MEMORY_URL: address }, serviceGatewayUrl: new URL(address),
      dependencies: { syncRepositories: async () => [{ name: "one", path: root, revision: "abc" }] },
    });
    const result = await runDispatcherCycle(opts);
    await opts.dispatcher.drain();
    assert.equal(result.repositories[0].profiles[0].status, expected, lines.join(""));
    const errors = lines.map(parsed).filter((item) => item.event === "preflight.error");
    assert.deepEqual(errors.map((item) => item.preflightId), ["gh-pr-status", "gl-mr-status"]);
    assert.match(errors[0].errorDetails[0], /org\/gone#7:.*503/);
    assert.match(errors[1].errorDetails[0], /team\/gone!7:.*GitLab failure body/);
    assert.doesNotMatch(lines.join(""), /private prompt marker/);
  }
});

test("real engine logs actual failures for mixed outcomes and partial-success entries", async () => {
  for (const status of ["start", "skip"]) {
    const make = (id, run) => definePreflight({ id, input: z.strictObject({}), run });
    const registry = createPreflightRegistry([
      make("partial", async () => ({ status, content: "secret non-error content", logDiagnostic: { code: "upstream-http", status: 429 }, errorDetails: ["partial https://example.test body\nnext"] })),
      make("throws", async () => { throw new Error("secret exception token"); }),
      make("returned", async () => ({ status: "error", content: "secret upstream body" })),
    ]);
    const lines = [];
    const opts = options({
      repositoriesJson: JSON.stringify([urls[0]]),
      logger: createLifecycleLogger({ write: (line) => lines.push(line) }),
      dependencies: {
        syncRepositories: async () => [{ name: "one", path: "one", revision: "abc" }],
        discoverProfiles: async () => [{ ...profile("agent", "one"), preflights: ["partial", "throws", "returned"] }],
        preflight: async (args) => runTsPreflight({ ...args, registry }),
      },
    });
    const result = await runDispatcherCycle(opts);
    await opts.dispatcher.drain();
    assert.equal(result.repositories[0].profiles[0].status, status === "start" ? "started" : "skip");
    const errors = lines.map(parsed).filter((item) => item.event === "preflight.error");
    assert.deepEqual(errors.map(({ preflightId, message }) => [preflightId, message]), [
      ["partial", "Upstream request failed (HTTP 429)"],
      ["throws", "secret exception token"],
      ["returned", "secret upstream body"],
    ]);
    assert.deepEqual(errors[0].errorDetails, ["partial https://example.test body\nnext"]);
    assert.doesNotMatch(JSON.stringify(lines), /secret non-error content|fixture-token/);
  }
});

test("logger failures stay isolated while per-entry errors are reported", async () => {
  let calls = 0;
  const opts = options({
    repositoriesJson: JSON.stringify([urls[0]]),
    logger: { log: () => { calls++; throw new Error("logger-secret"); }, start: () => ({ success: () => {}, failure: () => {} }) },
    launch: async () => "gone",
    dependencies: {
      syncRepositories: async () => [{ name: "one", path: "one", revision: "abc" }],
      discoverProfiles: async (root) => [profile("agent", root)],
      preflight: async () => ({ action: "start", prompt: "prompt", scripts: [{ name: "jira-sprint", status: "error", content: "secret-error-content" }] }),
    },
  });
  const result = await runDispatcherCycle(opts);
  await opts.dispatcher.drain();
  assert.equal(result.repositories[0].profiles[0].status, "started");
  assert.ok(calls >= 1);
});

test("the per-dispatch secret ledger threads from preflight rendering to launch", async () => {
  const value = "customfield_42";
  const payload = () => new Map([["team", Buffer.from(value)]]);
  const reads = [];
  const read = async (name) => {
    reads.push(name);
    return payload();
  };
  const seen = {};
  const opts = options({
    repositoriesJson: JSON.stringify([urls[0]]),
    secretReader: read,
    launch: async (_profile, _agentId, _prompt, _decision, _repository, ledger) => {
      seen.ledger = ledger;
      seen.rendered = await renderSecretTemplates(
        { teamFieldId: "${{ secret('settings', 'team') }}" },
        read,
        ledger === undefined ? undefined : { onResolved: (reference, resolved) => ledger.verify(reference, resolved) },
      );
      return "gone";
    },
    dependencies: {
      syncRepositories: async () => [{ name: "one", path: "one", revision: "abc" }],
      discoverProfiles: async () => [profile("agent", "one")],
      preflight: async (engineOptions) => {
        // The engine path: per-entry rendering observes into the ledger.
        seen.engineOptions = { hasReader: engineOptions.readSecret === read, hasLedger: engineOptions.secretLedger !== undefined };
        seen.engineLedger = engineOptions.secretLedger;
        seen.params = await renderSecretTemplates(
          { teamFieldId: "${{ secret('settings', 'team') }}" },
          engineOptions.readSecret,
          { onResolved: (reference, resolved) => engineOptions.secretLedger.observe(0, reference, resolved) },
        );
        engineOptions.secretLedger.bindStartEntries([0]);
        return { action: "start", prompt: "work", scripts: [] };
      },
    },
  });
  const result = await runDispatcherCycle(opts);
  await opts.dispatcher.drain();
  assert.equal(result.repositories[0].profiles[0].status, "started");
  assert.deepEqual(seen.engineOptions, { hasReader: true, hasLedger: true });
  assert.strictEqual(seen.engineLedger, seen.ledger);
  assert.deepEqual(seen.params, { teamFieldId: value });
  // The launch-side render reuses the same value and the ledger verifies it.
  assert.deepEqual(seen.rendered, { teamFieldId: value });
  assert.deepEqual(reads, ["settings", "settings"]);
});

test("profiles without secret references never touch the secret reader", async () => {
  const fail = async () => { throw new Error("no Secret may be read without references"); };
  const opts = options({
    repositoriesJson: JSON.stringify([urls[0]]),
    secretReader: fail,
    launch: async () => "gone",
    dependencies: {
      syncRepositories: async () => [{ name: "one", path: "one", revision: "abc" }],
      discoverProfiles: async () => [profile("agent", "one")],
      preflight: async () => ({ action: "start", prompt: "work", scripts: [] }),
    },
  });
  const result = await runDispatcherCycle(opts);
  await opts.dispatcher.drain();
  assert.equal(result.repositories[0].profiles[0].status, "started");
});
