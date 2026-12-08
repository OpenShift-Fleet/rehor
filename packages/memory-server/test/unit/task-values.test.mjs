import assert from "node:assert/strict";
import { test } from "node:test";
import { buildArtifacts } from "../../dist/artifacts.js";
import { parseTaskTimestamp } from "../../dist/time.js";

test("artifacts keep explicit nulls, skip missing URLs, and keep the first URL", () => {
  assert.deepEqual(
    buildArtifacts({
      related_items: [null, { url: "" }, { url: "first", name: null, type: null }],
      prs: [{ url: "first", number: 1 }, { url: "second", host: "gitlab" }, { url: "third" }],
    }),
    [
      { url: "first", name: null, type: null },
      { url: "second", name: "MR #?", type: "merge_request" },
      { url: "third", name: "PR #?", type: "pull_request" },
    ],
  );
  assert.throws(() => buildArtifacts({ related_items: null }), /'NoneType' object is not iterable/);
  assert.throws(() => buildArtifacts({ prs: [17] }), /'int' object has no attribute 'get'/);
});

test("task timestamp accepts calendar dates, local times, and minute offsets", () => {
  for (const [value, expected] of [
    ["2024-03-01", new Date(2024, 2, 1).toISOString().replace(".000Z", "Z")],
    ["20240301T12", new Date(2024, 2, 1, 12).toISOString().replace(".000Z", "Z")],
    ["2024-03-01T00:00:00.123456+01:00", "2024-02-29T23:00:00.123456Z"],
    ["20240301 000000.000Z", "2024-03-01T00:00:00Z"],
    ["2024-03-01T23:41-0030", "2024-03-02T00:11:00Z"],
    ["20240301T2341Z", "2024-03-01T23:41:00Z"],
    ["2024-03-01T23Z", "2024-03-01T23:00:00Z"],
  ]) {
    assert.equal(parseTaskTimestamp(value), expected);
  }
});

test("task timestamp separates calendar/time range errors from unsupported formats", () => {
  for (const [value, message] of [
    ["0000-03-01", "year 0 is out of range"],
    ["2024-13-01", "month must be in 1..12"],
    ["2023-02-29T00:00:00Z", "day is out of range for month"],
    ["2024-03-01T24Z", "hour must be in 0..23"],
    ["2024-03-01T12:60Z", "minute must be in 0..59"],
    ["2024-03-01T12:00:60Z", "second must be in 0..59"],
  ]) {
    assert.throws(() => parseTaskTimestamp(value), { message });
  }
  for (const value of [
    "2024-W01-1T030000Z",
    "2024W011T030000Z",
    "2024-03-01T00:00:00+01",
    "2024-03-01T00:00:00+01:30:45",
    "2024-03-01T00:00:00+013045.5",
    "2024-03-01T00:00:00,123Z",
    "2024-03-01T00:00:00.1234567Z",
    "2024-03-01T00:00.123Z",
    "2024-03-01X00:00:00Z",
    "2024-03-01T00:0000Z",
  ]) {
    assert.throws(() => parseTaskTimestamp(value), {
      message: `Invalid isoformat string: '${value}'`,
    });
  }
  assert.throws(() => parseTaskTimestamp("2024-03-01\t12"), {
    message: "Invalid isoformat string: '2024-03-01\\t12'",
  });
});
