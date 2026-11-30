import assert from "node:assert/strict";
import test from "node:test";
import { validateConfig, validateResolvedParams } from "../dist/index.js";
import { createPopulatedRegistry } from "../dist/preflights/index.js";
import {
  OBSINT_WEEKLY_STATUS_INPUT,
  runObsintWeeklyStatusUpdate,
  WEEKLY_STATUS_STATE_KEY,
} from "../dist/preflights/obsint-weekly-status-update/index.js";
import {
  fakeGithub,
  fakePersistentState,
  fakeSecretReader,
  fakeSlack,
  isSecretTemplate,
  renderSecretReference,
  secretReference,
  stubGlobalFetch,
} from "./obsint-fixtures.mjs";

const registry = createPopulatedRegistry();
const preflight = registry.get("obsint-weekly-status-update");

// 09:00 UTC is 10:00 in Prague on these dates; Monday's target is the prior Friday.
const friday = () => new Date("2026-10-30T09:00:00Z");
const monday = () => new Date("2026-11-02T09:00:00Z");
const targetDate = "2026-10-30";
const stateKey = "2026-W44:combined:advisor+mpex";
const advisorPath = `reports/2026/${targetDate}/mpex/lightspeed-advisor.md`;
const mpexPath = `reports/2026/${targetDate}/mpex.md`;
const reportUrl = (path) => `https://github.com/openshift-eng/hp-weekly-status/blob/main/${path}`;
const files = () =>
  new Map([
    [advisorPath, "# Advisor status\n\nall good\n"],
    [mpexPath, "## MPEX rollup\n\nfine\n"],
  ]);
const deps = (overrides = {}) => ({
  github: fakeGithub({ files: files() }),
  persistentState: fakePersistentState(),
  slack: fakeSlack(),
  now: friday,
  ...overrides,
});
const run = (clients, withParams = {}) =>
  runObsintWeeklyStatusUpdate(clients, OBSINT_WEEKLY_STATUS_INPUT.parse(withParams));

test("weekends and late Monday skip before state or GitHub access", async () => {
  for (const timestamp of ["2026-10-31T09:00:00Z", "2026-11-02T12:00:00Z"]) {
    const clients = deps({ now: () => new Date(timestamp) });
    assert.equal((await run(clients)).status, "skip", timestamp);
    assert.deepEqual(clients.github.calls.files, []);
    assert.deepEqual(clients.persistentState.calls.reads, []);
  }
});

test("Friday keeps polling without announcing or closing on partial reports", async () => {
  const partial = files();
  partial.delete(advisorPath);
  const clients = deps({ github: fakeGithub({ files: partial }) });
  assert.equal((await run(clients)).status, "skip");
  assert.deepEqual(clients.persistentState.calls.writes, []);
  assert.deepEqual(clients.slack.calls.sentTo, []);
  partial.set(advisorPath, "Advisor report arrived");
  assert.equal((await run(clients)).status, "skip");
  assert.equal(clients.slack.calls.sentTo.length, 1);
});

test("Friday sends one combined report and prevents Monday from reposting it", async () => {
  const clients = deps();
  assert.equal((await run(clients)).status, "skip");
  assert.equal(clients.slack.calls.sentTo.length, 1);
  const [{ channel, text }] = clients.slack.calls.sentTo;
  assert.equal(channel, "weeklyStatus");
  for (const value of [
    targetDate,
    reportUrl(advisorPath),
    reportUrl(mpexPath),
    "all good",
    "fine",
  ]) {
    assert.ok(text.includes(value));
  }
  const state = await clients.persistentState.get(WEEKLY_STATUS_STATE_KEY);
  assert.equal(state?.[stateKey]?.posted, true);
  assert.equal(state?.[stateKey]?.closed, true);
  assert.deepEqual(
    state[stateKey].reports.map(({ path }) => path),
    [advisorPath, mpexPath],
  );

  const reads = clients.github.calls.files.length;
  assert.equal((await run({ ...clients, now: monday })).status, "skip");
  assert.equal(clients.slack.calls.sentTo.length, 1);
  assert.equal(clients.github.calls.files.length, reads);
});

test("a failed Slack announcement leaves the week open for a retry", async () => {
  const clients = deps({ slack: fakeSlack({ ok: false }) });
  assert.equal((await run(clients)).status, "skip");
  assert.equal(clients.slack.calls.sentTo.length, 1);
  assert.deepEqual(clients.persistentState.calls.writes, []);
  const slack = fakeSlack();
  assert.equal((await run({ ...clients, slack })).status, "skip");
  assert.equal(slack.calls.sentTo.length, 1);
  const state = await clients.persistentState.get(WEEKLY_STATUS_STATE_KEY);
  assert.equal(state?.[stateKey]?.posted, true);
});

test("Monday starts one path check for missing Friday reports and closes the watcher", async () => {
  const partial = files();
  partial.delete(advisorPath);
  const clients = deps({ now: monday, github: fakeGithub({ files: partial }) });
  const first = await run(clients);
  assert.equal(first.status, "start");
  for (const value of [advisorPath, reportUrl(mpexPath), stateKey])
    assert.ok(first.content.includes(value));

  const state = await clients.persistentState.get(WEEKLY_STATUS_STATE_KEY);
  const entry = state?.[stateKey];
  assert.equal(entry?.posted, false);
  assert.equal(entry.closed, true);
  assert.equal(entry.path_check_requested, true);
  assert.equal(entry.target_date, targetDate);
  assert.deepEqual(entry.missing, [{ id: "advisor", path: advisorPath }]);

  const reads = clients.github.calls.files.length;
  assert.equal((await run(clients)).status, "skip");
  assert.equal(clients.github.calls.files.length, reads);
  assert.deepEqual(clients.slack.calls.sentTo, []);
});

test("non-404 GitHub failures propagate instead of starting a missing-report fallback", async () => {
  const clients = deps({ now: monday });
  clients.github.getFileContents = async () => {
    throw new Error("GitHub request failed with HTTP 500");
  };
  await assert.rejects(run(clients), /HTTP 500/);
  assert.deepEqual(clients.persistentState.calls.writes, []);
  assert.deepEqual(clients.slack.calls.sentTo, []);
});

test("no webhook parameters and no wiring degrade the announcement", async () => {
  const clients = deps({ slack: undefined });
  const result = await run(clients);
  assert.equal(result.status, "skip");
  assert.ok(result.content.includes("Slack announcement failed"));
  assert.deepEqual(clients.persistentState.calls.writes, []);
});

test("a webhook parameter delivers the announcement without dispatcher wiring", async () => {
  const webhook = "https://hooks.slack.com/services/T100/B100/PARAMWEBHOOK";
  const [calls, restore] = stubGlobalFetch();
  try {
    const clients = deps({ slack: undefined });
    const result = await run(clients, { webhook });
    assert.equal(result.status, "skip");
    assert.ok(result.content.includes(`Announced combined weekly status for ${targetDate}`));
    assert.ok(!result.content.includes(webhook));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, webhook);
    assert.equal(calls[0].init.method, "POST");
    assert.ok(JSON.parse(calls[0].init.body).text.includes("weekly status updates"));
    const state = await clients.persistentState.get(WEEKLY_STATUS_STATE_KEY);
    assert.equal(state?.[stateKey]?.posted, true);
  } finally {
    restore();
  }
});

test("the weeklyStatus override wins and falls back to the webhook parameter", async () => {
  const webhook = "https://hooks.slack.com/services/T200/B200/DEFAULTHOOK";
  const weekly = "https://hooks.slack.com/services/T200/B200/WEEKLYHOOK";
  const [calls, restore] = stubGlobalFetch();
  try {
    // Both parameters: the named channel override receives the message.
    await run(deps({ slack: undefined }), { webhook, weeklyStatusWebhook: weekly });
    assert.deepEqual(
      calls.map(({ url }) => url),
      [weekly],
    );
    // Only the default parameter: sendTo("weeklyStatus", …) falls back to it.
    await run(deps({ slack: undefined }), { webhook });
    assert.deepEqual(
      calls.map(({ url }) => url),
      [weekly, webhook],
    );
    // Only the channel override: it alone is wired, and it receives the message.
    await run(deps({ slack: undefined }), { weeklyStatusWebhook: weekly });
    assert.deepEqual(
      calls.map(({ url }) => url),
      [weekly, webhook, weekly],
    );
    for (const { init } of calls) {
      assert.equal(init.method, "POST");
    }
  } finally {
    restore();
  }
});

test("webhook parameters win over the dispatcher wiring", async () => {
  const webhook = "https://hooks.slack.com/services/T300/B300/PARAMWINS";
  const wired = fakeSlack();
  const [calls, restore] = stubGlobalFetch();
  try {
    const result = await run(deps({ slack: wired }), { webhook });
    assert.equal(result.status, "skip");
    assert.ok(result.content.includes(`Announced combined weekly status for ${targetDate}`));
    assert.deepEqual(wired.calls.sentTo, []);
    assert.deepEqual(
      calls.map(({ url }) => url),
      [webhook],
    );
  } finally {
    restore();
  }
});

test("malformed webhook parameters fail closed through post-render validation", () => {
  for (const [params, parameter, label] of [
    [{ webhook: "http://insecure.example/hook" }, "webhook", "non-https URL"],
    [{ weeklyStatusWebhook: "ftp://example.example/hook" }, "weeklyStatusWebhook", "non-https URL"],
    [{ webhook: "not-a-url" }, "webhook", "unparseable URL"],
    [{ weeklyStatusWebhook: "   " }, "weeklyStatusWebhook", "blank after render"],
  ]) {
    const resolved = validateResolvedParams(preflight, params);
    assert.equal(resolved.ok, false, label);
    assert.deepEqual(resolved.messages, [
      `obsint-weekly-status-update: invalid parameter "${parameter}"`,
    ]);
  }
  const declared = validateConfig(
    [{ id: "obsint-weekly-status-update", with: { webhook: "http://insecure.example/hook" } }],
    registry,
  );
  assert.equal(declared.ok, false);
  assert.deepEqual(declared.invalid, [
    {
      id: "obsint-weekly-status-update",
      messages: ['obsint-weekly-status-update: invalid parameter "webhook"'],
    },
  ]);
});

test("a secret-rendered webhook parameter flows through the engine path", async () => {
  const webhook = "https://hooks.slack.com/services/T400/B400/RENDEREDHOOK";
  const readSecret = fakeSecretReader({
    "obsint-reports": { WEEKLY_STATUS_WEBHOOK_URL: webhook },
  });
  const declaration = {
    id: "obsint-weekly-status-update",
    with: { weeklyStatusWebhook: secretReference("obsint-reports", "WEEKLY_STATUS_WEBHOOK_URL") },
  };
  // Phase one: the placeholder declaration validates without invoking the
  // schema on the placeholder string.
  const declared = validateConfig([declaration], registry, { deferValue: isSecretTemplate });
  assert.equal(declared.ok, true);
  // Per-entry render through the engine-shaped fake reader, then the single
  // post-render validation with defaults applied.
  const rendered = {
    weeklyStatusWebhook: await renderSecretReference(
      declaration.with.weeklyStatusWebhook,
      readSecret,
    ),
  };
  assert.equal(rendered.weeklyStatusWebhook, webhook);
  const resolved = validateResolvedParams(preflight, rendered);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.params.timezone, "Europe/Prague");
  assert.equal(resolved.params.weeklyStatusWebhook, webhook);

  const [calls, restore] = stubGlobalFetch();
  try {
    const clients = deps({ slack: undefined });
    const result = await runObsintWeeklyStatusUpdate(clients, resolved.params);
    assert.equal(result.status, "skip");
    assert.ok(result.content.includes(`Announced combined weekly status for ${targetDate}`));
    assert.ok(!result.content.includes(webhook));
    assert.deepEqual(
      calls.map(({ url }) => url),
      [webhook],
    );
  } finally {
    restore();
  }
});
