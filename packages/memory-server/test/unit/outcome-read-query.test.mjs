import assert from "node:assert/strict";
import { test } from "node:test";
import { filteredOutcomes, monthKeys, trendPeriod } from "../../dist/outcome-read-query.js";

const query = (value) => new URLSearchParams(value);

test("outcome trend months include both ends across a year boundary", () => {
  assert.deepEqual(monthKeys("2024-11-30", "2025-02-01"), [
    "2024-11",
    "2024-12",
    "2025-01",
    "2025-02",
  ]);
  assert.deepEqual(monthKeys("2024-02-29", "2024-02-29"), ["2024-02"]);
});

test("outcome trends default each missing endpoint using the UTC date", () => {
  const now = new Date("2024-03-01T00:10:00+02:00");
  assert.deepEqual(trendPeriod(query(""), now), { from: "2024-02-01", to: "2024-02-29" });
  assert.deepEqual(trendPeriod(query("to=2024-04-01"), now), {
    from: "2024-02-01",
    to: "2024-04-01",
  });
  assert.throws(
    () => trendPeriod(query("from=2024-02-01&to=2024-01-31"), now),
    /from must be on or before to/,
  );
  const onlyTo = query("to=2024-01-31");
  assert.throws(
    () => filteredOutcomes(onlyTo, trendPeriod(onlyTo, now)),
    /from must be on or before to/,
  );
});

test("outcome filters retain every repo, bind the last scalar, and use exclusive next-day bounds", () => {
  const { period, params } = filteredOutcomes(
    query("repo=org%2Fa&repo=&repo=org%2Fb&decision=nope&decision=wip&source=GitHub&to=2024-02-29"),
  );
  assert.deepEqual(period, { from: null, to: "2024-02-29" });
  assert.deepEqual(params, [["org/a", "", "org/b"], "wip", "github", "2024-03-01"]);
});
