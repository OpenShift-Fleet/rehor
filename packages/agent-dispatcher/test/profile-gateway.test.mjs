import test from "node:test";
import assert from "node:assert/strict";
import { Code, ConnectError } from "@connectrpc/connect";
import {
  parseProfileGatewayUrl,
  profileGatewayRequest,
  PROXY_URL_VARIABLE,
  resolveProfileGatewayUrl,
} from "../dist/profile-gateway.js";
import { readProfileGatewayEnabled } from "../dist/config.js";
import { createSecretValueLedger, renderSandboxEnvironment, SecretRenderError } from "../dist/secret-rendering.js";

const memoryUrl = () => new URL("https://memory.example.test/health");
const modelProxyUrl = () => new URL("https://model-gateway.example.test/v1");
const gatewayOrigin = "https://team-gateway.example.test:8454";

test("profile gateway flag is opt-in, exact, and fail-closed", () => {
  assert.equal(readProfileGatewayEnabled({}), false);
  assert.equal(readProfileGatewayEnabled({ AGENT_DISPATCHER_PROFILE_GATEWAY_ENABLED: undefined }), false);
  assert.equal(readProfileGatewayEnabled({ AGENT_DISPATCHER_PROFILE_GATEWAY_ENABLED: "false" }), false);
  assert.equal(readProfileGatewayEnabled({ AGENT_DISPATCHER_PROFILE_GATEWAY_ENABLED: "true" }), true);
  for (const value of ["", " ", "yes", "TRUE", "1", "on"]) {
    assert.throws(
      () => readProfileGatewayEnabled({ AGENT_DISPATCHER_PROFILE_GATEWAY_ENABLED: value }),
      /AGENT_DISPATCHER_PROFILE_GATEWAY_ENABLED/,
      JSON.stringify(value),
    );
  }
});

test("PROXY_URL parses as a bare HTTPS origin mirroring the deployment gateway rules", () => {
  assert.equal(PROXY_URL_VARIABLE, "PROXY_URL");
  for (const [value, origin] of [
    ["https://team-gateway.example.test", "https://team-gateway.example.test"],
    ["https://team-gateway.example.test/", "https://team-gateway.example.test"],
    ["https://team-gateway.example.test:8454", "https://team-gateway.example.test:8454"],
    ["https://team-gateway.example.test:8454/", "https://team-gateway.example.test:8454"],
    // A terminal DNS dot is the fully-qualified spelling of the same name:
    // the dotted form normalizes to the undotted origin.
    ["https://team-gateway.example.test.", "https://team-gateway.example.test"],
    ["https://team-gateway.example.test.:8454", "https://team-gateway.example.test:8454"],
  ]) {
    const url = parseProfileGatewayUrl(value);
    assert.ok(url instanceof URL, value);
    assert.equal(url.origin, origin, value);
  }
  for (const value of [
    " ",
    "\t\n",
    "not-a-url",
    "http://team-gateway.example.test",
    "https://team-gateway.example.test/path",
    "https://team-gateway.example.test/a/..",
    "https://team-gateway.example.test/?query=x",
    "https://team-gateway.example.test/#fragment",
    "https://team-gateway.example.test?",
    "https://team-gateway.example.test#",
    "https://@team-gateway.example.test",
    "https://user@team-gateway.example.test",
    "https://user:pass@team-gateway.example.test",
    "https://team-gateway.example.test:",
    "https://team-gateway.example.test:0",
    "https://team-gateway.example.test\\path",
    "https://-team-gateway.example.test",
    "https://team_gateway.example.test",
    "https://team-gateway..example.test",
    `https://${"a".repeat(64)}.example.test`,
  ]) {
    assert.throws(() => parseProfileGatewayUrl(value), /PROXY_URL/, JSON.stringify(value));
  }
});

test("profileGatewayRequest extracts the reserved name or returns undefined", () => {
  assert.equal(profileGatewayRequest(undefined), undefined);
  assert.equal(profileGatewayRequest({}), undefined);
  assert.equal(profileGatewayRequest({ OTHER_URL: "https://other.example.test" }), undefined);
  const extracted = profileGatewayRequest({
    PROXY_URL: gatewayOrigin,
    FEATURE_FLAG: "enabled",
  });
  assert.equal(extracted.origin, gatewayOrigin);
  assert.equal(extracted.url.origin, gatewayOrigin);
  // Empty or malformed rendered values fail closed instead of falling back.
  for (const value of [" ", "\t", "https://team-gateway.example.test/path"]) {
    assert.throws(() => profileGatewayRequest({ PROXY_URL: value }), /PROXY_URL/, JSON.stringify(value));
  }
});

test("resolveProfileGatewayUrl keeps the deployment gateway without a request", () => {
  for (const enabled of [false, true]) {
    assert.equal(resolveProfileGatewayUrl(undefined, enabled, memoryUrl(), modelProxyUrl()), undefined);
  }
});

test("resolveProfileGatewayUrl fails closed on invalid, empty, and colliding origins", () => {
  for (const origin of [" ", "https://team-gateway.example.test/path"]) {
    assert.throws(() => resolveProfileGatewayUrl(origin, true, memoryUrl(), modelProxyUrl()),
      (error) => error instanceof ConnectError && error.code === Code.InvalidArgument && error.rawMessage === "Invalid PROXY_URL",
      JSON.stringify(origin));
  }
  for (const origin of [
    "https://memory.example.test",
    "https://memory.example.test:443",
    "https://model-gateway.example.test",
    "https://model-gateway.example.test:443",
  ]) {
    assert.throws(() => resolveProfileGatewayUrl(origin, true, memoryUrl(), modelProxyUrl()),
      (error) => error instanceof ConnectError && error.code === Code.InvalidArgument
        && error.rawMessage === "PROXY_URL is not compatible with the sandbox policy",
      JSON.stringify(origin));
  }
  // Portful deployment coordinates collide on the exact host:port pair.
  for (const [origin, memory, model] of [
    ["https://memory.example.test:8443", new URL("https://memory.example.test:8443/health"), undefined],
    ["https://model-gateway.example.test:8452", memoryUrl(), new URL("https://model-gateway.example.test:8452/v1")],
  ]) {
    assert.throws(() => resolveProfileGatewayUrl(origin, true, memory, model),
      (error) => error instanceof ConnectError && error.code === Code.InvalidArgument
        && error.rawMessage === "PROXY_URL is not compatible with the sandbox policy",
      JSON.stringify(origin));
  }
  // Disjointness compares hostnames, not host:port: a different-port variant
  // of a deployment host still collides.
  for (const [origin, memory, model] of [
    ["https://memory.example.test:8443", memoryUrl(), undefined],
    ["https://model-gateway.example.test:8452", memoryUrl(), modelProxyUrl()],
  ]) {
    assert.throws(() => resolveProfileGatewayUrl(origin, true, memory, model),
      (error) => error instanceof ConnectError && error.code === Code.InvalidArgument
        && error.rawMessage === "PROXY_URL is not compatible with the sandbox policy",
      JSON.stringify(origin));
  }
  // Trailing DNS dots are the fully-qualified spelling of the same name:
  // dotted variants on either side of the comparison are equal to their
  // undotted forms.
  for (const [origin, memory, model] of [
    ["https://memory.example.test", new URL("https://memory.example.test./health"), undefined],
    ["https://memory.example.test.", memoryUrl(), undefined],
    ["https://model-gateway.example.test", memoryUrl(), new URL("https://model-gateway.example.test./v1")],
    ["https://model-gateway.example.test.", memoryUrl(), modelProxyUrl()],
  ]) {
    assert.throws(() => resolveProfileGatewayUrl(origin, true, memory, model),
      (error) => error instanceof ConnectError && error.code === Code.InvalidArgument
        && error.rawMessage === "PROXY_URL is not compatible with the sandbox policy",
      JSON.stringify(origin));
  }
});

test("resolveProfileGatewayUrl gates on the deployment flag and admits a disjoint origin when enabled", () => {
  assert.throws(() => resolveProfileGatewayUrl(gatewayOrigin, false, memoryUrl(), modelProxyUrl()),
    (error) => error instanceof ConnectError && error.code === Code.PermissionDenied && error.rawMessage === "Profile gateway is disabled");
  const resolved = resolveProfileGatewayUrl(`${gatewayOrigin}/`, true, memoryUrl(), modelProxyUrl());
  assert.ok(resolved instanceof URL);
  assert.equal(resolved.origin, gatewayOrigin);
  assert.equal(resolved.host, "team-gateway.example.test:8454");
});

test("a secret-rendered PROXY_URL renders once through the tier-2 path with the rotation ledger", async () => {
  const gatewayValue = gatewayOrigin;
  const reads = [];
  const read = async (name) => {
    reads.push(name);
    return new Map([["url", Buffer.from(gatewayValue)]]);
  };
  // The dispatch's preflight entries observed this reference and bound it.
  const ledger = createSecretValueLedger();
  ledger.observe(0, { name: "team-gateway", key: "url" }, gatewayValue);
  ledger.bindStartEntries([0]);
  const rendered = await renderSandboxEnvironment(
    { PROXY_URL: "${{ secret('team-gateway', 'url') }}", FEATURE_FLAG: "enabled" },
    read,
    { onResolved: (reference, value) => ledger.verify(reference, value) },
  );
  // One fetch for one distinct Secret name; the same reference never reads twice.
  assert.deepEqual(reads, ["team-gateway"]);
  const extracted = profileGatewayRequest(rendered);
  assert.equal(extracted.origin, gatewayValue);
  assert.equal(extracted.url.origin, gatewayValue);

  // A rotated value fails the launch-time render through the ledger.
  const rotatedRead = async () => new Map([["url", Buffer.from("https://rotated.example.test")]]);
  await assert.rejects(
    renderSandboxEnvironment(
      { PROXY_URL: "${{ secret('team-gateway', 'url') }}" },
      rotatedRead,
      { onResolved: (reference, value) => ledger.verify(reference, value) },
    ),
    (error) => error instanceof SecretRenderError && error.failure === "rotated",
  );

  // A whitespace-only rendered value fails closed at extraction, not as a fallback.
  const blankRead = async () => new Map([["url", Buffer.from(" ")]]);
  const blankRendered = await renderSandboxEnvironment({ PROXY_URL: "${{ secret('team-gateway', 'url') }}" }, blankRead);
  assert.throws(() => profileGatewayRequest(blankRendered), /PROXY_URL/);
});

test("PROXY_URL and another sandbox.env field referencing the same Secret fetch once and stay ledger-consistent", async () => {
  const reads = [];
  const read = async (name) => {
    reads.push(name);
    return new Map([["url", Buffer.from(gatewayOrigin)]]);
  };
  const ledger = createSecretValueLedger();
  ledger.observe(0, { name: "team-gateway", key: "url" }, gatewayOrigin);
  ledger.bindStartEntries([0]);
  const rendered = await renderSandboxEnvironment(
    {
      PROXY_URL: "${{ secret('team-gateway', 'url') }}",
      TEAM_GATEWAY_ORIGIN: "${{ secret('team-gateway', 'url') }}",
    },
    read,
    { onResolved: (reference, value) => ledger.verify(reference, value) },
  );
  // One fetch for one distinct Secret name, however many fields cite it;
  // both references resolve from that single read and pass the ledger.
  assert.deepEqual(reads, ["team-gateway"]);
  assert.equal(rendered.PROXY_URL, gatewayOrigin);
  assert.equal(rendered.TEAM_GATEWAY_ORIGIN, gatewayOrigin);
  const extracted = profileGatewayRequest(rendered);
  assert.equal(extracted.origin, gatewayOrigin);
  assert.equal(extracted.url.origin, gatewayOrigin);
});
