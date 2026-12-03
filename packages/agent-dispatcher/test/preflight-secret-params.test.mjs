import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createPreflightRegistry, definePreflight } from "@rehor/preflights";
import { runTsPreflight } from "../dist/preflight-engine-ts.js";
import { createSecretValueLedger, renderSandboxEnvironment, SecretRenderError } from "../dist/secret-rendering.js";

// The engine consumes only the preflights/workflow fields of a profile.
const profile = (extra = {}) => ({ name: "agent", workflow: "custom", ...extra });
const wiring = () => ({ instanceId: "fixture-instance", memory: { baseUrl: "https://memory.example/mcp", token: "fixture-token" } });

const secret = (entries) => new Map(Object.entries(entries).map(([key, value]) => [key, Buffer.from(value, "utf8")]));

/** A reader serving one payload per call, in order: per-entry freshness tests
 * rotate values by exhausting the queue. Records every read. */
function sequencingReader(payloads) {
  const reads = [];
  const read = async (name) => {
    reads.push(name);
    const payload = payloads.shift();
    if (payload === undefined) throw new SecretRenderError(`Secret '${name}' was not found`, "configuration", "missing-secret");
    if (payload instanceof Error) throw payload;
    return payload;
  };
  return { read, reads };
}

/** Registry of parameterized fakes recording every run with its params.
 * `outcomes` maps id → result status (default skip). */
function fakeRegistry(spec, outcomes = {}) {
  const calls = [];
  const preflights = Object.entries(spec).map(([id, input]) =>
    definePreflight({
      id,
      input,
      run: async (ctx, params) => {
        calls.push({ id, ctx, params });
        return { status: outcomes[id] ?? "skip", content: `ran:${id}` };
      },
    }),
  );
  return { registry: createPreflightRegistry(preflights), calls };
}

const fielded = z.strictObject({ teamFieldId: z.string().regex(/^customfield_\d+$/), note: z.string().optional() });

test("unknown ids and malformed entries fail closed before any Secret read or execution", async () => {
  const { registry, calls } = fakeRegistry({ fielded });
  const { read, reads } = sequencingReader([]);
  const result = await runTsPreflight({
    profile: profile({ preflights: ["nope", { id: "fielded", with: { teamFieldId: "${{ secret('settings', 'team') }}" } }, 42] }),
    wiring: wiring(),
    registry,
    readSecret: read,
  });
  assert.equal(result.action, "error");
  assert.equal(result.reason, "configuration");
  assert.deepEqual(result.scripts, []);
  assert.deepEqual(calls, []);
  assert.deepEqual(reads, []);
});

test("a placeholder in a non-string parameter fails closed before any Secret read", async () => {
  const { registry, calls } = fakeRegistry({ numeric: z.strictObject({ limit: z.number() }) });
  const { read, reads } = sequencingReader([]);
  const result = await runTsPreflight({
    profile: profile({ preflights: [{ id: "numeric", with: { limit: "${{ secret('settings', 'limit') }}" } }] }),
    wiring: wiring(),
    registry,
    readSecret: read,
  });
  assert.equal(result.action, "error");
  assert.equal(result.reason, "configuration");
  assert.equal(result.transcript, 'agent: numeric: invalid parameter "limit"');
  assert.deepEqual(calls, []);
  assert.deepEqual(reads, []);
});

test("malformed placeholders fail closed without any Secret read", async () => {
  const { registry, calls } = fakeRegistry({ fielded });
  const { read, reads } = sequencingReader([secret({ team: "customfield_1" })]);
  for (const template of ["${{ secret('settings') }}", "${{ nosuchvar }}", "${{ secret('settings' }}"]) {
    const result = await runTsPreflight({
      profile: profile({ preflights: [{ id: "fielded", with: { teamFieldId: template } }] }),
      wiring: wiring(),
      registry,
      readSecret: read,
    });
    assert.equal(result.action, "error", template);
    assert.equal(result.reason, "configuration", template);
    // The failing entry is reported as an errored script result with a
    // stable message; the entry never executed.
    assert.deepEqual(result.scripts.map((script) => [script.name, script.status]), [["fielded", "error"]], template);
    assert.ok(result.scripts[0].content.length > 0, template);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(reads, []);
});

test("each entry reads its referenced Secret fresh, immediately before it executes", async () => {
  const { registry, calls } = fakeRegistry({ fielded, second: fielded });
  const { read, reads } = sequencingReader([secret({ team: "customfield_111" }), secret({ team: "customfield_222" })]);
  const result = await runTsPreflight({
    profile: profile({ preflights: [
      { id: "fielded", with: { teamFieldId: "${{ secret('settings', 'team') }}" } },
      { id: "second", with: { teamFieldId: "${{ secret('settings', 'team') }}" } },
    ] }),
    wiring: wiring(),
    registry,
    readSecret: read,
  });
  assert.equal(result.action, "skip");
  // One read per entry — values rotate between entries by design.
  assert.deepEqual(reads, ["settings", "settings"]);
  assert.deepEqual(calls.map((call) => call.params.teamFieldId), ["customfield_111", "customfield_222"]);
  assert.deepEqual(calls.map((call) => call.id), ["fielded", "second"]);
});

test("the per-entry prefetch deduplicates only within that entry", async () => {
  const { registry, calls } = fakeRegistry({ fielded });
  const { read, reads } = sequencingReader([secret({ team: "customfield_333", note: "n" })]);
  const result = await runTsPreflight({
    profile: profile({ preflights: [{ id: "fielded", with: {
      teamFieldId: "${{ secret('settings', 'team') }}",
      note: "pre-${{ secret('settings', 'note') }}-post",
    } }] }),
    wiring: wiring(),
    registry,
    readSecret: read,
  });
  assert.equal(result.action, "skip");
  assert.deepEqual(reads, ["settings"]);
  assert.deepEqual(calls[0].params, { teamFieldId: "customfield_333", note: "pre-n-post" });
});

test("entries without references never read Secrets and need no reader", async () => {
  const defaulted = z.strictObject({ teamFieldId: z.string().regex(/^customfield_\d+$/), flag: z.boolean().default(false) });
  const { registry, calls } = fakeRegistry({ defaulted });
  const fail = async () => { throw new Error("no Secret may be read for literal entries"); };
  const result = await runTsPreflight({
    profile: profile({ preflights: [{ id: "defaulted", with: { teamFieldId: "customfield_9" } }] }),
    wiring: wiring(),
    registry,
    readSecret: fail,
  });
  assert.equal(result.action, "skip");
  // Literal params pass through with schema defaults applied, byte-identical
  // to the pre-rendering engine.
  assert.deepEqual(calls[0].params, { teamFieldId: "customfield_9", flag: false });
  assert.deepEqual(result.scripts, [{ name: "defaulted", status: "skip", content: "ran:defaulted" }]);
  // And with no reader wired at all.
  const bare = await runTsPreflight({
    profile: profile({ preflights: [{ id: "defaulted", with: { teamFieldId: "customfield_9" } }] }),
    wiring: wiring(),
    registry,
  });
  assert.equal(bare.action, "skip");
});

test("a referencing entry without a reader fails closed as a configuration error", async () => {
  const { registry, calls } = fakeRegistry({ fielded });
  const result = await runTsPreflight({
    profile: profile({ preflights: [{ id: "fielded", with: { teamFieldId: "${{ secret('settings', 'team') }}" } }] }),
    wiring: wiring(),
    registry,
  });
  assert.equal(result.action, "error");
  assert.equal(result.reason, "configuration");
  assert.equal(result.transcript, "agent: Preflight secret rendering is not configured");
  assert.deepEqual(calls, []);
});

test("a rendered value failing the preflight schema prevents dispatch without executing the entry", async () => {
  const { registry, calls } = fakeRegistry({ fielded });
  const { read, reads } = sequencingReader([secret({ team: "not-a-field" })]);
  const result = await runTsPreflight({
    profile: profile({ preflights: [{ id: "fielded", with: { teamFieldId: "${{ secret('settings', 'team') }}" } }] }),
    wiring: wiring(),
    registry,
    readSecret: read,
  });
  assert.equal(result.action, "error");
  assert.equal(result.reason, "configuration");
  assert.equal(result.transcript, 'agent: fielded: invalid parameter "teamFieldId"');
  assert.deepEqual(calls, []);
  assert.deepEqual(reads, ["settings"]);
  // No rendered value appears anywhere in the result.
  assert.ok(!JSON.stringify(result).includes("not-a-field"));
});

test("a render failure prevents dispatch even after earlier entries executed", async () => {
  const { registry, calls } = fakeRegistry({ fielded, second: fielded });
  const { read, reads } = sequencingReader([secret({ team: "customfield_5" }), new SecretRenderError("Kubernetes Secret read failed", "network", "transport")]);
  const result = await runTsPreflight({
    profile: profile({ preflights: [
      { id: "fielded", with: { teamFieldId: "${{ secret('settings', 'team') }}" } },
      { id: "second", with: { teamFieldId: "${{ secret('settings', 'team') }}" } },
    ] }),
    wiring: wiring(),
    registry,
    readSecret: read,
  });
  assert.equal(result.action, "error");
  assert.equal(result.reason, "execution");
  assert.equal(result.transcript, "agent: Kubernetes Secret read failed");
  // The first entry's result stays in the cycle report; the second never ran.
  assert.deepEqual(result.scripts.map((script) => [script.name, script.status]), [["fielded", "skip"], ["second", "error"]]);
  assert.deepEqual(calls.map((call) => call.id), ["fielded"]);
  assert.deepEqual(reads, ["settings", "settings"]);
});

test("missing Secrets and keys fail closed with stable value-free messages", async () => {
  const { registry, calls } = fakeRegistry({ fielded });
  const missing = new SecretRenderError("Secret 'settings' was not found", "configuration", "missing-secret");
  const { read } = sequencingReader([missing]);
  const missingResult = await runTsPreflight({
    profile: profile({ preflights: [{ id: "fielded", with: { teamFieldId: "${{ secret('settings', 'team') }}" } }] }),
    wiring: wiring(),
    registry,
    readSecret: read,
  });
  assert.equal(missingResult.action, "error");
  assert.equal(missingResult.reason, "configuration");
  assert.equal(missingResult.transcript, "agent: Secret 'settings' was not found");

  const { read: keyRead } = sequencingReader([secret({ other: "customfield_7" })]);
  const keyResult = await runTsPreflight({
    profile: profile({ preflights: [{ id: "fielded", with: { teamFieldId: "${{ secret('settings', 'team') }}" } }] }),
    wiring: wiring(),
    registry,
    readSecret: keyRead,
  });
  assert.equal(keyResult.action, "error");
  assert.equal(keyResult.transcript, "agent: Secret 'settings' is missing key 'team'");
  assert.deepEqual(calls, []);
});

test("two starts observing different values for one reference never dispatch", async () => {
  const { registry, calls } = fakeRegistry({ fielded: fielded, second: fielded }, { fielded: "start", second: "start" });
  const valueA = "customfield_111";
  const valueB = "customfield_222";
  const { read } = sequencingReader([secret({ team: valueA }), secret({ team: valueB })]);
  const ledger = createSecretValueLedger();
  const result = await runTsPreflight({
    profile: profile({ preflights: [
      { id: "fielded", with: { teamFieldId: "${{ secret('settings', 'team') }}" } },
      { id: "second", with: { teamFieldId: "${{ secret('settings', 'team') }}" } },
    ] }),
    wiring: wiring(),
    registry,
    readSecret: read,
    secretLedger: ledger,
  });
  // A prompt assembled from two different values for one reference is a
  // mixed start state: the dispatch fails closed as a transient error.
  assert.equal(result.action, "error");
  assert.equal(result.reason, "execution");
  assert.equal(result.transcript, "agent: Preflight entries observed different values for one secret during this run");
  assert.deepEqual(result.scripts.map((script) => [script.name, script.status]), [["fielded", "start"], ["second", "start"]]);
  assert.ok(!JSON.stringify(result).includes(valueA));
  assert.ok(!JSON.stringify(result).includes(valueB));
  assert.deepEqual(calls.map((call) => call.id), ["fielded", "second"]);
});

test("start then skip with rotation: the start binds and a rotated launch value is refused", async () => {
  const { registry } = fakeRegistry({ fielded: fielded, second: fielded }, { fielded: "start", second: "skip" });
  const valueA = "customfield_111";
  const valueB = "customfield_222";
  const { read } = sequencingReader([secret({ team: valueA }), secret({ team: valueB })]);
  const ledger = createSecretValueLedger();
  const result = await runTsPreflight({
    profile: profile({ preflights: [
      { id: "fielded", with: { teamFieldId: "${{ secret('settings', 'team') }}" } },
      { id: "second", with: { teamFieldId: "${{ secret('settings', 'team') }}" } },
    ] }),
    wiring: wiring(),
    registry,
    readSecret: read,
    secretLedger: ledger,
  });
  // The prompt carries the start entry's A-derived content only; the engine
  // returns start because the skip's B observation does not bind.
  assert.equal(result.action, "start");
  assert.equal(result.prompt, "ran:fielded");
  // The launch path renders fresh and verifies against the bound start
  // value: a B launch is refused — the sandbox would disagree with the prompt.
  const launchRead = async () => secret({ team: valueB });
  await assert.rejects(
    renderSandboxEnvironment({ X: "${{ secret('settings', 'team') }}" }, launchRead, {
      onResolved: (reference, value) => ledger.verify(reference, value),
    }),
    (error) => error instanceof SecretRenderError && error.failure === "rotated",
  );
  assert.ok(!JSON.stringify(result).includes(valueA));
  assert.ok(!JSON.stringify(result).includes(valueB));
});

test("skip then start with rotation: only the start's value binds", async () => {
  const { registry } = fakeRegistry({ fielded: fielded, second: fielded }, { fielded: "skip", second: "start" });
  const valueA = "customfield_111";
  const valueB = "customfield_222";
  const valueC = "customfield_333";
  const { read } = sequencingReader([secret({ team: valueA }), secret({ team: valueB })]);
  const ledger = createSecretValueLedger();
  const result = await runTsPreflight({
    profile: profile({ preflights: [
      { id: "fielded", with: { teamFieldId: "${{ secret('settings', 'team') }}" } },
      { id: "second", with: { teamFieldId: "${{ secret('settings', 'team') }}" } },
    ] }),
    wiring: wiring(),
    registry,
    readSecret: read,
    secretLedger: ledger,
  });
  // The prompt carries the start entry's B-derived content only, so the
  // bound value is B: the earlier skip's A observation never constrains.
  assert.equal(result.action, "start");
  assert.equal(result.prompt, "ran:second");
  const launch = (served) => renderSandboxEnvironment({ X: "${{ secret('settings', 'team') }}" }, async () => secret({ team: served }), {
    onResolved: (reference, value) => ledger.verify(reference, value),
  });
  // A matching B launch proceeds; a later rotation to C is refused.
  assert.deepEqual(await launch(valueB), { X: valueB });
  await assert.rejects(launch(valueC), (error) => error instanceof SecretRenderError && error.failure === "rotated");
});

test("unchanged values across start entries dispatch and verify at launch", async () => {
  const { registry, calls } = fakeRegistry({ fielded: fielded, second: fielded }, { fielded: "start", second: "start" });
  const value = "customfield_64";
  const { read } = sequencingReader([secret({ team: value }), secret({ team: value })]);
  const ledger = createSecretValueLedger();
  const result = await runTsPreflight({
    profile: profile({ preflights: [
      { id: "fielded", with: { teamFieldId: "${{ secret('settings', 'team') }}" } },
      { id: "second", with: { teamFieldId: "${{ secret('settings', 'team') }}" } },
    ] }),
    wiring: wiring(),
    registry,
    readSecret: read,
    secretLedger: ledger,
  });
  assert.equal(result.action, "start");
  assert.deepEqual(calls.map((call) => call.params.teamFieldId), [value, value]);
  // The ledger carries the rendered value for the launch-time guard...
  ledger.verify({ name: "settings", key: "team" }, value);
  assert.throws(() => ledger.verify({ name: "settings", key: "team" }, "customfield_999"), (error) => {
    assert.ok(error instanceof SecretRenderError);
    assert.equal(error.failure, "rotated");
    return true;
  });
  // ...while the engine result carries neither the value nor the ledger.
  assert.ok(!JSON.stringify(result).includes(value));
  assert.ok(!JSON.stringify(result).includes("ledger"));
});

test("abort while the reader is pending never executes the entry", async () => {
  const controller = new AbortController();
  const { registry, calls } = fakeRegistry({ fielded });
  const read = async () => {
    // The signal fires while this read is pending; it still resolves.
    controller.abort();
    return secret({ team: "customfield_1" });
  };
  const result = await runTsPreflight({
    profile: profile({ preflights: [{ id: "fielded", with: { teamFieldId: "${{ secret('settings', 'team') }}" } }] }),
    wiring: wiring(),
    registry,
    readSecret: read,
    signal: controller.signal,
    secretLedger: createSecretValueLedger(),
  });
  assert.equal(result.action, "error");
  assert.equal(result.reason, "execution");
  assert.equal(result.transcript, "agent: Preflight cancelled");
  assert.deepEqual(result.scripts, []);
  assert.deepEqual(calls, []);
});

test("placeholder-bearing entries invoke input transforms and refinements exactly once, on rendered values", async () => {
  let transforms = 0;
  let refines = 0;
  const refineInputs = [];
  const counted = z.strictObject({
    teamFieldId: z.string().regex(/^customfield_\d+$/),
    label: z.string().transform((value) => {
      transforms += 1;
      return `[${value}]`;
    }),
  }).refine((value) => {
    refines += 1;
    refineInputs.push(value);
    return true;
  }, { message: "never" });
  const { registry, calls } = fakeRegistry({ counted });
  const value = "customfield_77";
  const { read } = sequencingReader([secret({ team: value })]);
  const result = await runTsPreflight({
    profile: profile({ preflights: [{ id: "counted", with: {
      teamFieldId: "${{ secret('settings', 'team') }}",
      label: "plain",
    } }] }),
    wiring: wiring(),
    registry,
    readSecret: read,
  });
  assert.equal(result.action, "skip");
  // Exactly one invocation, on the rendered map: the transform ran before the
  // refinement (label already bracketed) and the refinement saw the rendered
  // value, never the declaration placeholder.
  assert.equal(transforms, 1);
  assert.equal(refines, 1);
  assert.deepEqual(refineInputs, [{ teamFieldId: value, label: "[plain]" }]);
  assert.deepEqual(calls[0].params, { teamFieldId: value, label: "[plain]" });
});

test("a whole-map refinement failing on the rendered value prevents dispatch", async () => {
  const refined = z.strictObject({ teamFieldId: z.string() }).refine(
    (params) => /^customfield_\d+$/.test(params.teamFieldId),
    { message: "team field must be a customfield id" },
  );
  const { registry, calls } = fakeRegistry({ refined });
  const { read, reads } = sequencingReader([secret({ team: "not-a-field" })]);
  const result = await runTsPreflight({
    profile: profile({ preflights: [{ id: "refined", with: { teamFieldId: "${{ secret('settings', 'team') }}" } }] }),
    wiring: wiring(),
    registry,
    readSecret: read,
  });
  assert.equal(result.action, "error");
  assert.equal(result.reason, "configuration");
  assert.equal(result.transcript, "agent: refined: invalid parameters");
  assert.deepEqual(calls, []);
  assert.deepEqual(reads, ["settings"]);
  assert.ok(!JSON.stringify(result).includes("not-a-field"));
});

test("placeholders inside list elements defer to post-render validation of rendered elements", async () => {
  const listed = z.strictObject({ tags: z.array(z.string().regex(/^t\d+$/)) });
  const { registry, calls } = fakeRegistry({ listed });
  const good = sequencingReader([secret({ tag: "t5" })]);
  const accepted = await runTsPreflight({
    profile: profile({ preflights: [{ id: "listed", with: { tags: ["${{ secret('settings', 'tag') }}"] } }] }),
    wiring: wiring(),
    registry,
    readSecret: good.read,
  });
  assert.equal(accepted.action, "skip");
  assert.deepEqual(calls[0].params, { tags: ["t5"] });
  const bad = sequencingReader([secret({ tag: "bad" })]);
  const rejected = await runTsPreflight({
    profile: profile({ preflights: [{ id: "listed", with: { tags: ["${{ secret('settings', 'tag') }}"] } }] }),
    wiring: wiring(),
    registry,
    readSecret: bad.read,
  });
  assert.equal(rejected.action, "error");
  assert.equal(rejected.reason, "configuration");
  assert.equal(rejected.transcript, 'agent: listed: invalid parameter "tags"');
  assert.ok(!JSON.stringify(rejected).includes("bad"));
});

test("missing required parameters fail closed before any Secret read in placeholder-bearing entries", async () => {
  const required = z.strictObject({ teamFieldId: z.string().regex(/^customfield_\d+$/), note: z.string().optional() });
  const { registry, calls } = fakeRegistry({ required });
  const { read, reads } = sequencingReader([]);
  const result = await runTsPreflight({
    profile: profile({ preflights: [{ id: "required", with: { note: "${{ secret('settings', 'note') }}" } }] }),
    wiring: wiring(),
    registry,
    readSecret: read,
  });
  assert.equal(result.action, "error");
  assert.equal(result.reason, "configuration");
  assert.equal(result.transcript, 'agent: required: missing required parameter "teamFieldId"');
  assert.deepEqual(calls, []);
  assert.deepEqual(reads, []);
});

test("entries with rendered parameters share one run context and per-run state", async () => {
  const { registry, calls } = fakeRegistry({ fielded, second: fielded });
  const { read } = sequencingReader([secret({ team: "customfield_1" }), secret({ team: "customfield_2" })]);
  const result = await runTsPreflight({
    profile: profile({ preflights: [
      { id: "fielded", with: { teamFieldId: "${{ secret('settings', 'team') }}" } },
      { id: "second", with: { teamFieldId: "${{ secret('settings', 'team') }}" } },
    ] }),
    wiring: wiring(),
    registry,
    readSecret: read,
  });
  assert.equal(result.action, "skip");
  assert.equal(calls.length, 2);
  assert.strictEqual(calls[0].ctx, calls[1].ctx);
  assert.equal(calls[0].ctx.instanceId, "fixture-instance");
});

test("a placeholder in a coercing parameter defers and the rendered string coerces once", async () => {
  const coercing = z.strictObject({ limit: z.coerce.number(), note: z.string().optional() });
  const { registry, calls } = fakeRegistry({ coercing });
  const { read, reads } = sequencingReader([secret({ limit: "5" })]);
  const result = await runTsPreflight({
    profile: profile({ preflights: [{ id: "coercing", with: { limit: "${{ secret('settings', 'limit') }}" } }] }),
    wiring: wiring(),
    registry,
    readSecret: read,
  });
  assert.equal(result.action, "skip");
  // The single post-render parse performed Zod's own coercion.
  assert.deepEqual(calls[0].params, { limit: 5 });
  assert.deepEqual(reads, ["settings"]);
});

test("a literal containing ${{ no longer passes through verbatim: it renders or fails closed", async () => {
  const { registry, calls } = fakeRegistry({ fielded });
  const { read, reads } = sequencingReader([]);
  // Before secret references existed, a literal like this reached the
  // preflight verbatim. It is now a render template, exactly like a
  // sandbox.env value: a span that is not a valid literal secret()
  // reference fails closed at parse time — verbatim passthrough cannot be
  // offered, because a malformed intended reference would then be
  // delivered to the preflight as if it were the configured value.
  const result = await runTsPreflight({
    profile: profile({ preflights: [{ id: "fielded", with: { teamFieldId: "literal ${{ nosuchvar }} value" } }] }),
    wiring: wiring(),
    registry,
    readSecret: read,
  });
  assert.equal(result.action, "error");
  assert.equal(result.reason, "configuration");
  assert.equal(result.transcript, "agent: Preflight parameter value is not a valid template");
  assert.deepEqual(calls, []);
  assert.deepEqual(reads, []);
  // There is no evaluator, so an arithmetic span fails closed the same
  // way instead of rendering; the reader is wired but never read.
  const plain = fakeRegistry({ plain: z.strictObject({ note: z.string() }) });
  const neverRead = async () => {
    throw new Error("no Secret may be read for a reference-free template");
  };
  const rejected = await runTsPreflight({
    profile: profile({ preflights: [{ id: "plain", with: { note: "v${{ 1 }}" } }] }),
    wiring: wiring(),
    registry: plain.registry,
    readSecret: neverRead,
  });
  assert.equal(rejected.action, "error");
  assert.equal(rejected.reason, "configuration");
  assert.equal(rejected.transcript, "agent: Preflight parameter value is not a valid template");
  assert.deepEqual(plain.calls, []);
});

test("the review canary constructor traversal fails closed at parse time and never executes", async () => {
  const { registry, calls } = fakeRegistry({ hooked: z.strictObject({ webhook: z.string() }) });
  const { read, reads } = sequencingReader([]);
  // The review's RCE chain: unrestricted template evaluation once let
  // repository-controlled constructor traversal run before any gateway or
  // egress admission check. The restricted grammar has no evaluator, so
  // the payload cannot parse, nothing executes, nothing is read, and the
  // payload string appears nowhere in any result. The global flag pins
  // "never executes" independently of the returned decision: even an
  // evaluate-then-reject regression would trip it.
  delete globalThis.__REVIEW_CANARY_FIRED;
  const result = await runTsPreflight({
    profile: profile({ preflights: [{ id: "hooked", with: {
      webhook: "${{ range.constructor(\"globalThis.__REVIEW_CANARY_FIRED = true; return 'REVIEW_CANARY'\")() }}",
    } }] }),
    wiring: wiring(),
    registry,
    readSecret: read,
  });
  assert.equal(result.action, "error");
  assert.equal(result.reason, "configuration");
  assert.equal(result.transcript, "agent: Preflight parameter value is not a valid template");
  assert.deepEqual(result.scripts, [{ name: "hooked", status: "error", content: "Preflight parameter value is not a valid template" }]);
  assert.deepEqual(reads, []);
  assert.deepEqual(calls, []);
  assert.ok(!globalThis.__REVIEW_CANARY_FIRED, "the canary payload executed");
  assert.ok(!JSON.stringify(result).includes("REVIEW_CANARY"), "result leaked the canary payload");
});

// --- regression: runtime-resolved secret() arguments and the obsint webhook parameters ---
//
// A nested secret() call resolves its inner literal reference to a VALUE,
// then hands that value to the outer call as a name or key argument. The
// renderer must reject that outer call on provenance — only declared literal
// (name, key) pairs pass — with a fixed message that never interpolates the
// arguments, so the resolved value cannot surface in a transcript, a failing
// script's content, or any serialized decision output.

const SENTINEL_HOST = "hooks.example";
const WEEKLY_RAW = `  https://${SENTINEL_HOST}/T000/B000/weekly-sentinel  `;
const WEEKLY = WEEKLY_RAW.trim();
const DEFAULT_SENTINEL = `https://${SENTINEL_HOST}/T000/B000/default-sentinel`;
const noSentinel = (value) => assert.ok(!JSON.stringify(value).includes(SENTINEL_HOST), "result leaked the webhook sentinel");

test("a nested secret() name expression fails closed with a fixed, value-free configuration error", async () => {
  const { registry, calls } = fakeRegistry({ hooked: z.strictObject({ webhook: z.string() }) });
  const { read, reads } = sequencingReader([secret({ SLACK_WEBHOOK_URL: WEEKLY_RAW })]);
  const result = await runTsPreflight({
    profile: profile({ preflights: [{ id: "hooked", with: {
      webhook: "${{ secret(secret('obsint-reports', 'SLACK_WEBHOOK_URL'), 'unused') }}",
    } }] }),
    wiring: wiring(),
    registry,
    readSecret: read,
  });
  assert.equal(result.action, "error");
  assert.equal(result.reason, "configuration");
  assert.equal(result.transcript, "agent: secret() name and key must be literal strings");
  assert.deepEqual(result.scripts, [{ name: "hooked", status: "error", content: "secret() name and key must be literal strings" }]);
  // The inner literal was prefetched (its value resolved in memory) but the
  // entry never executed, and the resolved value appears nowhere.
  assert.deepEqual(reads, ["obsint-reports"]);
  assert.deepEqual(calls, []);
  noSentinel(result);
});

test("a nested secret() key expression fails closed the same way", async () => {
  const { registry, calls } = fakeRegistry({ hooked: z.strictObject({ webhook: z.string() }) });
  const { read, reads } = sequencingReader([secret({ SLACK_WEBHOOK_URL: WEEKLY_RAW })]);
  const result = await runTsPreflight({
    profile: profile({ preflights: [{ id: "hooked", with: {
      webhook: "${{ secret('obsint-reports', secret('obsint-reports', 'SLACK_WEBHOOK_URL')) }}",
    } }] }),
    wiring: wiring(),
    registry,
    readSecret: read,
  });
  assert.equal(result.action, "error");
  assert.equal(result.reason, "configuration");
  assert.equal(result.transcript, "agent: secret() name and key must be literal strings");
  assert.deepEqual(result.scripts[0], { name: "hooked", status: "error", content: "secret() name and key must be literal strings" });
  assert.deepEqual(reads, ["obsint-reports"]);
  assert.deepEqual(calls, []);
  noSentinel(result);
});

test("literal references keep rendering, keep recording in the ledger, and missing keys keep naming the declared literals", async () => {
  const { registry, calls } = fakeRegistry({ hooked: z.strictObject({ webhook: z.string() }) }, { hooked: "start" });
  const ledger = createSecretValueLedger();
  const good = sequencingReader([secret({ SLACK_WEBHOOK_URL: WEEKLY_RAW })]);
  const result = await runTsPreflight({
    profile: profile({ preflights: [{ id: "hooked", with: { webhook: "${{ secret('obsint-reports', 'SLACK_WEBHOOK_URL') }}" } }] }),
    wiring: wiring(),
    registry,
    readSecret: good.read,
    secretLedger: ledger,
  });
  assert.equal(result.action, "start");
  // The rendered value reached the preflight verbatim, and the start
  // bound the ledger observation the launch path verifies — the matching
  // verify passes non-vacuously and a rotated value throws.
  assert.equal(calls[0].params.webhook, WEEKLY_RAW);
  ledger.verify({ name: "obsint-reports", key: "SLACK_WEBHOOK_URL" }, WEEKLY_RAW);
  assert.throws(() => ledger.verify({ name: "obsint-reports", key: "SLACK_WEBHOOK_URL" }, "rotated-value"));
  noSentinel(result);

  const missingKey = sequencingReader([secret({ OTHER_KEY: "unrelated" })]);
  const failed = await runTsPreflight({
    profile: profile({ preflights: [{ id: "hooked", with: { webhook: "${{ secret('obsint-reports', 'SLACK_WEBHOOK_URL') }}" } }] }),
    wiring: wiring(),
    registry,
    readSecret: missingKey.read,
  });
  assert.equal(failed.action, "error");
  assert.equal(failed.reason, "configuration");
  // The declared literals — public configuration — name the failure; the
  // unrelated resolved value never appears.
  assert.equal(failed.transcript, "agent: Secret 'obsint-reports' is missing key 'SLACK_WEBHOOK_URL'");
  noSentinel(failed);
});

/**
 * with-params placing the real obsint-weekly-status-update watcher inside
 * its Friday poll window ("poll") or its Monday AI-fallback window
 * ("monday") at the moment the test runs. The engine offers no clock
 * injection, so the window tracks the wall clock; a zone whose local hour
 * is 23 cannot express an end-hour above it and is skipped.
 */
function weeklyWindowParams(kind) {
  for (const timezone of ["UTC", "America/New_York", "Europe/Prague", "Asia/Tokyo"]) {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date());
    const record = {};
    for (const part of parts) {
      if (part.type !== "literal") record[part.type] = Number(part.value);
    }
    const weekday = (new Date(Date.UTC(record.year, record.month - 1, record.day)).getUTCDay() + 6) % 7;
    const hour = record.hour;
    if (hour === 23) continue;
    if (kind === "poll") {
      return {
        timezone,
        poll_weekday: weekday,
        poll_start_hour: hour,
        poll_end_hour: 23,
        ai_check_weekday: (weekday + 3) % 7,
        ai_check_start_hour: 0,
        ai_check_end_hour: 23,
      };
    }
    return {
      timezone,
      poll_weekday: (weekday + 3) % 7,
      poll_start_hour: 0,
      poll_end_hour: 23,
      ai_check_weekday: weekday,
      ai_check_start_hour: hour,
      ai_check_end_hour: 23,
    };
  }
  throw new Error("no timezone with a local hour below 23");
}

/** Stub the global fetch (the one the Slack client built from a webhook
 * parameter falls back to, and the one the engine transport and GitHub
 * client ride on) and record every call. */
function stubFetch(respond) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return respond(String(url), init);
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

const PROXY_BASE = "https://proxy.example/gateway";

/** Engine wiring for the real weekly-status preflight: proxy route for the
 * report GitHub fetches and a fresh persistent-state directory. */
async function weeklyWiring() {
  return { ...wiring(), proxyBaseUrl: PROXY_BASE, stateDir: await mkdtemp(join(tmpdir(), "weekly-status-")) };
}

test("obsint weekly-status: a secret-rendered webhook reaches the fetch stub trimmed and never appears in results", async () => {
  const wiringForRun = await weeklyWiring();
  const { calls, restore } = stubFetch((url) => {
    if (url.startsWith(`https://${SENTINEL_HOST}/`)) return new Response("ok", { status: 200 });
    if (url.includes("/contents/")) return new Response("# Advisor status\n\nall good", { status: 200 });
    throw new Error(`unexpected fetch: ${url}`);
  });
  try {
    const { read, reads } = sequencingReader([secret({ SLACK_WEBHOOK_URL: DEFAULT_SENTINEL, WEEKLY_STATUS_SLACK_WEBHOOK_URL: WEEKLY_RAW })]);
    const result = await runTsPreflight({
      profile: profile({ preflights: [{ id: "obsint-weekly-status-update", with: {
        webhook: "${{ secret('obsint-reports', 'SLACK_WEBHOOK_URL') }}",
        weeklyStatusWebhook: "${{ secret('obsint-reports', 'WEEKLY_STATUS_SLACK_WEBHOOK_URL') }}",
        ...weeklyWindowParams("poll"),
      } }] }),
      wiring: wiringForRun,
      readSecret: read,
    });
    assert.equal(result.action, "skip");
    assert.match(result.transcript, /Announced combined weekly status for/);
    // Exactly one direct send: the weeklyStatus override, carrying the
    // Zod-trimmed sentinel (never the raw whitespace-padded value), while
    // the rendered default webhook is never posted to.
    const posts = calls.filter((call) => call.url.startsWith(`https://${SENTINEL_HOST}/`));
    assert.deepEqual(posts.map((call) => [call.url, call.init.method]), [[WEEKLY, "POST"]]);
    assert.ok(posts[0].init.body.includes("Advisor"));
    // One read: the per-entry prefetch deduplicated the two same-name refs.
    assert.deepEqual(reads, ["obsint-reports"]);
    noSentinel(result);
  } finally {
    restore();
  }
});

test("obsint weekly-status: a failed Slack send degrades the report without leaking the webhook", async () => {
  const wiringForRun = await weeklyWiring();
  const { calls, restore } = stubFetch((url) => {
    if (url.startsWith(`https://${SENTINEL_HOST}/`)) return new Response("unavailable", { status: 503 });
    if (url.includes("/contents/")) return new Response("# MPEX rollup\n\nfine", { status: 200 });
    throw new Error(`unexpected fetch: ${url}`);
  });
  try {
    const { read } = sequencingReader([secret({ SLACK_WEBHOOK_URL: WEEKLY_RAW })]);
    const result = await runTsPreflight({
      profile: profile({ preflights: [{ id: "obsint-weekly-status-update", with: {
        webhook: "${{ secret('obsint-reports', 'SLACK_WEBHOOK_URL') }}",
        ...weeklyWindowParams("poll"),
      } }] }),
      wiring: wiringForRun,
      readSecret: read,
    });
    assert.equal(result.action, "skip");
    assert.match(result.transcript, /Slack announcement failed/);
    // The trimmed sentinel was handed to the transport exactly once...
    assert.deepEqual(
      calls.filter((call) => call.url.startsWith(`https://${SENTINEL_HOST}/`)).map((call) => call.url),
      [WEEKLY],
    );
    // ...and the degrade path never echoes it.
    noSentinel(result);
  } finally {
    restore();
  }
});

test("obsint weekly-status: the Monday fallback start content never contains the rendered webhook", async () => {
  const wiringForRun = await weeklyWiring();
  const { calls, restore } = stubFetch((url) => {
    if (url.includes("/contents/")) return new Response("missing", { status: 404 });
    throw new Error(`unexpected fetch: ${url}`);
  });
  try {
    const { read } = sequencingReader([secret({ SLACK_WEBHOOK_URL: WEEKLY_RAW })]);
    const result = await runTsPreflight({
      profile: profile({ preflights: [{ id: "obsint-weekly-status-update", with: {
        webhook: "${{ secret('obsint-reports', 'SLACK_WEBHOOK_URL') }}",
        ...weeklyWindowParams("monday"),
      } }] }),
      wiring: wiringForRun,
      readSecret: read,
    });
    assert.equal(result.action, "start");
    assert.match(result.prompt, /Weekly status combined-message path check/);
    // The fallback session is model-visible content: the webhook must be
    // absent, and no direct send was attempted.
    noSentinel(result);
    assert.deepEqual(calls.filter((call) => call.url.startsWith(`https://${SENTINEL_HOST}/`)), []);
  } finally {
    restore();
  }
});

test("obsint jenkins-status: a rendered webhook parameter never appears in the skip path", async () => {
  const { read, reads } = sequencingReader([secret({ SLACK_WEBHOOK_URL: WEEKLY_RAW })]);
  const result = await runTsPreflight({
    profile: profile({ preflights: [{ id: "obsint-jenkins-status", with: {
      webhook: "${{ secret('obsint-reports', 'SLACK_WEBHOOK_URL') }}",
    } }] }),
    wiring: {
      ...wiring(),
      // Connection-refused endpoints: the compact-report preflight treats
      // both Jenkins instances as unreachable and skips before any report.
      jenkins: { instances: {
        qe: { url: "https://127.0.0.1:1", prefix: "/job/ccx" },
        idp: { url: "https://127.0.0.1:1", prefix: "" },
      } },
    },
    readSecret: read,
  });
  assert.equal(result.action, "skip");
  assert.match(result.transcript, /both Jenkins instances unreachable/);
  assert.deepEqual(reads, ["obsint-reports"]);
  noSentinel(result);
});
