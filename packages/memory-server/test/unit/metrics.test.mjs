import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizePath, recordRequest, registry } from "../../dist/metrics.js";

for (const [path, expected] of [
  ["/health", "/health"],
  ["/api/tasks/001/runs/42", "/api/tasks/:id/runs/:id"],
  ["/assets/123.css", "/assets/:id.css"],
  ["/runs/abcdef12-1234-1234-1234-abcdef123456.json", "/runs/:id.json"],
  ["/runs/ABCDEF12-1234-1234-1234-ABCDEF123456", "/runs/ABCDEF12-1234-1234-1234-ABCDEF123456"],
  ["/runs/12CDEF12-1234-1234-1234-ABCDEF123456", "/runs/:idCDEF12-1234-1234-1234-ABCDEF123456"],
  ["/runs/١٢٣/𝟙", "/runs/:id/:id"],
  ["/runs/v2", "/runs/v2"],
]) {
  test(`normalizePath: ${path}`, () => assert.equal(normalizePath(path), expected));
}

test("request metrics use normalized paths and skip /metrics", async () => {
  recordRequest("GET", "/metrics", 404, 0);
  recordRequest("GET", "/assets/123.css", 404, 0.2);
  recordRequest("GET", "/assets/456.css", 404, 0.03);
  const output = await registry.metrics();
  assert.doesNotMatch(output, /path="\/metrics"/);
  assert.match(
    output,
    /http_requests_total\{method="GET",path="\/assets\/:id.css",code="404"\} 2\n/,
  );
  const buckets = [
    ...output.matchAll(
      /^http_request_duration_seconds_bucket\{le="([^"]+)",method="GET",path="\/assets\/:id.css"\} (\d+)$/gm,
    ),
  ];
  assert.deepEqual(
    buckets.map(([, le, count]) => [le, Number(count)]),
    [
      ["0.05", 1],
      ["0.1", 1],
      ["0.25", 2],
      ["0.5", 2],
      ["0.8", 2],
      ["1", 2],
      ["2.5", 2],
      ["5", 2],
      ["+Inf", 2],
    ],
  );
});
