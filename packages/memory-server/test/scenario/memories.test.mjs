import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mainUrl, readonlyUrl } from "../contract/urls.mjs";
import { api, connect, subscribe } from "./client.mjs";

const path = "/api/memories";
const indexing = {
  title: "PostgreSQL indexing",
  content: "Use pgvector cosine distance to rank nearest embeddings.",
  category: "learning",
  repo: "org/db",
  external_key: "not-a-jira-key",
  tags: ["pgvector", "pgvector", "database"],
  metadata: { nested: [1, { value: null }], ["__proto__"]: { data: true } },
};
const cake = {
  title: "Cherry cake",
  content: "🍒".repeat(201),
  category: "learning",
  repo: "org/db",
  tags: ["pgvector"],
  source_type: "",
};
const vacuum = {
  title: "PostgreSQL vacuum",
  content: "Update PostgreSQL planner statistics with VACUUM ANALYZE.",
  category: "learning",
  repo: "org/db",
  tags: ["pgvector"],
  source_type: "github",
  external_key: "42",
};
const expectedStored = (memory, fields = {}) => ({
  repo: null,
  external_key: null,
  source_type: null,
  tags: [],
  metadata: {},
  ...memory,
  ...fields,
  id: "<id>",
  created_at: "<timestamp>",
});
const restMemory = (memory) => ({
  ...memory,
  created_at: memory.created_at.replace(/Z$/, "+00:00"),
});
const memoryRoutes = (query = "") => api("GET", `${path}${query}`);
const mapRoutes = () => api("GET", `${path}/embeddings`);

function point({ id, title, content, category, repo, tags }, x = 0, y = 0, z = 0) {
  return { id, title, content: [...content].slice(0, 200).join(""), category, repo, tags, x, y, z };
}

describe("memory scenarios", { skip: process.env.CONTRACT_WRITES !== "1" }, () => {
  let mcp, events, first, second, third;
  before(async () => {
    mcp = await connect();
    events = await subscribe((type) => type.startsWith("memory_"));
  });
  after(async () => {
    events?.close();
    await mcp?.close();
  });

  async function tool(name, args, wrapped = false) {
    const result = await mcp.call(`memory_${name}`, args, 10000);
    assert.equal(result.isError, false, JSON.stringify(result.content));
    const value = wrapped ? result.structuredContent.result : result.structuredContent;
    assert.deepEqual(
      result.content.map(({ type, text }) => [type, JSON.parse(text)]),
      Array.isArray(value) && !value.length ? [] : [["text", value]],
    );
    assert.deepEqual(result._meta, wrapped ? { fastmcp: { wrap_result: true } } : undefined);
    return value;
  }

  async function toolError(name, args, message) {
    const result = await mcp.call(`memory_${name}`, args);
    assert.equal(result.isError, true);
    assert.equal(result.content[0].type, "text");
    if (message instanceof RegExp) assert.match(result.content[0].text, message);
    else assert.equal(result.content[0].text, `Error calling tool 'memory_${name}': ${message}`);
  }

  async function store(memory, fields) {
    const stored = await tool("store", memory);
    assert.ok(Number.isInteger(stored.id) && stored.id > 0);
    assert.match(stored.created_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{6})?Z$/);
    assert.deepEqual(
      { ...stored, id: "<id>", created_at: "<timestamp>" },
      expectedStored(memory, fields),
    );
    await events.expect("memory_stored", {
      id: stored.id,
      title: stored.title,
      category: stored.category,
    });
    return stored;
  }

  test("embedding map exactly matches Python with two, one or no rows", async () => {
    const newest = {
      id: -1,
      category: "projection",
      repo: null,
      title: "Newest preset",
      content: "First",
      tags: [],
    };
    const oldest = {
      id: -2,
      category: "projection",
      repo: null,
      title: "Oldest preset",
      content: "Second",
      tags: ["projection"],
    };
    assert.deepEqual(await mapRoutes(), [
      point(newest, -1, 1),
      point(oldest, 0.9999998807907104, -1),
    ]);
    assert.deepEqual(await api("GET", `${path}/-1`), {
      ...newest,
      metadata: {},
      external_key: null,
      source_type: null,
      created_at: "2025-01-02T03:04:06+00:00",
    });
    assert.deepEqual(await api("GET", `${path}/-2`), {
      ...oldest,
      metadata: null,
      external_key: null,
      source_type: null,
      created_at: "2025-01-02T03:04:05+00:00",
    });
    for (const [id, expected] of [
      [-1, [point(oldest)]],
      [-2, []],
    ]) {
      assert.deepEqual(await api("DELETE", `${path}/${id}`), { deleted: true, id });
      await events.expect("memory_deleted", { id });
      assert.deepEqual(await mapRoutes(), expected);
    }
  });

  test("MCP writes preserve fields and general map preserves rows", async () => {
    assert.deepEqual(await tool("list"), { items: [], total: 0, limit: 20, offset: 0 });
    assert.deepEqual(await tool("search", { query: "missing" }, true), []);
    await toolError("store", { title: "missing" }, /^Invalid arguments for tool 'memory_store':/);
    first = await store(indexing, { source_type: "jira" });
    second = await store(cake);
    third = await store(vacuum);
    assert.deepEqual(await api("GET", `${path}/${first.id}`), restMemory(first));
    assert.deepEqual(
      (await mapRoutes()).map(({ x, y, z, ...row }) => {
        assert.ok([x, y, z].every((value) => Number.isFinite(value) && Math.abs(value) <= 1));
        return { ...row, x: 0, y: 0, z: 0 };
      }),
      [point(third), point(second), point(first)],
    );
  });

  test("list and pgvector search apply category, repo and tag filters, order and limits", async () => {
    // Identical content, outside one filter each: omitting any predicate changes results.
    await store({ ...indexing, category: "other" }, { source_type: "jira" });
    await store({ ...indexing, repo: "org/other" }, { source_type: "jira" });
    await store({ ...indexing, tags: ["database"] }, { source_type: "jira" });
    const filter = { category: "learning", repo: "org/db", tag: "pgvector" };
    const query = new URLSearchParams(filter);
    assert.deepEqual(await tool("list", { ...filter, limit: "1", offset: "+1" }), {
      items: [second],
      total: 3,
      limit: 1,
      offset: 1,
    });
    assert.deepEqual(await memoryRoutes(`?${query}&limit=1&offset=1`), {
      items: [restMemory(second)],
      total: 3,
      limit: 1,
      offset: 1,
    });
    assert.deepEqual(await tool("list", { ...filter, limit: 500 }), {
      items: [third, second, first],
      total: 3,
      limit: 100,
      offset: 0,
    });
    assert.deepEqual(await memoryRoutes(`?repo=ignored&${query}&limit=500`), {
      items: [third, second, first].map(restMemory),
      total: 3,
      limit: 500,
      offset: 0,
    });
    assert.deepEqual(await memoryRoutes("?repo=&limit=0"), {
      items: [],
      total: 6,
      limit: 0,
      offset: 0,
    });
    assert.deepEqual(await api("GET", "/api/tags"), ["database", "pgvector"]);

    const q = "PostgreSQL pgvector cosine distance";
    // Compare only the final digits loosely: ONNX and PyTorch differ slightly.
    const mcpFound = await tool("search", { ...filter, query: q, limit: "2" }, true);
    const scores = [0.70816355, 0.28899409];
    assert.deepEqual(
      mcpFound.map(({ similarity, ...memory }, i) => {
        assert.ok(
          Math.abs(similarity - scores[i]) <= 0.000005,
          `Unexpected similarity: ${similarity}`,
        );
        return memory;
      }),
      [first, third],
    );
    query.set("q", q);
    assert.deepEqual(await memoryRoutes(`/search?${query}&limit=2`), [
      { ...restMemory(first), similarity: 0.7082 },
      { ...restMemory(third), similarity: 0.289 },
    ]);
    assert.deepEqual(await tool("search", { query: q, limit: 0 }, true), []);
    assert.equal((await tool("search", { query: q }, true)).length, 5);
    assert.equal((await memoryRoutes(`/search?${new URLSearchParams({ q })}`)).length, 6);
  });

  test("REST and MCP distinguish missing rows, bad queries and deletion events", async () => {
    assert.deepEqual(await api("GET", `${path}/search?q=ignored&q=`, 400), {
      error: "missing ?q= parameter",
    });
    for (const [method, suffix] of [
      ["GET", "?limit=bad"],
      ["GET", "?limit=-1"],
      ["GET", "?offset=-1"],
      ["GET", "/bad"],
      ["DELETE", "/bad"],
      ["GET", "/search?q=x&limit=bad"],
    ]) {
      assert.equal(await api(method, `${path}${suffix}`, 500), "Internal Server Error");
    }
    await toolError("list", { limit: -1 }, "LIMIT must not be negative");
    await toolError("list", { offset: -1 }, "OFFSET must not be negative");
    assert.deepEqual(await tool("delete", { id: String(first.id) }), {
      id: first.id,
      deleted: true,
    });
    await events.expect("memory_deleted", { id: first.id });
    await toolError("delete", { id: first.id }, `Memory ${first.id} not found`);
    const spelling = `00${first.id}`;
    assert.deepEqual(await api("GET", `${path}/${spelling}`, 404), {
      error: `Memory ${spelling} not found`,
    });
    assert.deepEqual(await api("DELETE", `${path}/${second.id}`), { id: second.id, deleted: true });
    await events.expect("memory_deleted", { id: second.id });
    assert.deepEqual(await api("DELETE", `${path}/${second.id}`, 404), {
      error: `Memory ${second.id} not found`,
    });
  });

  test("memory route redirects and method errors match the served API", async () => {
    const get = (suffix, method = "GET") =>
      fetch(new URL(`${path}${suffix}`, mainUrl), {
        method,
        redirect: "manual",
        signal: AbortSignal.timeout(3000),
      });
    const slash = await get("/search/?q=query");
    assert.equal(slash.status, 307);
    assert.equal(slash.headers.get("location"), new URL(`${path}/search?q=query`, mainUrl).href);
    assert.equal(await slash.text(), "");
    const wrongMethod = await get("/search", "PATCH");
    assert.equal(wrongMethod.status, 405);
    assert.deepEqual(wrongMethod.headers.get("allow").split(", ").sort(), ["GET", "HEAD"]);
    assert.equal(await wrongMethod.text(), "Method Not Allowed");
    assert.equal(await api("GET", `${path}/upload`, 500), "Internal Server Error");
    assert.equal(await api("DELETE", `${path}/search`, 500), "Internal Server Error");
  });

  test("bulk upload checks password before JSON, deduplicates per identity and reports row errors", async () => {
    const secret = process.env.UPLOAD_MEMORY_PASSWORD;
    const upload = (status, body, headers) => api("POST", `${path}/upload`, status, body, headers);
    if (!secret) {
      assert.deepEqual(await upload(404, "not JSON"), { error: "not found" });
      return;
    }
    assert.deepEqual(await upload(403, "not JSON"), { error: "forbidden" });
    assert.deepEqual(await upload(403, "not JSON", { authorization: `bearer ${secret}` }), {
      error: "forbidden",
    });
    const headers = { authorization: `Bearer ${secret}`, "content-type": "text/plain" };
    assert.equal(await upload(500, "not JSON", headers), "Internal Server Error");
    assert.deepEqual(await upload(200, { memories: null }, headers), { uploaded: 0, errors: [] });
    const uploaded = {
      category: "upload",
      title: "Import",
      content: "First import",
      repo: null,
      tags: ["import"],
      metadata: { from: "backup" },
      external_key: "any-key",
      source_type: "",
    };
    const secondImport = {
      ...uploaded,
      repo: "org/other",
      external_key: null,
      tags: null,
      metadata: null,
    };
    const result = await upload(
      200,
      {
        memories: [
          { ...uploaded, id: -99, created_at: "ignored" },
          { ...uploaded, content: 123 },
          { category: "upload", content: "no title" },
          { ...uploaded, title: "Wrong content type", content: 123 },
          { ...uploaded, title: "Null content", content: null },
          secondImport,
        ],
      },
      headers,
    );
    assert.equal(result.uploaded, 2);
    const [dupe, missing, invalid, notNull] = result.errors;
    assert.equal(result.errors.length, 4);
    assert.deepEqual(dupe, { index: 1, title: "Import", reason: "duplicate" });
    assert.deepEqual(missing, { index: 2, reason: "missing field: 'title'" });
    // Drivers use different wording for malformed upload row values.
    assert.deepEqual(invalid, { index: 3, title: "Wrong content type", reason: invalid.reason });
    assert.match(invalid.reason, /str/);
    assert.deepEqual(notNull, { index: 4, title: "Null content", reason: notNull.reason });
    assert.match(
      notNull.reason,
      /^null value in column "content" of relation "memories" violates not-null constraint\nDETAIL: {2}Failing row contains /,
    );
    assert.deepEqual(await upload(200, { memories: [uploaded] }, headers), {
      uploaded: 0,
      errors: [{ index: 0, title: "Import", reason: "duplicate" }],
    });
    const { items, total } = await memoryRoutes("?category=upload");
    assert.equal(total, 2);
    const [latest, earliest] = items;
    for (const [row, original, overrides] of [
      [earliest, uploaded, { source_type: "jira" }],
      [latest, secondImport, { tags: [], metadata: {}, source_type: null }],
    ]) {
      assert.ok(Number.isInteger(row.id) && row.id > 0);
      assert.match(row.created_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{6})?\+00:00$/);
      assert.deepEqual(
        { ...row, id: "<id>", created_at: "<timestamp>" },
        expectedStored(original, overrides),
      );
      await events.expect("memory_stored", {
        id: row.id,
        title: row.title,
        category: row.category,
      });
    }
  });

  test("readonly port hides every team-memory route even with the correct key", async () => {
    assert.ok(process.env.READONLY_API_KEY);
    const headers = { "x-api-key": process.env.READONLY_API_KEY };
    for (const [method, route] of [
      ["POST", "/mcp"],
      ["GET", path],
      ["GET", `${path}/search?q=q`],
      ["GET", `${path}/embeddings`],
      ["GET", `${path}/1`],
      ["DELETE", `${path}/1`],
      ["POST", `${path}/upload`],
      ["GET", "/api/tags"],
    ]) {
      const response = await fetch(new URL(route, readonlyUrl), {
        method,
        headers,
        signal: AbortSignal.timeout(3000),
      });
      assert.equal(response.status, 404, `${method} ${route}`);
      assert.deepEqual(await response.json(), { error: "not found" });
    }
  });
});
