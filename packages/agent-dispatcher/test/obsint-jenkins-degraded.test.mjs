import assert from "node:assert/strict";
import test from "node:test";
import { createPreflightRegistry, definePreflight } from "@rehor/preflights";
import { createPopulatedRegistry } from "@rehor/preflights/preflights";
import { z } from "zod";
import { runDispatcherCycle } from "../dist/dispatcher-cycle.js";
import { SessionDispatcher } from "../dist/dispatch-sessions.js";
import { createLifecycleLogger } from "../dist/logging.js";
import { runTsPreflight } from "../dist/preflight-engine-ts.js";

test("unconfigured Jenkins does not block another preflight's work", async () => {
  const jenkins = createPopulatedRegistry().get("obsint-jenkins-status");
  const starter = definePreflight({
    id: "other-work",
    input: z.strictObject({}),
    run: async () => ({ status: "start", content: "Other work is available." }),
  });
  const result = await runTsPreflight({
    profile: {
      name: "fixture",
      workflow: "custom",
      preflights: ["obsint-jenkins-status", "other-work"],
    },
    wiring: {
      instanceId: "fixture",
      memory: { baseUrl: "https://memory.example/mcp", token: "fixture-token" },
    },
    registry: createPreflightRegistry([jenkins, starter]),
  });
  assert.equal(result.action, "start");
  assert.equal(result.prompt, "Other work is available.");
  assert.deepEqual(
    result.scripts.map(({ name, status }) => [name, status]),
    [["obsint-jenkins-status", "skip"], ["other-work", "start"]],
  );
  assert.equal(result.scripts[0].logDiagnostic, "jenkins_not_configured");
});

test("fixed diagnostics reach lifecycle logs for start and skip without content leaks", async () => {
  const secret = "https://private.example/token-credential-response-body";
  for (const [status, code, realJenkins] of [
    ["start", "jenkins_partial_unavailable", false],
    ["skip", "jenkins_unavailable", false],
    ["skip", "jenkins_not_configured", true],
    ["start", "jenkins_snapshot_ambiguous", false],
    ["skip", "jenkins_snapshot_ambiguous", false],
  ]) {
    const entry = realJenkins ? createPopulatedRegistry().get("obsint-jenkins-status") : definePreflight({
        id: "obsint-jenkins-status",
        input: z.strictObject({}),
        run: async () => ({ status, content: secret, logDiagnostic: code }),
      });
    const registry = createPreflightRegistry([entry]);
    const lines = [];
    const dispatcher = new SessionDispatcher();
    await runDispatcherCycle({
      repositoriesJson: JSON.stringify(["https://example.test/config.git"]),
      cacheRoot: "/cache",
      env: { BOT_INSTANCE_ID: "fixture", BOT_MEMORY_URL: "https://memory.example/mcp" },
      memoryCredential: async () => "fixture-token",
      dispatcher,
      launch: async () => "gone",
      logger: createLifecycleLogger({ write: (line) => lines.push(line) }),
      dependencies: {
        syncRepositories: async () => [{ name: "config", path: "/no-such-config", revision: "abc" }],
        discoverProfiles: async () => [{
          name: "fixture", botRoot: "/no-such-config", instanceDir: "/no-such-config/instance",
          workflow: "custom", preflights: ["obsint-jenkins-status"], preflightEnv: {},
        }],
        preflight: async (options) => runTsPreflight({ ...options, registry }),
      },
    });
    await dispatcher.drain();
    const entries = lines.map(JSON.parse).filter((line) => line.event === "preflight.run");
    assert.equal(entries.length, 1);
    assert.equal(entries[0].decision, status);
    assert.equal(entries[0].logDiagnostic, code);
    assert.ok(lines.every((line) => !line.includes(secret)));
    assert.ok(lines.every((line) => !line.includes("fixture-token")));
  }
});

test("injected dispatcher results cannot pass arbitrary diagnostics to a logger", async () => {
  const secret = "https://private.example/token-secret";
  for (const swap of [false, true]) {
    let reads = 0;
    const forwarded = [];
    const dispatcher = new SessionDispatcher();
    await runDispatcherCycle({
      repositoriesJson: JSON.stringify(["https://example.test/config.git"]),
      cacheRoot: "/cache",
      env: { BOT_INSTANCE_ID: "fixture", BOT_MEMORY_URL: "https://memory.example/mcp" },
      memoryCredential: async () => "fixture-token",
      dispatcher,
      launch: async () => "gone",
      logger: {
        log: (...args) => forwarded.push(args),
        start: () => ({ success() {}, failure() {} }),
      },
      dependencies: {
        syncRepositories: async () => [{ name: "config", path: "/no-such-config", revision: "abc" }],
        discoverProfiles: async () => [{
          name: "fixture", botRoot: "/no-such-config", instanceDir: "/no-such-config/instance",
          workflow: "custom", preflights: ["obsint-jenkins-status"], preflightEnv: {},
        }],
        preflight: async () => ({
          action: "skip", transcript: secret,
          scripts: [{
            name: "obsint-jenkins-status", status: "skip", content: secret,
            get logDiagnostic() { return swap && reads++ === 0 ? "jenkins_unavailable" : secret; },
          }],
        }),
      },
    });
    const entry = forwarded.find(([event]) => event === "preflight.run");
    assert.ok(entry);
    assert.equal(entry[2].logDiagnostic, swap ? "jenkins_unavailable" : undefined);
    assert.ok(!JSON.stringify(forwarded).includes(secret));
    if (swap) assert.equal(reads, 1);
  }
});

test("untrusted diagnostic strings are dropped before reaching lifecycle logging", async () => {
  const secret = "https://private.example/token-secret";
  const entry = definePreflight({
    id: "obsint-jenkins-status",
    input: z.strictObject({}),
    run: async () => ({ status: "skip", content: secret, logDiagnostic: secret }),
  });
  const registry = createPreflightRegistry([entry]);
  const result = await runTsPreflight({
    profile: { name: "fixture", workflow: "custom", preflights: ["obsint-jenkins-status"] },
    wiring: { instanceId: "fixture", memory: { baseUrl: "https://memory.example/mcp", token: "fixture-token" } },
    registry,
  });
  assert.equal(result.action, "skip");
  assert.equal(result.scripts[0].logDiagnostic, undefined);
});

test("a diagnostic getter cannot swap an allowlisted value for a secret", async () => {
  const secret = "https://private.example/token-secret";
  let reads = 0;
  const entry = definePreflight({
    id: "obsint-jenkins-status",
    input: z.strictObject({}),
    run: async () => ({
      status: "skip", content: "",
      get logDiagnostic() {
        return reads++ === 0 ? "jenkins_unavailable" : secret;
      },
    }),
  });
  const result = await runTsPreflight({
    profile: { name: "fixture", workflow: "custom", preflights: ["obsint-jenkins-status"] },
    wiring: { instanceId: "fixture", memory: { baseUrl: "https://memory.example/mcp", token: "fixture-token" } },
    registry: createPreflightRegistry([entry]),
  });
  assert.equal(result.scripts[0].logDiagnostic, "jenkins_unavailable");
  assert.equal(reads, 1);
});
