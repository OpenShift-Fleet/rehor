import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyTaskOutcome } from "../../dist/outcome-classifier.js";
import { outcomeArtifact, outcomeEvidence } from "../../dist/outcome-models.js";
import { canonicalRepositories } from "../../dist/outcome-repositories.js";

const key = "WORK-1";
const fact = (resolution, fields = {}) => ({
  source: "provider",
  reference: key,
  resolution,
  disposition: "finished",
  reason: "Observed result",
  ...fields,
});
const decide = (evidence, artifacts = []) =>
  classifyTaskOutcome(
    artifacts,
    evidence.map((item) => outcomeEvidence.parse(item)),
    key,
  );

for (const [name, evidence, decision, reason] of [
  ["no evidence", [], "inconclusive", "insufficient_evidence"],
  ["accepted no-op", [fact("accepted", { disposition: "no-op" })], "accepted", "Observed result"],
  [
    "unknown beats accepted",
    [fact("accepted"), fact("unknown")],
    "inconclusive",
    "Observed result",
  ],
  [
    "rejected beats unknown and takes first nonempty matching reason",
    [
      fact("unknown"),
      fact("rejected", { reason: "" }),
      fact("rejected", { reason: "No delivery" }),
      fact("rejected"),
    ],
    "rejected",
    "No delivery",
  ],
  [
    "task source obsolescence beats rejected",
    [
      fact("rejected"),
      fact("unknown", {
        reference: `https://example.test/issue/${key}/`,
        disposition: " ObSoLeTe ",
        reason: "Duplicate task",
      }),
    ],
    "obsolete",
    "Duplicate task",
  ],
  [
    "unrelated obsolescence does not obsolete the task",
    [fact("accepted", { reference: `other-${key}`, disposition: "obsolete" })],
    "accepted",
    "Observed result",
  ],
]) {
  test(`classify: ${name}`, () => {
    assert.deepEqual(decide(evidence), {
      decision,
      confidence: decision === "inconclusive" ? "inconclusive" : "conclusive",
      reason,
      artifacts: [],
    });
  });
}

test("supersession follows ID/URL aliases and leaves caller artifacts unchanged", () => {
  const url = "https://forge.test/org/repo/pull/1";
  const artifacts = [
    { type: "pull_request", id: "legacy", url },
    { type: "pull_request", id: "other-alias", url },
    { type: "pull_request", id: "new", supersedes: ["other-alias", "other-alias"] },
  ];
  const result = decide(
    [
      fact("rejected", { reference: "legacy" }),
      fact("unknown", { reference: url }),
      fact("accepted", { reference: "new" }),
    ],
    artifacts,
  );
  assert.equal(result.decision, "accepted");
  assert.deepEqual(result.artifacts, [
    { ...artifacts[0], artifactState: "obsolete" },
    { ...artifacts[1], artifactState: "obsolete" },
    artifacts[2],
  ]);
  assert.equal(artifacts[0].artifactState, undefined);
});

test("only agent and automation comments are ignored; state always counts", () => {
  for (const authorType of ["agent", "automation"]) {
    assert.equal(
      decide([fact("rejected", { authorType, kind: "comment" })]).reason,
      "insufficient_evidence",
    );
    assert.equal(decide([fact("rejected", { authorType })]).decision, "rejected");
  }
  for (const authorType of ["human", "workflow", null]) {
    assert.equal(decide([fact("rejected", { authorType, kind: "comment" })]).decision, "rejected");
  }
});

test("outcome input normalizes evidence aliases and artifact extras without coercing nested records", () => {
  const item = fact("accepted");
  assert.deepEqual(outcomeEvidence.parse({ ...item, author_type: "human" }), {
    ...item,
    authorType: "human",
    kind: "state",
  });
  for (const fields of [
    { authorType: null, author_type: null },
    { kind: "review" },
    { extra: true },
  ]) {
    assert.equal(outcomeEvidence.safeParse({ ...item, ...fields }).success, false);
  }
  const artifact = JSON.parse(
    '{"type":"pr","id":null,"url":null,"unused":null,"__proto__":{"state":null}}',
  );
  assert.deepEqual(
    outcomeArtifact.parse(artifact),
    JSON.parse('{"type":"pr","supersedes":[],"__proto__":{"state":null}}'),
  );
  assert.equal(outcomeArtifact.safeParse({ type: "pr", id: 41 }).success, false);
});

const pr = "https://github.test/inferred/app.git/pulls/2?target=wrong#fork";
for (const [name, fallback, artifacts, expected] of [
  [
    "decoded GitLab subgroups",
    null,
    [{ url: "https://gitlab.test/group%2Fsub%2Fapp/-/merge_requests/12" }],
    ["group/sub/app"],
  ],
  [
    "Unicode path with query and fragment",
    null,
    [
      {
        url: " https://gitlab.test/gr%C3%BCppe%2F%E5%BA%94%E7%94%A8.git/-/merge_requests/1?x=/wrong/repo#fragment ",
      },
    ],
    ["grüppe/应用"],
  ],
  [
    "legacy GitLab path and decode only once",
    null,
    [{ url: "https://gitlab.test/group%252Fapp/merge_requests/3" }],
    ["group%2Fapp"],
  ],
  [
    "malformed percent, UTF-8 and NUL",
    null,
    [{ url: "https://gitlab.test/group%ZZ/%E2%82%FF%00app/-/merge_requests/3" }],
    ["group%ZZ/���app"],
  ],
  [
    "URL beats ambiguous fork",
    null,
    [{ url: pr, repo: "fork/app", headRepo: "fork/app" }],
    ["inferred/app"],
  ],
  [
    "explicit base beats URL and fork",
    null,
    [{ url: pr, repo: "fork/app", headRepo: "fork/app", baseRepo: " /upstream/app.git/ " }],
    ["upstream/app"],
  ],
  [
    "trimmed duplicate URLs keep strongest, then latest",
    null,
    [
      { url: pr, targetRepo: "old/app" },
      { url: ` ${pr} `, canonical_repo: "latest/app" },
      { url: pr },
    ],
    ["latest/app"],
  ],
  [
    "typed IDs deduplicate independently of type",
    null,
    [
      { type: "pr", id: "1", repo: "old/app" },
      { type: "pr", id: "1", targetRepo: "new/app" },
      { type: "mr", id: "1", repo: "group/app" },
    ],
    ["group/app", "new/app"],
  ],
  [
    "unidentified artifacts stay independent and repos deduplicate",
    null,
    [{ id: "1", repo: "z/app" }, { id: "1", repo: "a/app" }, { repo: "/z/app.git/" }],
    ["a/app", "z/app"],
  ],
  [
    "legacy fallback ignores ambiguous source and malformed extras",
    " \t/fallback/app.git/\n",
    [null, "wrong", { repo: "fork/app", source_project: "fork/app" }],
    ["fallback/app"],
  ],
  [
    "blank aliases and Unicode whitespace",
    null,
    [{ base_repo: " / ", target_project: "\u2003/组/app.git/\u00a0" }],
    ["组/app"],
  ],
  ["empty fallback", " / .git/ ", [], []],
]) {
  test(`normalize: ${name}`, () =>
    assert.deepEqual(canonicalRepositories(fallback, artifacts), expected));
}
