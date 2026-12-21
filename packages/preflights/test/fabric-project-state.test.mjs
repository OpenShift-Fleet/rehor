import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { stringify } from "yaml";
import {
  catalogLocation,
  readCatalogRepositories,
} from "../dist/preflights/fabric-project-state/catalog.js";
import { fabricProjectState } from "../dist/preflights/fabric-project-state/index.js";
import {
  linkedIssues,
  planDigest,
  plannerTicketSnapshot,
  planSnapshot,
} from "../dist/preflights/fabric-project-state/plan.js";
import { currentPlannerPlan } from "../dist/preflights/fabric-project-state/planner.js";
import { stripCoordinatorUpdates } from "../dist/preflights/fabric-project-state/snapshot.js";
import { createPreflightRunContext } from "../dist/shared/run-context.js";

const instanceId = "coordinator";
const parentKey = "RHCLOUD-1";
const teamFieldId = "customfield_10001";
const controlLabel = "dev-bot-coordinator";
const implementationLabel = "implementation-bot";
const repos = { demo: { upstream: "https://github.com/org/demo.git" } };
const parkedBlockerFixture = JSON.parse(
  readFileSync(
    new URL("./fixtures/project-state-parity/parked-external-blocker.json", import.meta.url),
    "utf8",
  ),
);
const coordinatorUpdatesFixture = JSON.parse(
  readFileSync(
    new URL("./fixtures/project-state-parity/coordinator-updates.json", import.meta.url),
    "utf8",
  ),
);
const planningLabelFixture = JSON.parse(
  readFileSync(
    new URL("./fixtures/project-state-parity/planning-label-snapshot.json", import.meta.url),
    "utf8",
  ),
);
const teamScopeFixture = JSON.parse(
  readFileSync(new URL("./fixtures/project-state-parity/team-scope.json", import.meta.url), "utf8"),
);
const parent = {
  key: parentKey,
  fields: {
    summary: "Parent 🧶",
    description: null,
    status: { name: "New" },
    labels: [],
    [teamFieldId]: null,
  },
};
const ticket = (number, extra = {}) => ({
  key: `RHCLOUD-${number}`,
  fields: {
    parent: { key: parentKey },
    [teamFieldId]: { id: "team-1" },
    summary: `Ticket ${number}`,
    description: null,
    updated: null,
    priority: null,
    issuetype: null,
    status: { name: "New" },
    labels: ["phase:01"],
    issuelinks: [],
    assignee: null,
    customfield_10020: null,
    ...extra,
  },
});
const control = ticket(2, {
  labels: [controlLabel, "repo:demo", `${controlLabel}:active`],
  [teamFieldId]: { id: "team-1" },
});
const handedOff = ticket(3, { labels: ["repo:demo", "phase:01", implementationLabel] });
const blockedByOtherTeam = ticket(5, {
  issuelinks: [{ type: { name: "Blocks" }, inwardIssue: { key: "RHCLOUD-9" } }],
});
const adf = (type, value) => ({
  type: "doc",
  version: 1,
  content: [{ type, content: [{ type: "text", text: value }] }],
});

test("an approved refinement still matches after Jira auto-links a ticket reference", () => {
  const original = ticket(3, { description: "Original scope", labels: ["repo:demo", "phase:01"] });
  const document = plannerTaskDocument([original]);
  Object.assign(document.data.plan.tickets[0], {
    action: "refine",
    summary: "Refined scope",
    description: "See RHCLOUD-12.",
  });
  const issue = ticket(3, {
    summary: "Refined scope",
    description: {
      type: "doc",
      version: 1,
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "See " },
            {
              type: "text",
              text: "RHCLOUD-12",
              marks: [{ type: "link", attrs: { href: "https://jira.example/browse/RHCLOUD-12" } }],
            },
            { type: "text", text: "." },
          ],
        },
      ],
    },
    labels: ["repo:demo", "phase:01"],
  });
  assert.equal(
    currentPlannerPlan(document.data, control.key, [issue], teamFieldId, repos).current,
    true,
  );
  issue.fields.description.content[0].content[1].text = "RHCLOUD-13";
  assert.equal(
    currentPlannerPlan(document.data, control.key, [issue], teamFieldId, repos).current,
    false,
  );
});
const approval = {
  id: "10",
  body: adf("paragraph", "COORDINATOR: approved café"),
  created: "2026-11-20",
  author: { accountId: "human-user" },
};
const ownComment = {
  id: "11",
  body: adf("heading", "Coordinator update"),
  author: { accountId: "authenticated-bot" },
};
const pr = (number, title, names = []) => ({
  number,
  title,
  labels: names.map((name) => ({ name })),
});
const pulls = [
  pr(3, "Not a match [RHCLOUD-30]"),
  pr(7, "Fix [rhcloud-3]", ["z", "a"]),
  pr(8, "No x[RHCLOUD-3] match"),
];

async function run(options = {}) {
  const controlIssue = options.control ?? control;
  const comments = options.comments ?? [approval, ownComment];
  const children = options.children ?? [
    handedOff,
    ticket(4),
    blockedByOtherTeam,
    ticket(9, {
      parent: { key: "RHCLOUD-20" },
      [teamFieldId]: { id: "other-team" },
      status: { name: "Done" },
    }),
    ticket(10, { parent: { key: "RHCLOUD-20" } }),
  ];
  const jiraResponse = (value) => {
    let body = JSON.stringify(value);
    for (const [marker, lexeme] of Object.entries(options.lexemes ?? {}))
      body = body.replaceAll(JSON.stringify(marker), lexeme);
    return new Response(body, { headers: { "content-type": "application/json" } });
  };
  const ctx = createPreflightRunContext({
    instanceId: options.instanceId ?? instanceId,
    instanceEnv: options.instanceEnv,
    repos: options.repos ?? repos,
    memory: {
      baseUrl: "https://memory.example",
      fetch: async (url, init) => {
        const { pathname, searchParams } = new URL(url);
        if (pathname === "/mcp") {
          if (init.method === "DELETE") return new Response(null, { status: 204 });
          const request = JSON.parse(init.body);
          if (request.method === "initialize")
            return Response.json(
              {
                jsonrpc: "2.0",
                id: request.id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: {},
                  serverInfo: { name: "memory", version: "1" },
                },
              },
              { headers: { "mcp-session-id": "test-session" } },
            );
          if (request.method === "notifications/initialized")
            return new Response(null, { status: 202 });
          const { name, arguments: args } = request.params;
          assert.ok(
            ["task_document_list", "task_document_get"].includes(name),
            "unexpected Memory tool",
          );
          const documents = [
            options.taskDocuments?.[args.external_key],
            options.placementDocuments?.[args.external_key],
          ].filter(Boolean);
          const result =
            name === "task_document_list"
              ? documents.map(({ id, name, revision }) => ({ id, name, revision }))
              : documents.find((doc) => doc.name === args.name);
          // The real FastMCP wire shape for an empty list carries no text
          // content at all — only the wrapped structuredContent — so these
          // fixtures exercise the production path a task without documents
          // actually takes instead of masking client regressions.
          const isEmptyList = name === "task_document_list" && !documents.length;
          return Response.json({
            jsonrpc: "2.0",
            id: request.id,
            result: isEmptyList
              ? {
                  content: [],
                  structuredContent: { result: [] },
                  _meta: { fastmcp: { wrap_result: true } },
                  isError: false,
                }
              : { content: [{ type: "text", text: JSON.stringify(result) }] },
          });
        }
        assert.equal(init.method, "GET");
        assert.equal(pathname, "/api/tasks");
        assert.equal(searchParams.get("instance_id"), options.instanceId ?? instanceId);
        assert.equal(searchParams.get("exclude_status"), null);
        if (options.memoryFailure) return Response.json({}, { status: 403 });
        const tasks = options.tasks ?? [];
        const offset = Number(searchParams.get("offset"));
        return Response.json({ items: tasks.slice(offset, offset + 50), total: tasks.length });
      },
    },
    proxy: {
      baseUrl: "https://proxy.example/service",
      fetch: async (url, init) => {
        const { pathname, searchParams } = new URL(url);
        if (
          pathname ===
          "/service/gitlab/api/v4/projects/example-org%2Ftest-catalog/repository/files/config%2Fagents.yaml"
        ) {
          assert.equal(init.method, "GET");
          assert.equal(searchParams.get("ref"), "main");
          assert.ok(options.catalog, "expected the preflight to read a configured catalog");
          return Response.json({
            encoding: "base64",
            content: Buffer.from(stringify(options.catalog)).toString("base64"),
          });
        }
        if (pathname === "/service/jira/rest/api/3/search/jql") {
          assert.equal(init.method, "POST");
          const query = JSON.parse(init.body);
          if (query.jql === `project = "RHCLOUD" AND labels = "${controlLabel}" ORDER BY key ASC`) {
            return jiraResponse(
              options.searchFailure
                ? { isLast: true }
                : { issues: [{ key: control.key }], isLast: true },
            );
          }
          if (query.jql === 'project = "RHCLOUD" AND labels IN ("repo:demo") ORDER BY key ASC') {
            assert.deepEqual(query.fields, ["labels", "status"]);
            if (options.projectSearchFailure) return jiraResponse({ isLast: true });
            if (options.projectIssuePages) {
              if (!query.nextPageToken)
                return jiraResponse({
                  issues: options.projectIssuePages[0],
                  nextPageToken: "capacity-next",
                  isLast: false,
                });
              assert.equal(query.nextPageToken, "capacity-next");
              return jiraResponse({ issues: options.projectIssuePages[1], isLast: true });
            }
            return jiraResponse({ issues: options.projectIssues ?? [], isLast: true });
          }
          assert.equal(query.jql, `parent = "${parentKey}" ORDER BY key ASC`);
          assert.ok(query.fields.includes(teamFieldId));
          // The children digest hashes `updated`; the v3 search endpoint
          // returns only requested fields, so the request must include it.
          for (const field of ["updated", "priority", "issuetype"])
            assert.ok(query.fields.includes(field));
          if (!query.nextPageToken) {
            const page = {
              issues: [controlIssue, ...children.slice(0, 1)],
              nextPageToken: "next",
              isLast: false,
              ...(options.extraPageFields ?? {}),
            };
            return jiraResponse(page);
          }
          assert.equal(query.nextPageToken, "next");
          return jiraResponse({ issues: children.slice(1), isLast: true });
        }
        assert.equal(init.method, "GET");
        if (pathname.endsWith("/rest/api/2/myself"))
          return options.myselfFailure
            ? new Response("forbidden", { status: 403 })
            : jiraResponse({ accountId: "authenticated-bot" });
        if (pathname.endsWith(`/issue/${control.key}/comment`)) {
          if (searchParams.get("orderBy") === "created") {
            // The control history read paginates every comment page so
            // commands and receipts outside the newest 50 stay visible.
            const startAt = Number(searchParams.get("startAt") ?? 0);
            return jiraResponse(
              options.truncateComments
                ? {
                    comments: comments.slice(startAt, startAt + 50),
                    total: comments.length + 1,
                    startAt,
                  }
                : {
                    comments: comments.slice(startAt, startAt + 50),
                    total: comments.length,
                    startAt,
                  },
            );
          }
          assert.equal(searchParams.get("maxResults"), "50");
          assert.equal(searchParams.get("orderBy"), "-created");
          const newest = comments.slice(-50).reverse();
          return jiraResponse(
            options.truncateComments
              ? { comments: [], total: 1, startAt: 0 }
              : {
                  comments: newest,
                  total: options.commentTotal ?? comments.length,
                  startAt: 0,
                },
          );
        }
        const issueCommentMatch = /\/issue\/([^/]+)\/comment$/.exec(pathname);
        if (issueCommentMatch) {
          const key = decodeURIComponent(issueCommentMatch[1]);
          const rows = options.issueComments?.[key] ?? [];
          if (searchParams.get("orderBy") === "created") {
            const startAt = Number(searchParams.get("startAt") ?? 0);
            return jiraResponse({
              comments: rows.slice(startAt, startAt + 50),
              total: rows.length,
              startAt,
            });
          }
          assert.equal(searchParams.get("maxResults"), "50");
          assert.equal(searchParams.get("orderBy"), "-created");
          return jiraResponse({
            comments: rows.slice(-50).reverse(),
            total: rows.length,
            startAt: 0,
          });
        }
        if (pathname.endsWith(`/issue/${control.key}`)) return jiraResponse(controlIssue);
        if (pathname.endsWith(`/issue/${parentKey}`)) return jiraResponse(options.parent ?? parent);
        const issueKey = decodeURIComponent(pathname.split("/").at(-1) ?? "");
        const externalIssue =
          options.externalIssues?.[issueKey] ??
          (issueKey === "RHCLOUD-9"
            ? ticket(9, { parent: { key: "RHCLOUD-900" }, status: { name: "Done" } })
            : undefined);
        if (externalIssue) return jiraResponse(externalIssue);
        assert.equal(searchParams.get("state"), "open");
        options.githubReads?.push(pathname);
        const upstreamStatus = options.githubStatuses?.[pathname];
        if (upstreamStatus)
          return Response.json(
            { details: "should not enter diagnostics" },
            { status: upstreamStatus },
          );
        assert.equal(pathname, "/service/github/repos/org/demo/pulls");
        if (options.githubFailure)
          return Response.json({ details: "should not enter diagnostics" }, { status: 403 });
        return Response.json(options.pulls ?? pulls);
      },
    },
  });
  const input = fabricProjectState.input.parse({
    controlLabel,
    teamFieldId,
    implementationLabel,
    includeBacklog: true,
    ...options.params,
  });
  return fabricProjectState.run(ctx, input);
}

function project(result) {
  assert.equal(result.status, "start", result.content);
  assert.deepEqual(result.runnerContext, { verifiedJiraAccountId: "authenticated-bot" });
  const payload = JSON.parse(result.content);
  assert.equal(payload.implementation_label, implementationLabel);
  assert.equal(payload.projects.length, 1);
  return payload.projects[0];
}

test("the control comment history keeps commands and receipts reachable outside the newest 50", async () => {
  const command = {
    id: "1",
    body: "/coord status",
    created: new Date(Date.UTC(2026, 11, 18, 0, 0)).toISOString(),
    author: { accountId: "human-user", accountType: "atlassian" },
  };
  const noise = Array.from({ length: 60 }, (_unused, index) => ({
    id: String(index + 2),
    body: `Bot progress ${index + 1}`,
    created: new Date(Date.UTC(2026, 11, 18, 0, index + 1)).toISOString(),
    author: { accountId: "authenticated-bot" },
  }));
  // The command sits outside any newest-50 window. Routing reads the full
  // paginated control history, so the command stays actionable instead of
  // being silently dropped behind newer bot comments.
  const result = project(await run({ comments: [command, ...noise] }));
  assert.ok(
    result.new_comments.some(({ id }) => id === "1"),
    "command outside the newest 50 comments disappeared",
  );
});

test("resolve context includes the latest 50 Epic comments and all scoped child comment windows", async () => {
  const request = {
    id: "100",
    body: "/coord resolve",
    created: "2026-12-18T12:00:00.000Z",
    author: { accountId: "human-user", accountType: "atlassian", displayName: "Human" },
  };
  const epicComments = Array.from({ length: 70 }, (_unused, index) => ({
    id: String(index + 1),
    body: `Epic update ${index + 1}`,
    created: new Date(Date.UTC(2026, 11, 17, 0, index)).toISOString(),
    author: { accountId: `epic-${index + 1}`, accountType: "atlassian" },
  }));
  const childComments = Array.from({ length: 12 }, (_unused, index) => ({
    id: String(index + 201),
    body: `Child update ${index + 1}`,
    created: new Date(Date.UTC(2026, 11, 18, 0, index)).toISOString(),
    author: { accountId: `child-${index + 1}`, accountType: "atlassian" },
  }));
  const result = project(
    await run({
      comments: [request],
      children: [ticket(4)],
      tasks: [task("prior-snapshot")],
      issueComments: { [parentKey]: epicComments, "RHCLOUD-4": childComments },
    }),
  );
  const resolver = result.resolver_context;
  assert.equal(resolver.control_key, control.key);
  assert.equal(resolver.parent_key, parentKey);
  const epic = resolver.sources.find(({ role }) => role === "epic");
  const child = resolver.sources.find(({ key }) => key === "RHCLOUD-4");
  assert.equal(epic.comments.length, 50);
  assert.deepEqual(
    epic.comments.map(({ id }) => String(id)),
    Array.from({ length: 50 }, (_unused, index) => String(index + 21)),
  );
  assert.equal(child.comments.length, 12);
  assert.equal(child.comments[0].id, "201");
});

test("resolve context carries the control history for verification without a control source", async () => {
  const request = {
    id: "300",
    body: "/coord resolve",
    created: new Date(Date.UTC(2026, 11, 18, 12, 0)).toISOString(),
    author: { accountId: "human-user", accountType: "atlassian", displayName: "Human" },
  };
  const history = Array.from({ length: 60 }, (_unused, index) => ({
    id: String(index + 1),
    body: `Control update ${index + 1}`,
    created: new Date(Date.UTC(2026, 11, 17, 0, index)).toISOString(),
    author: { accountId: `human-${index + 1}`, accountType: "atlassian" },
  }));
  const result = project(
    await run({
      comments: [...history, request],
      children: [ticket(4)],
      tasks: [task("prior-snapshot")],
    }),
  );
  const { resolver_context: resolver } = result;
  // The control ticket is not a comment source; its newest 50 comments
  // travel separately for command, reset, and watermark verification.
  assert.ok(!resolver.sources.some(({ role }) => role === "control"));
  assert.equal(resolver.control_comments.length, 50);
  // The newest 50 of the 61 control comments end with the resolve request.
  assert.deepEqual(
    resolver.control_comments.map(({ id }) => String(id)).slice(-2),
    ["60", "300"],
  );
});

test("resolve context scans only question prose, not structured criterion ids", async () => {
  const request = {
    id: "100",
    body: "/coord resolve",
    created: "2026-12-18T12:00:00.000Z",
    author: { accountId: "human-user", accountType: "atlassian", displayName: "Human" },
  };
  const document = plannerTaskDocument([ticket(4)], {
    questions: [
      {
        id: "Q-1",
        scope: "tickets",
        criterion_id: "AC-4",
        ticket_ids: ["RHCLOUD-4"],
        question: "Does RHCLOUD-77 already cover the migration guide?",
      },
    ],
  });
  const external = ticket(77, { parent: { key: "RHCLOUD-900" }, status: { name: "Done" } });
  const result = project(
    await run({
      comments: [request],
      children: [ticket(4)],
      tasks: [task("prior-snapshot")],
      taskDocuments: { [control.key]: document },
      externalIssues: { "RHCLOUD-77": external },
    }),
  );
  const resolver = result.resolver_context;
  // The criterion id matches the Jira-key shape but must never be read as an issue.
  assert.ok(!resolver.sources.some(({ key }) => key === "AC-4"));
  // Jira keys in the question prose are still resolved as external sources.
  const externalSource = resolver.sources.find(({ key }) => key === "RHCLOUD-77");
  assert.equal(externalSource?.role, "external");
});

test("resolve intake includes external blockers of direct children outside the plan", async () => {
  // Reviewer repro (R-F3): only planned tickets contributed blocker links,
  // so a direct child absent from the plan hid its linked external blocker
  // from sources and ticket_snapshots, including before the first plan.
  const request = {
    id: "100",
    body: "/coord resolve",
    created: "2026-12-18T12:00:00.000Z",
    author: { accountId: "human-user", accountType: "atlassian", displayName: "Human" },
  };
  const child = ticket(4, {
    issuelinks: [{ type: { name: "Blocks" }, inwardIssue: { key: "RHCLOUD-77" } }],
  });
  const external = ticket(77, { parent: { key: "RHCLOUD-900" }, status: { name: "Done" } });
  const document = plannerTaskDocument([]);
  const result = project(
    await run({
      comments: [request],
      children: [child],
      tasks: [task("prior-snapshot")],
      taskDocuments: { [control.key]: document },
      externalIssues: { "RHCLOUD-77": external },
    }),
  );
  const resolver = result.resolver_context;
  const externalSource = resolver.sources.find(({ key }) => key === "RHCLOUD-77");
  assert.equal(externalSource?.role, "external");
  assert.ok(
    resolver.ticket_snapshots.some(({ key }) => key === "RHCLOUD-77"),
    "external blocker of an unplanned child is missing from ticket_snapshots",
  );
});

test("accept decisions build only for human-typed raw Jira authors", async () => {
  // The Python live re-check cannot see an account type through
  // mcp-atlassian (its comment shape omits it), so this raw-Jira gate is
  // the authoritative human-vs-app check for resolver decisions.
  const runHash = "f".repeat(64);
  const receipt = {
    id: "91",
    body: `RESOLVER: Coordinator update - Comment resolution\n\n[resolve-watermark: 2026-12-18T11:00:00.000Z · last-ids: ]\nResolver run: prior ${runHash}`,
    created: "2026-12-18T11:00:00.000Z",
    author: { accountId: "authenticated-bot" },
  };
  const humanAccept = {
    id: "92",
    body: "/coord accept all",
    created: "2026-12-18T12:00:00.000Z",
    author: { accountId: "human-user", accountType: "atlassian" },
  };
  const human = project(
    await run({
      comments: [approval, ownComment, receipt, humanAccept],
      tasks: [task("prior-snapshot")],
    }),
  );
  assert.equal(human.resolver_decision.command.kind, "accept");
  assert.equal(human.resolver_decision.command.action_ids, "all");
  assert.equal(human.resolver_decision.author_type, "atlassian");

  const appAccept = {
    ...humanAccept,
    id: "93",
    author: { accountId: "app-account", accountType: "app" },
  };
  const app = project(
    await run({
      comments: [approval, ownComment, receipt, appAccept],
      tasks: [task("prior-snapshot")],
    }),
  );
  assert.equal(app.resolver_decision, undefined);
});

test("automatic on-comments resolution starts from new comments inside the latest 50 issue windows", async () => {
  const baseline = project(await run());
  const now = Date.now();
  const watermark = new Date(now - 60_000).toISOString();
  const newComment = new Date(now - 20_000).toISOString();
  const duringRun = new Date(now + 60_000).toISOString();
  const stepSettings = {
    id: "90",
    body: [
      "COORDINATOR: Coordinator update - Step settings #1",
      "",
      'Coordinator step settings: {"resolve-on-comments":"true"}',
      "Coordinator action: reply-90",
    ].join("\n"),
    created: watermark,
    author: { accountId: "authenticated-bot" },
  };
  const receipt = {
    id: "91",
    body: `RESOLVER: Coordinator update - Comment resolution\n\n[resolve-watermark: ${watermark} · last-ids: ]\nResolver run: prior 0000000000000000000000000000000000000000000000000000000000000000`,
    created: watermark,
    author: { accountId: "authenticated-bot" },
  };
  const result = await run({
    comments: [approval, ownComment, stepSettings, receipt],
    tasks: [
      task(baseline.snapshot_hash, {
        status: "in_progress",
        metadata: { snapshot_hash: baseline.snapshot_hash, processed_comment_ids: [approval.id] },
      }),
    ],
    issueComments: {
      [parentKey]: [
        {
          id: "301",
          body: "The Epic now has a new decision to review.",
          created: newComment,
          author: { accountId: "human-epic-author", accountType: "atlassian" },
        },
        {
          id: "302",
          body: "This comment arrived during the scan and belongs to the next run.",
          created: duringRun,
          author: { accountId: "human-late-author", accountType: "atlassian" },
        },
      ],
    },
  });
  const current = project(result);
  assert.equal(current.resolver_context.trigger_kind, "on_comments");
  const expectedId = `auto-comments-${createHash("sha256").update(`${parentKey}#301`).digest("hex").slice(0, 20)}`;
  assert.equal(current.resolver_context.request_comment_id, expectedId);
  assert.ok(Date.parse(current.resolver_context.run_started) < Date.parse(duringRun));
  assert.equal(
    current.resolver_context.sources.find(({ role }) => role === "epic").comments.length,
    2,
  );
});

test("automatic on-comments resolution wakes the placement background scan without new control feedback", async () => {
  // Reviewer repro: an active control with a published plan, resolve
  // on-comments enabled, and a new child comment used to skip when
  // placement was on, because the background path exited before the
  // automatic resolver triggers.
  const baseline = project(await run());
  const now = Date.now();
  const watermark = new Date(now - 60_000).toISOString();
  const newComment = new Date(now - 20_000).toISOString();
  const stepSettings = {
    id: "90",
    body: [
      "COORDINATOR: Coordinator update - Step settings #1",
      "",
      'Coordinator step settings: {"resolve-on-comments":"true"}',
      "Coordinator action: reply-90",
    ].join("\n"),
    created: watermark,
    author: { accountId: "authenticated-bot" },
  };
  const receipt = {
    id: "91",
    body: `RESOLVER: Coordinator update - Comment resolution\n\n[resolve-watermark: ${watermark} · last-ids: ]\nResolver run: prior 0000000000000000000000000000000000000000000000000000000000000000`,
    created: watermark,
    author: { accountId: "authenticated-bot" },
  };
  const document = plannerTaskDocument([handedOff, ticket(4), blockedByOtherTeam]);
  document.data.validation_manifest = { placement_required: true, control_team_id: "team-1" };
  const result = await run({
    params: { placement_required: true },
    comments: [approval, ownComment, stepSettings, receipt],
    tasks: [
      task(baseline.snapshot_hash, {
        status: "in_progress",
        metadata: { snapshot_hash: baseline.snapshot_hash, processed_comment_ids: [approval.id] },
      }),
    ],
    taskDocuments: { [control.key]: document },
    issueComments: {
      [parentKey]: [
        {
          id: "301",
          body: "The Epic now has a new decision to review.",
          created: newComment,
          author: { accountId: "human-epic-author", accountType: "atlassian" },
        },
      ],
    },
  });
  const current = project(result);
  assert.equal(current.resolver_context.trigger_kind, "on_comments");
  const expectedId = `auto-comments-${createHash("sha256").update(`${parentKey}#301`).digest("hex").slice(0, 20)}`;
  assert.equal(current.resolver_context.request_comment_id, expectedId);
});

test("plan snapshots exclude configured Fullsend labels but retain unclarified", () => {
  const source = ticket(Number(planningLabelFixture.issue_key.split("-")[1]), {
    labels: planningLabelFixture.labels,
  });
  const snapshot = planSnapshot(
    [source],
    teamFieldId,
    planningLabelFixture.implementation_label,
    undefined,
    new Set(planningLabelFixture.triage_labels),
  );
  assert.deepEqual(
    snapshot[planningLabelFixture.issue_key].planning_labels,
    planningLabelFixture.expected.planning_labels,
  );
  assert.deepEqual(
    snapshot[planningLabelFixture.issue_key].phase_labels,
    planningLabelFixture.expected.phase_labels,
  );
  assert.deepEqual(
    snapshot[planningLabelFixture.issue_key].repo_labels,
    planningLabelFixture.expected.repo_labels,
  );
});

test("automatic on-unblock resolution starts when a parked external blocker is complete", async () => {
  const work = ticket(4, {
    issuelinks: [{ type: { name: "Blocks" }, inwardIssue: { key: "RHCLOUD-9" } }],
  });
  const first = project(await run({ children: [work] }));
  const parking = [
    {
      ticket_id: "RHCLOUD-4",
      reasons: [
        {
          type: "external_dependency",
          blocker_key: "RHCLOUD-9",
          status: "In Progress",
          in_epic: false,
        },
      ],
    },
  ];
  const document = plannerTaskDocument([work], { parking });
  const result = await run({
    children: [work],
    tasks: [
      task(first.snapshot_hash, {
        status: "in_progress",
        metadata: { snapshot_hash: first.snapshot_hash, plan_snapshot: first.plan_snapshot },
      }),
    ],
    taskDocuments: { [control.key]: document },
  });
  const current = project(result);
  assert.equal(current.resolver_context.trigger_kind, "on_unblock");
  assert.match(current.resolver_context.request_comment_id, /^auto-unblock-[0-9a-f]{20}$/);
  assert.equal(
    current.resolver_context.ticket_snapshots.find(({ key }) => key === "RHCLOUD-9").status,
    "Done",
  );
});

test("automatic after-triage resolution waits for the configured timeout", async () => {
  const now = Date.now();
  const queuedAt = new Date(now - 2 * 60 * 60 * 1000).toISOString();
  const settings = {
    id: "90",
    body: [
      "COORDINATOR: Coordinator update - Step settings #1",
      "",
      'Coordinator step settings: {"resolve-after-triage":"true"}',
      "Coordinator action: reply-90",
    ].join("\n"),
    created: new Date(now - 30_000).toISOString(),
    author: { accountId: "authenticated-bot" },
  };
  const anchor = {
    id: "401",
    body: "Coordinator triage request: RHCLOUD-2#batch-7 /triage",
    created: queuedAt,
    author: { accountId: "authenticated-bot" },
  };
  const result = await run({
    comments: [approval, ownComment, settings],
    issueComments: { "RHCLOUD-4": [anchor] },
    params: { triageTimeoutHours: 1 },
  });
  const current = project(result);
  assert.equal(current.resolver_context.trigger_kind, "after_triage");
  assert.equal(current.resolver_context.triage_completion.batch_id, "batch-7");
  assert.equal(current.resolver_context.triage_completion.items[0].status, "timed_out");
  assert.equal(current.resolver_context.triage_completion.items[0].queue_comment_id, "401");
});

test("after-triage batch membership survives queue markers outside the newest 50 comments", async () => {
  // Reviewer repro (R-G3): child B's queue marker scrolls out of its
  // bounded window, so a two-child batch looked complete with only the
  // still-visible member. Membership now comes from the full history, and
  // an out-of-window marker is pinned back into the source so Python's
  // queue-source validation can verify it.
  const now = Date.now();
  const queuedAt = new Date(now - 3 * 60 * 60 * 1000).toISOString();
  const fullsendAt = new Date(now - 60 * 60 * 1000).toISOString();
  const bot = { accountId: "authenticated-bot" };
  const fullsend = {
    accountId: "fullsend-service",
    displayName: "RH Platform Services Fullsend",
    accountType: "app",
  };
  const settings = {
    id: "90",
    body: [
      "COORDINATOR: Coordinator update - Step settings #1",
      "",
      'Coordinator step settings: {"resolve-after-triage":"true"}',
      "Coordinator action: reply-90",
    ].join("\n"),
    created: new Date(now - 30_000).toISOString(),
    author: bot,
  };
  const anchorA = {
    id: "401",
    body: "Coordinator triage request: RHCLOUD-2#batch-9 /triage",
    created: queuedAt,
    author: bot,
  };
  const completionA = {
    id: "402",
    body: "Fullsend triage completed.",
    created: fullsendAt,
    author: fullsend,
  };
  const anchorB = {
    id: "501",
    body: "Coordinator triage request: RHCLOUD-2#batch-9 /triage",
    created: queuedAt,
    author: bot,
  };
  const noise = Array.from({ length: 49 }, (_unused, index) => ({
    id: String(600 + index),
    body: `Progress ${index}`,
    created: new Date(now - 30 * 60_000 + index * 1000).toISOString(),
    author: { accountId: `noise-${index}`, accountType: "atlassian" },
  }));
  const params = {
    triageCompletionLabel: "triage-done",
    triageLabels: ["triage-done"],
    triageAuthorHints: ["RH Platform Services"],
    triageTimeoutHours: 24,
  };
  // Incomplete: A is done, B never finished. B's marker is outside its
  // newest-50 window, and the batch must not fire with A alone.
  const capture = await run({
    comments: [approval, ownComment, settings],
    children: [ticket(4, { labels: ["triage-done"] }), ticket(5)],
    params,
  });
  const snapshotHash = JSON.parse(capture.content).projects[0].snapshot_hash;
  const incomplete = await run({
    comments: [approval, ownComment, settings],
    children: [ticket(4, { labels: ["triage-done"] }), ticket(5)],
    issueComments: {
      "RHCLOUD-4": [anchorA, completionA],
      "RHCLOUD-5": [anchorB, ...noise],
    },
    params,
    tasks: [
      task(snapshotHash, {
        status: "in_progress",
        metadata: { snapshot_hash: snapshotHash, processed_comment_ids: [approval.id] },
      }),
    ],
  });
  assert.equal(incomplete.status, "skip", incomplete.content);

  // Complete: both members done. B's marker is still outside the window,
  // so it must be pinned into B's source for the Python validation.
  const completionB = {
    id: "502",
    body: "Fullsend triage completed.",
    created: fullsendAt,
    author: fullsend,
  };
  const complete = await run({
    comments: [approval, ownComment, settings],
    children: [ticket(4, { labels: ["triage-done"] }), ticket(5, { labels: ["triage-done"] })],
    issueComments: {
      "RHCLOUD-4": [anchorA, completionA],
      "RHCLOUD-5": [anchorB, ...noise, completionB],
    },
    params,
  });
  const current = project(complete);
  assert.equal(current.resolver_context.trigger_kind, "after_triage");
  const items = current.resolver_context.triage_completion.items.map(({ ticket: key }) => key);
  assert.deepEqual([...items].sort(), ["RHCLOUD-4", "RHCLOUD-5"]);
  const itemB = current.resolver_context.triage_completion.items.find(
    ({ ticket: key }) => key === "RHCLOUD-5",
  );
  assert.equal(itemB.queue_comment_id, "501");
  const sourceB = current.resolver_context.sources.find(({ key }) => key === "RHCLOUD-5");
  assert.ok(
    sourceB.comments.some(({ id }) => String(id) === "501"),
    "out-of-window queue marker was not pinned into the source",
  );
});

test("automatic after-triage resolution recognizes the configured label and nested Jira author", async () => {
  const now = Date.now();
  const queuedAt = new Date(now - 2 * 60 * 60 * 1000).toISOString();
  const fullsendAt = new Date(now - 60 * 60 * 1000).toISOString();
  const settings = {
    id: "90",
    body: [
      "COORDINATOR: Coordinator update - Step settings #1",
      "",
      'Coordinator step settings: {"resolve-after-triage":"true"}',
      "Coordinator action: reply-90",
    ].join("\n"),
    created: new Date(now - 30_000).toISOString(),
    author: { accountId: "authenticated-bot" },
  };
  const anchor = {
    id: "401",
    body: "Coordinator triage request: RHCLOUD-2#batch-8 /triage",
    created: queuedAt,
    author: { accountId: "authenticated-bot" },
  };
  const completion = {
    id: "402",
    body: "Fullsend triage completed.",
    created: fullsendAt,
    author: {
      accountId: "fullsend-service",
      displayName: "RH Platform Services Fullsend",
      accountType: "app",
    },
  };
  const result = await run({
    comments: [approval, ownComment, settings],
    children: [ticket(4, { labels: ["triage-done", "fullsend-processing"] })],
    issueComments: { "RHCLOUD-4": [anchor, completion] },
    params: {
      triageCompletionLabel: "triage-done",
      triageLabels: ["triage-done", "fullsend-processing"],
      triageAuthorHints: ["RH Platform Services"],
      triageTimeoutHours: 24,
    },
  });
  const current = project(result);
  assert.equal(current.resolver_context.trigger_kind, "after_triage");
  assert.equal(current.resolver_context.triage_completion.items[0].status, "done");
  assert.equal(current.resolver_context.triage_completion.items[0].has_completion_label, true);
  assert.equal(current.resolver_context.triage_completion.items[0].has_fullsend_comment, true);
  assert.equal(current.resolver_context.triage_completion.completion_label, "triage-done");
});

test("a selected control Team scopes tickets while retaining cross-Team prerequisites", async () => {
  const work = ticket(4, {
    issuelinks: [{ type: { name: "Blocks" }, inwardIssue: { key: "RHCLOUD-5" } }],
  });
  const dependency = ticket(5, {
    [teamFieldId]: { id: "other-team" },
    status: { name: "Done" },
  });
  const unrelated = ticket(6, { [teamFieldId]: { id: "other-team" } });
  const unassigned = ticket(7, { [teamFieldId]: null });
  const options = { children: [work, dependency, unrelated, unassigned] };
  const initial = project(await run(options));
  assert.deepEqual(
    initial.tickets.map(({ key }) => key),
    ["RHCLOUD-4"],
  );
  assert.deepEqual(initial.ready, [{ key: "RHCLOUD-4", repo_candidates: ["demo"] }]);
  unrelated.fields.summary = "A change outside the selected Team";
  assert.equal(project(await run(options)).snapshot_hash, initial.snapshot_hash);
  dependency.fields.status = { name: "In Progress" };
  const waiting = project(await run(options));
  assert.notEqual(waiting.snapshot_hash, initial.snapshot_hash);
  assert.deepEqual(waiting.ready, []);
  assert.deepEqual(waiting.waiting, ["RHCLOUD-4"]);
});

test("without a selected control Team the preflight includes all Teams", async () => {
  const unscoped = structuredClone(control);
  unscoped.fields[teamFieldId] = null;
  const result = project(
    await run({
      control: unscoped,
      children: [ticket(4), ticket(5, { [teamFieldId]: { id: "other-team" } })],
      params: { placement_required: true },
    }),
  );
  assert.deepEqual(
    result.tickets.map(({ key }) => key),
    ["RHCLOUD-4", "RHCLOUD-5"],
  );
});

test("R-D12 Team scoping matches the shared parity fixture", async () => {
  assert.equal(teamScopeFixture.team_field_id, teamFieldId);
  const childOf = (entry) => {
    const issue = ticket(Number(entry.key.split("-").at(-1)));
    if (entry.team_field_missing) delete issue.fields[teamFieldId];
    else issue.fields[teamFieldId] = entry.team === null ? null : { id: entry.team };
    return issue;
  };
  for (const scenario of teamScopeFixture.cases) {
    const scopedControl = structuredClone(control);
    scopedControl.fields[teamFieldId] =
      scenario.control_team === null ? null : { id: scenario.control_team };
    const children = scenario.children.map(childOf);
    const options = { control: scopedControl, children, params: { placement_required: true } };
    if (scenario.expected.error) {
      const result = await run(options);
      assert.equal(result.status, "error", scenario.name);
      assert.match(result.content, new RegExp(`Missing Jira field ${teamFieldId}`), scenario.name);
      continue;
    }
    const result = project(await run(options));
    assert.deepEqual(
      result.tickets.map(({ key }) => key).sort(),
      [...scenario.expected.in_scope].sort(),
      scenario.name,
    );
    const scoped = new Set(result.tickets.map(({ key }) => key));
    for (const key of scenario.expected.other_team)
      assert.ok(!scoped.has(key), `${key} must be out of scope: ${scenario.name}`);
  }
});

test("parked and external blocker assessment matches the shared parity fixture", async () => {
  const fixture = parkedBlockerFixture;
  const workTicket = (item) =>
    ticket(Number(item.key.split("-").at(-1)), {
      labels: item.labels,
      issuelinks: [
        {
          type: { name: "Blocks", inward: "is blocked by" },
          inwardIssue: { key: item.blocker_key },
        },
      ],
    });
  const parked = workTicket(fixture.parked_ticket);
  const active = workTicket(fixture.active_ticket);
  const blocker = ticket(Number(fixture.external_blocker.key.split("-").at(-1)), {
    parent: { key: "RHCLOUD-800" },
    updated: fixture.external_blocker.updated,
    status: { name: fixture.external_blocker.status },
    labels: [],
  });
  const options = {
    children: [parked, active],
    externalIssues: { [fixture.external_blocker.key]: blocker },
  };
  const first = project(await run(options));
  assert.deepEqual(
    first.tickets.map(({ key }) => key),
    [parked.key, active.key],
  );
  assert.deepEqual(first.parked, fixture.expected.parked);
  assert.deepEqual(first.ready, []);
  assert.deepEqual(first.waiting, fixture.expected.waiting_while_blocked);
  assert.deepEqual(first.gaps, []);

  const completedBlocker = structuredClone(blocker);
  completedBlocker.fields.updated = "2026-12-18T11:00:00.000+0000";
  completedBlocker.fields.status = { name: "Done" };
  const after = project(
    await run({
      ...options,
      externalIssues: { "RHCLOUD-900": completedBlocker },
    }),
  );
  assert.notEqual(after.snapshot_hash, first.snapshot_hash);
  assert.equal(after.plan_snapshot_hash, first.plan_snapshot_hash);
  assert.deepEqual(after.parked, fixture.expected.parked);
  assert.deepEqual(after.waiting, []);
  assert.deepEqual(
    after.ready.map(({ key }) => key),
    fixture.expected.ready_after_blocker_completes,
  );
});

test("the validated plan parking list excludes a ticket from readiness before its label is mirrored", async () => {
  const child = ticket(4, { labels: ["phase:01", "dev-bot-agent-ready", "repo:demo"] });
  const document = plannerTaskDocument([child], {
    parking: [
      {
        ticket_id: child.key,
        reasons: [{ type: "question", question_ids: ["Q-2"] }],
      },
    ],
  });
  const result = project(
    await run({
      children: [child],
      tasks: [task("prior-snapshot")],
      taskDocuments: { [control.key]: document },
    }),
  );
  assert.equal(result.planner_plan_current, true);
  assert.deepEqual(result.parked, [child.key]);
  assert.deepEqual(result.ready, []);
  assert.deepEqual(result.gaps, []);
});

test("Python and TypeScript strip coordinator updates identically without changing either digest", async () => {
  for (const item of coordinatorUpdatesFixture.cases)
    assert.equal(stripCoordinatorUpdates(item.input), item.output, item.name);
  assert.equal(
    planDigest(coordinatorUpdatesFixture.snapshot),
    coordinatorUpdatesFixture.snapshot_sha256,
  );

  const baseline = ticket(4, { description: "Ticket details." });
  const managed = ticket(4, { description: coordinatorUpdatesFixture.cases[1].input });
  const baselinePlan = planSnapshot([baseline], teamFieldId, implementationLabel);
  const managedPlan = planSnapshot([managed], teamFieldId, implementationLabel);
  assert.deepEqual(managedPlan, baselinePlan);
  assert.equal(planDigest(managedPlan), planDigest(baselinePlan));

  const baselineFingerprint = project(await run({ children: [baseline] })).snapshot_hash;
  const managedFingerprint = project(await run({ children: [managed] })).snapshot_hash;
  assert.equal(managedFingerprint, baselineFingerprint);

  const baselineAdf = ticket(4, { description: adf("paragraph", "Ticket details.") });
  const managedAdf = ticket(4, {
    description: adf("paragraph", coordinatorUpdatesFixture.cases[1].input),
  });
  assert.equal(
    project(await run({ children: [managedAdf] })).snapshot_hash,
    project(await run({ children: [baselineAdf] })).snapshot_hash,
  );
  for (const item of coordinatorUpdatesFixture.cases.filter(
    ({ name }) => name === "managed block" || name.includes("marker"),
  )) {
    const before = ticket(4, { description: adf("paragraph", item.output) });
    const after = ticket(4, { description: adf("paragraph", item.input) });
    assert.equal(
      project(await run({ children: [after] })).snapshot_hash,
      project(await run({ children: [before] })).snapshot_hash,
      item.name,
    );
  }
});

const plannerCommand = (id, body = "/coord plan focus on rollout") => ({
  id,
  body,
  created: "2026-11-23",
  author: { accountId: "human-user" },
});
const plannerReceiptComment = (id, requested, block = "plan text") => ({
  id,
  body:
    `PLANNER: Planner update - Technical plan for RHCLOUD-1\n\n${block}\n\n` +
    `Planner request comment: ${requested}`,
  created: "2026-11-24",
  author: { accountId: "authenticated-bot" },
});
const coordinationBlock = (hash, tickets, omitHash = false) =>
  "```planner-coordination\n" +
  JSON.stringify({
    ...(omitHash ? {} : { input_snapshot_hash: hash }),
    ticket_assignments: tickets,
  }) +
  "\n```";

function plannerTaskDocument(
  children,
  { snapshotChildren = children, parking = [], questions = [] } = {},
) {
  const ticketSnapshot = plannerTicketSnapshot(snapshotChildren, teamFieldId);
  const inputSnapshotHash = planDigest(ticketSnapshot);
  const planTickets = snapshotChildren.map((issue) => ({
    id: issue.key,
    dependencies: [],
    criterion_ids: [],
    definition_of_done: [],
    touched_modules: [],
    routing: { repository: "demo", lane: "human" },
  }));
  const data = {
    schema_version: 1,
    status: "published",
    task_key: control.key,
    control_key: control.key,
    parent_key: parentKey,
    request_comment_id: "12",
    published_comment_id: "20",
    plan_version: 1,
    input_snapshot_hash: inputSnapshotHash,
    ticket_snapshot: ticketSnapshot,
    plan: {
      schema_version: 1,
      plan_version: 1,
      epic_key: parentKey,
      input_snapshot_hash: inputSnapshotHash,
      tickets: planTickets,
      parking,
      diff: [],
      questions,
      assumptions: [],
    },
  };
  return {
    id: 1,
    name: "planner-plan-v1",
    revision: 1,
    external_key: control.key,
    source_type: "jira",
    data,
  };
}

test("catalog links select a file without requiring a deployment-specific GitLab hostname", () => {
  const file = "https://gitlab.example/group/subgroup/catalog/-/raw/main/config/agents.yaml";
  assert.deepEqual(catalogLocation(file), {
    hostname: "gitlab.example",
    project: "group/subgroup/catalog",
    ref: "main",
    file: "config/agents.yaml",
  });
  assert.equal(catalogLocation(file.replace("config/", "config/../")), null);
  assert.equal(catalogLocation(`${file}?ref=other`), null);
});

test("the preflight rejects duplicate repository definitions in shared catalog YAML", async () => {
  const yaml = `repositories:
  sample:
    upstream: https://github.com/example/sample.git
  sample:
    upstream: https://github.com/example/other.git
`;
  const proxy = {
    baseUrl: "https://proxy.example/service",
    fetch: async () =>
      Response.json({ encoding: "base64", content: Buffer.from(yaml).toString("base64") }),
  };
  await assert.rejects(
    readCatalogRepositories(proxy, "https://gitlab.example/group/catalog/-/blob/main/agents.yaml"),
    /Shared agent catalog contains invalid YAML/,
  );
});

test("preflight tracks a Framework-owned Chrome ticket using the shared catalog and an empty local map", async (t) => {
  const delegation = { agent: "framework-config", team_id: "framework-team", label: "hcc-ai-bot" };
  const chrome = ticket(3, {
    [teamFieldId]: { id: delegation.team_id },
    labels: ["phase:01", "repo:insights-chrome", "dev-bot-agent-ready"],
  });
  const delegatedControl = structuredClone(control);
  delegatedControl.fields[teamFieldId] = null;
  delegatedControl.fields.labels.push("repo:insights-chrome");
  const document = plannerTaskDocument([chrome]);
  const catalog = {
    repositories: {
      ...repos,
      "insights-chrome": { upstream: repos.demo.upstream },
      "internal-repo": {
        upstream: "https://gitlab.example/example-org/internal-repo.git",
      },
    },
    teams: {
      framework: { jira_team_id: delegation.team_id, repositories: [{ name: "insights-chrome" }] },
    },
    agents: {
      "framework-config": {
        role: "implementation",
        teams: ["framework"],
        trigger: { jira: { labels: [delegation.label] }, use_repository_label: true },
        repositories: [{ name: "insights-chrome", jira: [{ labels: ["repo:insights-chrome"] }] }],
      },
    },
  };
  document.data.validation_manifest = {
    control_team_id: "team-1",
    delegated_implementations: { "insights-chrome": delegation },
  };
  const routing = { lane: "agent", repository: "insights-chrome", agent: delegation.agent };
  document.data.plan.tickets[0].routing = routing;
  const options = {
    control: delegatedControl,
    children: [chrome],
    repos: {},
    catalog,
    params: {
      repository_catalog:
        "https://gitlab.example/example-org/test-catalog/-/blob/main/config/agents.yaml",
    },
    tasks: [task("previous-snapshot")],
    taskDocuments: { [control.key]: document },
  };
  const ready = project(await run(options));
  assert.equal(ready.planner_plan.current, true);
  assert.deepEqual(ready.ready, [{ key: chrome.key, repo_candidates: ["insights-chrome"] }]);
  assert.equal(ready.planner_plan.assignments[chrome.key].agent, delegation.agent);

  await t.test("multiple eligible implementation agents leave the route ambiguous", async () => {
    const result = project(
      await run({
        ...options,
        catalog: {
          ...catalog,
          agents: {
            ...catalog.agents,
            "second-framework-agent": {
              ...catalog.agents[delegation.agent],
              trigger: {
                jira: { labels: ["second-implementation-label"] },
                use_repository_label: true,
              },
            },
          },
        },
      }),
    );
    assert.equal(result.planner_plan.current, false);
    assert.deepEqual(result.ready, []);
  });

  await t.test(
    "a handed-off repository on the catalog's GitLab host skips GitHub lookup",
    async () => {
      const githubReads = [];
      const child = ticket(4, { labels: ["phase:01", implementationLabel, "repo:internal-repo"] });
      const result = project(
        await run({
          ...options,
          control: ticket(2, { labels: [...control.fields.labels, "repo:internal-repo"] }),
          children: [child],
          taskDocuments: {},
          githubReads,
        }),
      );
      assert.ok(result.allowed_repos.includes("internal-repo"));
      assert.equal(result.tickets[0].implementation_labeled, true);
      assert.deepEqual(result.open_pull_requests[child.key], []);
      assert.deepEqual(result.github_pr_errors, {});
      assert.deepEqual(githubReads, []);
    },
  );

  chrome.fields.labels.push(delegation.label);
  const released = project(await run(options));
  assert.equal(released.tickets[0].implementation_labeled, true);
  assert.equal(released.plan_snapshot_hash, ready.plan_snapshot_hash);
  assert.equal(released.open_pull_requests[chrome.key][0].number, 7);
  assert.deepEqual(released.ready, []);

  chrome.fields.labels.pop();
  document.data.plan.tickets[0].routing = { ...routing, agent: "rbac-config" };
  const invalid = project(await run(options));
  assert.equal(invalid.planner_plan.current, false);
  assert.deepEqual(invalid.ready, []);

  for (const [reason, issue, savedRoutes] of [
    ["missing saved delegation", chrome, {}],
    ["changed saved label", chrome, { "insights-chrome": { ...delegation, label: "stale-label" } }],
    [
      "different source Team",
      { ...chrome, fields: { ...chrome.fields, [teamFieldId]: { id: "other-team" } } },
      { "insights-chrome": delegation },
    ],
    [
      "assigned source ticket",
      { ...chrome, fields: { ...chrome.fields, assignee: { accountId: "assigned-human" } } },
      { "insights-chrome": delegation },
    ],
  ]) {
    await t.test(reason, async () => {
      const candidate = plannerTaskDocument([issue]);
      candidate.data.plan.tickets[0].routing = routing;
      candidate.data.validation_manifest = {
        control_team_id: "team-1",
        delegated_implementations: savedRoutes,
      };
      const result = project(
        await run({
          ...options,
          children: [issue],
          taskDocuments: { [control.key]: candidate },
        }),
      );
      assert.equal(result.planner_plan.current, false);
    });
  }

  document.data.plan.tickets[0].routing = routing;
  const edited = { ...chrome, fields: { ...chrome.fields, summary: "Changed after planning" } };
  const stale = project(await run({ ...options, children: [edited] }));
  assert.equal(stale.planner_plan.current, false);
  assert.deepEqual(stale.ready, []);
});

test("legacy profiles keep the control allowlist and accept agent metadata on an ordinary route", async () => {
  const child = ticket(3, { labels: ["phase:01", "repo:demo"] });
  const document = plannerTaskDocument([child]);
  document.data.plan.tickets[0].routing = { lane: "agent", repository: "demo", agent: "local" };
  const result = project(
    await run({
      children: [child],
      tasks: [task("previous-snapshot")],
      taskDocuments: { [control.key]: document },
    }),
  );
  assert.equal(result.planner_plan.current, true);
  const unknown = project(
    await run({
      control: { ...control, fields: { ...control.fields, labels: [controlLabel, "repo:other"] } },
      children: [child],
    }),
  );
  assert.ok(unknown.gaps.includes("Control ticket has unknown repos: other"));
});

function blockedPlannerTaskDocument(requestCommentId) {
  return {
    id: 1,
    name: "planner-plan-v1",
    revision: 1,
    external_key: control.key,
    source_type: "jira",
    data: {
      schema_version: 1,
      status: "mapping",
      task_key: control.key,
      control_key: control.key,
      request_comment_id: requestCommentId,
      pending_repository_review: {
        request_comment_id: requestCommentId,
        comment_id: "70",
      },
    },
  };
}

function blockedPlannerTask(requestCommentId) {
  return task("blocked", {
    metadata: {
      last_step: "planner_publication_blocked",
      planner_request_comment_id: requestCommentId,
      processed_comment_ids: [],
    },
  });
}

// Two-control scan where the first control is an actionable coordinator and
// the second carries the planner route. Every read beyond the control search,
// the two control issues, and their comments is recorded as unexpected.
async function plannerRun(options = {}) {
  const memoryReads = { count: 0 };
  const unexpected = [];
  let first = options.first ?? control;
  if (options.lagFirst) {
    // The search index still returns this control, but the label is gone.
    first = structuredClone(first);
    first.fields.labels = first.fields.labels.filter((label) => label !== controlLabel);
  }
  const second =
    options.second ??
    (() => {
      // Planner routing must not need the Team field, task metadata, or the
      // repository map: the route precedes all coordination reads.
      const issue = ticket(8, { labels: [controlLabel, "repo:demo"] });
      delete issue.fields[teamFieldId];
      return issue;
    })();
  const jiraResponse = (value) =>
    new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const commentPage = (comments) => ({
    comments,
    total: comments.length,
    startAt: 0,
  });
  const ctx = createPreflightRunContext({
    instanceId,
    repos: options.repos ?? {},
    memory: {
      baseUrl: "https://memory.example",
      fetch: async () => {
        memoryReads.count += 1;
        return Response.json({ items: [], total: 0 });
      },
    },
    proxy: {
      baseUrl: "https://proxy.example/service",
      fetch: async (url, init) => {
        const { pathname } = new URL(url);
        if (pathname === "/service/jira/rest/api/3/search/jql") {
          const query = JSON.parse(init.body);
          if (query.jql === `project = "RHCLOUD" AND labels = "${controlLabel}" ORDER BY key ASC`)
            return jiraResponse({
              issues: [{ key: "RHCLOUD-2" }, { key: "RHCLOUD-8" }],
              isLast: true,
            });
          unexpected.push(`sibling search: ${query.jql}`);
          return jiraResponse({ issues: [], isLast: true });
        }
        assert.equal(init.method, "GET");
        if (pathname.endsWith("/rest/api/2/myself"))
          return jiraResponse({ accountId: "authenticated-bot" });
        if (pathname.endsWith("/issue/RHCLOUD-2")) return jiraResponse(first);
        if (pathname.endsWith("/issue/RHCLOUD-2/comment")) {
          // A label-lagged control is skipped before its comments are read,
          // so a failing comments response here must never surface.
          if (options.lagFirst) return new Response("forbidden", { status: 403 });
          return jiraResponse(commentPage(options.firstComments ?? [approval]));
        }
        if (pathname.endsWith("/issue/RHCLOUD-8")) return jiraResponse(second);
        if (pathname.endsWith("/issue/RHCLOUD-8/comment"))
          return jiraResponse(commentPage(options.secondComments ?? [plannerCommand("12")]));
        unexpected.push(pathname);
        return jiraResponse({ issues: [], isLast: true });
      },
    },
  });
  const input = fabricProjectState.input.parse({
    controlLabel,
    teamFieldId,
    implementationLabel,
    includeBacklog: true,
  });
  const result = await fabricProjectState.run(ctx, input);
  return { result, memoryReads: memoryReads.count, unexpected };
}

const task = (snapshot_hash, options = {}) => ({
  external_key: control.key,
  source_type: "jira",
  instance_id: instanceId,
  status: "active",
  metadata: { snapshot_hash, processed_comment_ids: [approval.id] },
  ...options,
});

test("a later phase can start while unrelated earlier work is in progress", async () => {
  const block = (key) => ({ type: { name: "Blocks" }, inwardIssue: { key } });
  const first = ticket(3, { status: { name: "Release Pending" } });
  const unrelated = ticket(4, { status: { name: "In Progress" } });
  const ready = ticket(5, { labels: ["repo:demo", "phase:02"], issuelinks: [block(first.key)] });
  const waiting = ticket(6, {
    labels: ["repo:demo", "phase:02"],
    issuelinks: [block(unrelated.key)],
  });
  const options = { children: [first, unrelated, ready, waiting] };
  const result = project(await run(options));
  assert.equal(result.current_phase, "phase:01");
  assert.deepEqual(result.ready, [{ key: ready.key, repo_candidates: ["demo"] }]);
  assert.ok(result.waiting.includes(waiting.key));

  first.fields.issuelinks = [block(unrelated.key)];
  const reopened = project(await run(options));
  assert.deepEqual(reopened.ready, []);
  assert.ok(reopened.waiting.includes(ready.key));
});

test("selects direct Epic scope, releases completed external blockers, and observes PR-only changes", async () => {
  const first = project(await run());
  assert.equal(first.team_id, "team-1");
  assert.equal(first.first_run, true);
  assert.equal(first.current_phase, "phase:01");
  assert.deepEqual(
    first.tickets.map(({ key }) => key),
    ["RHCLOUD-3", "RHCLOUD-4", "RHCLOUD-5"],
  );
  assert.deepEqual(first.ready, [
    { key: "RHCLOUD-4", repo_candidates: ["demo"] },
    { key: "RHCLOUD-5", repo_candidates: ["demo"] },
  ]);
  assert.deepEqual(first.waiting, []);
  assert.deepEqual(first.new_comments, [
    { id: approval.id, body: "COORDINATOR: approved café", created: approval.created },
  ]);
  // The normalized plan snapshot records the same directional links used by
  // the execution gate, so dependency changes also trigger plan review.
  assert.deepEqual(first.plan_snapshot["RHCLOUD-5"].blockers, ["RHCLOUD-9"]);
  assert.deepEqual(first.waiting, []);
  // The current fingerprint also observes prerequisite changes so a completed
  // blocker wakes the Coordinator without requiring a ticket edit.
  assert.equal(
    first.snapshot_hash,
    "58234d6363862a4adfdb59fbfda487f386bf98d8cf6fe59ce7a13061fc11464c",
  );
  assert.equal(
    first.plan_snapshot_hash,
    "797f4206143d30ecc7187954c62d1fd939e74fa57f82279d5a66695cafc00ce9",
  );
  assert.equal(first.ticket_changes.baseline_missing, true);
  assert.equal(first.plan_change_required, false);
  assert.deepEqual(first.open_pull_requests, {
    "RHCLOUD-3": [
      {
        repo: "org/demo",
        number: 7,
        title: "Fix [rhcloud-3]",
        url: "https://github.com/org/demo/pull/7",
        labels: ["a", "z"],
      },
    ],
  });

  const stateOnly = ticket(2, {
    ...control.fields,
    labels: [controlLabel, "repo:demo", `${controlLabel}:blocked`],
  });
  const tasks = [
    task("ignored", { source_type: "github" }),
    ...Array.from({ length: 49 }, (_, i) =>
      task("unrelated", { external_key: `RHCLOUD-${100 + i}` }),
    ),
    task(first.snapshot_hash),
  ];
  assert.equal((await run({ control: stateOnly, comments: [approval], tasks })).status, "skip");
  const changed = project(
    await run({ tasks, pulls: [pr(7, "Fix [rhcloud-3]", ["a", "reviewed", "z"])] }),
  );
  assert.equal(changed.first_run, false);
  assert.deepEqual(changed.new_comments, []);
  assert.notEqual(changed.snapshot_hash, first.snapshot_hash);
});

test("a human PR opened after its Jira child enters Code Review wakes the coordinator", async () => {
  const children = [
    ticket(4, {
      status: { name: "Code Review" },
      assignee: { accountId: "human-owner" },
    }),
    ticket(5, { status: { name: "In Progress" }, labels: ["repo:demo"] }),
  ];
  const first = project(await run({ children, pulls: [] }));
  const tasks = [task(first.snapshot_hash, { metadata: { snapshot_hash: first.snapshot_hash } })];
  assert.equal(
    (await run({ children, pulls: [pr(5, "[RHCLOUD-5] Work in progress")], tasks })).status,
    "skip",
  );
  const changed = project(
    await run({ children, pulls: [pr(4, "[RHCLOUD-4] Ready for review")], tasks }),
  );
  assert.deepEqual(Object.keys(changed.open_pull_requests), ["RHCLOUD-4"]);
  assert.equal(changed.open_pull_requests["RHCLOUD-4"][0].number, 4);
  assert.equal(changed.plan_snapshot_hash, first.plan_snapshot_hash);
});

test("a qualified Fullsend repo label preserves plan scope and PR discovery", async () => {
  const props = {
    status: { name: "Code Review" },
    labels: ["phase:01", "repo:demo", implementationLabel],
  };
  const pulls = [pr(4, "[RHCLOUD-4] Ready for review")];
  const initial = project(await run({ children: [ticket(4, props)], pulls }));
  const routed = project(
    await run({
      children: [ticket(4, { ...props, labels: [...props.labels, "repo:org/demo"] })],
      pulls,
    }),
  );
  assert.equal(initial.open_pull_requests["RHCLOUD-4"][0].number, 4);
  assert.equal(routed.open_pull_requests["RHCLOUD-4"][0].number, 4);
  assert.equal(routed.plan_snapshot_hash, initial.plan_snapshot_hash);
  assert.deepEqual(routed.open_pull_requests, initial.open_pull_requests);
});

test("a qualified Fullsend repo label leaves a new child ready for its planned repo", async () => {
  const labels = ["phase:01", "repo:demo"];
  const initial = project(await run({ children: [ticket(4, { labels })] }));
  const qualified = project(
    await run({ children: [ticket(4, { labels: [...labels, "repo:org/demo"] })] }),
  );
  assert.deepEqual(initial.ready, [{ key: "RHCLOUD-4", repo_candidates: ["demo"] }]);
  assert.deepEqual(qualified.ready, initial.ready);
  assert.deepEqual(qualified.blocked_tickets, []);
  assert.deepEqual(qualified.tickets[0].repo_labels, ["repo:demo"]);
});

test("Code Review fallback isolates unsupported and failed repositories", async () => {
  const configured = {
    demo: repos.demo,
    broken: { upstream: "https://other.example/org/broken" },
    gitlab: { host: "gitlab", upstream: "https://github.com/org/gitlab" },
    "a-limited": { upstream: "https://github.com/org/limited" },
  };
  const allowedControl = ticket(2, {
    labels: [...control.fields.labels, "repo:broken", "repo:gitlab", "repo:a-limited"],
  });
  const githubReads = [];
  const reviewChild = ticket(4, { status: { name: "Code Review" } });
  const status = {
    control: allowedControl,
    repos: configured,
    children: [reviewChild],
    pulls: [pr(4, "[RHCLOUD-4] Review")],
    githubReads,
    githubStatuses: { "/service/github/repos/org/limited/pulls": 429 },
  };
  const result = project(await run(status));
  assert.equal(result.open_pull_requests["RHCLOUD-4"][0].number, 4);
  assert.deepEqual(result.github_pr_errors, {
    "a-limited": "upstream HTTP 429",
    broken: "Missing or unsupported upstream for repo broken",
  });
  assert.deepEqual(githubReads, [
    "/service/github/repos/org/limited/pulls",
    "/service/github/repos/org/demo/pulls",
  ]);

  const released = project(
    await run({
      ...status,
      children: [
        ticket(4, { status: { name: "Code Review" }, labels: ["phase:01", implementationLabel] }),
      ],
    }),
  );
  assert.equal(released.open_pull_requests["RHCLOUD-4"][0].number, 4);
  assert.deepEqual(released.github_pr_errors, result.github_pr_errors);
});

test("a missing upstream for handed-off work does not block other PR lookups", async () => {
  const githubReads = [];
  const result = project(
    await run({
      children: [
        ticket(4, { labels: ["phase:01", implementationLabel, "repo:entitlements-config"] }),
        ticket(5, { labels: ["phase:01", implementationLabel, "repo:demo"] }),
      ],
      pulls: [pr(5, "[RHCLOUD-5] Review")],
      githubReads,
    }),
  );
  assert.deepEqual(result.github_pr_errors, {
    "entitlements-config":
      "Missing or unsupported upstream for handed-off repo entitlements-config",
  });
  assert.equal(result.open_pull_requests["RHCLOUD-5"][0].number, 5);
  assert.deepEqual(githubReads, ["/service/github/repos/org/demo/pulls"]);
});

test("a Code Review child with any explicit out-of-scope repo gets no PR lookup", async () => {
  const githubReads = [];
  const children = [
    ticket(4, {
      status: { name: "Code Review" },
      labels: ["phase:01", "repo:demo", "repo:outside"],
    }),
    ticket(5, { status: { name: "Code Review" }, labels: ["phase:01", "repo:outside"] }),
  ];
  const result = project(
    await run({ children, githubReads, pulls: [pr(4, "[RHCLOUD-4] Review")] }),
  );
  assert.deepEqual(result.open_pull_requests, {});
  assert.deepEqual(githubReads, []);
});

test("ticket blockers do not suppress unrelated ready work; orphan control has its own stable gate", async () => {
  const owned = ticket(4, { assignee: { accountId: "owner" } });
  const outside = ticket(5, { labels: ["phase:01", "repo:foreign"] });
  const backlog = ticket(6);
  const otherTeam = ticket(7, {
    [teamFieldId]: { id: "other-team" },
    status: { name: "Done" },
  });
  const unassignedTeam = ticket(8, {
    [teamFieldId]: null,
    status: { name: "Done" },
  });
  const gated = project(
    await run({
      children: [owned, outside, backlog, otherTeam, unassignedTeam],
      params: { includeBacklog: false },
    }),
  );
  assert.deepEqual(gated.ready, [{ key: "RHCLOUD-6", repo_candidates: ["demo"] }]);
  assert.deepEqual(gated.gaps, []);
  assert.deepEqual(
    gated.tickets.map(({ key }) => key),
    ["RHCLOUD-4", "RHCLOUD-5", "RHCLOUD-6"],
  );
  assert.deepEqual(gated.blocked_tickets, [
    { key: "RHCLOUD-4", reasons: ["ticket is not unassigned"] },
    { key: "RHCLOUD-5", reasons: ["repo label is outside the control ticket's allowlist"] },
  ]);
  const duplicate = project(
    await run({ children: [ticket(4, { labels: [controlLabel, "phase:01"] })] }),
  );
  assert.ok(duplicate.gaps.includes("Parent has multiple same-Team control tickets"));
  assert.deepEqual(duplicate.ready, []);
  const orphan = ticket(2, { ...control.fields, parent: null });
  const report = project(await run({ control: orphan }));
  assert.equal(report.error, "Control ticket has no parent issue");
  assert.deepEqual(
    report.new_comments.map(({ id }) => id),
    [approval.id],
  );
  assert.equal(
    (await run({ control: orphan, tasks: [task(report.snapshot_hash)] })).status,
    "skip",
  );
});

test("closed controls do not route work, add gaps, or appear in plan changes", async () => {
  const previous = ticket(4, { labels: [controlLabel] });
  const finishedWork = ticket(5, { status: { name: "Closed" } });
  const ready = ticket(6);
  const earlier = project(await run({ children: [previous, finishedWork, ready] }));
  assert.ok(earlier.gaps.includes("Parent has multiple same-Team control tickets"));
  assert.equal(earlier.plan_snapshot[previous.key], undefined);

  for (const name of ["Closed", "Done", "Resolved", "Release Pending"]) {
    const closed = { ...previous, fields: { ...previous.fields, status: { name } } };
    const result = project(
      await run({
        children: [closed, finishedWork, ready],
        tasks: [
          task(earlier.snapshot_hash, {
            metadata: {
              snapshot_hash: earlier.snapshot_hash,
              plan_snapshot: earlier.plan_snapshot,
            },
          }),
        ],
      }),
    );
    assert.deepEqual(result.gaps, []);
    assert.deepEqual(result.ready, [{ key: ready.key, repo_candidates: ["demo"] }]);
    assert.deepEqual(Object.keys(result.plan_snapshot), [finishedWork.key, ready.key]);
    assert.deepEqual(result.ticket_changes.removed, []);
    assert.equal(result.plan_change_required, false);
  }

  const closedControl = { ...control, fields: { ...control.fields, status: { name: "Closed" } } };
  const skipped = await run({
    control: closedControl,
    myselfFailure: true,
    truncateComments: true,
  });
  assert.equal(skipped.status, "skip");
});

test("terminal Jira controls route archival for active and paused tasks without reading comments", async () => {
  const options = { myselfFailure: true, truncateComments: true };
  for (const status of ["in_progress", "paused", "archived"]) {
    const closed = { ...control, fields: { ...control.fields, status: { name: "Closed" } } };
    const result = await runPlacement([placementUser("120", "/coord plan")], {
      ...options,
      control: closed,
      tasks: [task("old", { status })],
    });
    if (status === "archived") {
      assert.equal(result.status, "skip");
      continue;
    }
    assert.equal(result.status, "start");
    assert.deepEqual(JSON.parse(result.content), { archive_closed: { control_key: control.key } });
  }
  const releasePending = {
    ...control,
    fields: { ...control.fields, status: { name: "Release Pending" } },
  };
  assert.equal(
    (await run({ ...options, control: releasePending, tasks: [task("old")] })).status,
    "skip",
  );
});

test("plan changes and pending approvals are reported against stored plan metadata", async () => {
  const first = project(await run({ children: [ticket(4)] }));
  const changedTicket = ticket(4, {
    summary: "Changed",
    updated: "2026-11-22",
    priority: { name: "High" },
    issuetype: { name: "Task" },
    issuelinks: [{ type: { name: "Relates" }, outwardIssue: { key: "RHCLOUD-7" } }],
  });
  const saved = task(first.snapshot_hash, {
    metadata: {
      snapshot_hash: first.snapshot_hash,
      plan_snapshot: first.plan_snapshot,
      approved_plan_snapshot_hash: first.plan_snapshot_hash,
      pending_plan_approval: true,
    },
  });
  const changed = project(await run({ children: [changedTicket, ticket(6)], tasks: [saved] }));
  assert.equal(changed.approved_plan_snapshot_changed, true);
  assert.equal(changed.plan_approval_pending, true);
  assert.equal(changed.plan_change_required, true);
  assert.deepEqual(
    changed.ticket_changes.added.map(({ key }) => key),
    ["RHCLOUD-6"],
  );
  // Link changes are plan inputs and therefore require approval as well as
  // affecting the execution gate.
  assert.deepEqual(Object.keys(changed.ticket_changes.changed[0].fields), [
    "issue_type",
    "priority",
    "related",
    "summary",
  ]);
  assert.equal(changed.approved_plan_snapshot_hash, first.plan_snapshot_hash);
  const noBaseline = project(
    await run({
      children: [changedTicket],
      tasks: [
        task(first.snapshot_hash, {
          metadata: {
            snapshot_hash: first.snapshot_hash,
            approved_plan_snapshot_hash: first.plan_snapshot_hash,
          },
        }),
      ],
    }),
  );
  assert.equal(noBaseline.ticket_changes.baseline_missing, true);
  assert.equal(noBaseline.plan_change_required, true);
  const pending = project(
    await run({
      children: [ticket(4)],
      comments: [
        approval,
        { id: "16", body: "COORDINATOR: approve", author: { accountId: "human-user" } },
      ],
      tasks: [saved],
    }),
  );
  assert.deepEqual(pending.ticket_changes.changed, []);
  assert.equal(pending.approved_plan_snapshot_changed, false);
  assert.equal(pending.plan_approval_pending, true);
  assert.equal(pending.plan_change_required, true);
  const removed = project(await run({ children: [], tasks: [saved] }));
  assert.deepEqual(
    removed.ticket_changes.removed.map(({ key }) => key),
    ["RHCLOUD-4"],
  );
});

test("no-sprint unassigned placeholders can hand off while owned/status tickets remain blocked", async () => {
  const children = [
    ticket(4, { assignee: { display_name: "Unassigned" } }),
    ticket(5, {
      assignee: { displayName: "Unassigned", accountId: "real-id" },
      status: { name: "In Progress" },
      labels: ["phase:01", "repo:foreign"],
    }),
  ];
  const result = project(await run({ children, params: { includeBacklog: false } }));
  assert.deepEqual(result.ready, [{ key: "RHCLOUD-4", repo_candidates: ["demo"] }]);
  assert.deepEqual(result.blocked_tickets, [
    {
      key: "RHCLOUD-5",
      reasons: [
        "repo label is outside the control ticket's allowlist",
        "status In Progress is not not-started",
      ],
    },
  ]);
  assert.equal(result.plan_snapshot["RHCLOUD-4"].assignee, "");
  assert.equal(result.plan_snapshot["RHCLOUD-5"].assignee, "real-id");
});

test("a human reset preempts Planner and only fresh commands survive the receipt", async () => {
  const old = plannerCommand("12", "/coord plan");
  const reset = plannerCommand("14", "/coord reset");
  const fresh = plannerCommand("15", "/coord plan after reset");
  const completed = {
    id: "16",
    body: "COORDINATOR: Coordinator update - Reset\n\nCoordinator reset completed: 14",
    author: ownComment.author,
  };
  const pending = await run({ comments: [old, reset, fresh] });
  assert.deepEqual(JSON.parse(pending.content), {
    reset: { control_key: control.key, request_comment_id: "14" },
  });
  const spoof = await run({ comments: [old, reset, { ...completed, author: approval.author }] });
  assert.deepEqual(JSON.parse(spoof.content), JSON.parse(pending.content));
  const after = await run({
    comments: [old, reset, fresh, completed, plannerReceiptComment("17", "12")],
  });
  assert.deepEqual(JSON.parse(after.content), {
    planner: { control_key: control.key, parent_key: parentKey, comment_id: "15" },
  });
  const paused = await run({
    comments: [old, reset, fresh],
    tasks: [task("", { status: "paused" })],
  });
  assert.equal(paused.status, "skip");
});

test("routed coordinator feedback trusts Jira authorship instead of copied bot markers", async () => {
  const comments = [
    approval,
    {
      id: "12",
      body: adf("heading", "COORDINATOR: coordinator UPDATE - Next steps"),
      author: { accountId: "authenticated-bot" },
    },
    {
      id: "13",
      body: "## Coordinator update - Plan\nbody",
      author: { accountId: "authenticated-bot" },
    },
    {
      id: "14",
      body: "COORDINATOR: proceed\nReport\nCoordinator action: continue",
      author: { accountId: "human-user" },
    },
    {
      id: "15",
      body: "COORDINATOR: Coordinator update from user",
      author: { accountId: "human-user" },
    },
    {
      id: "16",
      body: adf("heading", "COORDINATOR: h1. Coordinator update - approved"),
      author: { accountId: "authenticated-bot" },
    },
  ];
  const result = project(await run({ comments }));
  // Real bot comments are ignored even when they start with COORDINATOR:;
  // human comments remain feedback even if their body copies a bot marker.
  assert.deepEqual(
    result.new_comments.map(({ id }) => id),
    ["10", "14", "15"],
  );
  const botOnly = project(
    await run({ comments: [approval, comments[1], comments[2], comments[5]] }),
  );
  const routedOnly = project(await run({ comments: [approval] }));
  assert.equal(botOnly.snapshot_hash, routedOnly.snapshot_hash);
  const humanFeedback = project(await run({ comments: [approval, comments[3], comments[4]] }));
  assert.deepEqual(
    humanFeedback.new_comments.map(({ id }) => id),
    ["10", "14", "15"],
  );
});

test("planner requests preempt coordination after task state checks", async () => {
  const { result, memoryReads, unexpected } = await plannerRun({});
  assert.equal(result.status, "start", result.content);
  assert.deepEqual(JSON.parse(result.content), {
    planner: { control_key: "RHCLOUD-8", comment_id: "12", parent_key: "RHCLOUD-1" },
  });
  assert.equal(memoryReads, 1);
  assert.deepEqual(unexpected, []);

  // A label-lagged candidate is skipped before its comments are read, so a
  // failing comments fetch on it cannot block the remaining controls.
  const laggedFirst = await plannerRun({ lagFirst: true });
  assert.equal(laggedFirst.result.status, "start", laggedFirst.result.content);
  assert.deepEqual(JSON.parse(laggedFirst.result.content), {
    planner: { control_key: "RHCLOUD-8", comment_id: "12", parent_key: "RHCLOUD-1" },
  });
  assert.deepEqual(laggedFirst.unexpected, []);

  // An answered command (receipt marker quotes the command comment id) and a
  // route that is not the first line both fall through to coordination.
  const answered = project(
    await run({
      comments: [plannerCommand("12", "PLANNER: /coord plan"), plannerReceiptComment("13", "12")],
    }),
  );
  assert.equal(answered.control_key, "RHCLOUD-2");
  assert.deepEqual(answered.new_comments, []);
  assert.equal(answered.planner_plan.comment_id, null);
  assert.equal(answered.planner_plan.state_missing, true);
  const notFirstLine = project(
    await run({
      comments: [
        {
          id: "12",
          body: "Could you explain how this works?\n/coord plan",
          created: "",
          author: { accountId: "human-user" },
        },
      ],
    }),
  );
  assert.equal(notFirstLine.control_key, "RHCLOUD-2");
  assert.deepEqual(
    notFirstLine.new_comments.map(({ id }) => id),
    ["12"],
  );

  // A control whose label already fell out of the search index cannot route
  // a planner request; it is simply not enrolled.
  const lagged = structuredClone(control);
  lagged.fields.labels = ["repo:demo"];
  assert.equal((await run({ control: lagged, comments: [plannerCommand("12")] })).status, "skip");
});

test("a publication-blocked Planner request stays quiet until new user input arrives", async () => {
  const requestId = "12";
  const comments = [
    plannerCommand(requestId, "PLANNER: /coord plan"),
    plannerReceiptComment("20", requestId, "Plan publication blocked"),
  ];
  const options = {
    comments,
    tasks: [blockedPlannerTask(requestId)],
    taskDocuments: { [control.key]: blockedPlannerTaskDocument(requestId) },
  };

  const repeated = await run(options);
  assert.equal(repeated.status, "skip");
  assert.match(repeated.content, /No changed RHCLOUD control tickets/);

  const retried = await run({
    ...options,
    comments: [...comments, plannerCommand("21", "PLANNER: /coord plan focus on rollout")],
  });
  assert.equal(retried.status, "start", retried.content);
  assert.deepEqual(JSON.parse(retried.content), {
    planner: { control_key: control.key, comment_id: "21", parent_key: parentKey },
  });
});

test("an old input-bound Jira receipt does not acknowledge a refreshed planner draft", async () => {
  const children = [handedOff, ticket(4), blockedByOtherTeam];
  const document = plannerTaskDocument(children);
  const olderInput = "a".repeat(64);
  const currentInput = "b".repeat(64);
  const oldReceipt = plannerReceiptComment("19", "12", `Planner publication input: ${olderInput}`);
  const newReceipt = plannerReceiptComment(
    "20",
    "12",
    `Planner publication input: ${currentInput}`,
  );
  const options = {
    children,
    tasks: [task("older-state")],
    comments: [plannerCommand("12"), oldReceipt],
  };
  const draft = await run({
    ...options,
    taskDocuments: {
      [control.key]: { ...document, data: { ...document.data, status: "mapping" } },
    },
  });
  assert.equal(draft.status, "start", draft.content);
  assert.equal(JSON.parse(draft.content).planner.comment_id, "12");

  const ready = await run({
    ...options,
    comments: [...options.comments, newReceipt],
    taskDocuments: {
      [control.key]: { ...document, data: { ...document.data, publication_input: currentInput } },
    },
  });
  const coordinated = project(ready);
  assert.equal(coordinated.planner_plan.comment_id, "20");
});

test("a prepared plan with a matching Jira receipt recovers before a newer Planner command", async () => {
  const children = [handedOff, ticket(4), blockedByOtherTeam];
  const document = plannerTaskDocument(children);
  const input = "a".repeat(64);
  const earlier = plannerCommand("12");
  const receipt = plannerReceiptComment("20", "12", `Planner publication input: ${input}`);
  const newer = plannerCommand("21", "/coord plan check the new scope");
  const prepared = {
    ...document.data,
    status: "prepared",
    published_comment_id: null,
    publication_input: input,
  };
  const route = async (data, jiraReceipt = receipt) => {
    const result = await run({
      children,
      tasks: [task("planner-task")],
      comments: [earlier, jiraReceipt, newer],
      taskDocuments: { [control.key]: { ...document, data } },
    });
    assert.equal(result.status, "start", result.content);
    return JSON.parse(result.content).planner.comment_id;
  };

  assert.equal(await route(prepared), "12");
  assert.equal(await route({ ...prepared, status: "published", published_comment_id: "20" }), "21");
  assert.equal(await route({ ...prepared, publication_input: "b".repeat(64) }), "21");
  assert.equal(await route(prepared, { ...receipt, author: { accountId: "human-user" } }), "21");
});

test("fresh Coordinator feedback still runs for a publication-blocked Planner task", async () => {
  const requestId = "12";
  const result = await run({
    comments: [
      plannerCommand(requestId, "PLANNER: /coord plan"),
      plannerReceiptComment("20", requestId, "Plan publication blocked"),
      {
        id: "21",
        body: "Please continue with the available implementation tickets.",
        author: { accountId: "human-user" },
      },
    ],
    tasks: [blockedPlannerTask(requestId)],
    taskDocuments: { [control.key]: blockedPlannerTaskDocument(requestId) },
  });

  assert.equal(result.status, "start", result.content);
  const payload = JSON.parse(result.content);
  assert.deepEqual(payload.projects[0].new_comments, [
    {
      id: "21",
      body: "Please continue with the available implementation tickets.",
      created: null,
    },
  ]);
});

test("only the authenticated Jira bot's planner comment can acknowledge a request", async () => {
  const request = {
    id: "50",
    body: "PLANNER: /coord plan",
    author: { accountId: "requester" },
  };
  const receipt = {
    id: "51",
    body: "PLANNER: Planner update - Context required\n\nPlanner request comment: 50",
    author: { accountId: "another-user" },
  };
  const result = await run({ comments: [request, receipt] });
  assert.equal(result.status, "start", result.content);
  assert.deepEqual(JSON.parse(result.content).planner, {
    control_key: control.key,
    parent_key: parentKey,
    comment_id: "50",
  });
  assert.deepEqual(result.runnerContext, { verifiedJiraAccountId: "authenticated-bot" });
  const acknowledged = await run({
    comments: [request, { ...receipt, author: { accountId: "authenticated-bot" } }],
  });
  assert.equal(JSON.parse(acknowledged.content).planner, undefined);
  assert.deepEqual(acknowledged.runnerContext, { verifiedJiraAccountId: "authenticated-bot" });
  assert.equal(JSON.parse(acknowledged.content).projects[0].planner_plan.comment_id, null);
  assert.doesNotMatch(acknowledged.content, /authenticated-bot|another-user/);
});

test("the preflight fails closed when dispatcher Jira identity cannot be verified", async () => {
  const result = await run({ myselfFailure: true });
  assert.equal(result.status, "error");
  assert.match(result.content, /verify Jira bot account/);
});

// --- planner blocked-retry pacing (REHOR-289 machinery on the planner route) ---

test("identical failed planner request is paced until the window, a new comment, or new blockers", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-07T10:00:00Z") });
  const scope = "planner-pacing";
  // The coordination fingerprint ignores planner commands, so a snapshot
  // captured without comments also matches a scan that only adds one.
  const captured = await run({ instanceId: scope, comments: [] });
  assert.equal(captured.status, "start", captured.content);
  const snapshotHash = JSON.parse(captured.content).projects[0].snapshot_hash;
  const blockedTask = (blockers) => ({
    external_key: control.key,
    source_type: "jira",
    instance_id: scope,
    status: "in_progress",
    metadata: { snapshot_hash: snapshotHash, blockers },
  });
  const scan = (over = {}) =>
    run({
      instanceId: scope,
      comments: [plannerCommand("12")],
      tasks: [blockedTask(["Could not verify the coordinator Jira account"])],
      params: { blocked_retry_minutes: 120 },
      ...over,
    });
  // First attempt: the request is offered and the offer is recorded.
  const offered = await scan();
  assert.deepEqual(JSON.parse(offered.content).planner, {
    control_key: control.key,
    parent_key: parentKey,
    comment_id: "12",
  });
  // Same planner comment, same recorded blockers, unchanged snapshot, inside
  // the window: the planner route is not re-offered and the control is
  // unchanged, so the scan degrades to a plain skip.
  assert.equal((await scan()).status, "skip");
  assert.equal((await scan()).status, "skip");
  // Window expiry is a valid wakeup: the request is offered again.
  t.mock.timers.tick(120 * 60_000);
  const reoffered = await scan();
  assert.deepEqual(JSON.parse(reoffered.content).planner, {
    control_key: control.key,
    parent_key: parentKey,
    comment_id: "12",
  });
  // A new human planner command supersedes the earlier request and wakes
  // immediately even inside the fresh window.
  const rerequested = await scan({
    comments: [plannerCommand("12"), plannerCommand("15")],
  });
  assert.deepEqual(JSON.parse(rerequested.content).planner, {
    control_key: control.key,
    parent_key: parentKey,
    comment_id: "15",
  });
  // A different pending request comment id is a different signal entirely.
  // The receipt moves this control to the document-checked route, so the
  // scan provides the stored plan document that path requires.
  const superseded = await scan({
    comments: [plannerCommand("15"), plannerReceiptComment("13", "12")],
    taskDocuments: {
      [control.key]: plannerTaskDocument([handedOff, ticket(4), blockedByOtherTeam]),
    },
  });
  assert.deepEqual(JSON.parse(superseded.content).planner, {
    control_key: control.key,
    parent_key: parentKey,
    comment_id: "15",
  });
  // Changed recorded blockers wake immediately inside the window.
  const changed = await scan({
    tasks: [blockedTask(["Konflux build failing with HTTP 401"])],
  });
  assert.deepEqual(JSON.parse(changed.content).planner, {
    control_key: control.key,
    parent_key: parentKey,
    comment_id: "12",
  });
});

test("planner blocked-retry leaves first attempts and blocker-free tasks unpaced", async () => {
  const scope = "planner-pacing-untracked";
  const scan = (tasks) =>
    run({
      instanceId: scope,
      comments: [plannerCommand("12")],
      tasks,
      params: { blocked_retry_minutes: 120 },
    });
  // No coordinator task recorded yet: the first attempt is always offered.
  assert.equal(JSON.parse((await scan([])).content).planner.comment_id, "12");
  // A task without recorded blockers never paces.
  const bare = await scan([
    {
      external_key: control.key,
      source_type: "jira",
      instance_id: scope,
      status: "in_progress",
      metadata: { snapshot_hash: "stale" },
    },
  ]);
  assert.equal(JSON.parse(bare.content).planner.comment_id, "12");
});

test("planner requests stay unconditional without blocked_retry_minutes", async () => {
  const scope = "planner-pacing-default";
  const scan = () => run({ instanceId: scope, comments: [plannerCommand("12")], tasks: [] });
  // Backward-compatible default: the gate is inactive, so every scan
  // re-offers the request exactly like the legacy Python routing.
  const first = await scan();
  const second = await scan();
  for (const result of [first, second]) {
    assert.equal(result.status, "start", result.content);
    assert.deepEqual(JSON.parse(result.content).planner, {
      control_key: control.key,
      parent_key: parentKey,
      comment_id: "12",
    });
  }
});

test("identical blocked resolve request is paced until the window, a new comment, or new blockers", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-07T10:00:00Z") });
  const scope = "resolver-pacing";
  const resolveRequest = {
    id: "100",
    body: "/coord resolve",
    created: "2026-12-18T12:00:00.000Z",
    author: { accountId: "human-user", accountType: "atlassian", displayName: "Human" },
  };
  // Capture the snapshot the way the coordinator's failed cycle leaves it:
  // the resolve request comment is part of the coordination fingerprint, so
  // the recorded snapshot must include it for later scans to be unchanged.
  const captured = await run({ instanceId: scope, comments: [resolveRequest] });
  assert.equal(captured.status, "start", captured.content);
  const snapshotHash = JSON.parse(captured.content).projects[0].snapshot_hash;
  const blockedTask = (blockers) => ({
    external_key: control.key,
    source_type: "jira",
    instance_id: scope,
    status: "in_progress",
    metadata: { snapshot_hash: snapshotHash, blockers },
  });
  const scan = (over = {}) =>
    run({
      instanceId: scope,
      comments: [resolveRequest],
      tasks: [blockedTask(["Missing Rehor resolver_context for request 100"])],
      params: { blocked_retry_minutes: 120 },
      ...over,
    });
  // First attempt: the request is offered with its resolver context and the
  // offer is recorded.
  const offered = project(await scan());
  assert.equal(offered.resolver_context.request_comment_id, "100");
  // Same request comment, same recorded blockers, unchanged snapshot, inside
  // the window: the resolve request is not re-offered and the control is
  // unchanged, so the scan degrades to a plain skip.
  assert.equal((await scan()).status, "skip");
  assert.equal((await scan()).status, "skip");
  // Window expiry is a valid wakeup: the request is offered again.
  t.mock.timers.tick(120 * 60_000);
  const reoffered = project(await scan());
  assert.equal(reoffered.resolver_context.request_comment_id, "100");
  // A new human comment wakes the request immediately inside the window.
  const woken = project(
    await scan({
      comments: [
        resolveRequest,
        {
          id: "101",
          body: "Please retry the resolve after the fix",
          created: "2026-12-18T12:05:00.000Z",
          author: { accountId: "human-user", accountType: "atlassian", displayName: "Human" },
        },
      ],
    }),
  );
  assert.equal(woken.resolver_context.request_comment_id, "100");
  // Changed recorded blockers wake immediately inside the window.
  const changed = project(
    await scan({
      tasks: [blockedTask(["project-resolver subagent unavailable"])],
    }),
  );
  assert.equal(changed.resolver_context.request_comment_id, "100");
  // Reworded blocker prose keeps the same stable identity, so the pacing
  // window still holds (REHOR-289): the coordinator rewords its recorded
  // blockers between blocked cycles.
  assert.equal(
    (
      await scan({
        tasks: [blockedTask(["project-resolver subagent not reachable this session"])],
      })
    ).status,
    "skip",
  );
});

test("resolver blocked-retry leaves first attempts and blocker-free tasks unpaced", async () => {
  const scope = "resolver-pacing-untracked";
  const resolveRequest = {
    id: "100",
    body: "/coord resolve",
    created: "2026-12-18T12:00:00.000Z",
    author: { accountId: "human-user", accountType: "atlassian", displayName: "Human" },
  };
  const scan = (tasks) =>
    run({
      instanceId: scope,
      comments: [resolveRequest],
      tasks,
      params: { blocked_retry_minutes: 120 },
    });
  // No coordinator task recorded yet: the first attempt is always offered.
  assert.equal(project(await scan([])).resolver_context.request_comment_id, "100");
  // A task without recorded blockers never paces.
  const bare = project(
    await scan([
      {
        external_key: control.key,
        source_type: "jira",
        instance_id: scope,
        status: "in_progress",
        metadata: { snapshot_hash: "stale" },
      },
    ]),
  );
  assert.equal(bare.resolver_context.request_comment_id, "100");
});

test("resolve requests stay unconditional without blocked_retry_minutes", async () => {
  const scope = "resolver-pacing-default";
  const resolveRequest = {
    id: "100",
    body: "/coord resolve",
    created: "2026-12-18T12:00:00.000Z",
    author: { accountId: "human-user", accountType: "atlassian", displayName: "Human" },
  };
  const scan = () =>
    run({ instanceId: scope, comments: [resolveRequest], children: [ticket(4)], tasks: [] });
  // Backward-compatible default: the gate is inactive, so every scan
  // re-offers the request exactly like the legacy behavior.
  const first = project(await scan());
  const second = project(await scan());
  for (const result of [first, second]) {
    assert.equal(result.resolver_context.request_comment_id, "100");
  }
});

test("planner plan is restored from the task document, not comment payloads", async () => {
  const childIssues = [handedOff, ticket(4), blockedByOtherTeam];
  const digest = planDigest(plannerTicketSnapshot(childIssues, teamFieldId));
  const document = plannerTaskDocument(childIssues);
  const expectedAssignments = Object.fromEntries(
    childIssues.map(({ key }) => [
      key,
      {
        phase: "phase:01",
        repository: "demo",
        lane: "human",
        dependencies: [],
        criterion_ids: [],
        definition_of_done: [],
        touched_modules: [],
      },
    ]),
  );

  const none = project(await run());
  assert.equal(none.planner_plan.comment_id, null);
  assert.deepEqual(none.planner_plan.assignments, {});
  assert.equal(none.planner_plan.current, false);
  assert.equal(none.planner_plan.current_snapshot_hash, digest);
  assert.equal(none.planner_plan_current, false);

  const restored = project(
    await run({
      tasks: [task("prior-snapshot")],
      taskDocuments: { [control.key]: document },
      comments: [
        approval,
        // A conflicting legacy payload must not override the stored plan.
        plannerReceiptComment("21", "12", coordinationBlock("0".repeat(64), {})),
      ],
    }),
  );
  assert.equal(restored.planner_plan_current, true);
  assert.deepEqual(restored.planner_plan, {
    comment_id: "20",
    assignments: expectedAssignments,
    current: true,
    input_snapshot_hash: digest,
    current_snapshot_hash: digest,
    plan_version: 1,
    diff: [],
    questions: [],
    assumptions: [],
    tickets: document.data.plan.tickets,
    parking: [],
    state_missing: false,
    reinitialization_required: false,
    reinitialization_action_id: "planner-state-reinit-RHCLOUD-2-797f4206143d",
  });

  // The stored document remains visible but is marked stale when live ticket
  // inputs diverge from its saved snapshot.
  const olderChildren = [
    handedOff,
    ticket(4, { description: "Earlier scope" }),
    blockedByOtherTeam,
  ];
  const stale = project(
    await run({
      tasks: [task("prior-snapshot")],
      taskDocuments: {
        [control.key]: plannerTaskDocument(childIssues, { snapshotChildren: olderChildren }),
      },
    }),
  );
  assert.equal(stale.planner_plan_current, false);
  assert.equal(
    stale.planner_plan.input_snapshot_hash,
    plannerTaskDocument(childIssues, { snapshotChildren: olderChildren }).data.input_snapshot_hash,
  );
  assert.deepEqual(stale.planner_plan.assignments, expectedAssignments);
});

test("a coordinator task predating the document store completes its scan", async () => {
  // The empty-list incident: FastMCP sends no text content for an empty
  // task_document_list, so every coordinator task without a durable
  // planner-plan-v1 document used to fail the whole scan with "returned no
  // JSON content". With prior plan activity the scan must instead complete,
  // report the missing planner state, and gate reinitialization on the
  // marker comment.
  const priorActivity = [approval, ownComment, plannerReceiptComment("13", "12")];
  const missing = project(await run({ tasks: [task("prior-snapshot")], comments: priorActivity }));
  assert.equal(missing.planner_plan.state_missing, true);
  assert.equal(missing.planner_plan.reinitialization_required, true);
  assert.equal(
    missing.planner_plan.reinitialization_action_id,
    "planner-state-reinit-RHCLOUD-2-797f4206143d",
  );
  // Once the re-initialization marker is posted the same scan stays quiet:
  // the state is still missing but the request is already recorded.
  const requested = project(
    await run({
      tasks: [task("prior-snapshot")],
      comments: [
        ...priorActivity,
        {
          id: "14",
          body: "Coordinator action: planner-state-reinit-RHCLOUD-2-797f4206143d",
          author: { accountId: "authenticated-bot" },
        },
      ],
    }),
  );
  assert.equal(requested.planner_plan.state_missing, true);
  assert.equal(requested.planner_plan.reinitialization_required, false);
});

test("plain questions and planner receipts wake the coordinator", async () => {
  const base = project(await run());
  const plain = { id: "12", body: "What can the Coordinator do?", created: "2026-11-21" };
  const question = project(
    await run({
      comments: [approval, ownComment, { ...plain, author: { accountId: "human-user" } }],
      tasks: [task(base.snapshot_hash)],
    }),
  );
  assert.deepEqual(question.new_comments, [plain]);
  assert.notEqual(question.snapshot_hash, base.snapshot_hash);
  assert.equal(
    (
      await run({
        comments: [approval, ownComment, plain],
        tasks: [task(base.snapshot_hash)],
      })
    ).status,
    "skip",
  );
  const woken = project(
    await run({
      comments: [approval, ownComment, plannerReceiptComment("13", "12")],
      tasks: [task(base.snapshot_hash)],
    }),
  );
  // The latest planner receipt and prerequisite snapshot are both wake inputs.
  assert.equal(
    woken.snapshot_hash,
    "fe1bd37d2f0a9f02ecc83766775b436071a6c522bbbc1ed20efb4fa8f5b6f94b",
  );
  assert.equal(woken.first_run, false);
  assert.deepEqual(woken.new_comments, []);
  assert.equal(woken.planner_plan.comment_id, null);
  assert.deepEqual(woken.planner_plan.assignments, {});
  assert.equal(woken.planner_plan.state_missing, true);
  assert.equal(woken.planner_plan.reinitialization_required, true);
});

test("plan snapshot matches the Python reference and the fingerprint ignores Jira timestamps", async () => {
  const description = adf("paragraph", "café's 🧶\nworks");
  const child = ticket(4, {
    description,
    updated: "2026-11-23T12:00:00.000+0000",
    priority: { id: "1", name: "High" },
    issuetype: { name: "Task" },
    assignee: { display_name: "Unassigned" },
    issuelinks: [{ type: { name: "Relates" }, outwardIssue: { key: "RHCLOUD-8" } }],
  });
  const result = project(await run({ children: [child] }));
  // Generated by running the real mcp-atlassian 0.23.1 models plus the
  // Fabric Python reference (upstream 1c46494) over this Jira data; see
  // test/fixtures/project-state-parity/generate.py.
  assert.equal(
    result.plan_snapshot_hash,
    "d84257c060b35b85ee35bd56d8626683094058a468a325a6b3c07e948eee3c1a",
  );
  assert.equal(
    result.snapshot_hash,
    "00aa35af03db5bb1a4d648cabe00e53d5467dddbafcf3457d40362587d8a6c6e",
  );
  // ADF descriptions flatten to the mcp-atlassian text form, and related
  // links are included in the normalized plan snapshot.
  assert.equal(result.plan_snapshot[child.key].description, "café's 🧶\nworks");
  assert.deepEqual(result.plan_snapshot[child.key].related, ["RHCLOUD-8"]);
  assert.equal(result.plan_snapshot[child.key].priority, "High");
  const sprintOnly = ticket(4, { ...child.fields, customfield_10020: [{ id: 123 }] });
  assert.equal(project(await run({ children: [sprintOnly] })).snapshot_hash, result.snapshot_hash);
  const timestampOnly = ticket(4, { ...child.fields, updated: "2026-12-01T12:00:00.000+0000" });
  assert.equal(
    (await run({ children: [timestampOnly], tasks: [task(result.snapshot_hash)] })).status,
    "skip",
  );
});

// Fixtures transcribed from the Python reference preflight test scenario
// (bootstrap, skip while unchanged, wake on completion). The goldens below
// were generated by running coordinator_helpers.py at Fabric upstream 1c46494
// against this exact Jira data with the reads stubbed. The scan fingerprints
// were updated to omit Jira's updated timestamp from child issues.
const parityParent = {
  key: parentKey,
  fields: {
    summary: "Parent epic",
    description: "Epic holding the coordinator work",
    status: { name: "New" },
    labels: [],
    [teamFieldId]: null,
  },
};
const parityControl = ticket(2, {
  [teamFieldId]: { id: "42" },
  summary: "Ticket 2",
  description: "Coordinate the work",
  updated: "2026-11-20T09:00:00.000+0000",
  priority: { name: "Medium", id: "3" },
  issuetype: { name: "Task" },
  labels: ["dev-bot-coordinator", "repo:demo"],
});
const parityChild = (extra = {}) =>
  ticket(3, {
    [teamFieldId]: { id: "42" },
    summary: "First implementation ticket",
    description: "Clear acceptance criteria",
    updated: "2026-11-21T10:00:00.000+0000",
    priority: { name: "Medium", id: "3" },
    issuetype: { name: "Story" },
    labels: ["phase:01"],
    issuelinks: [{ type: { name: "Relates" }, outwardIssue: { key: "RHCLOUD-2" } }],
    ...extra,
  });
const parityRun = (options = {}) =>
  run({
    control: options.control ?? parityControl,
    parent: parityParent,
    comments: [],
    tasks: options.tasks ?? [],
    ...options,
  });
const goldenBootstrap = JSON.parse(`
{
  "allowed_repos": [
    "demo"
  ],
  "approved_plan_snapshot_changed": false,
  "approved_plan_snapshot_hash": null,
  "blocked_tickets": [],
  "control_key": "RHCLOUD-2",
  "current_phase": "phase:01",
  "first_run": true,
  "gaps": [],
  "github_pr_errors": {},
  "legacy_plan_snapshot_migrated": false,
  "new_comments": [],
  "open_pull_requests": {},
  "parent_key": "RHCLOUD-1",
  "parked": [],
  "plan_approval_pending": false,
  "plan_change_required": false,
  "planner_plan": {
    "assignments": {},
    "comment_id": null,
    "current": false,
    "current_snapshot_hash": "f203933c8c1bbaa03025546c4fb7be7e90863f793e55f8ad70d1169a986e8dc2",
    "input_snapshot_hash": null,
    "state_missing": true,
    "reinitialization_required": false,
    "reinitialization_action_id": "planner-state-reinit-RHCLOUD-2-9046c0d105f4"
  },
  "planner_plan_current": false,
  "plan_snapshot": {
    "RHCLOUD-3": {
      "assignee": "",
      "blockers": [],
      "description": "Clear acceptance criteria",
      "issue_type": "Story",
      "phase_labels": [
        "phase:01"
      ],
      "planning_labels": [],
      "priority": "Medium",
      "related": ["RHCLOUD-2"],
      "repo_labels": [],
      "summary": "First implementation ticket",
      "team_id": "42"
    }
  },
  "plan_snapshot_hash": "9046c0d105f4426534ef1ba940ab3c2c81ca2d028906c2a541abaa5b95e4fb04",
  "ready": [
    {
      "key": "RHCLOUD-3",
      "repo_candidates": [
        "demo"
      ]
    }
  ],
  "snapshot_hash": "1436777842dbfa09d90c1991f3758eafa80445f7282f97108135417dba83649e",
  "state": null,
  "team_field_id": "customfield_10001",
  "team_id": "42",
  "ticket_changes": {
    "added": [],
    "baseline_missing": true,
    "changed": [],
    "removed": []
  },
  "tickets": [
    {
      "assignee": false,
      "blockers": [],
      "description": "Clear acceptance criteria",
      "implementation_labeled": false,
      "key": "RHCLOUD-3",
      "phase_labels": [
        "phase:01"
      ],
      "repo_labels": [],
      "status": "New",
      "team_id": "42",
      "suggested_team_id": "",
      "summary": "First implementation ticket"
    }
  ],
  "waiting": []
}`);
const goldenWake = JSON.parse(`
{
  "allowed_repos": [
    "demo"
  ],
  "approved_plan_snapshot_changed": false,
  "approved_plan_snapshot_hash": "9046c0d105f4426534ef1ba940ab3c2c81ca2d028906c2a541abaa5b95e4fb04",
  "blocked_tickets": [],
  "control_key": "RHCLOUD-2",
  "current_phase": null,
  "first_run": false,
  "gaps": [],
  "github_pr_errors": {},
  "legacy_plan_snapshot_migrated": true,
  "new_comments": [],
  "open_pull_requests": {},
  "parent_key": "RHCLOUD-1",
  "parked": [],
  "plan_approval_pending": false,
  "plan_change_required": false,
  "planner_plan": {
    "assignments": {
      "RHCLOUD-3": {
        "phase": "phase:01",
        "repository": "demo",
        "lane": "human",
        "dependencies": [],
        "criterion_ids": [],
        "definition_of_done": [],
        "touched_modules": []
      }
    },
    "comment_id": "20",
    "current": true,
    "current_snapshot_hash": "f203933c8c1bbaa03025546c4fb7be7e90863f793e55f8ad70d1169a986e8dc2",
    "input_snapshot_hash": "f203933c8c1bbaa03025546c4fb7be7e90863f793e55f8ad70d1169a986e8dc2",
    "plan_version": 1,
    "diff": [],
    "questions": [],
    "assumptions": [],
    "tickets": [
      {
        "id": "RHCLOUD-3",
        "dependencies": [],
        "criterion_ids": [],
        "definition_of_done": [],
        "touched_modules": [],
        "routing": { "repository": "demo", "lane": "human" }
      }
    ],
    "parking": [],
    "state_missing": false,
    "reinitialization_required": false,
    "reinitialization_action_id": "planner-state-reinit-RHCLOUD-2-9046c0d105f4"
  },
  "planner_plan_current": true,
  "plan_snapshot": {
    "RHCLOUD-3": {
      "assignee": "",
      "blockers": [],
      "description": "Clear acceptance criteria",
      "issue_type": "Story",
      "phase_labels": [
        "phase:01"
      ],
      "planning_labels": [],
      "priority": "Medium",
      "related": ["RHCLOUD-2"],
      "repo_labels": [],
      "summary": "First implementation ticket",
      "team_id": "42"
    }
  },
  "plan_snapshot_hash": "9046c0d105f4426534ef1ba940ab3c2c81ca2d028906c2a541abaa5b95e4fb04",
  "ready": [],
  "snapshot_hash": "807790211a9b7f1a871d6a3db977336a89f2333aa1a86739fc46879adcbd7cb4",
  "state": "dev-bot-coordinator:active",
  "team_field_id": "customfield_10001",
  "team_id": "42",
  "ticket_changes": {
    "added": [],
    "baseline_missing": false,
    "changed": [],
    "removed": []
  },
  "tickets": [
    {
      "assignee": false,
      "blockers": [],
      "description": "Clear acceptance criteria",
      "implementation_labeled": false,
      "key": "RHCLOUD-3",
      "phase_labels": [
        "phase:01"
      ],
      "repo_labels": [],
      "status": "Release Pending",
      "team_id": "42",
      "suggested_team_id": "",
      "summary": "First implementation ticket"
    }
  ],
  "waiting": []
}`);

test("start content is identical to the Fabric Python preflight reference output", async () => {
  const bootstrap = project(await parityRun({ children: [parityChild()] }));
  assert.deepEqual(bootstrap, goldenBootstrap);

  const activeControl = structuredClone(parityControl);
  activeControl.fields.labels.push("dev-bot-coordinator:active");
  const stored = task(bootstrap.snapshot_hash, {
    metadata: {
      snapshot_hash: bootstrap.snapshot_hash,
      plan_snapshot: bootstrap.plan_snapshot,
      approved_plan_snapshot_hash: bootstrap.plan_snapshot_hash,
    },
  });
  assert.equal(
    (
      await parityRun({
        control: activeControl,
        children: [parityChild()],
        tasks: [stored],
        taskDocuments: { [control.key]: plannerTaskDocument([parityChild()]) },
      })
    ).status,
    "skip",
  );

  // A status-only change wakes the coordinator through the fingerprint but
  // leaves the plan digest untouched, so no plan revision is required.
  const completed = parityChild({ status: { name: "Release Pending" } });
  const woken = project(
    await parityRun({
      control: activeControl,
      children: [completed],
      tasks: [stored],
      taskDocuments: { [control.key]: plannerTaskDocument([parityChild()]) },
    }),
  );
  assert.deepEqual(woken, goldenWake);
  assert.equal(woken.plan_snapshot_hash, bootstrap.plan_snapshot_hash);
});

test("legacy plan snapshots require approval when new assignee and link inputs are missing", async () => {
  // This older snapshot has only the assignee boolean and old link fields.
  // Current snapshots preserve assignee identity and normalized links, so
  // those missing plan inputs require one fresh approval before handoff.
  const legacySnapshot = {
    "RHCLOUD-3": {
      summary: "First implementation ticket",
      description: "Clear acceptance criteria",
      updated: "2026-11-21T10:00:00.000+0000",
      status: "New",
      assignee: false,
      priority: "Medium",
      issue_type: "Story",
      team_id: "42",
      labels: ["phase:01", "triaged", "implementation-bot"],
      phase_labels: ["phase:01"],
      repo_labels: [],
      planning_labels: ["implementation-bot", "triaged"],
      blockers: [],
      related: [],
    },
  };
  const legacyDigest = planDigest(legacySnapshot);
  const handedOff = parityChild({ labels: ["phase:01", "triaged", implementationLabel] });
  const legacyTask = (metadata) =>
    task("stale-wake-hash", {
      metadata: { snapshot_hash: "stale-wake-hash", plan_snapshot: legacySnapshot, ...metadata },
    });

  const migrated = project(
    await parityRun({
      children: [handedOff],
      tasks: [legacyTask({ approved_plan_snapshot_hash: legacyDigest })],
    }),
  );
  assert.equal(migrated.legacy_plan_snapshot_migrated, false);
  assert.equal(migrated.approved_plan_snapshot_hash, legacyDigest);
  assert.notEqual(migrated.approved_plan_snapshot_hash, migrated.plan_snapshot_hash);
  assert.deepEqual(migrated.ticket_changes.changed[0].fields, {
    assignee: { before: false, after: "" },
    related: { before: [], after: ["RHCLOUD-2"] },
  });
  assert.equal(migrated.approved_plan_snapshot_changed, true);
  assert.equal(migrated.plan_change_required, true);
  assert.deepEqual(migrated.plan_snapshot["RHCLOUD-3"].planning_labels, []);
  assert.deepEqual(Object.keys(migrated.plan_snapshot["RHCLOUD-3"]).sort(), [
    "assignee",
    "blockers",
    "description",
    "issue_type",
    "phase_labels",
    "planning_labels",
    "priority",
    "related",
    "repo_labels",
    "summary",
    "team_id",
  ]);

  const mismatched = project(
    await parityRun({
      children: [handedOff],
      tasks: [legacyTask({ approved_plan_snapshot_hash: "0".repeat(64) })],
    }),
  );
  assert.equal(mismatched.legacy_plan_snapshot_migrated, false);
  assert.equal(mismatched.approved_plan_snapshot_changed, true);
  assert.equal(mismatched.plan_change_required, true);

  const pending = project(
    await parityRun({
      children: [handedOff],
      tasks: [
        legacyTask({ approved_plan_snapshot_hash: legacyDigest, pending_plan_approval: true }),
      ],
    }),
  );
  assert.equal(pending.legacy_plan_snapshot_migrated, false);
  assert.equal(pending.plan_approval_pending, true);
  assert.equal(pending.plan_change_required, true);

  // A real user label change is still reported and blocks the migration.
  const relabeled = project(
    await parityRun({
      children: [parityChild({ labels: ["phase:01", "triaged", "urgent"] })],
      tasks: [legacyTask({ approved_plan_snapshot_hash: legacyDigest })],
    }),
  );
  assert.equal(relabeled.legacy_plan_snapshot_migrated, false);
  assert.deepEqual(relabeled.ticket_changes.changed[0].fields.planning_labels, {
    before: ["implementation-bot", "triaged"],
    after: ["urgent"],
  });
  assert.equal(relabeled.plan_change_required, true);

  // A legacy snapshot carrying a different link set demands a fresh approval.
  const linkedLegacyTask = task("stale-wake-hash", {
    metadata: {
      snapshot_hash: "stale-wake-hash",
      plan_snapshot: {
        ...legacySnapshot,
        "RHCLOUD-3": { ...legacySnapshot["RHCLOUD-3"], related: ["RHCLOUD-8"] },
      },
      approved_plan_snapshot_hash: planDigest({
        ...legacySnapshot,
        "RHCLOUD-3": { ...legacySnapshot["RHCLOUD-3"], related: ["RHCLOUD-8"] },
      }),
    },
  });
  const linkedLegacy = project(
    await parityRun({ children: [handedOff], tasks: [linkedLegacyTask] }),
  );
  assert.equal(linkedLegacy.legacy_plan_snapshot_migrated, false);
  assert.deepEqual(linkedLegacy.ticket_changes.changed[0].fields.related, {
    before: ["RHCLOUD-8"],
    after: ["RHCLOUD-2"],
  });
  assert.equal(linkedLegacy.plan_change_required, true);
});

test("plan digest inputs converge across REST and MCP issue shapes", () => {
  const restShape = {
    key: "RHCLOUD-7",
    fields: {
      parent: { key: parentKey },
      [teamFieldId]: { id: "42" },
      summary: "Shared summary",
      description: "Plain text",
      updated: "2026-11-23T12:00:00.000+0000",
      priority: { name: "High", id: "3" },
      issuetype: { name: "Story" },
      status: { name: "New" },
      labels: ["phase:01", "triaged"],
      issuelinks: [],
      assignee: null,
    },
  };
  // The shape the mcp-atlassian jira_search tool returns: fields flattened
  // to the top level, issuetype renamed to issue_type, custom fields wrapped
  // in {"value": ...}, timestamps reformatted, an Unassigned placeholder, and
  // empty collections (here issuelinks) omitted entirely.
  const mcpShape = {
    id: "12345",
    key: "RHCLOUD-7",
    summary: "Shared summary",
    description: "Plain text",
    status: { name: "New", category: "To Do", color: "blue-gray" },
    issue_type: { name: "Story" },
    priority: { name: "High" },
    assignee: { display_name: "Unassigned" },
    labels: ["phase:01", "triaged"],
    created: "2026-11-20 09:00:00 UTC",
    updated: "2026-11-23 12:00:00 UTC",
    [teamFieldId]: { value: { id: "42" }, name: "Team" },
  };
  const rest = planSnapshot([restShape], teamFieldId, implementationLabel);
  const mcp = planSnapshot([mcpShape], teamFieldId, implementationLabel);
  assert.deepEqual(mcp, rest);
  assert.equal(planDigest(mcp), planDigest(rest));

  // Cloud ADF descriptions and issue links converge too: REST reads are
  // normalized through the same mcp-atlassian 0.23.1 transformations the
  // Fabric Python digests (adf_to_text for descriptions, the simplified
  // snake_case link shape), so the same logical ticket digests identically
  // on both sides. See test/fixtures/project-state-parity/parity-goldens.json
  // for goldens generated by executing the real server models and Python.
  const adfRest = {
    ...restShape,
    fields: { ...restShape.fields, description: adf("paragraph", "text") },
  };
  const adfMcp = { ...mcpShape, description: "text" };
  assert.deepEqual(
    planSnapshot([adfRest], teamFieldId, implementationLabel),
    planSnapshot([adfMcp], teamFieldId, implementationLabel),
  );
  const linkedRest = {
    ...restShape,
    fields: {
      ...restShape.fields,
      issuelinks: [
        { type: { name: "Blocks", inward: "is blocked by" }, inwardIssue: { key: "RHCLOUD-9" } },
      ],
    },
  };
  const linkedMcp = {
    ...mcpShape,
    issuelinks: [
      {
        id: "1",
        type: { id: "1", name: "Blocks", inward: "is blocked by", outward: "blocks" },
        inward_issue: { id: "9", key: "RHCLOUD-9", fields: { summary: "Other" } },
      },
    ],
  };
  // REST camelCase and MCP snake_case link shapes produce the same plan input.
  assert.deepEqual(
    planSnapshot([linkedRest], teamFieldId, implementationLabel)["RHCLOUD-7"].blockers,
    ["RHCLOUD-9"],
  );
  assert.deepEqual(
    planSnapshot([linkedMcp], teamFieldId, implementationLabel)["RHCLOUD-7"].blockers,
    ["RHCLOUD-9"],
  );
  assert.equal(
    planDigest(planSnapshot([linkedRest], teamFieldId, implementationLabel)),
    planDigest(planSnapshot([linkedMcp], teamFieldId, implementationLabel)),
  );
  assert.deepEqual(linkedIssues(linkedRest).blockers, ["RHCLOUD-9"]);
});

test("unavailable or partial reads never produce actionable payloads", async () => {
  for (const option of ["searchFailure", "truncateComments", "memoryFailure", "githubFailure"]) {
    const result = await run({ [option]: true });
    assert.equal(result.status, "error", option);
    assert.doesNotMatch(result.content, /should not enter diagnostics/);
  }
  const failedGitHub = await run({ githubFailure: true });
  assert.match(failedGitHub.content, /upstream HTTP 403/);
  assert.match(failedGitHub.errorDetails[0], /https:\/\/proxy\.example\/service\/github/);
  assert.match(failedGitHub.errorDetails[0], /should not enter diagnostics/);
  const missingMap = await run({ repos: {} });
  assert.equal(missingMap.status, "error");
  assert.match(missingMap.content, /repository map/);
});

test("missing requested planning fields fail closed while explicit null is valid", async () => {
  assert.equal((await run({ children: [ticket(4)] })).status, "start");
  for (const name of ["description", "priority", "issuetype"]) {
    const child = ticket(4);
    delete child.fields[name];
    const result = await run({ children: [child] });
    assert.equal(result.status, "error", name);
    assert.match(result.content, new RegExp(`Missing Jira field ${name}`));
  }
  const controlWithoutDescription = structuredClone(control);
  delete controlWithoutDescription.fields.description;
  assert.equal((await run({ control: controlWithoutDescription })).status, "error");
  const parentWithoutDescription = structuredClone(parent);
  delete parentWithoutDescription.fields.description;
  assert.equal((await run({ parent: parentWithoutDescription })).status, "error");
  for (const name of ["summary", "status", "parent", teamFieldId]) {
    const issue = structuredClone(control);
    delete issue.fields[name];
    assert.match((await run({ control: issue })).content, new RegExp(`Missing Jira field ${name}`));
  }
  for (const name of ["summary", "status"]) {
    const issue = structuredClone(parent);
    delete issue.fields[name];
    assert.match((await run({ parent: issue })).content, new RegExp(`Missing Jira field ${name}`));
  }
  const omittedTeam = ticket(4);
  delete omittedTeam.fields[teamFieldId];
  assert.match(
    (await run({ children: [omittedTeam] })).content,
    new RegExp(`Missing Jira field ${teamFieldId}`),
  );
  const nullTeam = ticket(4, { [teamFieldId]: null });
  assert.equal((await run({ children: [nullTeam] })).status, "start");
  const nullParent = {
    ...parent,
    fields: {
      summary: null,
      description: null,
      status: null,
      labels: [],
      [teamFieldId]: null,
    },
  };
  assert.equal((await run({ parent: nullParent, children: [ticket(4)] })).status, "start");
  assert.match(
    (await run({ parent: { ...parent, fields: { ...parent.fields, status: {} } } })).content,
    /Invalid Jira status/,
  );
});

test("unrelated decimals do not affect snapshot validation", async () => {
  // An unused decimal inside the team field object stays accepted: the team
  // extraction only reads the id key of the (wrapped) custom field value.
  const child = ticket(4, { [teamFieldId]: { id: "team-1", score: "DECIMAL" } });
  const human = {
    id: "20",
    body: { ...adf("paragraph", "COORDINATOR: approve"), version: "DECIMAL" },
    created: "DECIMAL",
    author: { accountId: "human-user" },
  };
  const result = project(
    await run({
      children: [child],
      comments: [human],
      extraPageFields: { timing: "DECIMAL" },
      commentTotal: "DECIMAL",
      lexemes: { DECIMAL: "1.0" },
    }),
  );
  assert.equal(result.team_id, "team-1");
  assert.equal(result.new_comments[0].body, "COORDINATOR: approve");
});

test("missing JSON reviver source fails closed only for numbers used in snapshot", () => {
  const moduleUrl = new URL("../dist/preflights/fabric-project-state/snapshot.js", import.meta.url)
    .href;
  const script = `
    const {parsePythonCompatibleJson, teamId, assertSnapshotField} = await import(${JSON.stringify(moduleUrl)});
    const original = JSON.parse;
    JSON.parse = (raw, reviver) => original(raw, function(key, value) { return reviver.call(this, key, value); });
    const issue = parsePythonCompatibleJson('{"fields":{"team":{"id":"42","ignored":1.0},"description":{"version":1}}}');
    if (teamId(issue, "team") !== "42") throw Error("unrelated number rejected");
    try { assertSnapshotField(issue, "description"); throw Error("expected rejection"); }
    catch (error) { if (!error.message.includes("Unsupported Jira number representation")) throw error; }
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
});

test("ambiguous Python numeric and object representations fail closed", async () => {
  // Python json.loads preserves 1.0 and 1e0 as floats; JavaScript normally loses that distinction.
  for (const floatLexeme of ["1.0", "1e0", "9007199254740992"]) {
    const result = await run({
      children: [ticket(4, { priority: { id: "FLOAT_LEXEME" } })],
      lexemes: { FLOAT_LEXEME: floatLexeme },
    });
    assert.equal(result.status, "error", floatLexeme);
    assert.match(result.content, /Unsupported Jira number representation in snapshot/);
    assert.doesNotMatch(result.content, /upstream request failed/);
  }
  // A description object without ADF content no longer reaches the Python
  // repr path: the server's adf_to_text returns None for it, so the Python
  // runner digests an empty description and so does the port.
  const reorderedKeys = ticket(4, { description: { 2: "two", 1: "one" } });
  const reordered = project(await run({ children: [reorderedKeys] }));
  assert.equal(reordered.plan_snapshot["RHCLOUD-4"].description, "");
  // JSON-encoded string team fields carry no team through the wrapped MCP
  // shape (the string never matches the id pattern), so a selected Team
  // cannot include the unassigned child.
  const encodedTeam = ticket(4, { [teamFieldId]: '{"id":1.0}' });
  const encodedTeamProject = project(await run({ children: [encodedTeam] }));
  assert.deepEqual(
    encodedTeamProject.tickets.map(({ key }) => key),
    [],
  );
  // Float team ids inside the wrapped value still fail closed.
  const floatTeam = ticket(4, { [teamFieldId]: { id: "FLOAT_LEXEME" } });
  assert.match(
    (await run({ children: [floatTeam], lexemes: { FLOAT_LEXEME: "1.0" } })).content,
    /Unsupported Jira number representation in snapshot/,
  );
  const encodedComment = { id: "12", body: '{"version":1.0,"type":"doc"}' };
  assert.equal((await run({ comments: [encodedComment] })).status, "error");
  const rawParent = { ...parent, fields: { ...parent.fields, summary: "FLOAT_LEXEME" } };
  assert.match(
    (await run({ parent: rawParent, lexemes: { FLOAT_LEXEME: "1.0" } })).content,
    /Unsupported Jira number representation in snapshot/,
  );
  const rawDescription = ticket(4, { description: { version: "FLOAT_LEXEME" } });
  assert.match(
    (await run({ children: [rawDescription], lexemes: { FLOAT_LEXEME: "1e0" } })).content,
    /Unsupported Jira number representation in snapshot/,
  );
});

const placementUser = (id, text) => ({ id, body: adf("paragraph", text), author: approval.author });
const placementReceipt = (id, marker) => ({
  id,
  body: {
    type: "doc",
    version: 1,
    content: [
      ...adf("heading", "COORDINATOR: Coordinator update - Ticket placement #1").content,
      ...adf("paragraph", "Verify the child tickets before planning.").content,
      ...adf("paragraph", "If the table is right, post /coord placement approve.").content,
      ...adf("paragraph", `Coordinator action: ${marker}`).content,
    ],
  },
  author: ownComment.author,
});
const placementControl = ticket(2, {
  labels: [controlLabel, `${controlLabel}:active`],
  [teamFieldId]: null,
});
const runPlacement = (comments, options = {}) =>
  run({ params: { placement_required: true }, control: placementControl, comments, ...options });

test("the Planner can recheck an automatic placement receipt after a blocked attempt", async () => {
  const comments = [
    placementUser("100", "/coord plan"),
    placementReceipt("101", "placement-ready-100-100"),
    placementReceipt("102", "placement-result-100-100"),
  ];
  const result = await runPlacement(comments, {
    tasks: [task("previous-snapshot")],
    placementDocuments: {
      [control.key]: {
        id: 5,
        revision: 1,
        name: "coordinator-placement-v1",
        external_key: control.key,
        source_type: "jira",
        data: { request: "100", accepted: false, command: null },
      },
    },
  });
  assert.equal(result.status, "start", result.content);
  assert.deepEqual(JSON.parse(result.content).planner, {
    control_key: control.key,
    parent_key: parentKey,
    comment_id: "100",
  });
});

test("approved work resumes after review or completion, once per progress signal", async (t) => {
  const readyLabels = ["phase:01", "repo:demo", "dev-bot-agent-ready"];
  const first = ticket(3, { labels: [...readyLabels, implementationLabel] });
  const independent = ticket(4, { labels: readyLabels });
  const dependent = ticket(5, {
    labels: ["phase:02", "repo:demo", "dev-bot-agent-ready"],
    issuelinks: [{ type: { inward: "is blocked by" }, inwardIssue: { key: first.key } }],
  });
  const children = [first, independent, dependent];
  const document = plannerTaskDocument(children);
  const data = document.data;
  data.validation_manifest = { placement_required: true, control_team_id: "team-1" };
  for (const item of data.plan.tickets) item.routing.lane = "agent";
  data.plan.tickets[2].dependencies = [first.key];
  const assignments = Object.fromEntries(
    data.plan.tickets.map((item) => [
      item.id,
      {
        phase: item.id === dependent.key ? "phase:02" : "phase:01",
        repository: "demo",
        lane: "agent",
        dependencies: item.dependencies,
        criterion_ids: item.criterion_ids ?? [],
        definition_of_done: item.definition_of_done ?? [],
        touched_modules: item.touched_modules ?? [],
      },
    ]),
  );
  const digest = planDigest({
    input_snapshot_hash: data.input_snapshot_hash,
    input_ticket_snapshot: data.ticket_snapshot,
    ticket_assignments: assignments,
    plan_version: data.plan_version,
    diff: data.plan.diff ?? [],
    questions: [],
    question_resolutions: [],
    assumptions: [],
    tickets: data.plan.tickets,
  });
  const receipts = [
    {
      id: "21",
      author: ownComment.author,
      body: adf("paragraph", `Coordinator plan application: 20 ${digest}`),
    },
    {
      id: "22",
      author: ownComment.author,
      body: adf("paragraph", `Coordinator plan applied: ${digest} ${"a".repeat(64)}`),
    },
  ];
  const savedTask = task("previous-snapshot", { metadata: {} });
  const githubReads = [];
  const options = {
    children,
    taskDocuments: { [control.key]: document },
    tasks: [savedTask],
    githubReads,
  };
  first.fields.status = { name: "In Progress" };
  first.fields.assignee = { accountId: "implementer" };
  assert.equal((await runPlacement(receipts, options)).status, "skip");

  first.fields.status = { name: "Code Review" };
  assert.equal((await runPlacement(receipts.slice(0, 1), options)).status, "skip");
  const review = await runPlacement(receipts, options);
  assert.equal(review.status, "start", review.content);
  const { auto_continue: continuation } = JSON.parse(review.content);
  assert.equal(continuation.control_key, control.key);
  assert.equal(continuation.plan_comment_id, "20");
  savedTask.metadata.auto_continue_progress = continuation.progress_id;
  assert.equal((await runPlacement(receipts, options)).status, "skip");

  first.fields.status = { name: "Release Pending" };
  const release = await runPlacement(receipts, options);
  assert.equal(release.status, "start", release.content);
  assert.notEqual(JSON.parse(release.content).auto_continue.progress_id, continuation.progress_id);
  assert.deepEqual(githubReads, []);

  await t.test("a handoff in another Epic releases shared repository capacity", async () => {
    // Another Epic's handoff consumes the same project/repository capacity.
    // Its review transition must wake this Epic even though none of this
    // Epic's own work has reached a milestone.
    first.fields.status = { name: "In Progress" };
    delete savedTask.metadata.auto_continue_progress;
    const external = ticket(30, {
      parent: { key: "RHCLOUD-20" },
      labels: ["repo:demo", implementationLabel],
      status: { name: "In Progress" },
    });
    const otherRepo = ticket(31, {
      parent: { key: "RHCLOUD-20" },
      labels: ["repo:other", implementationLabel],
      status: { name: "Code Review" },
    });
    const otherProject = {
      ...external,
      key: "OTHER-30",
      fields: { ...external.fields, status: { name: "Done" } },
    };
    const human = ticket(32, {
      parent: { key: "RHCLOUD-20" },
      labels: ["repo:demo", "dev-bot-human-only"],
      status: { name: "Done" },
    });
    options.projectIssuePages = [[otherRepo, otherProject, human], [external]];
    assert.equal((await runPlacement(receipts, options)).status, "skip");
    external.fields.status = { name: "Code Review" };
    const externalReview = await runPlacement(receipts, options);
    assert.equal(externalReview.status, "start", externalReview.content);
    const externalProgress = JSON.parse(externalReview.content).auto_continue.progress_id;
    savedTask.metadata.auto_continue_progress = externalProgress;
    external.fields.summary = "Ordinary edit";
    assert.equal((await runPlacement(receipts, options)).status, "skip");
    external.fields.status = { name: "Done" };
    const externalDone = await runPlacement(receipts, options);
    assert.equal(externalDone.status, "start", externalDone.content);
    assert.notEqual(JSON.parse(externalDone.content).auto_continue.progress_id, externalProgress);
    options.projectSearchFailure = true;
    assert.equal((await runPlacement(receipts, options)).status, "error");
  });
});

test("paused and archived controls skip Jira feedback, planning, and placement", async () => {
  const request = placementUser("100", "/coord plan");
  const proposal = placementReceipt("101", "placement-proposal-100");
  const command = placementUser("102", "/coord placement approve");
  for (const state of [
    { status: "paused" },
    { status: "archived" },
    { status: "active", paused_reason: "Paused from the dashboard" },
  ]) {
    const options = { tasks: [task("stale-snapshot", state)], myselfFailure: true };
    assert.equal((await run(options)).status, "skip");
    assert.equal((await run({ ...options, comments: [request] })).status, "skip");
    assert.equal((await runPlacement([request, proposal, command], options)).status, "skip");
  }
});

test("plan approvals wake the Coordinator without starting a Planner request", async () => {
  const work = ticket(3, { labels: ["phase:01", "repo:demo"] });
  const document = plannerTaskDocument([work]);
  document.data.validation_manifest = { placement_required: true, control_team_id: "team-1" };
  document.data.plan.tickets[0].routing = { lane: "agent", repository: "demo" };
  const options = {
    children: [work],
    taskDocuments: { [control.key]: document },
    tasks: [task("previous-snapshot")],
  };
  for (const text of ["/coord plan approve all", "/coord plan approve D1,D2"]) {
    const result = project(await runPlacement([placementUser("120", text)], options));
    assert.equal(result.new_comments[0].body, text);
  }
});

test("a published plan and Jira snapshot changes do not start a scan without new human feedback", async () => {
  const work = ticket(3, { labels: ["phase:01", "repo:demo"] });
  const document = plannerTaskDocument([work]);
  document.data.validation_manifest = { placement_required: true, control_team_id: "team-1" };
  document.data.plan.tickets[0].routing = { lane: "agent", repository: "demo" };
  const request = placementUser("12", "/coord plan");
  document.data.publication_input = "a".repeat(64);
  const publication = plannerReceiptComment("20", request.id);
  publication.body = publication.body.replace(
    "Planner request comment:",
    `Planner publication input: ${document.data.publication_input}\nPlanner request comment:`,
  );
  const githubReads = [];
  const stored = task(undefined, { metadata: { last_step: "plan_published" } });
  const options = {
    children: [work],
    taskDocuments: { [control.key]: document },
    tasks: [stored],
    githubReads,
  };
  assert.equal((await runPlacement([request, publication], options)).status, "skip");
  const changed = ticket(3, {
    labels: work.fields.labels,
    summary: "Changed implementation scope",
  });
  assert.equal(
    (await runPlacement([request, publication], { ...options, children: [changed] })).status,
    "skip",
  );
  assert.deepEqual(githubReads, []);

  const command = placementUser("120", "/coord plan approve all");
  const comments = [request, publication, command];
  const scan = project(await runPlacement(comments, options));
  assert.equal(scan.new_comments[0].id, command.id);

  // Merely recording a snapshot does not acknowledge a pending human request.
  stored.metadata.snapshot_hash = scan.snapshot_hash;
  assert.equal(project(await runPlacement(comments, options)).new_comments[0].id, command.id);
  stored.metadata.processed_comment_ids = [command.id];
  assert.equal((await runPlacement(comments, options)).status, "skip");
});

test("verified automatic placement resumes the original planner request", async () => {
  const request = placementUser("100", "/coord plan");
  const ready = placementReceipt("101", "placement-ready-100-100");
  const requestPayload = { control_key: control.key, plan_comment_id: "100" };
  assert.deepEqual(JSON.parse((await runPlacement([request])).content), {
    placement: requestPayload,
  });
  const forged = { ...ready, author: approval.author };
  assert.deepEqual(JSON.parse((await runPlacement([request, forged])).content), {
    placement: requestPayload,
  });
  assert.deepEqual(JSON.parse((await runPlacement([request, ready])).content), {
    planner: { control_key: control.key, comment_id: "100", parent_key: parentKey },
  });

  const stale = placementReceipt("102", "placement-result-100-100");
  assert.equal((await runPlacement([request, ready, stale])).status, "skip");
  const check = placementUser("103", "/coord placement status");
  assert.deepEqual(JSON.parse((await runPlacement([request, ready, stale, check])).content), {
    placement: { ...requestPayload, request_comment_id: "103" },
  });
});

test("placement gates the planner and uses the latest verified receipt for the latest command", async () => {
  const request = placementUser("100", "/coord plan Focus on rollout");
  const proposal = placementReceipt("101", "placement-proposal-100");
  const approve = placementUser("102", "/coord placement approve");
  const rejected = placementReceipt("103", "placement-result-100-102");
  const check = placementUser("104", "Coordinator: /coord placement status\nThanks.");
  const ready = placementReceipt("105", "placement-ready-100-104");
  const stale = placementReceipt("106", "placement-result-100-104");
  const plan = { control_key: control.key, plan_comment_id: "100" };
  assert.deepEqual(JSON.parse((await runPlacement([request])).content), { placement: plan });
  assert.deepEqual(JSON.parse((await runPlacement([request, proposal, approve])).content), {
    placement: { ...plan, request_comment_id: "102" },
  });
  assert.equal((await runPlacement([request, proposal, approve, rejected])).status, "skip");
  assert.deepEqual(
    JSON.parse((await runPlacement([request, proposal, approve, rejected, check])).content),
    {
      placement: { ...plan, request_comment_id: "104" },
    },
  );
  assert.deepEqual(
    JSON.parse(
      (
        await runPlacement([
          request,
          proposal,
          approve,
          rejected,
          check,
          { ...ready, author: approval.author },
        ])
      ).content,
    ),
    { placement: { ...plan, request_comment_id: "104" } },
  );
  assert.deepEqual(
    JSON.parse((await runPlacement([request, proposal, approve, rejected, check, ready])).content),
    {
      planner: { control_key: control.key, comment_id: "100", parent_key: parentKey },
    },
  );
  assert.equal(
    (await runPlacement([request, proposal, approve, rejected, check, ready, stale])).status,
    "skip",
  );
  const newCheck = placementUser("107", "/coord placement check");
  assert.deepEqual(
    JSON.parse(
      (await runPlacement([request, proposal, approve, rejected, check, ready, stale, newCheck]))
        .content,
    ),
    { placement: { ...plan, request_comment_id: "107" } },
  );
});

test("placement ignores a ready receipt marker before the final line", async () => {
  const request = placementUser("100", "/coord plan");
  const proposal = placementReceipt("101", "placement-proposal-100");
  const approve = placementUser("102", "/coord placement approve");
  const ready = placementReceipt("103", "placement-ready-100-102");
  ready.body.content.push(...adf("paragraph", "Placement verification notes.").content);

  const result = await runPlacement([request, proposal, approve, ready]);
  assert.equal(result.status, "start", result.content);
  assert.deepEqual(JSON.parse(result.content), {
    placement: { control_key: control.key, plan_comment_id: "100", request_comment_id: "102" },
  });
});

test("placement ignores commands before the proposal, bot commands, and trailing words", async () => {
  const request = placementUser("100", "/coord plan");
  const early = placementUser("101", "/coord placement check");
  const proposal = placementReceipt("102", "placement-proposal-100");
  const bot = { ...placementUser("103", "/coord placement approve"), author: ownComment.author };
  const invalid = placementUser("104", "/coord placement approve please");
  project(await runPlacement([request, early, proposal, bot, invalid]));
});

test("waiting placement skips idle controls and wakes only for unanswered feedback", async () => {
  const request = placementUser("100", "/coord plan");
  const proposal = placementReceipt("101", "placement-proposal-100");
  const history = [request, proposal];
  assert.equal((await runPlacement(history)).status, "skip");
  const status = placementUser("102", "/coord status");
  const resume = placementUser("103", "/coord plan continue");
  const updated = project(await runPlacement([...history, status, resume]));
  assert.match(updated.gaps.join("\n"), /no Coordinator Jira Team ID/);
  assert.deepEqual(updated.ready, []);
  assert.deepEqual(
    updated.new_comments.map(({ id }) => id),
    ["102", "103"],
  );
  const reply = {
    ...ownComment,
    id: "103",
    body: adf("paragraph", "Coordinator action: reply-102"),
  };
  assert.equal((await runPlacement([...history, status, reply])).status, "skip");
});

test("placement assesses child repositories and the saved Team without control labels", async () => {
  const primary = ticket(3, { labels: ["phase:01", "repo:demo", "plan-ticket:P-1"] });
  const external = ticket(4, {
    [teamFieldId]: { id: "other-team" },
    labels: ["phase:01", "repo:secondary"],
  });
  const options = {
    children: [primary, external],
    repos: { ...repos, secondary: { upstream: repos.demo.upstream } },
    tasks: [task("previous-snapshot")],
  };
  const document = plannerTaskDocument(options.children);
  document.data.validation_manifest = { placement_required: true, control_team_id: "team-1" };
  document.data.plan.tickets[1].routing.repository = "secondary";
  options.taskDocuments = { [control.key]: document };
  const result = project(await runPlacement([placementUser("120", "/coord status")], options));
  assert.deepEqual(result.allowed_repos, ["demo", "secondary"]);
  assert.deepEqual(result.gaps, []);
  assert.equal(result.team_id, "team-1");
  assert.equal(result.planner_plan_current, true);
  assert.deepEqual(result.ready, [{ key: primary.key, repo_candidates: ["demo"] }]);
  assert.match(result.blocked_tickets[0].reasons.join("\n"), /another Jira Team/);

  for (const label of ["dev-bot-coordinator-test", "dev-bot-coordinator:needs-plan"]) {
    const otherControl = ticket(6, { labels: [label] });
    const filtered = project(
      await runPlacement([placementUser("120", "/coord status")], {
        ...options,
        children: [...options.children, otherControl],
      }),
    );
    assert.deepEqual(filtered.tickets, result.tickets);
    assert.equal(filtered.planner_plan_current, true);
    assert.deepEqual(filtered.gaps, []);
  }

  const sibling = ticket(5, { labels: [controlLabel], [teamFieldId]: { id: "other-team" } });
  const duplicate = project(
    await runPlacement([placementUser("120", "/coord status")], {
      ...options,
      children: [...options.children, sibling],
    }),
  );
  assert.match(duplicate.gaps.join("\n"), /multiple same-Team control tickets/);
  assert.deepEqual(duplicate.ready, []);
  assert.equal(
    duplicate.tickets.some(({ key }) => key === sibling.key),
    false,
  );

  for (const labels of [
    ["phase:01", "repo:secondary"],
    ["phase:01", "repo:demo", "repo:secondary"],
  ]) {
    const relabeled = { ...primary, fields: { ...primary.fields, labels } };
    const changed = project(
      await runPlacement([placementUser("120", "/coord status")], {
        ...options,
        children: [relabeled, external],
      }),
    );
    assert.equal(changed.planner_plan_current, false);
  }

  document.data.validation_manifest.control_team_id = "";
  const fallback = project(
    await runPlacement([placementUser("120", "/coord status")], {
      ...options,
      control: ticket(2, {
        labels: [controlLabel],
        [teamFieldId]: { id: "team-1" },
      }),
    }),
  );
  assert.equal(fallback.team_id, "team-1");
});

test("placement retries an unreceipted operation after the window and offers a new command immediately", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const request = placementUser("810", "/coord plan");
  const options = { params: { placement_required: true, blocked_retry_minutes: 2 } };
  const offered = async (comments, provisioned = true) => {
    const result = await runPlacement(comments, options);
    if (result.status !== "start") return undefined;
    const { placement } = JSON.parse(result.content);
    if (provisioned && placement) result.onSandboxProvisioned();
    return placement;
  };

  assert.equal((await offered([request], false)).plan_comment_id, "810");
  t.mock.timers.tick(60_000);
  assert.equal((await offered([request])).plan_comment_id, "810");
  t.mock.timers.tick(60_000);
  assert.equal(await offered([request]), undefined);
  t.mock.timers.tick(60_000);
  assert.equal((await offered([request])).plan_comment_id, "810");

  const proposal = placementReceipt("811", "placement-proposal-810");
  const check = placementUser("812", "/coord placement check");
  const comments = [request, proposal, check];
  assert.equal((await offered(comments, false)).request_comment_id, "812");
  assert.equal((await offered(comments)).request_comment_id, "812");
  assert.equal(await offered(comments), undefined);
  assert.equal((await offered([...comments, { ...check, id: "813" }])).request_comment_id, "813");
});

test("retained administrative tickets stay outside readiness and phase checks", async () => {
  const work = ticket(3, { labels: ["phase:01", "repo:demo"] });
  const retained = ticket(4, { labels: ["dev-bot-needs-info"], [teamFieldId]: null });
  const children = [work, retained];
  const document = plannerTaskDocument(children);
  document.data.validation_manifest = { placement_required: true, control_team_id: "team-1" };
  document.data.plan.tickets[0].routing = { lane: "agent", repository: "demo" };
  document.data.plan.tickets[1].action = "keep";
  document.data.plan.tickets[1].routing = { lane: "excluded", reason: "Retained for reference." };
  const options = {
    children,
    taskDocuments: { [control.key]: document },
    tasks: [task("previous-snapshot")],
  };
  const result = project(await runPlacement([placementUser("120", "/coord status")], options));
  assert.equal(result.planner_plan.current, true);
  assert.deepEqual(result.planner_plan.excluded_ticket_keys, [retained.key]);
  assert.deepEqual(result.gaps, []);
  assert.deepEqual(result.ready, [{ key: work.key, repo_candidates: ["demo"] }]);
  assert.deepEqual(
    result.tickets.map(({ key }) => key),
    [work.key],
  );
  assert.equal(result.planner_plan.assignments[retained.key], undefined);

  document.data.plan.tickets[0].dependencies = [retained.key];
  assert.equal(
    project(await runPlacement([placementUser("120", "/coord status")], options)).planner_plan
      .current,
    false,
  );
});

test("confirmed placement keeps completed and human-only children in a runnable plan", async () => {
  const completed = ticket(3, { status: { name: "Closed" }, labels: [], [teamFieldId]: null });
  const manual = ticket(4, { labels: ["phase:02", "dev-bot-human-only"], [teamFieldId]: null });
  const primary = ticket(5, { labels: ["phase:02", "repo:demo"] });
  const children = [completed, manual, primary];
  const document = plannerTaskDocument(children);
  document.data.validation_manifest = { placement_required: true, control_team_id: "team-1" };
  document.data.plan.tickets[0].routing = { lane: "human" };
  document.data.plan.tickets[1].routing = { lane: "human", repository: null };
  document.data.plan.tickets[1].dependencies = [completed.key];
  document.data.plan.tickets[2].routing = { lane: "agent", repository: "demo" };
  document.data.plan.tickets[2].dependencies = [completed.key];
  const options = {
    children,
    taskDocuments: { [control.key]: document },
    tasks: [task("previous-snapshot")],
  };
  const result = project(await runPlacement([placementUser("120", "/coord status")], options));
  assert.equal(result.planner_plan.current, true);
  assert.deepEqual(result.gaps, []);
  assert.deepEqual(result.ready, [{ key: primary.key, repo_candidates: ["demo"] }]);
  assert.deepEqual(
    result.tickets.map(({ key }) => key),
    children.map(({ key }) => key),
  );

  manual.fields.labels.pop();
  const stale = project(await runPlacement([placementUser("120", "/coord status")], options));
  assert.equal(stale.planner_plan.current, false);
});

test("an open-only plan stays current with completed siblings, including old proposal labels", () => {
  const open = ticket(3);
  const closed = ticket(4, { status: { name: "Closed" }, labels: [] });
  const released = ticket(5, {
    status: { name: "Release Pending" },
    labels: ["plan-ticket:P-1"],
    description: "Coordinator proposal: RHCLOUD-2#19 P-1",
  });
  const document = plannerTaskDocument([open]);
  document.data.plan.tickets.push({ id: "P-1", routing: { lane: "human", repository: "demo" } });
  const live = [open, closed, released];

  const current = () => currentPlannerPlan(document.data, control.key, live, teamFieldId, repos);
  assert.equal(current().current, true);
  assert.equal(Object.hasOwn(current().assignments, released.key), false);

  released.fields.description = `Coordinator proposal: ${control.key}#20 P-1`;
  assert.equal(current().current, true);
  assert.equal(Object.hasOwn(current().assignments, released.key), true);

  closed.fields.status.name = "New";
  assert.equal(current().current, false);
});

test("work in review or assigned and in progress can block handoff without entering the plan", async () => {
  const review = ticket(3, { status: { name: "Code Review" }, labels: [] });
  const active = ticket(4, {
    status: { name: "In Progress" },
    assignee: { accountId: "implementer", displayName: "Implementer" },
    labels: [],
  });
  const dependent = ticket(5, {
    labels: ["phase:01", "repo:demo"],
    issuelinks: [
      { type: { name: "Blocks", inward: "is blocked by" }, inwardIssue: { key: active.key } },
    ],
  });
  const children = [review, active, dependent];
  const document = plannerTaskDocument([dependent]);
  document.data.validation_manifest = { placement_required: true, control_team_id: "team-1" };
  const options = {
    children,
    taskDocuments: { [control.key]: document },
    tasks: [task("previous-snapshot")],
  };

  const result = project(await runPlacement([placementUser("120", "/coord status")], options));
  assert.equal(result.planner_plan.current, true);
  assert.deepEqual(result.gaps, []);
  assert.deepEqual(result.waiting, [dependent.key]);
  assert.deepEqual(result.ready, []);

  active.fields.assignee = { displayName: "Unassigned" };
  const unassigned = project(await runPlacement([placementUser("120", "/coord status")], options));
  assert.equal(unassigned.planner_plan.current, true);
  assert.deepEqual(unassigned.planner_plan.deferred_placement_keys, [active.key]);
});

test("partial placement ignores deferred tickets in the approval hash and continues handoff", async () => {
  const verified = ticket(3, { labels: ["phase:01", "repo:demo", "dev-bot-agent-ready"] });
  const deferred = ticket(4, { labels: [], [teamFieldId]: null });
  const document = plannerTaskDocument([verified]);
  document.data.validation_manifest = {
    placement_required: true,
    control_team_id: "team-1",
    placement_teams: { demo: { "team-1": "Demo" } },
    deferred_placement_keys: [deferred.key],
  };
  document.data.plan.tickets[0].routing.lane = "agent";
  const options = {
    children: [verified, deferred],
    taskDocuments: { [control.key]: document },
    tasks: [task("previous-snapshot")],
  };
  const status = [placementUser("120", "/coord plan continue")];
  const partial = project(await runPlacement(status, options));
  assert.equal(partial.planner_plan.current, true);
  assert.deepEqual(partial.gaps, []);
  assert.deepEqual(partial.ready, [{ key: verified.key, repo_candidates: ["demo"] }]);
  assert.deepEqual(Object.keys(partial.plan_snapshot), [verified.key]);

  deferred.fields[teamFieldId] = { id: "team-1" };
  deferred.fields.labels = ["repo:demo"];
  const newlyPlaced = project(await runPlacement(status, options));
  assert.equal(newlyPlaced.planner_plan.current, true);
  assert.equal(newlyPlaced.plan_snapshot_hash, partial.plan_snapshot_hash);
  assert.deepEqual(newlyPlaced.ready, partial.ready);
});

test("a selected control Team scopes the plan and still checks other Teams' Jira blockers", async () => {
  const scopedControl = {
    ...placementControl,
    fields: { ...placementControl.fields, [teamFieldId]: { id: "team-1" } },
  };
  const otherTeam = ticket(4, {
    status: { name: "Release Pending" },
    [teamFieldId]: { id: "team-2" },
  });
  const dependent = ticket(3, {
    labels: ["phase:01", "repo:demo"],
    issuelinks: [
      { type: { name: "Blocks", inward: "is blocked by" }, inwardIssue: { key: otherTeam.key } },
    ],
  });
  const unowned = ticket(5, { [teamFieldId]: null });
  const document = plannerTaskDocument([dependent]);
  document.data.validation_manifest = { placement_required: true, control_team_id: "team-1" };
  const options = {
    control: scopedControl,
    children: [dependent, otherTeam, unowned],
    taskDocuments: { [control.key]: document },
    tasks: [task("previous-snapshot")],
  };

  const status = [placementUser("120", "/coord plan continue")];
  const ready = project(await runPlacement(status, options));
  assert.equal(ready.planner_plan.current, true);
  assert.deepEqual(Object.keys(ready.plan_snapshot), [dependent.key]);
  assert.deepEqual(ready.ready, [{ key: dependent.key, repo_candidates: ["demo"] }]);

  otherTeam.fields.status.name = "In Progress";
  const waiting = project(await runPlacement(status, options));
  assert.deepEqual(waiting.waiting, [dependent.key]);
  assert.deepEqual(waiting.ready, []);
});

test("a repository split remains a human-owned plan item with no repo assigned", () => {
  const split = ticket(3, { labels: [] });
  const implementation = ticket(4, { labels: ["phase:01", "repo:demo"] });
  const children = [split, implementation];
  const { data } = plannerTaskDocument(children);
  data.plan.tickets[0].routing.repository = null;
  data.validation_manifest = {
    placement_required: true,
    split_recommendations: {
      [split.key]: { assignment: { team: "team-1", repos: [] }, repositories: ["demo", "other"] },
    },
  };
  const current = () =>
    currentPlannerPlan(data, control.key, children, teamFieldId, repos, "", true);
  assert.equal(current().current, true);
  assert.equal(current().assignments[split.key].lane, "human");
  split.fields.labels = ["repo:demo"];
  assert.equal(current().current, false);
});

test("an applied plan tolerates completed ticket edits while checking unfinished work", () => {
  const finished = ticket(3);
  const pending = ticket(4);
  const children = [finished, pending];
  const { data } = plannerTaskDocument(children);
  const digest = planDigest({
    input_snapshot_hash: data.input_snapshot_hash,
    input_ticket_snapshot: data.ticket_snapshot,
    ticket_assignments: Object.fromEntries(
      children.map(({ key }) => [
        key,
        {
          phase: "phase:01",
          repository: "demo",
          lane: "human",
          dependencies: [],
          criterion_ids: [],
          definition_of_done: [],
          touched_modules: [],
        },
      ]),
    ),
    plan_version: 1,
    diff: [],
    questions: [],
    question_resolutions: [],
    assumptions: [],
    tickets: data.plan.tickets,
  });
  const receipts = [
    { id: "21", botAuthor: true, body: `Coordinator plan application: 20 ${digest}` },
    { id: "22", botAuthor: true, body: `Coordinator plan applied: ${digest} ${"a".repeat(64)}` },
  ];
  const current = (comments) =>
    currentPlannerPlan(data, control.key, children, teamFieldId, repos, "", false, comments)
      .current;

  finished.fields.status.name = "Release Pending";
  finished.fields.assignee = { accountId: "implementation-bot" };
  finished.fields.summary = "Title updated after implementation";
  assert.equal(current(receipts), true);
  assert.equal(current(receipts.map((receipt) => ({ ...receipt, botAuthor: false }))), false);
  assert.equal(current(receipts.slice(0, 1)), false);

  pending.fields.summary = "Unapproved scope change";
  assert.equal(current(receipts), false);
});
