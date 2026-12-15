import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { validateGet } from "../contract/openapi.mjs";
import { api } from "./client.mjs";

const writes = process.env.CONTRACT_WRITES === "1";
const snapshotPath = "/api/internal/pull-requests";
const get = (path, query = {}, status = 200) =>
  api("GET", `${path}?${new URLSearchParams(query)}`, status);
const tasks = (query, status) => get("/api/tasks", query, status);
const runs = (query, status) => get("/api/cycle-runs", query, status);
const ids = (response) => response.items.map(({ id }) => id);

async function fixture(t) {
  assert.ok(process.env.DATABASE_URL, "DATABASE_URL is required for write scenarios");
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  t.after(async () => {
    try {
      await db.query("DELETE FROM cycle_runs WHERE instance_id = 'search-cycle-fixture'");
      await db.query("DELETE FROM tasks WHERE external_key LIKE 'SEARCH-FIXTURE-%'");
    } finally {
      await db.end();
    }
  });
  async function task(
    key,
    {
      source = "jira",
      title = "",
      status = "in_progress",
      repo = "",
      instance,
      summary,
      metadata = {},
      artifacts = [],
      url,
    } = {},
  ) {
    const {
      rows: [{ id }],
    } = await db.query(
      `INSERT INTO tasks (external_key, source_type, title, status, repo, instance_id, summary, metadata, artifacts, source_url)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [
        `SEARCH-FIXTURE-${key}`,
        source,
        title,
        status,
        repo,
        instance,
        summary,
        JSON.stringify(metadata),
        JSON.stringify(artifacts),
        url,
      ],
    );
    return id;
  }
  return { db, task };
}

test("task search counts across pages and intersects scope before returning stable results", {
  skip: !writes,
}, async (t) => {
  const { db, task } = await fixture(t);
  const { rows } =
    await db.query(`INSERT INTO tasks (external_key, source_type, title, instance_id, status, created_at, last_addressed)
     SELECT 'SEARCH-FIXTURE-PAGE-' || n, 'jira', 'Unique quasar marker',
       CASE WHEN n % 2 = 0 THEN 'search-alpha' ELSE 'search-beta' END,
       CASE WHEN n <= 60 THEN 'done'::task_status ELSE 'archived'::task_status END,
       '2001-01-01', '2001-01-01' FROM generate_series(1, 122) n RETURNING id`);
  const find = (params = {}) => tasks({ q: " qUASAR MARKER ", ...params });
  const active = { status: "done", exclude_status: "archived", instance_id: "search-alpha" };
  assert.equal((await find()).total, 122);
  assert.equal((await find(active)).total, 30);
  assert.equal((await find({ ...active, status: "archived" })).total, 0);
  assert.equal((await find({ status: "archived", instance_id: "search-alpha" })).total, 31);
  const archive = await find({ status: "archived", offset: 60 });
  assert.equal(archive.total, 62);
  assert.deepEqual(ids(archive), [rows[61].id, rows[60].id]);
  const archiveFirst = rows
    .slice(-20)
    .reverse()
    .map(({ id }) => id);
  assert.deepEqual(ids(await find({ status: "archived" })), archiveFirst);
  const archiveScope = { status: "archived", offset: 25, instance_id: "search-alpha" };
  assert.deepEqual(ids(await find(archiveScope)), ids(await tasks(archiveScope)));
  assert.deepEqual(await find({ ...active, offset: 30 }), {
    items: [],
    total: 30,
    limit: 20,
    offset: 30,
  });
  const first = rows[0].id;
  assert.deepEqual(ids(await tasks({ task_id: first })), [first]);
  assert.equal((await find({ task_id: first, instance_id: "search-alpha" })).total, 0);
  assert.equal((await tasks({ task_id: first, status: "archived" })).total, 0);
  const fields = await task("FIELDS", {
    source: "github",
    title: "İzmir ΚΟΣΜΟΣ İN ΟΣ 🪷a literal %_ \\ symbols",
    summary: "summary-only comet",
    repo: "unique/org/repo",
    instance: "review-bot-fixture",
  });
  for (const q of [
    "İzmir",
    "ΚΟΣΜΟΣ",
    "İN",
    "ΟΣ",
    "🪷a",
    "%_",
    "literal %_",
    "\\ symbols",
    "summary-only comet",
    "unique/org/repo",
    "REVIEW-BOT-FIXTURE",
    "SEARCH-FIXTURE-FIELDS",
  ]) {
    assert.deepEqual(ids(await tasks({ q, task_id: fields })), [fields], q);
  }
  assert.equal((await tasks({ q: "FIELDS İzmir" })).total, 0);
  for (const q of ["", "🪷", "x".repeat(201), "aa\0b"]) {
    assert.deepEqual(await tasks({ q }, 400), {
      error: "q must contain 2 to 200 characters and no NUL",
    });
  }
  for (const query of [{ limit: 0 }, { limit: "bad" }, { offset: -1 }]) {
    assert.deepEqual(await tasks(query, 400), {
      error: "limit must be positive and offset nonnegative integers",
    });
  }
  for (const query of [{ status: "invalid" }, { exclude_status: "invalid" }]) {
    assert.deepEqual(await tasks(query, 400), { error: "unsupported task status" });
  }
  for (const task_id of ["", 0, "2147483648"]) {
    assert.deepEqual(await tasks({ task_id }, 400), {
      error: "task_id must be a positive task ID",
    });
  }
});

test("search query can use the task trigram and literal bigram indexes", {
  skip: !writes,
}, async (t) => {
  const { searchTasks } = await import("../../dist/task-search.js");
  const { db, task } = await fixture(t);
  const id = await task("INDEX", {
    source: "gitlab",
    title: "selective-quasarpulsar 🪷a %_ İX ΟΣ",
  });
  const client = await db.connect();
  try {
    await client.query("BEGIN; SET LOCAL enable_seqscan = off");
    for (const [query, index] of [
      ["selective-quasarpulsar", "idx_tasks_search_fields_trgm"],
      ...["🪷a", "%_", "İX", "ΟΣ"].map((q) => [q, "idx_tasks_search_bigrams"]),
    ]) {
      let plan;
      const measured = {
        async query(sql, args) {
          if (sql.startsWith("WITH matches")) {
            const { rows } = await client.query(`EXPLAIN (FORMAT JSON) ${sql}`, args);
            plan = rows[0]["QUERY PLAN"];
          }
          return client.query(sql, args);
        },
      };
      const result = await searchTasks(measured, query, [], [], "created_at", 20n, 0n);
      assert.ok(
        result.rows.some((row) => row.id === id),
        query,
      );
      assert.ok(JSON.stringify(plan).includes(index), `${query}: ${index}`);
    }
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});

test("cycle queries resolve exact older runs, separate source identities, and preserve orphan scope", {
  skip: !writes,
}, async (t) => {
  const { db, task } = await fixture(t);
  const jira = await task("CYCLE");
  const github = await task("CYCLE", { source: "github" });
  const instance_id = "search-cycle-fixture";
  const cycle = async (taskId, progress = {}) =>
    (
      await db.query(
        `INSERT INTO cycle_runs (task_id, instance_id, progress, created_at)
     VALUES ($1, $2, $3, '2001-01-01') RETURNING id`,
        [taskId, instance_id, progress],
      )
    ).rows[0].id;
  const old = await cycle(jira);
  await db.query(
    `INSERT INTO cycle_runs (task_id, instance_id, created_at)
    SELECT $1, $2, '2001-01-01' FROM generate_series(1, 51)`,
    [jira, instance_id],
  );
  const legacy = await cycle(null, { external_key: "SEARCH-FIXTURE-CYCLE" });
  const gitRun = await cycle(github);
  const orphan = await cycle(null, { external_key: "ORPHAN-KEY" });
  const idle = await cycle(null);
  const history = await runs({ task_id: jira, instance_id });
  assert.equal(history.total, 53);
  assert.equal(history.items[0].id, legacy);
  assert.ok(!ids(history).includes(old));
  assert.deepEqual(ids(await runs({ task_id: jira, run_id: old, instance_id, limit: 1 })), [old]);
  assert.deepEqual(ids(await runs({ run_id: old, instance_id: "other" })), []);
  assert.deepEqual(ids(await runs({ task_id: github, instance_id })), [gitRun]);
  assert.deepEqual(ids(await runs({ task_id: "none", external_key: "ORPHAN-KEY", instance_id })), [
    orphan,
  ]);
  assert.deepEqual(ids(await runs({ task_id: "none", external_key: "", instance_id })), [idle]);
  assert.deepEqual(ids(await runs({ external_key: "%_", instance_id })), []);
  const groups = (await get("/api/cycle-runs/by-task", { instance_id })).items;
  assert.deepEqual(
    groups
      .filter((g) => g.task_id !== null)
      .map((g) => [g.task_id, g.source_type, g.cycle_count])
      .sort(),
    [
      [jira, "jira", 53],
      [github, "github", 1],
    ].sort(),
  );
  for (const invalid of ["", "0", "-1", "abc", "2147483648"]) {
    for (const field of ["task_id", "run_id"]) {
      assert.deepEqual(await runs({ [field]: invalid }, 400), {
        error: "task_id and run_id must be positive integers (task_id also accepts none)",
      });
    }
  }
});

function snapshot(key, changes = {}) {
  return {
    external_key: `SEARCH-FIXTURE-${key}`,
    source_type: "jira",
    host: "github",
    repository: "search-fixture/project",
    number: 1,
    url: "https://github.com/search-fixture/project/pull/1",
    labels: ["awaiting-fixture-review"],
    ...changes,
  };
}
const authorized = () => {
  assert.ok(
    process.env.PR_SNAPSHOT_WRITE_TOKEN,
    "PR_SNAPSHOT_WRITE_TOKEN is required for snapshot scenarios",
  );
  return { authorization: `Bearer ${process.env.PR_SNAPSHOT_WRITE_TOKEN}` };
};
const write = (body, status = 200) => api("POST", snapshotPath, status, body, authorized());

test("snapshots validate before writes, replace complete labels, and reject detached or cross-task replay", {
  skip: !writes,
}, async (t) => {
  const { db, task } = await fixture(t);
  const pr = snapshot("OWNER");
  const metadata = { prs: [{ url: pr.url }] };
  const id = await task("OWNER", { metadata });
  await task("CONFLICT", { metadata });
  await task("NOT-REFERENCED");
  const { rows: before } = await db.query("SELECT * FROM tasks WHERE id = $1", [id]);
  if (process.env.UPLOAD_MEMORY_PASSWORD) {
    await api("POST", snapshotPath, 403, pr, {
      authorization: `Bearer ${process.env.UPLOAD_MEMORY_PASSWORD}`,
    });
  }
  const labels = ["awaiting-fixture-review", "bug", "bug", "İzmir", "ΚΟΣΜΟΣ", "İN", "ΟΣ", "İ%_"];
  assert.deepEqual(await write({ ...pr, labels }), { updated: true });
  const second = snapshot("OWNER", {
    number: 2,
    url: "https://github.com/search-fixture/project/pull/2",
    labels: [labels[0]],
  });
  await db.query("UPDATE tasks SET metadata = $2 WHERE id = $1", [
    id,
    { prs: [{ url: pr.url }, { url: second.url }] },
  ]);
  await write(second);
  for (const q of labels) assert.deepEqual(ids(await tasks({ q, task_id: id })), [id], q);
  await db.query("UPDATE tasks SET metadata = $2 WHERE id = $1", [id, metadata]);
  assert.deepEqual((await db.query("SELECT * FROM tasks WHERE id = $1", [id])).rows, before);
  for (const changes of [
    { labels: undefined },
    { labels: null },
    { labels: [""] },
    { labels: [3] },
    { labels: Array(101).fill("label") },
    { labels: ["l".repeat(501)] },
    { host: "other" },
    { number: "1" },
    { number: 0 },
    { number: 2147483648 },
    { repository: "bare" },
    { repository: "org/../repo" },
    { repository: "org//repo" },
    { url: "file:///path" },
    { url: "https://user:password@example.test/org/repo/pull/1" },
    { title: "x".repeat(2001) },
    { state: "x".repeat(51) },
    { is_draft: "true" },
    { unexpected: true },
  ])
    await write({ ...pr, ...changes }, 400);
  assert.deepEqual(ids(await tasks({ q: labels[0], task_id: id })), [id]);
  for (const [key, status] of [
    ["MISSING", 404],
    ["NOT-REFERENCED", 409],
    ["CONFLICT", 409],
  ]) {
    await write(snapshot(key), status);
  }
  await write({ ...pr, labels: ["ready-to-merge-fixture"] });
  assert.equal((await tasks({ q: labels[0], task_id: id })).total, 0);
  assert.deepEqual(ids(await tasks({ q: "ready-to-merge-fixture", task_id: id })), [id]);
  await write({ ...pr, labels: [] });
  assert.equal((await tasks({ q: "ready-to-merge-fixture", task_id: id })).total, 0);
  await write(pr);
  await db.query("UPDATE tasks SET metadata = '{}' WHERE id = $1", [id]);
  assert.equal((await tasks({ q: labels[0], task_id: id })).total, 0);
  await write(pr, 409);
  await write(snapshot("CONFLICT"));
});

test("declared aliases, artifacts, source URLs, and self-hosted MR variants establish ownership", {
  skip: !writes,
}, async (t) => {
  const { db, task } = await fixture(t);
  const fixtures = [
    ["ALIAS", {}, { metadata: { prs: [{ repo: "project", number: "1" }] } }, "metadata = '{}'"],
    [
      "ARTIFACT",
      {},
      { artifacts: [{ type: "pull_request", url: snapshot("").url }] },
      "artifacts = '[]'",
    ],
    ["DIRECT", {}, { url: `${snapshot("").url}/?tab=files` }, "source_url = NULL"],
    [
      "GITLAB",
      {
        host: "gitlab",
        repository: "org/sub/project",
        url: "https://code.example/org/sub/project/-/merge_requests/1",
      },
      {
        metadata: { mrs: [{ url: "https://code.example/org/sub/project/merge_requests/1#notes" }] },
      },
      "metadata = '{}'",
    ],
  ];
  for (const [key, changes, declaration, detach] of fixtures) {
    const id = await task(key, declaration);
    const pr = snapshot(key, changes);
    await write(pr);
    assert.deepEqual(ids(await tasks({ q: pr.labels[0], task_id: id })), [id]);
    await db.query(`UPDATE tasks SET ${detach} WHERE id = $1`, [id]);
    assert.equal((await tasks({ q: pr.labels[0], task_id: id })).total, 0);
    await write(pr, 409);
  }
});

test("snapshot labels count code points and reject NUL before changing the snapshot", {
  skip: !writes,
}, async (t) => {
  const { db, task } = await fixture(t);
  const pr = snapshot("LABEL-LENGTH");
  const id = await task("LABEL-LENGTH", { metadata: { prs: [{ url: pr.url }] } });
  const label = "🪷".repeat(500);
  assert.deepEqual(await write({ ...pr, labels: [label], title: "before" }), { updated: true });
  for (const invalid of [`${label}a`, "bad\0label"]) {
    assert.deepEqual(await write({ ...pr, labels: [invalid], title: "after" }, 400), {
      error: "invalid PR/MR snapshot",
    });
  }
  assert.deepEqual(
    (
      await db.query(
        `SELECT title, label FROM pull_requests JOIN pull_request_labels ON id = pull_request_id WHERE task_id = $1`,
        [id],
      )
    ).rows,
    [{ title: "before", label }],
  );
});

test("snapshot races and failed writes preserve consistent ownership and label sets", {
  skip: !writes,
}, async (t) => {
  const { db, task } = await fixture(t);
  const pr = snapshot("ATOMIC");
  const id = await task("ATOMIC", { metadata: { prs: [{ url: pr.url }] } });
  await write({ ...pr, title: "before" });
  // Force a database-only error after the upsert and delete to check rollback.
  await db.query(`ALTER TABLE pull_request_labels ADD CONSTRAINT scenario_reject_label
    CHECK (label <> 'fixture-rejected-by-db')`);
  try {
    await write({ ...pr, title: "after", labels: ["fixture-rejected-by-db"] }, 500);
  } finally {
    await db.query("ALTER TABLE pull_request_labels DROP CONSTRAINT scenario_reject_label");
  }
  const { rows } = await db.query(
    `SELECT title, label FROM pull_requests JOIN pull_request_labels ON id = pull_request_id WHERE task_id = $1`,
    [id],
  );
  assert.deepEqual(rows, [{ title: "before", label: pr.labels[0] }]);
  await Promise.all([
    write({ ...pr, labels: ["fixture-A1", "fixture-A2"] }),
    write({ ...pr, labels: ["fixture-B1", "fixture-B2"] }),
  ]);
  const winningLabels = (
    await db.query(
      `SELECT label FROM pull_requests JOIN pull_request_labels ON id = pull_request_id WHERE task_id = $1 ORDER BY label`,
      [id],
    )
  ).rows.map(({ label }) => label);
  assert.ok(["fixture-A1,fixture-A2", "fixture-B1,fixture-B2"].includes(winningLabels.join(",")));
  const lock = await db.connect();
  let replay;
  try {
    await lock.query("BEGIN");
    await lock.query("UPDATE tasks SET metadata = '{}' WHERE id = $1", [id]);
    replay = write(pr, 409);
    // Wait for the live writer to hit the task row lock, not an arbitrary delay.
    const deadline = Date.now() + 2000;
    while (
      !(
        await db.query(
          `SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%task_references_pr%FOR SHARE%'`,
        )
      ).rowCount
    ) {
      assert.ok(Date.now() < deadline, "snapshot writer did not wait on the task update");
      await delay(10);
    }
    await lock.query("COMMIT");
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
    await replay;
  }
  assert.equal((await tasks({ q: pr.labels[0], task_id: id })).total, 0);
});

test("startup upgrades the pre-search schema and preserves populated data on re-run", {
  skip: !writes,
}, async () => {
  const { initPool } = await import("../../dist/db.js");
  const dbName = `rehor_search_upgrade_${process.pid}`;
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  const url = new URL(process.env.DATABASE_URL);
  url.pathname = `/${dbName}`;
  const seeded = new pg.Client({ connectionString: url.href });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${dbName}`);
    try {
      await seeded.connect();
      // Pinned verbatim from 3809efee:memory-server/bot_memory_server/schema.sql.
      await seeded.query(
        await readFile(new URL("../fixtures/pre-search-schema.sql", import.meta.url), "utf8"),
      );
      await seeded.query(`INSERT INTO tasks (external_key, source_type, title, status, archived_at, metadata, artifacts)
        VALUES ('UPGRADE-1', 'jira', 'Existing quasar work', 'in_progress', NULL,
            '{"prs":[{"url":"https://github.com/org/project/pull/1"}]}', '[]'),
          ('UPGRADE-2', 'jira', 'Other work', 'archived', '2001-01-01T00:00:00Z', '{}',
            '[{"type":"merge_request","url":"https://code.example/org/sub/project/-/merge_requests/2"}]');
        INSERT INTO cycle_runs (task_id, progress, input_prompt)
        SELECT id, jsonb_build_object('external_key', external_key), 'existing prompt' FROM tasks`);
      const tasksWithoutBigrams = async () =>
        (
          await seeded.query(
            "SELECT to_jsonb(t) - 'search_bigrams' AS task FROM tasks t ORDER BY id",
          )
        ).rows.map(({ task }) => task);
      const cycles = async () => (await seeded.query("SELECT * FROM cycle_runs ORDER BY id")).rows;
      const originalTasks = await tasksWithoutBigrams();
      const originalCycles = await cycles();
      assert.deepEqual(
        (
          await seeded.query(`SELECT to_regclass('pull_requests') AS prs,
          to_regclass('pull_request_labels') AS labels, to_regclass('search_backfills') AS markers`)
        ).rows,
        [{ prs: null, labels: null, markers: null }],
      );

      await (await initPool(url.href)).end();
      assert.deepEqual(await tasksWithoutBigrams(), originalTasks);
      assert.deepEqual(await cycles(), originalCycles);
      const cached = (await seeded.query("SELECT * FROM pull_requests ORDER BY id")).rows;
      assert.deepEqual(
        cached.map(({ task_id, host, repository, number, url }) => ({
          task_id,
          host,
          repository,
          number,
          url,
        })),
        [
          {
            task_id: originalTasks[0].id,
            host: "github",
            repository: "org/project",
            number: 1,
            url: "https://github.com/org/project/pull/1",
          },
          {
            task_id: originalTasks[1].id,
            host: "gitlab",
            repository: "org/sub/project",
            number: 2,
            url: "https://code.example/org/sub/project/-/merge_requests/2",
          },
        ],
      );
      assert.deepEqual(
        (
          await seeded.query(
            "SELECT search_bigrams ? 'qu' AS task_is_searchable FROM tasks ORDER BY id",
          )
        ).rows,
        [{ task_is_searchable: true }, { task_is_searchable: false }],
      );
      assert.equal((await seeded.query("SELECT label FROM pull_request_labels")).rowCount, 0);
      const marker = (await seeded.query("SELECT * FROM search_backfills")).rows;
      assert.deepEqual(
        marker.map(({ name }) => name),
        ["pull-request-identities-v1"],
      );

      const { rows: labels } = await seeded.query(
        `INSERT INTO pull_request_labels (pull_request_id, label)
        VALUES ($1, '🪷a') RETURNING *`,
        [cached[0].id],
      );
      assert.deepEqual(labels[0].search_bigrams, { "🪷a": true });
      await seeded.query(`INSERT INTO tasks (external_key, source_type, metadata)
        VALUES ('UPGRADE-LATER', 'jira', '{"prs":[{"url":"https://github.com/org/project/pull/3"}]}');
        -- Simulate an older trigger attached to the wrong column.
        DROP TRIGGER prune_detached_pull_requests ON tasks;
        CREATE TRIGGER prune_detached_pull_requests AFTER UPDATE OF title ON tasks
          FOR EACH ROW EXECUTE FUNCTION prune_detached_pull_requests();`);
      const tasksBeforeRestart = (await seeded.query("SELECT * FROM tasks ORDER BY id")).rows;
      await (await initPool(url.href)).end();
      assert.deepEqual(
        (await seeded.query("SELECT * FROM tasks ORDER BY id")).rows,
        tasksBeforeRestart,
      );
      assert.deepEqual(await cycles(), originalCycles);
      assert.deepEqual((await seeded.query("SELECT * FROM search_backfills")).rows, marker);
      assert.deepEqual(
        (await seeded.query("SELECT * FROM pull_requests ORDER BY id")).rows,
        cached,
      );
      assert.deepEqual((await seeded.query("SELECT * FROM pull_request_labels")).rows, labels);

      await seeded.query("UPDATE tasks SET metadata = '{}' WHERE id = $1", [originalTasks[0].id]);
      assert.deepEqual((await seeded.query("SELECT * FROM pull_requests")).rows, [cached[1]]);
      assert.equal((await seeded.query("SELECT label FROM pull_request_labels")).rowCount, 0);
    } finally {
      await seeded.end();
      await admin.query(`DROP DATABASE ${dbName}`);
    }
  } finally {
    await admin.end();
  }
});

test("grouped search ranks literal matches and navigates to Jira, labels and bots within the shared cap", {
  skip: !writes,
}, async (t) => {
  const { db, task } = await fixture(t);
  const q = "quasar-fixture";
  const instance = `search-group-${q} instance`;
  const other = `search-group-${q} other`;
  await db.query("INSERT INTO bot_instances (instance_id) VALUES ($1), ($2)", [instance, other]);
  t.after(async () => {
    const cleanup = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await cleanup.connect();
    try {
      await cleanup.query("DELETE FROM bot_instances WHERE instance_id = ANY($1)", [
        [instance, other],
      ]);
    } finally {
      await cleanup.end();
    }
  });
  const pr = snapshot("GROUP-EXACT", {
    labels: [q, `${q}-prefix`, `contains-${q}`, "not-matched", "%_"],
    title: "Change review workflow",
  });
  const exact = await task("GROUP-EXACT", {
    title: q,
    instance,
    status: "archived",
    metadata: { prs: [{ url: pr.url }] },
  });
  const prefix = await task("GROUP-PREFIX", { title: `${q} prefix`, instance });
  const substring = await task("GROUP-SUBSTRING", { summary: `mentions ${q}`, instance });
  await task("GROUP-NOT-JIRA", { title: q, source: "github", instance });
  await task("GROUP-OTHER", { title: q, instance: other });
  await write(pr);
  const find = (params, status) =>
    api("GET", `/api/search?${new URLSearchParams(params)}`, status ?? 200);
  const scope = [
    ["q", q.toUpperCase()],
    ["instance_id", instance],
  ];
  const result = await find(scope);
  validateGet("/api/search", 200, result);
  assert.deepEqual(
    result.groups.map(({ type }) => type),
    ["jira_issue", "pr_label", "bot"],
  );
  assert.equal(result.has_more, false);
  const [jira, labels, bots] = result.groups.map(({ items }) => items);
  assert.deepEqual(
    jira.map(({ id }) => Number(id)),
    [exact, prefix, substring],
  );
  assert.deepEqual(jira[2].matched_fields, ["summary"]);
  assert.equal(jira[0].url, `/instances/${encodeURIComponent(instance)}/archived?task_id=${exact}`);
  assert.deepEqual(labels[0].labels, [q, `${q}-prefix`, `contains-${q}`]);
  assert.equal(labels[0].url, pr.url);
  assert.equal(labels[0].title, "Change review workflow");
  assert.equal(bots[0].url, `/instances/${encodeURIComponent(instance)}/tasks`);
  assert.equal((await find({ q })).groups.find(({ type }) => type === "bot").items.length, 2);
  assert.deepEqual(
    (await find({ q: "%_", type: "pr_label", instance_id: instance })).groups[0].items[0].labels,
    ["%_"],
  );
  const limited = await find([...scope, ["limit", "3"]]);
  assert.deepEqual(
    limited.groups.map(({ items }) => items.length),
    [1, 1, 1],
  );
  assert.deepEqual(
    limited.groups.map(({ has_more }) => has_more),
    [true, false, false],
  );
  assert.equal(limited.has_more, true);
  await db.query(
    `INSERT INTO tasks (external_key, source_type, title, instance_id)
    SELECT 'SEARCH-FIXTURE-GROUP-CAP-' || n, 'jira', 'grouped cap fixture', $1
    FROM generate_series(1, 60) n`,
    [instance],
  );
  const defaultCap = await find({ q: "grouped cap fixture" });
  assert.equal(defaultCap.groups[0].items.length, 30);
  assert.equal(defaultCap.has_more, true);
  const hardCap = await find({ q: "grouped cap fixture", limit: "50" });
  assert.equal(hardCap.groups[0].items.length, 50);
  assert.equal(hardCap.has_more, true);
  const selected = await find([...scope, ["type", "bot"], ["type", "pr_label"], ["type", "bot"]]);
  assert.deepEqual(
    selected.groups.map(({ type }) => type),
    ["pr_label", "bot"],
  );
  assert.deepEqual(await find({ q: "unlikely-search-fixture.no-results" }), {
    groups: [],
    has_more: false,
  });
  for (const params of [
    {},
    { q: " x " },
    { q: "x".repeat(201) },
    { q: "aa\0bb" },
    { q, type: "memory" },
    { q, limit: "0" },
    { q, limit: "51" },
    { q, limit: "2.5" },
    { q, instance_id: "" },
  ]) {
    assert.equal(typeof (await find(params, 400)).error, "string");
  }
});
