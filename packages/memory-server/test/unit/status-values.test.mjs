import assert from "node:assert/strict";
import { test } from "node:test";
import { loadInstanceNavigation } from "../../dist/instance-navigation.js";

const framework = { instance_id: " Řehoř ", handle: "devbot-framework", jira_label: "hcc-ai-bot" };

test("instance navigation preserves exact IDs and omits an unspecified label", () => {
  const navigation = loadInstanceNavigation(
    JSON.stringify([framework, { instance_id: "__proto__", handle: "later" }]),
  );
  assert.deepEqual(
    [...navigation],
    [
      [" Řehoř ", { handle: "devbot-framework", jira_label: "hcc-ai-bot" }],
      ["__proto__", { handle: "later" }],
    ],
  );
  assert.equal(navigation.has("Řehoř"), false);
});

test("instance navigation disables the whole mapping on invalid or duplicate entries", () => {
  assert.equal(loadInstanceNavigation("").size, 0);
  assert.equal(loadInstanceNavigation("{").size, 0);
  for (const invalid of [
    null,
    { ...framework, handle: "different" },
    { ...framework, instance_id: "different" },
    { instance_id: "different", handle: "Invalid" },
    { instance_id: "different", handle: "invalid\n" },
    { instance_id: "\u001c", handle: "other" },
    { instance_id: "different", handle: "other", jira_label: " " },
    { instance_id: "different", handle: "other", unexpected: true },
  ]) {
    assert.equal(loadInstanceNavigation(JSON.stringify([framework, invalid])).size, 0);
  }
});
