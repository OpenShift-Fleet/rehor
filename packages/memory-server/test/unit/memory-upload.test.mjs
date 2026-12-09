import assert from "node:assert/strict";
import { test } from "node:test";
import fastify from "fastify";
import { mountMemoryRoutes } from "../../dist/memory-routes.js";

function mount(t, password) {
  const app = fastify();
  t.after(() => app.close());
  mountMemoryRoutes(app, undefined, undefined, password);
  return (payload, headers) =>
    app.inject({
      method: "POST",
      url: "/api/memories/upload",
      headers: { "content-type": "application/json", ...headers },
      payload,
    });
}

for (const [label, password] of [
  ["unset", undefined],
  ["empty", ""],
]) {
  test(`upload is hidden before parsing with an ${label} password`, async (t) => {
    const upload = mount(t, password);
    const response = await upload("not JSON", { authorization: "Bearer test-password" });
    assert.equal(response.statusCode, 404);
    assert.deepEqual(response.json(), { error: "not found" });
  });
}

test("upload rejects missing, wrong-length and same-length wrong bearer values before parsing", async (t) => {
  const upload = mount(t, "test-password");
  for (const headers of [
    {},
    { authorization: "Bearer short" },
    { authorization: "Bearer test-passworX" },
  ]) {
    const response = await upload("not JSON", headers);
    assert.equal(response.statusCode, 403);
    assert.deepEqual(response.json(), { error: "forbidden" });
  }
});

test("authorized uploads can exceed the default body limit but cannot exceed 64 MiB", async (t) => {
  const upload = mount(t, "test-password");
  const authorization = "Bearer test-password";
  const payload = '{"memories":[]}';
  const bulk = await upload(payload.padEnd(1024 ** 2 + 1), { authorization });
  assert.equal(bulk.statusCode, 200);
  assert.deepEqual(bulk.json(), { uploaded: 0, errors: [] });

  // Reject on the declared size without allocating a 64 MiB body in the test.
  const oversized = await upload(payload, {
    authorization,
    "content-length": String(64 * 1024 ** 2 + 1),
  });
  assert.equal(oversized.statusCode, 413);
});
