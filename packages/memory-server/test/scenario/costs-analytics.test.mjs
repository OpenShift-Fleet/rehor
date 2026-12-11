import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { mainUrl, metricsUrl, readonlyUrl } from "../contract/urls.mjs";
import { assertRestTimestamp, request, subscribe } from "./client.mjs";

const costs = "/api/costs";
const analytics = "/api/analytics";
const stats = "/api/stats";
const scope = "instance_id=cost-analytics";

async function json(method, path, status = 200, body, headers) {
  const response = await request(method, path, body, headers);
  assert.equal(response.status, status, `${method} ${path}`);
  assert.equal(response.headers.get("content-type"), "application/json");
  return response.json();
}

async function serverError(method, path, body) {
  const response = await request(method, path, body);
  assert.equal(response.status, 500, `${method} ${path}`);
  assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(await response.text(), "Internal Server Error");
}

function normalizedCycle({ id, timestamp, ...fields }) {
  assert.ok(Number.isInteger(id) && id > 0);
  assertRestTimestamp(timestamp);
  return fields;
}

function sortBy(rows, key) {
  return [...rows].sort((a, b) => a[key].localeCompare(b[key], "en"));
}

describe("costs, analytics and stats REST scenarios", {
  skip: process.env.CONTRACT_WRITES !== "1",
}, () => {
  let db;
  before(() => {
    assert.ok(process.env.DATABASE_URL, "write scenarios need a disposable PostgreSQL database");
    db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  });
  after(() => db?.end());

  test("POST costs writes the cycle and broadcasts its complete response", async (t) => {
    const events = await subscribe((type) => type === "cycle_recorded");
    t.after(() => events.close());
    const instance_id = "scenario cost Řehoř";
    const base = { instance_id };
    const defaults = {
      ...base,
      label: "",
      session_id: "",
      num_turns: 0,
      duration_ms: 0,
      cost_usd: 0,
      cost_status: null,
      cost_incomplete: false,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      model: "",
      is_error: false,
      no_work: false,
      external_key: null,
      source_type: null,
      repo: null,
      work_type: null,
      summary: null,
    };
    assert.deepEqual(await json("POST", costs, 400, { ...base, cost_status: "estimate" }), {
      error: "Invalid cost_status",
    });
    for (const cost_usd of [1, "0"]) {
      assert.deepEqual(
        await json("POST", costs, 400, { ...base, cost_status: "unknown", cost_usd }),
        {
          error: "Unknown cost must have cost_usd = 0",
        },
      );
    }
    for (const invalid of [
      "{",
      [],
      { ...base, cost_usd: null },
      { ...base, num_turns: "2" },
      { ...base, is_error: "false" },
    ]) {
      await serverError("POST", costs, invalid);
    }

    const first = await json(
      "POST",
      costs,
      201,
      { ...base, ignored: "extra field" },
      { "content-type": "text/plain" },
    );
    assert.deepEqual(normalizedCycle(first), defaults);
    await events.expect("cycle_recorded", first);
    const busy = {
      ...base,
      label: "work",
      session_id: "session-id",
      num_turns: 5,
      duration_ms: 321,
      cost_usd: 0.1,
      cost_status: "estimated",
      cost_incomplete: "false",
      input_tokens: 11,
      output_tokens: 22,
      cache_read_tokens: 33,
      cache_write_tokens: 44,
      model: "model-id",
      is_error: true,
      no_work: false,
      external_key: "cost-key",
      source_type: "",
      repo: "org/cost",
      work_type: "new_ticket",
      summary: "Recorded a cycle",
    };
    const estimated = await json("POST", costs, 201, busy);
    assert.deepEqual(normalizedCycle(estimated), {
      ...busy,
      cost_usd: Math.fround(0.1),
      cost_incomplete: true,
      source_type: "jira",
    });
    await events.expect("cycle_recorded", estimated);
    const provider = await json("POST", costs, 201, {
      ...base,
      cost_status: "provider",
      cost_usd: true,
      input_tokens: 3.9,
      session_id: null,
      model: null,
      source_type: "manual",
      no_work: true,
      cost_incomplete: [],
    });
    assert.deepEqual(normalizedCycle(provider), {
      ...defaults,
      cost_status: "provider",
      cost_usd: 1,
      input_tokens: 3,
      session_id: null,
      model: null,
      source_type: "manual",
      no_work: true,
    });
    await events.expect("cycle_recorded", provider);
    const unknown = await json("POST", costs, 201, {
      ...base,
      cost_status: "unknown",
      cost_usd: null,
    });
    assert.deepEqual(normalizedCycle(unknown), {
      ...defaults,
      cost_status: "unknown",
      cost_incomplete: true,
    });
    await events.expect("cycle_recorded", unknown);

    const { rows } = await db.query(
      "SELECT * FROM cycles WHERE instance_id = $1 ORDER BY id DESC",
      [instance_id],
    );
    const expected = [unknown, provider, estimated, first];
    assert.deepEqual(
      rows.map((row) => ({
        ...row,
        timestamp: new Date(row.timestamp).toISOString(),
        cost_usd: Math.fround(row.cost_usd),
      })),
      expected.map((row) => ({ ...row, timestamp: new Date(row.timestamp).toISOString() })),
    );
    const saved = await json(
      "GET",
      `${costs}?days=1&instance_id=${encodeURIComponent(instance_id)}`,
    );
    assert.deepEqual(saved.items, expected);
    const totals = saved.daily.reduce((sums, { day, ...daily }) => {
      assert.match(day, /^\d{4}-\d\d-\d\d$/);
      for (const [key, value] of Object.entries(daily)) sums[key] = (sums[key] ?? 0) + value;
      return sums;
    }, {});
    assert.equal(totals.total_cost, 1.1);
    assert.deepEqual(
      { ...totals, total_cost: undefined },
      {
        total_cost: undefined,
        cycles: 4,
        input_tokens: 14,
        output_tokens: 22,
        cache_read: 33,
        cache_write: 44,
        total_duration: 321,
        total_turns: 5,
        idle_cycles: 1,
        error_cycles: 1,
        estimated_cycles: 1,
        incomplete_cycles: 2,
      },
    );
  });

  test("costs filters the ordered items and groups all matching rows by UTC day even with a limit", async () => {
    const unbounded = `${costs}?instance_id=absent&${scope}&days=-1&from=2025-01-01`;
    const url = `${unbounded}&limit=0&limit=%2B2`;
    const { items, daily } = await json("GET", url);
    assert.deepEqual(
      items.map(({ timestamp, cost_usd }) => [timestamp, cost_usd]),
      [
        ["2025-01-03T07:00:00+00:00", 0.1875],
        ["2025-01-03T06:00:00+00:00", 0.0625],
      ],
    );
    assert.deepEqual(daily, [
      {
        day: "2025-01-03",
        cycles: 6,
        total_cost: 2.25,
        input_tokens: 0,
        output_tokens: 0,
        cache_read: 0,
        cache_write: 0,
        total_duration: 350,
        total_turns: 70,
        idle_cycles: 1,
        error_cycles: 2,
        estimated_cycles: 1,
        incomplete_cycles: 0,
      },
      {
        day: "2025-01-02",
        cycles: 1,
        total_cost: 0.5,
        input_tokens: 0,
        output_tokens: 0,
        cache_read: 0,
        cache_write: 0,
        total_duration: 10,
        total_turns: 2,
        idle_cycles: 0,
        error_cycles: 0,
        estimated_cycles: 0,
        incomplete_cycles: 0,
      },
    ]);
    assert.deepEqual(await json("GET", `${unbounded}&limit=0`), { items: [], daily });
    const all = await json("GET", unbounded);
    assert.equal(all.items.length, 7);
    const bound = await json("GET", `${costs}?${scope}&from=2025-01-03`);
    const cutoff = Date.UTC(2025, 0, 3);
    assert.deepEqual(
      bound.items,
      all.items.filter(({ timestamp }) => Date.parse(timestamp) >= cutoff),
    );
    assert.deepEqual(await json("GET", `${costs}?${scope}&days=0`), { items: [], daily: [] });
    await serverError("GET", `${costs}?limit=-1`);
    await serverError("GET", `${costs}?limit=1.5`);
  });

  test("decimal costs are summed before rounding across every cost breakdown", async () => {
    const instance_id = "cost-sum-precision";
    const external_key = "cost-sum-key";
    const repo = "org/cost-precision";
    for (const cost_usd of [1000000, 0.01]) {
      await json("POST", costs, 201, { instance_id, external_key, repo, cost_usd });
    }
    const scope = `instance_id=${instance_id}`;
    const { daily } = await json("GET", `${costs}?${scope}`);
    assert.equal(
      daily.reduce((sum, day) => sum + day.total_cost, 0),
      1000000.01,
    );
    const { summary, work_types, repos, tickets } = await json("GET", `${analytics}?${scope}`);
    assert.deepEqual(
      [summary, ...work_types, ...repos, ...tickets].map(({ total_cost }) => total_cost),
      [1000000.01, 1000000.01, 1000000.01, 1000000.01],
    );
  });

  test("analytics preserves classification, unqualified task joins, and fleet-wide resolution counts", async () => {
    const { summary, work_types, repos, tickets, feedback } = await json(
      "GET",
      `${analytics}?${scope}&days=0&from=2025-01-02`,
    );
    // The 365-day fallback is independent of the cycle instance and supplied days.
    const fleet = await json("GET", `${analytics}?instance_id=absent&days=365`);
    const short = await json("GET", `${analytics}?${scope}&days=1`);
    assert.ok(fleet.summary.tickets_resolved > short.summary.tickets_resolved);
    assert.deepEqual(summary, {
      total_cycles: 7,
      work_cycles: 5,
      idle_cycles: 1,
      error_cycles: 2,
      unique_tickets: 3,
      total_cost: 2.75,
      avg_cost_per_work_cycle: 0.45,
      avg_turns: 5,
      avg_duration_ms: 42,
      repos_touched: 3,
      tickets_resolved: fleet.summary.tickets_resolved,
    });
    assert.equal(work_types[0].category, "cve");
    assert.deepEqual(sortBy(work_types, "category"), [
      {
        category: "cve",
        cycles: 3,
        total_cost: 0.88,
        avg_cost: 0.29,
        avg_turns: 4,
        avg_duration_ms: 30,
      },
      {
        category: "error",
        cycles: 1,
        total_cost: 0.19,
        avg_cost: 0.19,
        avg_turns: 0,
        avg_duration_ms: 0,
      },
      {
        category: "idle",
        cycles: 1,
        total_cost: 0.06,
        avg_cost: 0.06,
        avg_turns: 42,
        avg_duration_ms: 110,
      },
      {
        category: "investigation",
        cycles: 1,
        total_cost: 1.25,
        avg_cost: 1.25,
        avg_turns: 10,
        avg_duration_ms: 90,
      },
      {
        category: "pr_review",
        cycles: 1,
        total_cost: 0.38,
        avg_cost: 0.38,
        avg_turns: 8,
        avg_duration_ms: 70,
      },
    ]);
    assert.deepEqual(repos, [
      { repo: "org/cycles", tickets: 2, cycles: 4, total_cost: 1.25, avg_turns: 5 },
      { repo: "org/second", tickets: 1, cycles: 1, total_cost: 1.25, avg_turns: 10 },
    ]);
    assert.deepEqual(
      tickets.map(({ total_cycles }) => total_cycles),
      [3, 3, 1, 1],
    );
    const joined = {
      external_key: "cost-shared",
      total_cycles: 3,
      impl_cycles: 1,
      review_cycles: 2,
      total_cost: 0.88,
      hours_span: 4,
    };
    assert.deepEqual(sortBy(tickets.slice(0, 2), "title"), [
      { ...joined, title: "Fix CVE", status: "archived", repo: "org/jira" },
      { ...joined, title: "Mirror issue", status: "done", repo: "org/github" },
    ]);
    const unmatched = { title: null, status: null, repo: null, total_cycles: 1, hours_span: 0 };
    assert.deepEqual(sortBy(tickets.slice(2), "external_key"), [
      {
        ...unmatched,
        external_key: "cost-investigation",
        impl_cycles: 1,
        review_cycles: 0,
        total_cost: 1.25,
      },
      {
        ...unmatched,
        external_key: "cost-single-review",
        impl_cycles: 0,
        review_cycles: 1,
        total_cost: 0.38,
      },
    ]);
    assert.deepEqual(feedback, {
      avg_review_rounds: 1,
      zero_review: 1,
      one_review: 1,
      multi_review: 1,
    });
    assert.deepEqual(short, {
      summary: {
        ...summary,
        total_cycles: 0,
        work_cycles: 0,
        idle_cycles: 0,
        error_cycles: 0,
        unique_tickets: 0,
        total_cost: 0,
        avg_cost_per_work_cycle: 0,
        avg_turns: 0,
        avg_duration_ms: 0,
        repos_touched: 0,
        tickets_resolved: short.summary.tickets_resolved,
      },
      work_types: [],
      repos: [],
      tickets: [],
      feedback: { avg_review_rounds: 0, zero_review: 0, one_review: 0, multi_review: 0 },
    });
  });

  test("date ranges include the full end day but exclude the following midnight", async () => {
    for (const withFrom of [false, true]) {
      const query = `instance_id=cost-range&to=2025-01-03${withFrom ? "&from=2025-01-02" : ""}`;
      const { items, daily } = await json("GET", `${costs}?${query}`);
      const expectedItems = [
        "2025-01-03T23:59:59+00:00",
        "2025-01-03T00:00:00+00:00",
        "2025-01-02T00:00:00+00:00",
      ];
      const expectedDaily = [
        { day: "2025-01-03", cycles: 2, total_cost: 6 },
        { day: "2025-01-02", cycles: 1, total_cost: 1 },
      ];
      if (!withFrom) {
        expectedItems.push("2025-01-01T23:59:59+00:00");
        expectedDaily.push({ day: "2025-01-01", cycles: 1, total_cost: 0.5 });
      }
      assert.deepEqual(
        items.map(({ timestamp }) => timestamp),
        expectedItems,
      );
      assert.deepEqual(
        daily.map(({ day, cycles, total_cost }) => ({ day, cycles, total_cost })),
        expectedDaily,
      );
      const { summary } = await json("GET", `${analytics}?${query}`);
      assert.equal(summary.total_cycles, withFrom ? 3 : 4);
      assert.equal(summary.total_cost, withFrom ? 7 : 7.5);
    }
  });

  test("preserves invalid date input failures, routing status codes, and the main-port boundary", async () => {
    for (const path of [costs, analytics]) {
      for (const query of ["days=bad&from=2025-01-02", "from=2025-02-29"]) {
        await serverError("GET", `${path}?${query}`);
      }
    }
    for (const path of [costs, analytics, stats]) {
      const method = path === costs ? "PUT" : "POST";
      const rejected = await request(method, path, "{");
      assert.equal(rejected.status, 405);
      assert.equal(await rejected.text(), "Method Not Allowed");
      assert.deepEqual(
        rejected.headers.get("allow").split(", ").sort(),
        path === costs ? ["GET", "HEAD", "POST"] : ["GET", "HEAD"],
      );
      const head = await request("HEAD", path);
      assert.equal(head.status, 200);
      assert.equal(await head.text(), "");
      const redirect = await fetch(new URL(`${path}/?days=3`, mainUrl), {
        redirect: "manual",
        signal: AbortSignal.timeout(3000),
      });
      assert.equal(redirect.status, 307);
      assert.equal(redirect.headers.get("location"), new URL(`${path}?days=3`, mainUrl).href);
      const hidden = await fetch(new URL(path, readonlyUrl), { signal: AbortSignal.timeout(3000) });
      assert.equal(hidden.status, 404);
    }
  });

  test("stats counts tasks and memories and preserves the literal 'unset' repo collision", async (t) => {
    const baseline = await json("GET", stats);
    t.after(async () => {
      await db.query("DELETE FROM tasks WHERE instance_id = 'cost-stats'");
      await db.query("DELETE FROM memories WHERE category = 'cost-stats'");
    });
    await db.query(`INSERT INTO tasks (external_key, source_type, status, instance_id)
      VALUES ('new-cost-stats','jira','in_progress','cost-stats'), ('done-cost-stats','jira','done','cost-stats')`);
    await db.query(`INSERT INTO memories (category, repo, title, content, embedding)
      SELECT 'cost-stats', repo, 'Stats fixture', '', array_fill(0::real, ARRAY[384])::vector
      FROM (VALUES (NULL), ('unset'), ('org/stats')) AS v(repo)`);
    assert.deepEqual(await json("GET", stats), {
      tasks: {
        ...baseline.tasks,
        in_progress: (baseline.tasks.in_progress ?? 0) + 1,
        done: baseline.tasks.done + 1,
      },
      memories: {
        total: baseline.memories.total + 3,
        by_category: { ...baseline.memories.by_category, "cost-stats": 3 },
        by_repo: {
          ...baseline.memories.by_repo,
          // GROUP BY uses the original repo column. The smaller literal 'unset'
          // group overwrites the larger NULL group in the response dictionary.
          unset: 1,
          "org/stats": 1,
        },
      },
    });
  });

  test("metrics expose lifetime DB gauge names, help, labels, and values at startup", async () => {
    const fixture = {
      cost_usd: ["USD spend", Math.fround(0.15), 0.25],
      input_tokens: ["input tokens", 66, 2],
      output_tokens: ["output tokens", 88, 3],
      cache_read_tokens: ["cache read tokens", 110, 4],
      cache_write_tokens: ["cache write tokens", 132, 5],
      cycles: ["cycle count", 2, 1],
    };
    let lines;
    const deadline = Date.now() + 3000;
    do {
      const response = await fetch(new URL("/metrics", metricsUrl), {
        signal: AbortSignal.timeout(3000),
      });
      assert.equal(response.status, 200);
      lines = (await response.text()).split("\n");
      if (
        lines.some(
          (line) => line.startsWith("devbot_db_cycles{") && line.includes('label="gauge-fixture"'),
        )
      )
        break;
      await sleep(50);
    } while (Date.now() < deadline);
    for (const [column, [help, sum, other]] of Object.entries(fixture)) {
      const name = `devbot_db_${column}`;
      assert.ok(lines.includes(`# HELP ${name} Lifetime ${help} from DB`));
      assert.ok(lines.includes(`# TYPE ${name} gauge`));
      for (const [model, label, expected] of [
        ["unknown", "gauge-fixture", sum],
        ["other-model", "gauge-other", other],
      ]) {
        const labels = [`model="${model}"`, `label="${label}"`].sort();
        const value = lines.find((line) => {
          if (!line.startsWith(`${name}{`)) return false;
          const actual = line
            .slice(name.length + 1, line.indexOf("}"))
            .split(",")
            .sort();
          return actual.length === labels.length && actual.every((value, i) => value === labels[i]);
        });
        assert.ok(
          value,
          `Missing ${name}{${labels.join(",")}}; load cost-gauges.sql before server startup`,
        );
        assert.equal(Number(value.split(" ")[1]), expected, value);
      }
    }
  });
});
