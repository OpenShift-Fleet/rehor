import assert from "node:assert/strict";
import { test } from "node:test";
import { spec, validateGet } from "./openapi.mjs";
import { mainUrl } from "./urls.mjs";

const skip = {
  "/api/memories/search": "Requires the q query parameter.",
};

for (const [path, pathItem] of Object.entries(spec.paths)) {
  const response200 = pathItem.get?.responses["200"];
  if (!path.startsWith("/api/") || path.includes("{") || !response200) continue;
  test(`GET ${path} matches OpenAPI`, { skip: skip[path] }, async () => {
    const url = new URL(path, mainUrl);
    if (path === "/api/search") url.searchParams.set("q", "contract-grouped-search");
    const response = await fetch(url);
    assert.equal(response.status, 200);
    validateGet(path, 200, await response.json());
  });
}

// The contract job starts from an empty database; populated detail is covered by write scenarios.
const detailPath = "/api/task-outcomes/tasks/{task_id}";
test(`GET ${detailPath} 404 matches OpenAPI`, async () => {
  const response = await fetch(new URL(detailPath.replace("{task_id}", "0"), mainUrl));
  assert.equal(response.status, 404);
  validateGet(detailPath, 404, await response.json());
});

test("GET /api/search rejects a missing query per OpenAPI", async () => {
  const response = await fetch(new URL("/api/search", mainUrl));
  assert.equal(response.status, 400);
  validateGet("/api/search", 400, await response.json());
});
