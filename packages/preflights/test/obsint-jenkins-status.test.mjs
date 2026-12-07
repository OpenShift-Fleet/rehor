import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { validateConfig, validateResolvedParams } from "../dist/index.js";
import { createPopulatedRegistry } from "../dist/preflights/index.js";
import { createJenkinsClient, STUB_JENKINS_INSTANCES } from "../dist/shared/jenkins.js";
import {
  build,
  fakeJenkins,
  fakeMemory,
  fakeSecretReader,
  fakeSlack,
  isSecretTemplate,
  job,
  obsintContext,
  renderSecretReference,
  secretReference,
  stubGlobalFetch,
} from "./obsint-fixtures.mjs";

const registry = createPopulatedRegistry();
const preflight = registry.get("obsint-jenkins-status");
const run = (clients, withParams = {}) =>
  preflight.run(obsintContext(clients), preflight.input.parse(withParams));
const task = (repo) => ({
  external_key: `watchduty:jenkins:${repo}`,
  repo,
  source_type: "scheduled",
  status: "in_progress",
});
const note = (repo, content, id = repo) => ({
  id,
  content,
  tags: ["watchduty", `watchduty:jenkins:${repo}`],
});
const failing = job("job-a", { builds: [build(10, "FAILURE"), build(9, "SUCCESS")] });
const healthy = job("job-b", { builds: [build(5, "SUCCESS")] });
const trackedFailure = () =>
  fakeMemory({ tasks: [task("job-a")], memories: [note("job-a", "result:FAILURE")] });
const report = (result) => JSON.parse(result.content.slice(result.content.indexOf("\n\n") + 2));

test("missing Jenkins wiring skips only this check with a fixed safe diagnostic", async () => {
  const memory = fakeMemory({ tasks: [task("old-job")], memories: [note("old-job", "x")] });
  const result = await run({ memory });
  assert.equal(result.status, "skip");
  assert.equal(result.logDiagnostic, "jenkins_not_configured");
  assert.match(result.content, /Jenkins is not configured/i);
  assert.deepEqual(memory.calls.archivedTasks, []);
  assert.deepEqual(memory.calls.deletedMemories, []);
});

test("unreachable Jenkins and empty job lists never trigger analysis or cleanup", async () => {
  for (const jobs of [null, []]) {
    const memory = fakeMemory({ tasks: [task("old-job")] });
    const result = await run({ jenkins: fakeJenkins({ jobs }), memory });
    assert.equal(result.status, "skip");
    assert.deepEqual(memory.calls.archivedTasks, []);
  }
});

test("a new failure starts with classified history, excluding disabled and building jobs", async () => {
  const jenkins = fakeJenkins({
    jobs: [
      failing,
      healthy,
      job("building", { builds: [build(3, null)] }),
      job("disabled", { color: "disabled" }),
    ],
  });
  const result = await run({ jenkins });
  assert.equal(result.status, "start");
  const output = report(result);
  assert.deepEqual(
    output.failing.map(({ name }) => name),
    ["job-a"],
  );
  assert.equal(output.failing[0].pattern, "consecutive-fail");
  assert.equal(output.failing[0].latest_fail_build, 10);
  assert.deepEqual(
    new Set(output.skipped.map(({ name }) => name)),
    new Set(["building", "disabled"]),
  );
  assert.deepEqual(output.healthy_jobs, ["job-b"]);
  assert.deepEqual(output.errors, []);
});

test("partial snapshots analyze observed failures without cleaning up unavailable jobs", async () => {
  for (const unavailable of ["qe", "idp"]) {
    const available = unavailable === "qe" ? "idp" : "qe";
    const responses = {
      [available]: JSON.stringify({ jobs: [failing] }),
      [unavailable]: null,
    };
    const jenkins = createJenkinsClient({
      instances: STUB_JENKINS_INSTANCES,
      request: async (url) => responses[url.includes("jenkins-qe") ? "qe" : "idp"],
    });
    const memory = fakeMemory({
      tasks: [task("job-a"), task("missing-job")],
      memories: [note("job-a", "result:FAILURE"), note("missing-job", "old failure")],
    });
    memory.getAllTasks = async () => {
      throw new Error("historical tasks unavailable");
    };
    const slack = fakeSlack();
    for (let i = 0; i < 2; i++) {
      const result = await run({ jenkins, memory, slack });
      assert.equal(result.status, "start", unavailable);
      assert.equal(result.logDiagnostic, "jenkins_partial_unavailable");
      assert.match(result.content, /incomplete.*cleanup deferred/i);
      assert.match(result.content, /do not archive tasks or delete memories as recovered/i);
      assert.deepEqual(
        report(result).failing.map(({ name }) => name),
        ["job-a"],
      );
      assert.ok(!result.content.includes("https://jenkins-"));
    }
    assert.deepEqual(memory.calls.archivedTasks, []);
    assert.deepEqual(memory.calls.deletedMemories, []);
    assert.deepEqual(slack.calls.sent, []);
    assert.ok(jenkins.errors.every((error) => !error.includes("https://")));
  }
});

test("real HTTPS 503 and timeout responses defer cleanup but retain observed failures", async () => {
  const directory = mkdtempSync(join(tmpdir(), "rehor-jenkins-test-"));
  let server;
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        join(directory, "key.pem"),
        "-out",
        join(directory, "cert.pem"),
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
      ],
      { stdio: "ignore" },
    );
    server = createServer(
      {
        key: readFileSync(join(directory, "key.pem")),
        cert: readFileSync(join(directory, "cert.pem")),
      },
      (req, res) => {
        if (req.url.startsWith("/idp-timeout")) return;
        if (req.url.startsWith("/idp-503")) {
          res.writeHead(503).end();
          return;
        }
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jobs: [failing] }));
      },
    );
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `https://127.0.0.1:${server.address().port}`;
    for (const failure of ["503", "timeout"]) {
      const jenkins = createJenkinsClient({
        instances: {
          qe: { url: base, prefix: "/qe" },
          idp: { url: base, prefix: `/idp-${failure}` },
        },
        timeoutMs: 100,
      });
      const memory = fakeMemory({
        tasks: [task("missing-job")],
        memories: [note("missing-job", "x")],
      });
      const result = await run({ jenkins, memory });
      assert.equal(result.status, "start", failure);
      assert.equal(result.logDiagnostic, "jenkins_partial_unavailable");
      assert.match(result.content, /incomplete \(idp\).*cleanup deferred/i);
      assert.deepEqual(
        report(result).failing.map(({ name }) => name),
        ["job-a"],
      );
      assert.deepEqual(memory.calls.archivedTasks, []);
      assert.deepEqual(memory.calls.deletedMemories, []);
      assert.ok(!result.content.includes(base));
    }
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test("partial healthy snapshot defers cleanup, then a complete snapshot recovers normally", async () => {
  const responses = {
    qe: JSON.stringify({ jobs: [healthy] }),
    idp: null,
  };
  const jenkins = createJenkinsClient({
    instances: STUB_JENKINS_INSTANCES,
    request: async (url) => responses[url.includes("jenkins-qe") ? "qe" : "idp"],
  });
  const memory = fakeMemory({
    tasks: [task("job-b"), task("missing-job")],
    memories: [note("job-b", "old failure"), note("missing-job", "old failure")],
  });
  const degraded = await run({ jenkins, memory });
  assert.equal(degraded.status, "skip");
  assert.equal(degraded.logDiagnostic, "jenkins_partial_unavailable");
  assert.match(degraded.content, /incomplete.*cleanup deferred/i);
  assert.deepEqual(memory.calls.archivedTasks, []);
  assert.deepEqual(memory.calls.deletedMemories, []);

  responses.idp = JSON.stringify({ jobs: [job("idp-healthy", { builds: [build(1, "SUCCESS")] })] });
  const recovered = await run({ jenkins, memory });
  assert.equal(recovered.status, "skip");
  assert.equal(recovered.logDiagnostic, undefined);
  assert.doesNotMatch(recovered.content, /incomplete/i);
  assert.deepEqual(memory.calls.archivedTasks, ["watchduty:jenkins:job-b"]);
  assert.deepEqual(memory.calls.deletedMemories, ["job-b"]);
});

test("both unavailable and malformed snapshots never clean up or claim health", async () => {
  for (const response of [
    null,
    "{",
    "{}",
    "[]",
    '{"jobs":[]}',
    '{"jobs":[null]}',
    '{"jobs":[{"name":"bad"}]}',
  ]) {
    const jenkins = createJenkinsClient({
      instances: STUB_JENKINS_INSTANCES,
      request: async () => response,
    });
    const memory = fakeMemory({
      tasks: [task("missing-job")],
      memories: [note("missing-job", "x")],
    });
    const result = await run({ jenkins, memory });
    assert.equal(result.status, "skip", String(response));
    assert.equal(result.logDiagnostic, "jenkins_unavailable");
    assert.doesNotMatch(result.content, /all .* healthy/i);
    assert.deepEqual(memory.calls.archivedTasks, []);
    assert.deepEqual(memory.calls.deletedMemories, []);
    assert.ok(!result.content.includes("https://jenkins-"));
  }
});

test("malformed jobs in one response do not hide valid failures or trigger cleanup", async () => {
  for (const invalid of [
    { name: "invalid", builds: [{ number: 1 }] },
    { ...healthy, color: undefined },
    { ...healthy, color: "unknown" },
  ]) {
    const jenkins = createJenkinsClient({
      instances: STUB_JENKINS_INSTANCES,
      request: async (url) =>
        url.includes("jenkins-qe")
          ? JSON.stringify({ jobs: [failing, invalid] })
          : JSON.stringify({ jobs: [healthy] }),
    });
    const memory = fakeMemory({
      tasks: [task("missing-job")],
      memories: [note("missing-job", "x")],
    });
    const result = await run({ jenkins, memory });
    assert.equal(result.status, "start");
    assert.equal(result.logDiagnostic, "jenkins_partial_unavailable");
    assert.match(result.content, /incomplete.*cleanup deferred/i);
    assert.deepEqual(
      report(result).failing.map(({ name }) => name),
      ["job-a"],
    );
    assert.deepEqual(memory.calls.archivedTasks, []);
    assert.deepEqual(memory.calls.deletedMemories, []);
  }
});

test("inconsistent latest builds degrade safely while valid jobs still start", async () => {
  const cases = [
    { ...healthy, lastBuild: { number: 6 } },
    { ...healthy, lastBuild: { number: 6 }, builds: [build(5, "SUCCESS"), build(6, "FAILURE")] },
    {
      ...healthy,
      lastBuild: { number: 6 },
      builds: [build(6, "SUCCESS"), build(4, "SUCCESS"), build(5, "FAILURE")],
    },
    { ...healthy, lastBuild: {} },
    { ...healthy, lastBuild: null },
    { ...healthy, lastBuild: undefined },
    { ...healthy, lastFailedBuild: { number: 5 } },
    {
      ...healthy,
      lastBuild: { number: 10 },
      lastFailedBuild: { number: 9 },
      builds: [build(10, "SUCCESS"), build(8, "SUCCESS")],
    },
    { ...healthy, builds: [], lastBuild: { number: 5 } },
    { ...healthy, builds: [build(5, "SUCCESS"), build(4, "FAILURE")], lastFailedBuild: null },
  ];
  for (const bad of cases) {
    const jenkins = createJenkinsClient({
      instances: STUB_JENKINS_INSTANCES,
      request: async (url) =>
        JSON.stringify({ jobs: url.includes("jenkins-qe") ? [bad] : [failing] }),
    });
    const memory = fakeMemory({ tasks: [task("job-b")], memories: [note("job-b", "x")] });
    const result = await run({ jenkins, memory });
    assert.equal(result.status, "start");
    assert.equal(result.logDiagnostic, "jenkins_partial_unavailable");
    assert.deepEqual(
      report(result).failing.map(({ name }) => name),
      ["job-a"],
    );
    assert.deepEqual(memory.calls.archivedTasks, []);
    assert.deepEqual(memory.calls.deletedMemories, []);
  }
});

test("a genuine no-build job remains unconfirmed without degrading valid jobs", async () => {
  const unbuilt = { name: "unbuilt", color: "blue", lastBuild: null, builds: [] };
  const oldFailure = {
    ...healthy,
    lastBuild: { number: 10 },
    lastFailedBuild: { number: 7 },
    builds: [build(10, "SUCCESS"), build(8, "SUCCESS")],
  };
  const jenkins = createJenkinsClient({
    instances: STUB_JENKINS_INSTANCES,
    request: async (url) =>
      JSON.stringify({ jobs: url.includes("jenkins-qe") ? [unbuilt] : [oldFailure] }),
  });
  const memory = fakeMemory({ tasks: [task("unbuilt")], memories: [note("unbuilt", "x")] });
  const result = await run({ jenkins, memory });
  assert.equal(result.status, "skip");
  assert.equal(result.logDiagnostic, undefined);
  assert.deepEqual(memory.calls.archivedTasks, []);
  assert.deepEqual(memory.calls.deletedMemories, []);
});

test("a newly observed IDP job fetches details from its observed instance", async () => {
  const name = "new-idp-job";
  const idpJob = job(name, { builds: [build(10, "FAILURE")] });
  const requests = [];
  const jenkins = createJenkinsClient({
    instances: STUB_JENKINS_INSTANCES,
    request: async (url) => {
      requests.push(url);
      if (url.includes("wfapi/describe")) {
        return JSON.stringify({ stages: [{ name: "test", status: "FAILED" }] });
      }
      if (url.includes("consoleText")) return "";
      return JSON.stringify({ jobs: url.includes("jenkins-qe") ? [healthy] : [idpJob] });
    },
  });
  assert.equal(jenkins.instanceForJob(name), "qe");
  const memory = fakeMemory({ tasks: [task(name)], memories: [note(name, "result:FAILURE")] });
  const result = await run({ jenkins, memory });
  assert.equal(result.status, "start");
  assert.ok(
    requests.some((url) =>
      url.includes(`jenkins-idp.example.invalid/job/${name}/10/wfapi/describe`),
    ),
  );
  assert.ok(
    !requests.some((url) => url.includes(`jenkins-qe.example.invalid/job/ccx/job/${name}/10/`)),
  );
  await jenkins.getBuildDetail("internal-pipeline-tests-prod", 1);
  assert.ok(
    requests.some((url) =>
      url.includes("jenkins-idp.example.invalid/job/internal-pipeline-tests-prod/1/wfapi/describe"),
    ),
  );
});

test("an empty instance list is incomplete even when the other instance is healthy", async () => {
  const jenkins = createJenkinsClient({
    instances: STUB_JENKINS_INSTANCES,
    request: async (url) => JSON.stringify({ jobs: url.includes("jenkins-qe") ? [healthy] : [] }),
  });
  const memory = fakeMemory({ tasks: [task("missing-job")], memories: [note("missing-job", "x")] });
  const result = await run({ jenkins, memory });
  assert.equal(result.status, "skip");
  assert.equal(result.logDiagnostic, "jenkins_partial_unavailable");
  assert.match(result.content, /incomplete \(idp\).*cleanup deferred/i);
  assert.deepEqual(memory.calls.archivedTasks, []);
  assert.deepEqual(memory.calls.deletedMemories, []);
});

test("duplicate names make a snapshot ambiguous without suppressing observed failures", async () => {
  const shared = job("shared", { builds: [build(10, "FAILURE")] });
  const memory = fakeMemory({ tasks: [task("shared")], memories: [note("shared", "x")] });
  const result = await run({
    jenkins: fakeJenkins({ jobs: [shared, { ...shared, instance: "idp" }] }),
    memory,
  });
  assert.equal(result.status, "start");
  assert.equal(result.logDiagnostic, "jenkins_snapshot_ambiguous");
  assert.match(result.content, /ambiguous.*cleanup deferred/i);
  assert.deepEqual(
    report(result)
      .failing.map(({ instance }) => instance)
      .sort(),
    ["idp", "qe"],
  );
  assert.deepEqual(memory.calls.archivedTasks, []);
  assert.deepEqual(memory.calls.deletedMemories, []);

  const green = job("shared", { builds: [build(11, "SUCCESS")] });
  const skipped = await run({
    jenkins: fakeJenkins({ jobs: [green, { ...green, instance: "idp" }] }),
    memory,
  });
  assert.equal(skipped.status, "skip");
  assert.equal(skipped.logDiagnostic, "jenkins_snapshot_ambiguous");
  assert.deepEqual(memory.calls.archivedTasks, []);
  assert.deepEqual(memory.calls.deletedMemories, []);
});

test("red with a successful latest build never triggers cleanup or blocks other failures", async () => {
  const conflict = job("conflict", { color: "red", builds: [build(10, "SUCCESS")] });
  const validFailure = { ...failing, color: "red" };
  const memory = fakeMemory({
    tasks: [task("conflict"), task("job-b")],
    memories: [note("conflict", "x"), note("job-b", "x")],
  });
  const makeJenkins = (jobs) =>
    createJenkinsClient({
      instances: STUB_JENKINS_INSTANCES,
      request: async (url) =>
        JSON.stringify({ jobs: url.includes("jenkins-qe") ? jobs : [healthy] }),
    });
  for (const [jobs, expected] of [
    [[conflict], "skip"],
    [[conflict, validFailure], "start"],
  ]) {
    const result = await run({ jenkins: makeJenkins(jobs), memory });
    assert.equal(result.status, expected);
    assert.equal(result.logDiagnostic, "jenkins_snapshot_ambiguous");
    assert.match(result.content, /ambiguous.*cleanup deferred/i);
    assert.ok(!result.content.includes("https://jenkins-"));
    if (expected === "start") {
      assert.deepEqual(
        report(result).failing.map(({ name }) => name),
        ["job-a"],
      );
      assert.ok(report(result).skipped.some(({ name }) => name === "conflict"));
    }
    assert.deepEqual(memory.calls.archivedTasks, []);
    assert.deepEqual(memory.calls.deletedMemories, []);
  }
});

test("jobs with no builds or a non-success result are not treated as recovered", async () => {
  const noBuilds = job("unbuilt");
  const aborted = job("aborted", { builds: [build(1, "ABORTED")] });
  const building = job("building", { builds: [build(1, null)] });
  const animated = job("animated", { color: "blue_anime", builds: [build(1, "SUCCESS")] });
  const disabled = job("disabled", { color: "disabled" });
  const memory = fakeMemory({
    tasks: [
      task("unbuilt"),
      task("aborted"),
      task("building"),
      task("animated"),
      task("disabled"),
      task("job-b"),
    ],
    memories: [
      note("unbuilt", "x"),
      note("aborted", "x"),
      note("building", "x"),
      note("animated", "x"),
      note("disabled", "x"),
      note("job-b", "x"),
    ],
  });
  const result = await run({
    jenkins: fakeJenkins({ jobs: [noBuilds, aborted, building, animated, disabled, healthy] }),
    memory,
  });
  assert.equal(result.status, "skip");
  assert.deepEqual(memory.calls.archivedTasks, ["watchduty:jenkins:job-b"]);
  assert.deepEqual(memory.calls.deletedMemories, ["job-b"]);
});

test("tracked signatures deduplicate later cycles and changed details restart analysis", async () => {
  const jobs = [failing, healthy];
  assert.equal((await run({ jenkins: fakeJenkins({ jobs }) })).status, "start");

  // Simulate the task and signature persisted by the analysis session.
  const memory = trackedFailure();
  const slack = fakeSlack();
  const details = new Map();
  const jenkins = fakeJenkins({ jobs, details });
  assert.equal((await run({ jenkins, memory, slack })).status, "skip");
  assert.equal(slack.calls.sent.length, 1);
  assert.ok(
    slack.calls.sent[0].includes("https://jenkins-qe.example.invalid/job/ccx/job/job-a/10/"),
  );

  const failure_summary = { failed_tests: ["FAILED tests::test_a"], counts: "1 failed" };
  details.set("job-a:10", { build: 10, stages: [], failure_summary });
  const changed = await run({ jenkins, memory, slack });
  assert.equal(changed.status, "start");
  const [entry] = report(changed).failing;
  assert.equal(entry.name, "job-a");
  assert.deepEqual(entry.detail.failure_summary, failure_summary);
  assert.equal(slack.calls.sent.length, 1);
  assert.deepEqual(memory.calls.archivedTasks, []);
});

test("a tracked failure with no saved signature still starts analysis", async () => {
  const memory = fakeMemory({ tasks: [task("job-a")] });
  const result = await run({ jenkins: fakeJenkins({ jobs: [failing] }), memory });
  assert.equal(result.status, "start");
  assert.deepEqual(
    report(result).failing.map(({ name }) => name),
    ["job-a"],
  );
});

test("a failed compact Slack send does not start duplicate analysis", async () => {
  const slack = fakeSlack({ ok: false });
  const result = await run({
    jenkins: fakeJenkins({ jobs: [failing] }),
    memory: trackedFailure(),
    slack,
  });
  assert.equal(result.status, "skip");
  assert.equal(slack.calls.sent.length, 1);
});

test("recovered job cleanup leaves still-failing and unrelated tasks alone", async () => {
  const memory = fakeMemory({
    tasks: [task("job-a"), task("job-b"), { ...task("jira-work"), source_type: "jira" }],
    memories: [
      note("job-a", "result:FAILURE"),
      note("job-b", "old failure"),
      note("jira-work", "unrelated"),
    ],
  });
  const result = await run({ jenkins: fakeJenkins({ jobs: [failing, healthy] }), memory });
  assert.equal(result.status, "skip");
  assert.deepEqual(memory.calls.archivedTasks, ["watchduty:jenkins:job-b"]);
  assert.deepEqual(memory.calls.deletedMemories, ["job-b"]);
});

test("complete snapshots clean up only observed healthy or recovering jobs", async () => {
  const recovering = job("recovering", { builds: [build(4, "SUCCESS"), build(3, "FAILURE")] });
  const building = job("building", { builds: [build(3, null)] });
  const names = ["job-a", "job-b", "recovering", "building", "missing", "shared"];
  const memory = fakeMemory({
    tasks: names.map(task),
    memories: names.map((name) => note(name, "x")),
  });
  const result = await run({
    jenkins: fakeJenkins({ jobs: [failing, healthy, recovering, building] }),
    memory,
  });
  assert.equal(result.status, "start");
  assert.deepEqual(memory.calls.archivedTasks, [
    "watchduty:jenkins:job-b",
    "watchduty:jenkins:recovering",
  ]);
  assert.deepEqual(memory.calls.deletedMemories, ["job-b", "recovering"]);
});

test("healthy-cycle cleanup warns when archiving fails", async () => {
  const memory = fakeMemory({ tasks: [task("job-b")], memories: [note("job-b", "old failure")] });
  memory.archiveTask = async () => {
    throw new Error("memory down");
  };
  const result = await run({ jenkins: fakeJenkins({ jobs: [healthy] }), memory });
  assert.equal(result.status, "skip");
  assert.match(result.content, /WARN:.*job-b.*memory down/);
  assert.deepEqual(memory.calls.deletedMemories, []);
});

test("tracking lookup failures surface as errors rather than new failures", async () => {
  for (const method of ["getAllTasks", "listMemories"]) {
    const memory = trackedFailure();
    memory[method] = async () => {
      throw new Error(`${method} unavailable`);
    };
    const result = await run({ jenkins: fakeJenkins({ jobs: [failing] }), memory });
    assert.equal(result.status, "error", method);
    assert.ok(result.content.includes(`${method} unavailable`));
  }
});

test("an unwired client with no webhook parameter still degrades the report", async () => {
  const result = await run({ jenkins: fakeJenkins({ jobs: [failing] }), memory: trackedFailure() });
  assert.equal(result.status, "skip");
  assert.ok(result.content.includes("Slack skipped (no webhook)"));
});

test("a webhook parameter builds the client and the report goes to it, not the wiring", async () => {
  const webhook = "https://hooks.slack.com/services/T000/B000/PARAMWEBHOOK";
  const wired = fakeSlack();
  const [calls, restore] = stubGlobalFetch();
  try {
    const result = await run(
      { jenkins: fakeJenkins({ jobs: [failing] }), memory: trackedFailure(), slack: wired },
      { webhook },
    );
    assert.equal(result.status, "skip");
    assert.ok(result.content.includes("compact Slack sent"));
    assert.ok(!result.content.includes(webhook));
    assert.deepEqual(wired.calls.sent, []);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, webhook);
    assert.equal(calls[0].init.method, "POST");
    assert.equal(JSON.parse(calls[0].init.body).text.includes("Watchduty Report"), true);
  } finally {
    restore();
  }
});

test("malformed webhook parameters fail closed through post-render validation", () => {
  for (const [webhook, label] of [
    ["http://insecure.example/hook", "non-https URL"],
    ["not-a-url", "unparseable URL"],
    ["   ", "blank after render"],
  ]) {
    const resolved = validateResolvedParams(preflight, { webhook });
    assert.equal(resolved.ok, false, label);
    assert.deepEqual(resolved.messages, ['obsint-jenkins-status: invalid parameter "webhook"']);
  }
  const declared = validateConfig(
    [{ id: "obsint-jenkins-status", with: { webhook: "http://insecure.example/hook" } }],
    registry,
  );
  assert.equal(declared.ok, false);
  assert.deepEqual(declared.invalid, [
    {
      id: "obsint-jenkins-status",
      messages: ['obsint-jenkins-status: invalid parameter "webhook"'],
    },
  ]);
});

test("a secret-rendered webhook parameter flows through the engine path", async () => {
  const webhook = "https://hooks.slack.com/services/T001/B001/RENDEREDHOOK";
  const readSecret = fakeSecretReader({ "obsint-reports": { SLACK_WEBHOOK_URL: webhook } });
  const declaration = {
    id: "obsint-jenkins-status",
    with: { webhook: secretReference("obsint-reports", "SLACK_WEBHOOK_URL") },
  };
  // Phase one: the placeholder declaration validates without invoking the
  // schema on the placeholder string.
  const declared = validateConfig([declaration], registry, { deferValue: isSecretTemplate });
  assert.equal(declared.ok, true);
  // Per-entry render through the engine-shaped fake reader, then the single
  // post-render validation.
  const rendered = {
    webhook: await renderSecretReference(declaration.with.webhook, readSecret),
  };
  assert.equal(rendered.webhook, webhook);
  const resolved = validateResolvedParams(preflight, rendered);
  assert.equal(resolved.ok, true);
  assert.deepEqual(resolved.params, { webhook });

  const [calls, restore] = stubGlobalFetch();
  try {
    const result = await run(
      { jenkins: fakeJenkins({ jobs: [failing] }), memory: trackedFailure() },
      resolved.params,
    );
    assert.equal(result.status, "skip");
    assert.ok(result.content.includes("compact Slack sent"));
    assert.ok(!result.content.includes(webhook));
    assert.deepEqual(
      calls.map(({ url }) => url),
      [webhook],
    );
  } finally {
    restore();
  }
});
