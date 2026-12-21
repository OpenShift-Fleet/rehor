import assert from "node:assert/strict";
import test from "node:test";
import { PreflightHttpError } from "../dist/shared/http.js";
import {
  createMemoryServerClient,
  MemoryAuthRejectedError,
  normalizeMemoryBaseUrl,
} from "../dist/shared/memory-server.js";

const jsonResponse = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const recordingFetch = (handler) => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return handler({ url, init, calls });
  };
  return { fetch, calls };
};

test("normalizeMemoryBaseUrl strips one /mcp suffix and trailing slashes", () => {
  assert.equal(
    normalizeMemoryBaseUrl("http://memory-server:8080/mcp"),
    "http://memory-server:8080",
  );
  assert.equal(
    normalizeMemoryBaseUrl("http://memory-server:8080/mcp/"),
    "http://memory-server:8080",
  );
  assert.equal(normalizeMemoryBaseUrl("http://localhost:8080"), "http://localhost:8080");
  assert.equal(normalizeMemoryBaseUrl("http://localhost:8080/"), "http://localhost:8080");
  // One strip only, like the Python helper.
  assert.equal(normalizeMemoryBaseUrl("https://host/mcp/mcp"), "https://host/mcp");
});

test("memory client sends a bearer token only when one is configured", async () => {
  const withToken = recordingFetch(() => jsonResponse({ items: [] }));
  const tokenized = createMemoryServerClient({
    baseUrl: "http://memory:8080",
    token: "synthetic-secret",
    fetch: withToken.fetch,
  });
  await tokenized.getTasks();
  assert.equal(withToken.calls[0].init.headers.Authorization, "Bearer synthetic-secret");

  // No token configured → no Authorization header (credentials are injected
  // configuration, never read from the environment).
  const bare = recordingFetch(() => jsonResponse({ items: [] }));
  const anonymous = createMemoryServerClient({ baseUrl: "http://memory:8080", fetch: bare.fetch });
  await anonymous.getTasks();
  assert.equal(bare.calls[0].init.headers.Authorization, undefined);
});

test("memory client queries active tasks with the Python helper's URL", async () => {
  const { fetch, calls } = recordingFetch(() =>
    jsonResponse({ items: [{ external_key: "REHOR-1" }] }),
  );
  const client = createMemoryServerClient({ baseUrl: "http://memory:8080", fetch });
  const tasks = await client.getTasks();
  assert.deepEqual(tasks, [{ external_key: "REHOR-1" }]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://memory:8080/api/tasks?exclude_status=archived&limit=50");
});

// --- paused exclusion from the agent-facing listing (REHOR-289) ---

test("getTasks filters paused tasks client-side after the fetch", async () => {
  // The server applies only the first exclude_status value, so paused is
  // filtered client-side: the query still sends exclude_status=archived
  // alone, and paused rows never reach the listing (or its state cache).
  const items = [
    { external_key: "REHOR-1", status: "in_progress" },
    { external_key: "REHOR-2", status: "paused", paused_reason: "waiting on humans" },
    { external_key: "REHOR-3", status: "done" },
  ];
  const state = new Map();
  const { fetch, calls } = recordingFetch(() => jsonResponse({ items }));
  const client = createMemoryServerClient({
    baseUrl: "http://memory:8080",
    fetch,
    state: {
      get: (key) => state.get(key),
      set: (key, value) => state.set(key, value),
    },
  });
  const tasks = await client.getTasks();
  assert.deepEqual(tasks, [
    { external_key: "REHOR-1", status: "in_progress" },
    { external_key: "REHOR-3", status: "done" },
  ]);
  assert.equal(calls[0].url, "http://memory:8080/api/tasks?exclude_status=archived&limit=50");
  // The cached listing is the filtered one — later getTasks callers in
  // the same run never see the paused task either.
  assert.deepEqual(await client.getTasks(), tasks);
  assert.deepEqual(state.get("tasks"), tasks);
});

test("getTasks filters runner-paused rows: a lingering paused_reason pauses the task", async () => {
  // Incident shape (REHOR-289, nxtcm ui-config / FCN-861): a pause written
  // through the task_update tool set paused_reason while the status stayed
  // 'in_progress'. Such a row must not reach the agent-facing listing —
  // the status-based exclusion alone would pass it through and preflights
  // would keep re-offering the "paused" task every cycle.
  const items = [
    { external_key: "REHOR-1", status: "in_progress" },
    {
      external_key: "FCN-861",
      status: "in_progress",
      paused_reason: "CT/E2E blocked: Chromium headless shell revision 1234 missing",
    },
    { external_key: "REHOR-3", status: "done" },
  ];
  const { fetch } = recordingFetch(() => jsonResponse({ items }));
  const client = createMemoryServerClient({ baseUrl: "http://memory:8080", fetch });
  const tasks = await client.getTasks();
  assert.deepEqual(tasks, [
    { external_key: "REHOR-1", status: "in_progress" },
    { external_key: "REHOR-3", status: "done" },
  ]);
  // The all-status key lookup still resolves the row for dedup.
  assert.deepEqual(await client.getTaskByKey("FCN-861"), items[1]);
});

test("getTaskByKey still resolves paused tasks — the all-status dedup lookup", async () => {
  const items = [
    { external_key: "REHOR-1", status: "in_progress" },
    { external_key: "REHOR-2", status: "paused", paused_reason: "waiting on humans" },
  ];
  const { fetch } = recordingFetch(() => jsonResponse({ items }));
  const client = createMemoryServerClient({ baseUrl: "http://memory:8080", fetch });
  // Existence/dedup checks must see paused tasks so the key is never
  // re-registered as a duplicate.
  assert.deepEqual(await client.getTaskByKey("REHOR-2"), items[1]);
  assert.equal(await client.getTaskByKey("REHOR-404"), undefined);
});

test("getActiveTasks stays paused-free and unchanged", async () => {
  const items = [{ external_key: "REHOR-2", status: "paused", paused_reason: "x" }];
  // The per-status queries are trusted server-side; the fake honors the
  // status filter like the real endpoint does.
  const { fetch } = recordingFetch(({ url }) => {
    const status = new URL(url).searchParams.get("status");
    const filtered = status === null ? items : items.filter((task) => task.status === status);
    return jsonResponse({ items: filtered, total: filtered.length });
  });
  const client = createMemoryServerClient({
    baseUrl: "http://memory:8080",
    instanceId: "test-instance",
    fetch,
  });
  assert.deepEqual(await client.getActiveTasks(), []);
});

test("memory client appends instance_id when an instance is configured", async () => {
  const { fetch, calls } = recordingFetch(() => jsonResponse({ items: [] }));
  const client = createMemoryServerClient({
    baseUrl: "http://memory:8080/mcp",
    instanceId: "devbot-pilot",
    fetch,
  });
  await client.getTasks();
  assert.equal(
    calls[0].url,
    "http://memory:8080/api/tasks?exclude_status=archived&limit=50&instance_id=devbot-pilot",
  );
});

test("memory client tolerates responses without items", async () => {
  const client = createMemoryServerClient({
    baseUrl: "http://memory:8080",
    fetch: async () => jsonResponse({}),
  });
  assert.deepEqual(await client.getTasks(), []);
});

test("memory client caches tasks per client instance — one fetch per run", async () => {
  const { fetch, calls } = recordingFetch(() =>
    jsonResponse({ items: [{ external_key: "REHOR-1" }, { external_key: "REHOR-2" }] }),
  );
  const client = createMemoryServerClient({ baseUrl: "http://memory:8080", fetch });
  assert.equal((await client.getTasks()).length, 2);
  assert.equal((await client.getTasks()).length, 2);
  assert.equal(calls.length, 1);
});

test("memory client queries capacity with the repeated exclude_status keys", async () => {
  const { fetch, calls } = recordingFetch(() => jsonResponse({ items: [] }));
  const client = createMemoryServerClient({ baseUrl: "http://memory:8080", fetch });
  const capacity = await client.getCapacity();
  assert.deepEqual(capacity, { active: 0, max: 10 });
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    "http://memory:8080/api/tasks?exclude_status=archived&exclude_status=done&exclude_status=paused&limit=50",
  );
});

test("memory client counts only active statuses toward capacity", async () => {
  const items = [
    { status: "in_progress" },
    { status: "pr_open" },
    { status: "pr_changes" },
    { status: "paused" },
    { status: "done" },
    { status: "needs_review" },
    {},
  ];
  const client = createMemoryServerClient({
    baseUrl: "http://memory:8080",
    fetch: async () => jsonResponse({ items }),
  });
  assert.deepEqual(await client.getCapacity(), { active: 3, max: 10 });
});

test("memory client caches capacity separately from tasks", async () => {
  const { fetch, calls } = recordingFetch(() =>
    jsonResponse({ items: [{ status: "in_progress" }] }),
  );
  const client = createMemoryServerClient({ baseUrl: "http://memory:8080", fetch });
  await client.getTasks();
  await client.getCapacity();
  await client.getCapacity();
  assert.equal(calls.length, 2);
});

test("memory client rejects authenticated requests instead of returning empty", async () => {
  for (const status of [401, 403]) {
    const client = createMemoryServerClient({
      baseUrl: "http://memory:8080",
      token: "rejected-token",
      fetch: async () => new Response("denied", { status }),
    });
    await assert.rejects(
      () => client.getTasks(),
      (error) => {
        assert.ok(error instanceof MemoryAuthRejectedError);
        assert.ok(error instanceof PreflightHttpError);
        assert.equal(error.status, status);
        assert.equal(error.message, `authenticated request rejected (${status})`);
        return true;
      },
    );
  }
});

test("memory client treats other failures as execution errors and retries on the next call", async () => {
  let failures = 2;
  const client = createMemoryServerClient({
    baseUrl: "http://memory:8080",
    fetch: async () => {
      if (failures > 0) {
        failures -= 1;
        return new Response("down", { status: 503 });
      }
      return jsonResponse({ items: [{ external_key: "REHOR-1" }] });
    },
  });
  await assert.rejects(
    () => client.getTasks(),
    (error) => {
      assert.ok(error instanceof PreflightHttpError);
      assert.ok(!(error instanceof MemoryAuthRejectedError));
      assert.equal(error.status, 503);
      return true;
    },
  );
  // A failed fetch is never cached as an empty task list.
  await assert.rejects(() => client.getTasks());
  assert.deepEqual(await client.getTasks(), [{ external_key: "REHOR-1" }]);
});

// --- Bot Memory MCP task documents (FastMCP wire shapes) ---

/**
 * A fake Bot Memory MCP endpoint: initialize normally issues an mcp-session-id,
 * notifications/initialized is acknowledged with 202, and every tools/call
 * replies with the registered wire result. The fixtures copy the Python
 * FastMCP server's content/structuredContent shapes byte for byte.
 */
const mcpEndpoint = (
  tools,
  { protocolVersion, hasSession = true } = { protocolVersion: "2025-03-26" },
) => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ path: new URL(url).pathname, init });
    if (init.method === "DELETE") return new Response(null, { status: 200 });
    const request = JSON.parse(init.body);
    if (request.method === "initialize")
      return Response.json(
        {
          jsonrpc: "2.0",
          id: request.id,
          result: {
            protocolVersion,
            capabilities: {},
            serverInfo: { name: "memory", version: "1" },
          },
        },
        { headers: hasSession ? { "mcp-session-id": "test-session" } : {} },
      );
    if (request.method === "notifications/initialized") return new Response(null, { status: 202 });
    return Response.json({
      jsonrpc: "2.0",
      id: request.id,
      result: tools[request.params.name],
    });
  };
  const toolCalls = () =>
    calls
      .map(({ init }) => (init.body ? JSON.parse(init.body) : undefined))
      .filter((request) => request?.method === "tools/call");
  return { fetch, calls, toolCalls };
};

test("memory listing validates MCP results and closes the session on failure", async () => {
  const mcp = mcpEndpoint({
    memory_list: { structuredContent: { items: [{ id: 7, content: "tracked", tags: [null] }] } },
  });
  const client = createMemoryServerClient({
    baseUrl: "https://memory.example/mcp",
    fetch: mcp.fetch,
  });
  await assert.rejects(client.listMemories("watchduty", 10), /Invalid memory listing/);
  assert.deepEqual(
    mcp.toolCalls().map(({ params }) => params),
    [{ name: "memory_list", arguments: { tag: "watchduty", limit: 10 } }],
  );
  assert.equal(mcp.calls.at(-1).init.method, "DELETE");
  assert.ok(mcp.calls.every(({ path }) => path === "/mcp"));
});

test("memory deletion accepts numeric IDs and propagates MCP tool errors", async () => {
  const mcp = mcpEndpoint({ memory_delete: { isError: true } });
  const client = createMemoryServerClient({
    baseUrl: "https://memory.example/mcp",
    fetch: mcp.fetch,
  });
  await assert.rejects(client.deleteMemory("7invalid"), /Invalid memory ID/);
  assert.deepEqual(mcp.calls, []);
  await assert.rejects(client.deleteMemory("7"), /Bot Memory memory_delete call failed/);
  assert.deepEqual(
    mcp.toolCalls().map(({ params }) => params),
    [{ name: "memory_delete", arguments: { id: 7 } }],
  );
  assert.equal(mcp.calls.at(-1).init.method, "DELETE");
});

const descriptor = { id: 7, name: "planner-plan-v1", revision: 3 };
const document = {
  id: 7,
  name: "planner-plan-v1",
  revision: 3,
  external_key: "REHOR-1",
  source_type: "jira",
  data: { schema_version: 1 },
};

test("getTaskDocument resolves undefined for FastMCP's text-less empty list", async () => {
  // The incident shape: FastMCP 3.4.11 sends no text content at all for an
  // empty list — content: [] plus the wrapped structuredContent — which the
  // client read as "returned no JSON content" on every scan of a task that
  // predates the durable document store.
  const mcp = mcpEndpoint({
    task_document_list: {
      content: [],
      structuredContent: { result: [] },
      _meta: { fastmcp: { wrap_result: true } },
      isError: false,
    },
  });
  const client = createMemoryServerClient({ baseUrl: "http://memory:8080", fetch: mcp.fetch });
  assert.equal(await client.getTaskDocument("REHOR-1", "planner-plan-v1"), undefined);
  // The descriptor miss stops at the list call, and every post-initialize
  // request rides the issued session over the /mcp endpoint.
  assert.deepEqual(
    mcp.toolCalls().map((request) => request.params.name),
    ["task_document_list"],
  );
  assert.deepEqual(mcp.toolCalls()[0].params.arguments, {
    external_key: "REHOR-1",
    source_type: "jira",
  });
  for (const call of mcp.calls.slice(1)) {
    assert.equal(call.path, "/mcp");
    assert.equal(call.init.headers["mcp-session-id"], "test-session");
  }
});

for (const [protocolVersion, hasSession] of [
  ["2025-11-25", true],
  ["2025-06-18", false],
  ["2025-03-26", true],
  ["2024-11-05", true],
]) {
  test(`getTaskDocument uses negotiated MCP ${protocolVersion}${hasSession ? "" : " without a session ID"}`, async () => {
    const mcp = mcpEndpoint(
      {
        task_document_list: {
          content: [{ type: "text", text: JSON.stringify([descriptor]) }],
          structuredContent: { result: [descriptor] },
          isError: false,
        },
        task_document_get: {
          content: [{ type: "text", text: JSON.stringify(document) }],
          structuredContent: document,
          isError: false,
        },
      },
      { protocolVersion, hasSession },
    );
    const client = createMemoryServerClient({ baseUrl: "http://memory:8080", fetch: mcp.fetch });
    assert.deepEqual(await client.getTaskDocument("REHOR-1", "planner-plan-v1"), document);
    assert.deepEqual(
      mcp.toolCalls().map((request) => request.params.name),
      ["task_document_list", "task_document_get"],
    );
    assert.deepEqual(
      mcp.calls.map(({ init }) => [
        init.body ? JSON.parse(init.body).method : init.method,
        new Headers(init.headers).get("mcp-protocol-version"),
      ]),
      [
        ["initialize", null],
        ["notifications/initialized", protocolVersion],
        ["tools/call", protocolVersion],
        ["tools/call", protocolVersion],
        ...(hasSession ? [["DELETE", protocolVersion]] : []),
      ],
    );
    assert.equal(JSON.parse(mcp.calls[0].init.body).params.protocolVersion, "2025-11-25");
  });
}

for (const [label, protocolVersion, error] of [
  ["unsupported", "2099-01-01", /initialize result has an unsupported protocolVersion/],
  ["missing", undefined, /initialize result has a missing or invalid protocolVersion/],
  ["empty", "", /initialize result has a missing or invalid protocolVersion/],
  ["non-string", 42, /initialize result has a missing or invalid protocolVersion/],
]) {
  test(`getTaskDocument rejects ${label} MCP protocolVersion before any follow-up request`, async () => {
    const mcp = mcpEndpoint({}, { protocolVersion });
    const client = createMemoryServerClient({ baseUrl: "http://memory:8080", fetch: mcp.fetch });
    await assert.rejects(() => client.getTaskDocument("REHOR-1", "planner-plan-v1"), error);
    assert.equal(mcp.calls.length, 1);
    assert.equal(JSON.parse(mcp.calls[0].init.body).method, "initialize");
  });
}

test("text content that is not JSON still fails closed", async () => {
  const mcp = mcpEndpoint({
    task_document_list: { content: [{ type: "text", text: "not JSON" }], isError: false },
  });
  const client = createMemoryServerClient({ baseUrl: "http://memory:8080", fetch: mcp.fetch });
  await assert.rejects(
    () => client.getTaskDocument("REHOR-1", "planner-plan-v1"),
    /Bot Memory task_document_list returned invalid JSON content/,
  );
});

test("a tool result with neither text nor structuredContent still fails closed", async () => {
  const mcp = mcpEndpoint({
    task_document_list: { content: [], isError: false },
  });
  const client = createMemoryServerClient({ baseUrl: "http://memory:8080", fetch: mcp.fetch });
  await assert.rejects(
    () => client.getTaskDocument("REHOR-1", "planner-plan-v1"),
    /Bot Memory task_document_list returned no JSON content/,
  );
});

test("structuredContent result: null unwraps to null, not a transport failure", async () => {
  // FastMCP emits the same text-less shape for None outputs. The unwrap
  // resolves the wrapped null so the listing validation fails closed on the
  // shape — never with the incident's "no JSON content" transport error.
  const mcp = mcpEndpoint({
    task_document_list: {
      content: [],
      structuredContent: { result: null },
      _meta: { fastmcp: { wrap_result: true } },
      isError: false,
    },
  });
  const client = createMemoryServerClient({ baseUrl: "http://memory:8080", fetch: mcp.fetch });
  await assert.rejects(
    () => client.getTaskDocument("REHOR-1", "planner-plan-v1"),
    /Bot Memory returned an invalid task document listing/,
  );
});
