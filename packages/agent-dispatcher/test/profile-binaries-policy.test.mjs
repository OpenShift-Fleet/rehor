import test from "node:test";
import assert from "node:assert/strict";
import { Code, ConnectError } from "@connectrpc/connect";
import { create, toBinary } from "@bufbuild/protobuf";
import { NetworkBinarySchema, SandboxPolicySchema } from "@nvidia/openshell-sdk/raw";
import { parseSandboxBinaries, withProfileBinaries } from "../dist/profile-binaries-policy.js";
import { withProfileEgress, withPublicEgress } from "../dist/egress-policy.js";
import { createMemoryPolicy } from "../dist/memory-policy.js";

/** Policy-layer unit tests: withProfileBinaries and parseSandboxBinaries.
 * Discovery (agent-profiles) and SandboxSession behavior have their own test
 * files; this file stays at the policy contract. Paths are synthetic; policy
 * construction never resolves or executes anything. Declared paths are
 * appended to every network policy rule — there is no per-rule targeting —
 * and an absent or empty request leaves the policy object unchanged. */

const basePolicy = () => createMemoryPolicy(new URL("https://memory.example.test/health"), "provider-name-1");
const fullPolicy = () => createMemoryPolicy(new URL("https://memory.example.test/health"), "provider-name-1", { kind: "legacy" }, new URL("https://model-gateway.example.test/v1"), {
  memoryRuntime: true,
  serviceGatewayUrl: new URL("https://service-gateway.example.test:8454"),
  registryGatewayEnabled: true,
  lightwellGatewayEnabled: true,
});
const binary = (path) => create(NetworkBinarySchema, { path });
const connectError = (code, message) => (error) => error instanceof ConnectError && error.code === code && (!message || message.test(error.message));

test("absent or empty requests leave the policy object untouched", () => {
  const base = basePolicy();
  assert.equal(withProfileBinaries(base, undefined), base);
  // An empty request list is not an error and never changes the policy.
  assert.equal(withProfileBinaries(base, []), base);
  const withoutRules = { ...base, networkPolicies: undefined };
  assert.equal(withProfileBinaries(withoutRules, ["/usr/bin/curl"]), withoutRules);
  const emptyRules = { ...base, networkPolicies: {} };
  assert.equal(withProfileBinaries(emptyRules, ["/usr/bin/curl"]), emptyRules);
});

test("a declared request appends the paths to every rule without changing anything else", () => {
  const base = fullPolicy();
  const policy = withProfileBinaries(base, ["/usr/bin/curl", "/opt/team/helper"]);
  // Append-only: the rule set, ordering, and every other policy field are
  // unchanged; each rule only gains the declared paths.
  assert.deepEqual(Object.keys(policy.networkPolicies), Object.keys(base.networkPolicies));
  for (const [name, rule] of Object.entries(policy.networkPolicies)) {
    const reference = base.networkPolicies[name];
    assert.deepEqual(rule, { ...reference, binaries: [...reference.binaries, binary("/usr/bin/curl"), binary("/opt/team/helper")] }, name);
  }
  assert.deepEqual(policy.filesystem, base.filesystem);
  assert.equal(policy.version, base.version);
  assert.deepEqual(base.networkPolicies.memory_health, createMemoryPolicy(new URL("https://memory.example.test/health"), "provider-name-1").networkPolicies.memory_health, "base policy must not be mutated");
  assert.deepEqual(policy.networkPolicies.memory_health.binaries, [{ path: "/usr/bin/python3.12" }, { path: "/usr/local/bin/node" }, { path: "/usr/local/nvm/versions/node/*/bin/node" }, binary("/usr/bin/curl"), binary("/opt/team/helper")]);
  assert.deepEqual(policy.networkPolicies.service_gateway_lightwell.binaries, [{ path: "/usr/local/bin/uv" }, binary("/usr/bin/curl"), binary("/opt/team/helper")]);
});

test("appended entries serialize through rules built with create()", () => {
  const base = withProfileEgress(withPublicEgress(basePolicy(), true), true, [{ host: "api.example.com", port: 443 }]);
  const policy = withProfileBinaries(base, ["/opt/team/helper"]);
  // create() keeps already-typed rules as-is, so appended entries must be
  // constructed messages for the later serialization pass.
  const roundtrip = toBinary(SandboxPolicySchema, create(SandboxPolicySchema, policy));
  assert.ok(roundtrip.length > 0);
  for (const rule of Object.values(policy.networkPolicies)) {
    assert.ok(rule.binaries.some(({ path }) => path === "/opt/team/helper"));
  }
});

test("declared paths dedupe against already-present rule binaries", () => {
  const policy = withProfileBinaries(basePolicy(), ["/usr/bin/python3.12", "/usr/bin/curl"]);
  const binaries = policy.networkPolicies.memory_health.binaries;
  // Existing entries keep their order; only missing paths are appended.
  assert.deepEqual(binaries, [{ path: "/usr/bin/python3.12" }, { path: "/usr/local/bin/node" }, { path: "/usr/local/nvm/versions/node/*/bin/node" }, binary("/usr/bin/curl")]);
  assert.equal(binaries.filter(({ path }) => path === "/usr/bin/python3.12").length, 1);
});

test("rules that gain no new path keep their object identity", () => {
  const base = basePolicy();
  const policy = withProfileBinaries(base, ["/usr/bin/python3.12"]);
  assert.equal(policy.networkPolicies.memory_health, base.networkPolicies.memory_health);
  assert.deepEqual(policy, base);
});

test("malformed sandbox.binaries requests fail as invalid input", async (t) => {
  for (const [name, value] of [
    ["non-array requests", "/usr/bin/curl"],
    ["null requests", null],
    ["glob path", ["/usr/local/bin/*"]],
    ["duplicate paths", ["/usr/bin/curl", "/usr/bin/curl"]],
    ["relative path", ["relative"]],
    ["root path", ["/"]],
    ["traversal", ["/tmp/../etc"]],
    ["non-string entry", [123]],
  ]) {
    await t.test(name, () => {
      assert.throws(() => withProfileBinaries(basePolicy(), value), connectError(Code.InvalidArgument));
    });
  }
});

test("parseSandboxBinaries accepts canonical absolute literal paths", () => {
  assert.deepEqual(parseSandboxBinaries(undefined), []);
  assert.deepEqual(parseSandboxBinaries([]), []);
  assert.deepEqual(parseSandboxBinaries(["/usr/bin/curl", "/opt/team/helper"]), ["/usr/bin/curl", "/opt/team/helper"]);
  const maximum = Array.from({ length: 32 }, (_, index) => `/usr/bin/tool-${index}`);
  assert.equal(parseSandboxBinaries(maximum).length, 32);
});

test("parseSandboxBinaries rejects representative malformed paths", async (t) => {
  for (const [name, value, message] of [
    ["non-array object", { path: "/usr/bin/curl" }, /must be a list/],
    ["non-array string", "/usr/bin/curl", /must be a list/],
    ["null", null, /must be a list/],
    ["more than 32 paths", Array.from({ length: 33 }, (_, index) => `/usr/bin/tool-${index}`), /at most 32/],
    ["relative path", ["relative"], /canonical absolute literal non-root/],
    ["glob path", ["/usr/local/bin/*"], /canonical absolute literal non-root/],
    ["root path", ["/"], /canonical absolute literal non-root/],
    ["traversal", ["/tmp/../etc"], /canonical absolute literal non-root/],
    ["control character", ["/usr/bin/cu\nrl"], /canonical absolute literal non-root/],
    ["path over 4096 characters", [`/${"a".repeat(4096)}`], /canonical absolute literal non-root/],
    ["non-string entry", [123], /canonical absolute literal non-root/],
    ["duplicate paths", ["/usr/bin/curl", "/usr/bin/curl"], /duplicate paths/],
  ]) {
    await t.test(name, () => assert.throws(() => parseSandboxBinaries(value), message));
  }
});
