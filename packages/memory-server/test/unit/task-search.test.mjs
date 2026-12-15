import assert from "node:assert/strict";
import { test } from "node:test";
import fastify from "fastify";
import { pullRequestIdentity } from "../../dist/pull-request-backfill.js";
import { mountPullRequestRoutes } from "../../dist/pull-request-routes.js";
import { taskSearchPredicate, validateTaskSearch } from "../../dist/task-search.js";

test("search validates trimmed Unicode code points, not UTF-16 units", () => {
  assert.equal(validateTaskSearch(undefined), undefined);
  assert.equal(validateTaskSearch("  🪷a  "), "🪷a");
  assert.equal(validateTaskSearch("🪷".repeat(200)), "🪷".repeat(200));
  for (const input of ["", "  a  ", "🪷", "x".repeat(201), "aa\0b"]) {
    assert.throws(() => validateTaskSearch(input), /q must contain 2 to 200 characters and no NUL/);
  }
});

test("search selects literal bigrams or escapes LIKE metacharacters", () => {
  for (const input of ["🪷a", "%_"]) {
    const { filter, value } = taskSearchPredicate(input, 3);
    assert.match(filter, /labels\.search_bigrams \? \$3/);
    assert.equal(value, input);
  }
  const { filter, value } = taskSearchPredicate("x%_\\", 2);
  assert.match(filter, /lower\(instance_id\) LIKE \$2/);
  assert.match(filter, /lower\(labels.label\) LIKE \$2/);
  assert.equal(value, "%x\\%\\_\\\\%");
});

test("backfill infers identity from usable GitHub and self-hosted GitLab paths", () => {
  for (const [url, host, repository, number] of [
    ["https://github.com/org/repo/pull/001?tab=files", "github", "org/repo", 1],
    [
      "https://code.example/group/subgroup/project/-/merge_requests/2",
      "gitlab",
      "group/subgroup/project",
      2,
    ],
    ["http://gitlab.example/group/project/merge_requests/3/", "gitlab", "group/project", 3],
  ])
    assert.deepEqual(pullRequestIdentity(url), { url, host, repository, number });
  for (const url of [
    "repo#1",
    "https://github.com/org/repo/pull/0",
    "https://github.com/org/repo/pull/2147483648",
    "https://user:pass@example.test/org/repo/pull/1",
    "file:///org/repo/pull/1",
  ]) {
    assert.equal(pullRequestIdentity(url), undefined);
  }
});

test("snapshot route authenticates before JSON parsing or database access", async (t) => {
  for (const password of [undefined, "fixture-secret"]) {
    const app = fastify();
    t.after(() => app.close());
    mountPullRequestRoutes(app, null, password);
    const url = "/api/internal/pull-requests";
    const post = (headers, payload = "not JSON") =>
      app.inject({ method: "POST", url, headers, payload });
    if (!password) {
      const unavailable = await post({});
      assert.equal(unavailable.statusCode, 503);
      assert.deepEqual(unavailable.json(), { error: "snapshot ingestion disabled" });
      continue;
    }
    assert.equal((await post({})).statusCode, 403);
    assert.equal((await post({ authorization: "Bearer fixture-wrong!" })).statusCode, 403);
    const authorized = { authorization: `Bearer ${password}` };
    for (const headers of [
      { origin: "https://dashboard.test" },
      { "sec-fetch-site": "same-origin" },
    ]) {
      assert.equal((await post({ ...authorized, ...headers })).statusCode, 403);
    }
    const invalid = await post(authorized);
    assert.equal(invalid.statusCode, 400);
    assert.deepEqual(invalid.json(), { error: "invalid PR/MR snapshot" });
    assert.equal((await post(authorized, "x".repeat(65537))).statusCode, 413);
  }
});
