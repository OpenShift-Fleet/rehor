import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDigest, formatPrLabel } from "../../dist/slack-digest.js";

const now = new Date("2026-08-13T09:00:00Z");
const pr = { name: "PR #42", url: "https://github.com/org/repo/pull/42", type: "pull_request" };
const mr = {
  name: "MR #10",
  url: "https://gitlab.com/org/repo/-/merge_requests/10",
  type: "merge_request",
};
const task = {
  external_key: "RHCLOUD-100",
  status: "pr_open",
  title: "Fix nav dropdown",
  repo: "org/repo",
  artifacts: [pr],
  metadata: {},
  created_at: "2026-08-10T09:00:00+00:00",
};

for (const [label, instance, overrides, line] of [
  [
    "artifacts",
    "framework-1",
    {},
    "PR #42 — https://github.com/org/repo/pull/42 — Fix nav dropdown - RHCLOUD-100 · open for 3d",
  ],
  [
    "legacy metadata",
    "framework-1",
    {
      external_key: "RHCLOUD-200",
      status: "pr_changes",
      title: "Add drag handle",
      repo: "org/frontend",
      artifacts: [],
      metadata: { prs: [{ url: "https://github.com/org/frontend/pull/15", number: 15 }] },
      created_at: "2026-08-06T09:00:00+00:00",
    },
    "org/frontend#15 — https://github.com/org/frontend/pull/15 — Add drag handle - RHCLOUD-200 · changes requested · 7d",
  ],
  [
    "no link",
    null,
    {
      external_key: "RHCLOUD-300",
      title: "Something",
      artifacts: [],
      created_at: now.toISOString(),
    },
    "PR (no link) — Something - RHCLOUD-300 · open for 0d",
  ],
  [
    "PR age",
    "bot-1",
    { created_at: "2026-08-03T09:00:00+00:00" },
    "PR #42 — https://github.com/org/repo/pull/42 — Fix nav dropdown - RHCLOUD-100 · open for 10d",
  ],
  [
    "future timestamp floors the age",
    "",
    { title: null, created_at: "2026-08-13T09:00:01+00:00" },
    "PR #42 — https://github.com/org/repo/pull/42 - RHCLOUD-100 · open for -1d",
  ],
]) {
  test(`Slack digest: ${label}`, () => {
    const scope = instance ? `Instance: ${instance}` : "All instances";
    assert.equal(
      formatDigest(instance, [{ ...task, ...overrides }], now),
      `Daily Bot Digest — ${scope} | 2026-08-13\n\nOpen PRs (1):\n• ${line}\n`,
    );
  });
}

for (const [label, overrides, expected] of [
  ["PR artifacts", {}, `PR #42 — ${pr.url}`],
  ["MR artifacts", { artifacts: [mr, pr] }, `MR #10 — ${mr.url}`],
  ["JSON string artifacts", { artifacts: JSON.stringify([pr]) }, `PR #42 — ${pr.url}`],
  [
    "metadata fallback",
    { artifacts: [], metadata: { prs: [{ url: pr.url, number: 42 }] } },
    `org/repo#42 — ${pr.url}`,
  ],
  ["no PR information", { artifacts: [], metadata: {} }, "PR (no link)"],
]) {
  test(`Slack PR label: ${label}`, () =>
    assert.equal(formatPrLabel({ ...task, ...overrides }), expected));
}
