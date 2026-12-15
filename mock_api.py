#!/usr/bin/env python3
"""Minimal mock API server for testing pause/unpause UI."""

import base64
import hashlib
import json
import re
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlparse

# Add dashboard/tests to path so we can import fixtures
sys.path.insert(0, str(Path(__file__).parent / "dashboard" / "tests"))

from fixtures.api_payloads import (
    ACTIVE_STATUSES,
    ANALYTICS,
    BOT_STATUS,
    COSTS,
    CYCLE_RUNS,
    DAILY_COSTS,
    EMBEDDINGS,
    MAX_ACTIVE,
    MEMORIES,
    TAGS,
    TASK_CYCLE_GROUPS,
    TASK_OUTCOME_SUMMARY,
    TASK_OUTCOME_TASKS,
    TASK_OUTCOME_TRENDS,
    TASKS,
)


def grouped_search(params):
    """Search dashboard fixtures without needing the TypeScript server."""
    text = params.get("q", [""])[-1].strip().lower()
    limit = params.get("limit", ["30"])[-1]
    instance = params.get("instance_id", [None])[-1]
    types = ("jira_issue", "pr_label", "bot")
    requested = set(params.get("type", types))
    if not 2 <= len(text) <= 200 or "\0" in text:
        raise ValueError("q must contain 2 to 200 characters and no NUL")
    if not re.fullmatch(r"[1-9][0-9]?", limit) or int(limit) > 50:
        raise ValueError("limit must be an integer from 1 to 50")
    if requested.difference(types):
        raise ValueError("unsupported search type")
    if instance is not None and (not 1 <= len(instance) <= 500 or "\0" in instance):
        raise ValueError("invalid instance_id")

    def rank(value):
        value = value.lower()
        return 0 if value == text else 1 if value.startswith(text) else 2

    candidates = {kind: [] for kind in types if kind in requested}

    def add(kind, item_id, title, context, owner, url, updated_at, fields, *, labels=None):
        if kind not in candidates or (instance is not None and owner != instance):
            return
        matches = {field: value for field, value in fields.items() if text in value.lower()}
        if matches:
            item = {
                "id": str(item_id),
                "title": title,
                "context": context,
                "instance_id": owner,
                "url": url,
                "updated_at": updated_at,
                "matched_fields": list(matches),
            }
            if labels:
                item["labels"] = labels
            candidates[kind].append((min(map(rank, matches.values())), item))

    for task in TASKS.values():
        owner = task["instance_id"]
        archived = task["status"] == "archived"
        base = f"/instances/{quote(owner, safe='')}" if owner else ""
        url = f"{base}/{'archived' if archived else 'tasks'}?task_id={task['id']}"
        context = " · ".join(filter(None, (task["external_key"], task["repo"], "Archived" if archived else "")))
        updated = task["last_addressed"] or task["created_at"]
        fields = {field: task[field] or "" for field in ("external_key", "title", "summary", "repo")}
        add("jira_issue", task["id"], task["title"], context, owner, url, updated, fields)

    # One cached PR snapshot for the development mock (not Jira task labels).
    task = TASKS.get("RHCLOUD-001")
    labels = sorted((label for label in ("bug", "dev-bot") if text in label), key=rank)
    if task and labels:
        pr = next(artifact for artifact in task["artifacts"] if artifact["type"] == "pr")
        add(
            "pr_label",
            1,
            task["title"],
            "example/frontend#123",
            task["instance_id"],
            pr["url"],
            task["created_at"],
            {"labels": labels[0]},
            labels=labels,
        )

    owner = BOT_STATUS["instance_id"]
    add(
        "bot",
        owner,
        owner,
        BOT_STATUS["state"],
        owner,
        f"/instances/{quote(owner, safe='')}/tasks",
        BOT_STATUS["updated_at"],
        {"instance_id": owner},
    )

    groups = {kind: {"type": kind, "items": [], "has_more": False} for kind in candidates}
    for items in candidates.values():
        items.sort(key=lambda hit: (hit[1]["updated_at"], hit[1]["id"]), reverse=True)
        items.sort(key=lambda hit: hit[0])
    remaining = int(limit)
    for i in range(max(map(len, candidates.values()), default=0)):
        for kind, items in candidates.items():
            if remaining and i < len(items):
                groups[kind]["items"].append(items[i][1])
                remaining -= 1
    for kind, group in groups.items():
        group["has_more"] = len(candidates[kind]) > len(group["items"])
    return {
        "groups": [group for group in groups.values() if group["items"] or group["has_more"]],
        "has_more": any(group["has_more"] for group in groups.values()),
    }


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print(f"  {self.command} {self.path} → {args[1]}")

    def send_json(self, data, status=200):
        body = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Content-Length", len(body))
        self.end_headers()
        self.wfile.write(body)

    def read_body(self):
        length = int(self.headers.get("Content-Length", 0))
        return json.loads(self.rfile.read(length)) if length else {}

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def do_GET(self):
        if self.headers.get("Upgrade", "").lower() == "websocket":
            key = self.headers.get("Sec-WebSocket-Key", "")
            accept = base64.b64encode(
                hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()
            ).decode()
            self.send_response(101)
            self.send_header("Upgrade", "websocket")
            self.send_header("Connection", "Upgrade")
            self.send_header("Sec-WebSocket-Accept", accept)
            self.end_headers()
            try:
                while True:
                    self.rfile.read(1)
            except Exception:
                pass
            return

        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)

        if path == "/api/tasks":
            status_filter = qs.get("status", [None])[0]
            exclude = qs.get("exclude_status", [None])[0]
            instance_filter = qs.get("instance_id", [None])[0]
            limit = int(qs.get("limit", ["20"])[0])
            offset = int(qs.get("offset", ["0"])[0])

            tasks = list(TASKS.values())
            if status_filter:
                tasks = [t for t in tasks if t["status"] == status_filter]
            elif exclude:
                tasks = [t for t in tasks if t["status"] != exclude]
            if instance_filter:
                tasks = [t for t in tasks if t.get("instance_id") == instance_filter]

            total = len(tasks)
            tasks = tasks[offset : offset + limit]
            self.send_json({"items": tasks, "total": total, "limit": limit, "offset": offset})

        elif path == "/api/search":
            try:
                self.send_json(grouped_search(parse_qs(parsed.query, keep_blank_values=True)))
            except ValueError as error:
                self.send_json({"error": str(error)}, 400)

        elif path == "/api/task-outcomes/summary":
            self.send_json(TASK_OUTCOME_SUMMARY)

        elif path == "/api/task-outcomes/trends":
            self.send_json(TASK_OUTCOME_TRENDS)

        elif path == "/api/task-outcomes/tasks":
            items = TASK_OUTCOME_TASKS[:]
            repo_filter = qs.get("repo", [None])[0]
            decision_filter = qs.get("decision", [None])[0]
            source_filter = qs.get("source", [None])[0]
            if repo_filter:
                items = [item for item in items if repo_filter in item["canonicalRepositories"]]
            if decision_filter:
                items = [item for item in items if item["state"] == decision_filter]
            if source_filter:
                items = [
                    item
                    for item in items
                    if any(entry["source"].lower() == source_filter.lower() for entry in item["evidence"])
                ]
            total = len(items)
            limit = int(qs.get("limit", ["50"])[0])
            offset = int(qs.get("offset", ["0"])[0])
            self.send_json({"items": items[offset : offset + limit], "total": total, "limit": limit, "offset": offset})

        elif path.startswith("/api/task-outcomes/tasks/"):
            try:
                task_id = int(path.rsplit("/", 1)[-1])
            except ValueError:
                return self.send_json({"error": "Task not found"}, 404)
            item = next((item for item in TASK_OUTCOME_TASKS if item["taskId"] == task_id), None)
            if item is None:
                return self.send_json({"error": "Task not found"}, 404)
            self.send_json({**item, "outcomeHistory": [item["outcome"]], "taskCycles": []})

        elif path == "/api/stats":
            task_counts: dict = {}
            for t in TASKS.values():
                task_counts[t["status"]] = task_counts.get(t["status"], 0) + 1
            self.send_json(
                {
                    "tasks": task_counts,
                    "memories": {"total": len(MEMORIES)},
                }
            )

        elif path == "/api/bot-status":
            self.send_json(BOT_STATUS)

        elif path == "/api/locks":
            # Session mutex leases (REHOR-218); expiry is authoritative.
            self.send_json(
                [
                    {
                        "key": "agent-session:mock-agent",
                        "holder": "rehor-agent-dispatcher-mock",
                        "acquired_at": "2026-11-13T10:00:00Z",
                        "expires_at": "2026-11-13T10:30:00Z",
                    }
                ]
            )

        elif path == "/api/session-registry":
            # Durable session records (REHOR-218); the dispatcher interprets state.
            self.send_json(
                [
                    {
                        "run_id": "b1a2c3d4-0000-4000-8000-000000000001",
                        "agent_id": "mock-agent",
                        "holder": "rehor-agent-dispatcher-mock",
                        "lock_token": "b1a2c3d4-0000-4000-8000-000000000002",
                        "state": "open",
                        "workspace_name": "wmocksessionregistry1",
                        "sandbox_name": "smocksessionregistry1",
                        "provider_name": "vmocksessionregistry1",
                        "profile_name": "pmocksessionregistry1",
                        "started_at": "2026-11-13T10:00:00Z",
                        "updated_at": "2026-11-13T10:05:00Z",
                        "detail": None,
                    }
                ]
            )

        elif path == "/api/instances":
            self.send_json(
                [
                    {
                        "instance_id": BOT_STATUS["instance_id"],
                        "state": BOT_STATUS["state"],
                        "message": BOT_STATUS["message"],
                        "external_key": BOT_STATUS["external_key"],
                        "source_type": "jira",
                        "source_url": None,
                        "repo": BOT_STATUS["repo"],
                        "cycle_start": BOT_STATUS["cycle_start"],
                        "updated_at": BOT_STATUS["updated_at"],
                        "active_tasks": sum(1 for t in TASKS.values() if t["status"] in ACTIVE_STATUSES),
                        "max_tasks": MAX_ACTIVE,
                    },
                    {
                        "instance_id": "staging-bot",
                        "state": "idle",
                        "message": "",
                        "external_key": None,
                        "source_type": "jira",
                        "source_url": None,
                        "repo": None,
                        "cycle_start": None,
                        "updated_at": "2026-07-20T08:00:00Z",
                        "active_tasks": 0,
                        "max_tasks": 5,
                    },
                ]
            )

        elif path == "/api/memories":
            category = qs.get("category", [None])[0]
            repo = qs.get("repo", [None])[0]
            tag = qs.get("tag", [None])[0]
            limit = int(qs.get("limit", ["20"])[0])
            offset = int(qs.get("offset", ["0"])[0])

            memories = MEMORIES[:]
            if category:
                memories = [m for m in memories if m["category"] == category]
            if repo:
                memories = [m for m in memories if m["repo"] == repo]
            if tag:
                memories = [m for m in memories if tag in m["tags"]]

            total = len(memories)
            memories = memories[offset : offset + limit]
            self.send_json({"items": memories, "total": total, "limit": limit, "offset": offset})

        elif (
            path.startswith("/api/memories/") and path != "/api/memories/search" and path != "/api/memories/embeddings"
        ):
            mem_id = int(path.split("/")[-1])
            memory = next((m for m in MEMORIES if m["id"] == mem_id), None)
            if memory:
                self.send_json(memory)
            else:
                self.send_json({"error": "not found"}, 404)

        elif path == "/api/memories/search":
            query = qs.get("q", [""])[0]
            category = qs.get("category", [None])[0]
            repo = qs.get("repo", [None])[0]
            tag = qs.get("tag", [None])[0]
            limit = int(qs.get("limit", ["20"])[0])

            memories = MEMORIES[:]
            if query:
                q = query.lower()
                memories = [m for m in memories if q in m["title"].lower() or q in m["content"].lower()]
            if category:
                memories = [m for m in memories if m["category"] == category]
            if repo:
                memories = [m for m in memories if m["repo"] == repo]
            if tag:
                memories = [m for m in memories if tag in m["tags"]]

            memories = [{**m, "similarity": 0.85} for m in memories[:limit]]
            self.send_json(memories)

        elif path == "/api/memories/embeddings":
            self.send_json(EMBEDDINGS)

        elif path == "/api/tags":
            self.send_json(TAGS)

        elif path == "/api/costs":
            limit = int(qs.get("limit", ["200"])[0])
            instance_filter = qs.get("instance_id", [None])[0]

            costs = COSTS[:]
            if instance_filter:
                costs = [c for c in costs if c.get("instance_id") == instance_filter]
            costs = costs[:limit]

            if instance_filter:
                daily = {}
                for c in costs:
                    day = c["timestamp"][:10]
                    if day not in daily:
                        daily[day] = {
                            "day": day,
                            "cycles": 0,
                            "total_cost": 0,
                            "input_tokens": 0,
                            "output_tokens": 0,
                            "cache_read": 0,
                            "cache_write": 0,
                            "total_duration": 0,
                            "total_turns": 0,
                            "idle_cycles": 0,
                            "error_cycles": 0,
                        }
                    daily[day]["cycles"] += 1
                    daily[day]["total_cost"] += c["cost_usd"]
                    daily[day]["input_tokens"] += c["input_tokens"]
                    daily[day]["output_tokens"] += c["output_tokens"]
                    daily[day]["cache_read"] += c["cache_read_tokens"]
                    daily[day]["cache_write"] += c["cache_write_tokens"]
                    daily[day]["total_duration"] += c["duration_ms"]
                    daily[day]["total_turns"] += c["num_turns"]
                    if c["no_work"]:
                        daily[day]["idle_cycles"] += 1
                    if c["is_error"]:
                        daily[day]["error_cycles"] += 1
                daily_result = list(daily.values())
            else:
                daily_result = DAILY_COSTS

            self.send_json({"items": costs, "daily": daily_result})

        elif path == "/api/cycle-runs":
            task_id = qs.get("task_id", [None])[0]
            instance_id = qs.get("instance_id", [None])[0]
            cycle_type = qs.get("cycle_type", [None])[0]
            limit = int(qs.get("limit", ["50"])[0])
            offset = int(qs.get("offset", ["0"])[0])

            runs = CYCLE_RUNS[:]
            if task_id is not None:
                if task_id == "none":
                    runs = [r for r in runs if r["task_id"] is None]
                else:
                    runs = [r for r in runs if r["task_id"] == int(task_id)]
            if instance_id:
                runs = [r for r in runs if r.get("instance_id") == instance_id]
            if cycle_type:
                runs = [r for r in runs if r["cycle_type"] == cycle_type]

            total = len(runs)
            runs = runs[offset : offset + limit]
            self.send_json({"items": runs, "total": total, "limit": limit, "offset": offset})

        elif path == "/api/cycle-runs/by-task":
            instance_id = qs.get("instance_id", [None])[0]
            groups = TASK_CYCLE_GROUPS[:]
            if instance_id:
                task_ids = {r["task_id"] for r in CYCLE_RUNS if r.get("instance_id") == instance_id}
                groups = [g for g in groups if g["task_id"] in task_ids]
            self.send_json({"items": groups, "total": len(groups)})

        elif path.startswith("/api/cycle-runs/") and "/transcript" in path:
            run_id = int(path.split("/")[3])
            transcript = (
                f"# Transcript for cycle run {run_id}\n\n"
                "This is a mock transcript.\n\n"
                "## Turn 1\nUser: Fix the bug\nAssistant: I'll help fix that.\n"
            )
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.write(transcript.encode())

        elif path == "/api/analytics":
            instance_filter = qs.get("instance_id", [None])[0]
            if instance_filter:
                filtered = [c for c in COSTS if c.get("instance_id") == instance_filter]
                work = [c for c in filtered if not c["no_work"] and not c["is_error"]]
                total_cost = sum(c["cost_usd"] for c in filtered)
                self.send_json(
                    {
                        "summary": {
                            "total_cycles": len(filtered),
                            "work_cycles": len(work),
                            "idle_cycles": sum(1 for c in filtered if c["no_work"]),
                            "error_cycles": sum(1 for c in filtered if c["is_error"]),
                            "unique_tickets": len({c["external_key"] for c in work if c.get("external_key")}),
                            "total_cost": round(total_cost, 2),
                            "avg_cost_per_work_cycle": round(total_cost / len(work), 2) if work else 0,
                            "avg_turns": round(sum(c["num_turns"] for c in work) / len(work), 1) if work else 0,
                            "avg_duration_ms": round(sum(c["duration_ms"] for c in work) / len(work)) if work else 0,
                            "repos_touched": len({c["repo"] for c in work if c.get("repo")}),
                            "tickets_resolved": 0,
                        },
                        "work_types": ANALYTICS["work_types"],
                        "repos": ANALYTICS["repos"],
                        "tickets": ANALYTICS["tickets"],
                        "feedback": ANALYTICS["feedback"],
                    }
                )
            else:
                self.send_json(ANALYTICS)

        else:
            self.send_json({"error": "not found"}, 404)

    def do_POST(self):
        path = urlparse(self.path).path
        parts = path.strip("/").split("/")

        if len(parts) == 4 and parts[0] == "api" and parts[1] == "tasks" and parts[3] == "pause":
            key = parts[2]
            if key not in TASKS:
                return self.send_json({"error": f"Task {key} not found"}, 404)
            body = self.read_body()
            TASKS[key]["status"] = "paused"
            TASKS[key]["paused_reason"] = body.get("paused_reason") or None
            print(f"  Paused {key} — reason: {TASKS[key]['paused_reason']}")
            return self.send_json({"paused": True, "external_key": key, "task": TASKS[key]})

        if len(parts) == 4 and parts[0] == "api" and parts[1] == "tasks" and parts[3] == "unpause":
            key = parts[2]
            if key not in TASKS:
                return self.send_json({"error": f"Task {key} not found"}, 404)
            active = sum(1 for t in TASKS.values() if t["status"] in ACTIVE_STATUSES)
            if active >= MAX_ACTIVE:
                msg = f"Cannot unpause task: {active} active tasks (max {MAX_ACTIVE}). Pause or complete a task first."
                return self.send_json({"error": msg}, 409)
            TASKS[key]["status"] = "in_progress"
            TASKS[key]["paused_reason"] = None
            print(f"  Unpaused {key}")
            return self.send_json({"unpaused": True, "external_key": key, "task": TASKS[key]})

        if path == "/api/bot-status":
            body = self.read_body()
            BOT_STATUS.update(
                {
                    "state": body.get("state", BOT_STATUS["state"]),
                    "message": body.get("message", BOT_STATUS["message"]),
                    "external_key": body.get("external_key", BOT_STATUS["external_key"]),
                    "repo": body.get("repo", BOT_STATUS["repo"]),
                }
            )
            print(f"  bot-status → state={BOT_STATUS['state']} key={BOT_STATUS['external_key']}")
            return self.send_json({"ok": True})

        if len(parts) == 4 and parts[3] == "unarchive":
            key = parts[2]
            if key not in TASKS:
                return self.send_json({"error": "not found"}, 404)
            TASKS[key]["status"] = "in_progress"
            return self.send_json({"task": TASKS[key]})

        self.send_json({"error": "not found"}, 404)

    def do_DELETE(self):
        parsed = urlparse(self.path)
        parts = parsed.path.strip("/").split("/")
        qs = parse_qs(parsed.query)

        if len(parts) == 3 and parts[0] == "api" and parts[1] == "tasks":
            key = unquote(parts[2])
            if key not in TASKS:
                return self.send_json({"error": f"Task {key} not found"}, 404)
            if qs.get("manual", [""])[0] != "true":
                return self.send_json(
                    {
                        "error": "Archive failed; ignore DONE. Call task_outcome_report for same task "
                        "(artifacts,evidence,notes), then task_remove. Do not rerun skill; other steps may have completed.",
                        "recoverable": True,
                    },
                    409,
                )
            TASKS[key]["status"] = "archived"
            if "outcome_report_id" in TASKS[key]:
                TASKS[key]["outcome_report_id"] = None
            print(f"  Archived {key}")
            return self.send_json({"archived": True})

        if len(parts) == 3 and parts[0] == "api" and parts[1] == "memories":
            mem_id = int(parts[2])
            MEMORIES[:] = [m for m in MEMORIES if m["id"] != mem_id]
            print(f"  Deleted memory {mem_id}")
            return self.send_json({"deleted": True})

        self.send_json({"error": "not found"}, 404)


if __name__ == "__main__":
    server = ThreadingHTTPServer(("0.0.0.0", 8080), Handler)
    print("=" * 60)
    print("Mock API Server for Dev Bot Dashboard")
    print("=" * 60)
    print("\nServer running at http://localhost:8080\n")
    print("Available Routes:")
    print("  GET  /api/tasks             - List tasks (with filters)")
    print("  GET  /api/stats             - Task & memory stats")
    print("  GET  /api/bot-status        - Bot status")
    print("  GET  /api/locks             - Session locks (REHOR-218)")
    print("  GET  /api/session-registry  - Session registry (REHOR-218)")
    print("  GET  /api/instances         - Bot instances")
    print("  GET  /api/search            - Grouped dashboard search")
    print("  GET  /api/memories          - List memories (with filters)")
    print("  GET  /api/memories/:id      - Get memory by ID")
    print("  GET  /api/memories/search   - Search memories")
    print("  GET  /api/memories/embeddings - Get embedding data")
    print("  GET  /api/tags              - List all tags")
    print("  GET  /api/costs             - Cost tracking data")
    print("  GET  /api/cycle-runs        - Cycle run history")
    print("  GET  /api/cycle-runs/by-task - Cycle runs grouped by task")
    print("  GET  /api/cycle-runs/:id/transcript - Cycle run transcript")
    print("  GET  /api/task-outcomes/summary - Task outcome rollup")
    print("  GET  /api/task-outcomes/trends - Monthly task outcome trends")
    print("  GET  /api/task-outcomes/tasks - Task outcome list")
    print("  GET  /api/task-outcomes/tasks/:task_id - Task outcome detail")
    print("  GET  /api/analytics         - Analytics summary")
    print("  POST /api/tasks/:key/pause  - Pause a task")
    print("  POST /api/tasks/:key/unpause - Unpause a task")
    print("  POST /api/tasks/:key/unarchive - Unarchive a task")
    print("  POST /api/bot-status        - Update bot status")
    print("  DELETE /api/tasks/:key?manual=true - Manually archive a task (unreported)")
    print("  DELETE /api/memories/:id    - Delete a memory")
    print("\nMock Data:")
    print(f"  Tasks: {len(TASKS)} ({', '.join(TASKS.keys())})")
    print(f"  Memories: {len(MEMORIES)} (categories: bug, architecture, decision, workaround)")
    print(f"  Cycle Runs: {len(CYCLE_RUNS)}")
    print(f"  Cost Entries: {len(COSTS)}")
    print(f"  Embeddings: {len(EMBEDDINGS)}")
    print(f"  Tags: {len(TAGS)}")
    print("=" * 60)
    print()
    server.serve_forever()
