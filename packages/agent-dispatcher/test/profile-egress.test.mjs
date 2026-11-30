import test from "node:test";
import assert from "node:assert/strict";
import { Code, ConnectError } from "@connectrpc/connect";
import { NetworkEnforcementMode, NetworkTlsMode } from "@nvidia/openshell-sdk/raw";
import {
  createPublicEgressRule,
  GATEWAY_ONLY_DESTINATIONS,
  PUBLIC_EGRESS_DESTINATIONS,
  withProfileEgress,
  withPublicEgress,
} from "../dist/egress-policy.js";
import { parseSandboxEgress } from "../dist/profile-egress.js";
import { createMemoryPolicy } from "../dist/memory-policy.js";

/** REHOR-285 policy-layer unit tests: withProfileEgress and parseSandboxEgress.
 * Discovery (agent-profiles) and SandboxSession behavior have their own test
 * files; this file stays at the policy contract. Hosts are synthetic
 * .example.com names; policy construction never resolves or dials anything.
 *
 * Team-ownership model: profile-declared destinations are granted directly
 * under the deployment flag — there is no central approval registry, and the
 * requesting team owns the destination choice. The dispatcher enforces only
 * the core boundary: closed shape, 443-only, gateway-only exclusion, overlap
 * with existing policy destinations, reviewed binaries, and the flag. Every
 * granted endpoint is hostname-only with the exact shape of a central
 * public-list endpoint, and the profile rule is appended to — never a
 * replacement for — the mandatory core policies. */

const host = "api.example.com";
const requests = (value = [{ host, port: 443 }]) => value;
const basePolicy = () => createMemoryPolicy(new URL("https://memory.example.test/health"), "provider-name-1");
const connectError = (code, message) => (error) => error instanceof ConnectError && error.code === code && (!message || message.test(error.message));
const permissionDenied = connectError(Code.PermissionDenied);
const invalidArgument = connectError(Code.InvalidArgument);

test("absent or empty requests leave the policy untouched", () => {
  const base = basePolicy();
  for (const enabled of [true, false]) {
    assert.equal(withProfileEgress(base, enabled, undefined), base);
    // An empty request list is not an error and never trips the disabled flag.
    assert.equal(withProfileEgress(base, enabled, []), base);
  }
});

test("a declared request appends a credential-free L4 rule over the reviewed binaries", () => {
  const centralRule = createPublicEgressRule();
  const centralDestinations = structuredClone(PUBLIC_EGRESS_DESTINATIONS);
  const gatewayOnlyDestinations = structuredClone(GATEWAY_ONLY_DESTINATIONS);
  const base = withPublicEgress(basePolicy(), true);
  const policy = withProfileEgress(base, true, requests());

  // Append-only: the core policies keep their exact content and order, and
  // the profile rule is one added key.
  assert.deepEqual(Object.keys(policy.networkPolicies), ["memory_health", "public_egress", "profile_egress"]);
  assert.deepEqual(policy.networkPolicies.memory_health, base.networkPolicies.memory_health);
  assert.deepEqual(policy.networkPolicies.public_egress, centralRule);
  assert.deepEqual(Object.keys(base.networkPolicies), ["memory_health", "public_egress"], "base policy must not be mutated");

  const rule = policy.networkPolicies.profile_egress;
  assert.equal(rule.name, "profile-egress");
  // Exactly the reviewed system toolset of the central public rule.
  assert.deepEqual(rule.binaries, centralRule.binaries);
  assert.equal(rule.endpoints.length, 1);
  const [endpoint] = rule.endpoints;
  assert.equal(endpoint.host, host);
  assert.equal(endpoint.port, 443);
  assert.equal(endpoint.protocol, "");
  assert.equal(endpoint.tls, NetworkTlsMode.SKIP);
  assert.equal(endpoint.enforcement, NetworkEnforcementMode.ENFORCE);
  // No credential transport and no L7 scoping: raw L4 tunnel only.
  assert.equal(endpoint.credentialBinding, undefined);
  assert.deepEqual(endpoint.rules ?? [], []);
  assert.ok(!endpoint.path);
  // Team-owned grant is hostname-only: byte-identical to a central
  // public-list endpoint apart from the host, so no address pins or any
  // other field can appear on it.
  const centralReference = centralRule.endpoints.find(({ host: centralHost }) => centralHost === "github.com");
  assert.deepEqual({ ...endpoint, host: "github.com" }, centralReference);

  // The central classification is untouched by profile input.
  assert.deepEqual(PUBLIC_EGRESS_DESTINATIONS, centralDestinations);
  assert.deepEqual(GATEWAY_ONLY_DESTINATIONS, gatewayOnlyDestinations);
  assert.deepEqual(createPublicEgressRule(), centralRule);
});

test("multiple declared requests render sorted hostname-only endpoints", () => {
  const policy = withProfileEgress(basePolicy(), true, requests([
    { host: "b.example.com", port: 443 },
    { host: "a.example.com", port: 443 },
  ]));
  const endpoints = policy.networkPolicies.profile_egress.endpoints;
  assert.deepEqual(endpoints.map(({ host: endpointHost }) => endpointHost), ["a.example.com", "b.example.com"]);
  for (const endpoint of endpoints) {
    assert.equal(endpoint.port, 443);
    assert.equal(endpoint.protocol, "");
    assert.equal(endpoint.tls, NetworkTlsMode.SKIP);
    assert.equal(endpoint.enforcement, NetworkEnforcementMode.ENFORCE);
    assert.equal(endpoint.credentialBinding, undefined);
  }
});

test("destinations that would overlap or replace existing policy are denied", async (t) => {
  for (const [name, run, message] of [
    ["reserved profile_egress rule key", () => withProfileEgress(withProfileEgress(basePolicy(), true, requests()), true, requests()), /reserved/],
    // The memory rule dials 8443; the request targets 443. Port difference
    // must not open a second path to a credential-bound service host.
    ["protected memory service host at a different port", () => withProfileEgress(createMemoryPolicy(new URL("https://memory.example.com:8443/health"), "provider-name-1"), true, [{ host: "memory.example.com", port: 443 }]), /not permitted/],
    ["central wildcard overlap (**.github.com)", () => withProfileEgress(withPublicEgress(basePolicy(), true), true, [{ host: "api.github.com", port: 443 }]), /not permitted/],
    ["central wildcard overlap at depth (**.npmjs.org)", () => withProfileEgress(withPublicEgress(basePolicy(), true), true, [{ host: "registry.npmjs.org", port: 443 }]), /not permitted/],
    ["central exact-host overlap (pypi.org)", () => withProfileEgress(withPublicEgress(basePolicy(), true), true, [{ host: "pypi.org", port: 443 }]), /not permitted/],
    // An unrecognized wildcard shape in any existing rule must fail closed
    // rather than assume disjointness.
    ["unknown wildcard syntax in existing policy fails closed", () => withProfileEgress({
      ...basePolicy(),
      networkPolicies: { ...basePolicy().networkPolicies, legacy: { name: "legacy", endpoints: [{ host: "*.hub.example.com", port: 443 }] } },
    }, true, requests()), /not permitted/],
    ["gateway-only domain (atlassian.net)", () => withProfileEgress(basePolicy(), true, [{ host: "atlassian.net", port: 443 }]), /not permitted/],
    ["gateway-only subdomain (vertexai.googleapis.com)", () => withProfileEgress(basePolicy(), true, [{ host: "vertexai.googleapis.com", port: 443 }]), /not permitted/],
  ]) {
    await t.test(name, () => assert.throws(run, connectError(Code.PermissionDenied, message)));
  }
});

test("profile egress is denied while the central deployment flag is off", () => {
  assert.throws(() => withProfileEgress(basePolicy(), false, requests()), connectError(Code.PermissionDenied, /disabled/));
});

test("malformed sandbox.egress requests fail as invalid input", async (t) => {
  for (const [name, value] of [
    ["non-array requests", "api.example.com"],
    ["null requests", null],
    ["wildcard host", [{ host: "*.example.com", port: 443 }]],
    ["invalid port", [{ host, port: 80 }]],
    ["duplicate destination", [{ host, port: 443 }, { host, port: 443 }]],
  ]) {
    await t.test(name, () => {
      assert.throws(() => withProfileEgress(basePolicy(), true, value), invalidArgument);
    });
  }
});

test("parseSandboxEgress accepts exact public hostnames on port 443 only", () => {
  assert.deepEqual(parseSandboxEgress(undefined), []);
  assert.deepEqual(parseSandboxEgress([]), []);
  const destinations = [{ host: "api.example.com", port: 443 }, { host: "cdn.example.com", port: 443 }];
  assert.deepEqual(parseSandboxEgress(destinations), destinations);
  const maximum = Array.from({ length: 32 }, (_, index) => ({ host: `h${index}.example.com`, port: 443 }));
  assert.equal(parseSandboxEgress(maximum).length, 32);
});

test("parseSandboxEgress rejects representative malformed destinations", async (t) => {
  const entry = (malformedHost) => [{ host: malformedHost, port: 443 }];
  const hostname = /host must be an exact lowercase public DNS hostname/;
  for (const [name, value, message] of [
    ["non-array object", { host, port: 443 }, /must be a list/],
    ["non-array string", host, /must be a list/],
    ["null", null, /must be a list/],
    ["more than 32 destinations", Array.from({ length: 33 }, (_, index) => ({ host: `h${index}.example.com`, port: 443 })), /at most 32/],
    ["null entry", [null], /must contain only host and port/],
    ["array entry", [[host, 443]], /must contain only host and port/],
    ["string entry", [host], /must contain only host and port/],
    ["missing host", [{ port: 443 }], /must contain only host and port/],
    ["missing port", [{ host }], /must contain only host and port/],
    ["extra protocol field", [{ host, port: 443, protocol: "" }], /must contain only host and port/],
    ["extra raw field", [{ host, port: 443, raw: "synthetic" }], /must contain only host and port/],
    ["port 80", [{ host, port: 80 }], /port must be 443/],
    ["port 8443", [{ host, port: 8443 }], /port must be 443/],
    ["out-of-range port", [{ host, port: 65536 }], /port must be 443/],
    ["string port", [{ host, port: "443" }], /port must be 443/],
    ["private IPv4 literal host", entry("10.0.0.1"), hostname],
    ["link-local IPv4 literal host", entry("169.254.169.254"), hostname],
    ["public IPv4 literal host", entry("93.184.215.14"), hostname],
    ["IPv6 literal host", entry("2001:db8::1"), hostname],
    ["leading wildcard host", entry("*.example.com"), hostname],
    ["recursive wildcard host", entry("**.example.com"), hostname],
    ["mid-label wildcard host", entry("api.*.example.com"), hostname],
    ["numeric alternate IPv4 host (shorthand)", entry("127.1"), hostname],
    ["numeric alternate IPv4 host (hex label)", entry("0x5d.1.2.3"), hostname],
    ["uppercase host", entry("API.example.com"), hostname],
    ["trailing-dot host", entry("api.example.com."), hostname],
    ["single-label host", entry("example"), hostname],
    ["local-suffixed host", entry("api.example.internal"), hostname],
    ["test-suffixed host", entry("api.example.test"), hostname],
    ["localhost-suffixed host", entry("api.localhost"), hostname],
    ["punycode-labeled host", entry("xn--igkeit.example.com"), hostname],
    ["underscore-labeled host", entry("my_api.example.com"), hostname],
    ["host over 253 characters", [{ host: `${"a".repeat(250)}.example.com`, port: 443 }], hostname],
    ["duplicate destinations", [{ host, port: 443 }, { host, port: 443 }], /duplicates a destination/],
  ]) {
    await t.test(name, () => assert.throws(() => parseSandboxEgress(value), message));
  }
});
