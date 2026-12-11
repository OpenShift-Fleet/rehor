import assert from "node:assert/strict";
import { test } from "node:test";
import { createLogger, logTimestamp, setupLogging } from "../../dist/log.js";

const logger = createLogger("unit.log");

function capture(t) {
  const lines = [];
  t.mock.method(process.stdout, "write", (line) => {
    assert.equal(line.split("\n").length, 2);
    assert.ok(line.endsWith("\n"));
    lines.push(JSON.parse(line));
    return true;
  });
  return lines;
}

for (const [date, expected] of [
  ["2026-12-04T08:07:09.000Z", "2026-12-04T08:07:09+00:00"],
  ["2026-12-04T08:07:09.981Z", "2026-12-04T08:07:09.981000+00:00"],
]) {
  test(`log timestamp: ${date}`, () => assert.equal(logTimestamp(new Date(date)), expected));
}

test("emits one line with ordered Python fields and levels; suppresses debug by default", (t) => {
  const lines = capture(t);
  logger.debug("filtered");
  logger.info("multiline\n記録");
  logger.warn("warning");
  logger.error("error", new TypeError("broken"));
  setupLogging(true);
  try {
    logger.debug("enabled");
  } finally {
    setupLogging(false);
  }
  assert.deepEqual(
    lines.map((line) => line.level),
    ["INFO", "WARNING", "ERROR", "DEBUG"],
  );
  const [info, , error] = lines;
  assert.deepEqual(Object.keys(info), [
    "timestamp",
    "level",
    "logger",
    "message",
    "run_id",
    "task_key",
    "model",
    "cost",
  ]);
  const { timestamp, ...fields } = info;
  assert.match(timestamp, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{6})?\+00:00$/);
  assert.deepEqual(fields, {
    level: "INFO",
    logger: "unit.log",
    message: "multiline\n記録",
    run_id: null,
    task_key: null,
    model: null,
    cost: null,
  });
  assert.equal(Object.keys(error).at(-1), "exc_info");
  assert.match(error.exc_info, /^TypeError: broken\n\s+at /);
});

for (const [name, input, expected] of [
  ["bearer", "bEaReR abc+/=", "bEaReR [REDACTED]"],
  [
    "URL password",
    "postgres://user:p%40ss@localhost/db",
    "postgres://user:[REDACTED]@localhost/db",
  ],
  ["GitHub token", `ghp_${"x".repeat(16)}`, "[REDACTED]"],
  ["GitHub PAT", `github_pat_${"x".repeat(22)}`, "[REDACTED]"],
  ["GitLab PAT", `glpat-${"x".repeat(20)}`, "[REDACTED]"],
  ["Anthropic key", `sk-ant-${"x".repeat(20)}`, "[REDACTED]"],
  ["OpenAI key", `sk-${"x".repeat(20)}`, "[REDACTED]"],
  ["Slack webhook", "https://hooks.slack.com/services/test/test/test", "[REDACTED_SLACK_WEBHOOK]"],
  ["Slack token", `xoxb-${"x".repeat(10)}`, "[REDACTED]"],
  [
    "private key",
    "-----BEGIN RSA PRIVATE KEY-----\nfixture\n-----END RSA PRIVATE KEY-----",
    "[REDACTED PRIVATE KEY]",
  ],
]) {
  test(`redacts ${name} in message and exception`, (t) => {
    const lines = capture(t);
    logger.error(input, new Error(input));
    assert.equal(lines[0].message, expected);
    assert.ok(lines[0].exc_info.startsWith(`Error: ${expected}\n`));
  });
}

test("redacts trimmed env values by name, without interpreting replacement syntax", (t) => {
  const fixtures = Object.fromEntries(
    ["TOKEN", "SECRET", "KEY", "PASSWORD", "AUTH", "CREDENTIAL"].map((key) => [
      `x_${key.toLowerCase()}_fixture`,
      `  fixture-${key}-$&  `,
    ]),
  );
  const env = { ...fixtures, UNIT_KEY_SHORT: " short ", UNIT_UNSENSITIVE: "visible-fixture" };
  for (const [key, value] of Object.entries(env)) {
    process.env[key] = value;
    t.after(() => {
      delete process.env[key];
    });
  }
  const input = `${Object.values(fixtures)
    .map((value) => value.trim())
    .join(" ")} short visible-fixture`;
  const expected = `${"[REDACTED] ".repeat(6)}short visible-fixture`;
  setupLogging(false);
  for (const key of Object.keys(env)) delete process.env[key];
  t.after(() => setupLogging(false));
  const lines = capture(t);
  logger.error(input, new Error(input));
  assert.equal(lines[0].message, expected);
  assert.ok(lines[0].exc_info.startsWith(`Error: ${expected}\n`));
});

test("truncates messages and exceptions by Unicode code points", (t) => {
  const lines = capture(t);
  const prefix = `${"a".repeat(8176)}🙂`;
  const atLimit = `${prefix}${"b".repeat(14)}🙂`;
  const above = `${atLimit}x`;
  const truncated = `${prefix}...[TRUNCATED]`;
  const exception = new Error();
  exception.stack = above;
  logger.info(atLimit);
  logger.error(above, exception);
  assert.equal(lines[0].message, atLimit);
  assert.equal(lines[1].message, truncated);
  assert.equal(lines[1].exc_info, truncated);
});
