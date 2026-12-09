"""REHOR-289 pause semantics for the task_update MCP tool.

A paused_reason write must be a real pause (status='paused' plus
status_before_pause, mirroring the dashboard pause endpoint) and a paused
task must only be woken by the unpause endpoint — never by a runner status
write. Incident shape: the nxtcm ui-config instance paused FCN-861 through
task_update, the status stayed 'in_progress', and cycles 92428/92431/92440
kept working the "paused" task because every paused exclusion keys on the
status.
"""

import json
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from unittest.mock import AsyncMock, patch

import pytest
from bot_memory_server.tools.tasks import register_task_tools
from fastmcp import FastMCP

NOW = datetime(2026, 12, 9, 12, 0, tzinfo=UTC)
KEY = "FCN-861"


def _task_row(**overrides):
    row = {
        "id": 1893,
        "external_key": KEY,
        "source_type": "jira",
        "source_url": f"https://redhat.atlassian.net/browse/{KEY}",
        "artifacts": "[]",
        "status": "in_progress",
        "category": "delivery",
        "repo": "nxtcm-components",
        "branch": f"bot/{KEY}",
        "title": "Restore unit test coverage",
        "summary": "Coverage restored; CT/E2E blocked.",
        "created_at": NOW,
        "updated_at": NOW,
        "last_addressed": NOW,
        "paused_reason": None,
        "instance_id": "Řehoř řečený Stormbreaker",
        "metadata": "{}",
        "outcome_report_id": None,
        "archived_at": None,
    }
    row.update(overrides)
    return row


class TaskUpdateConnection:
    """Fake asyncpg connection serving one current task row."""

    def __init__(self, row):
        self.row = row
        self.queries = []
        self.update_result = None

    @asynccontextmanager
    async def transaction(self):
        yield

    async def fetchrow(self, query, *args):
        self.queries.append((query, args))
        if "FOR UPDATE" in query:
            return self.row
        if query.startswith("UPDATE tasks SET"):
            if self.update_result is not None:
                return self.update_result
            return self.row
        raise AssertionError(f"Unexpected query: {query}")


class TaskUpdatePool:
    def __init__(self, conn):
        self.conn = conn

    @asynccontextmanager
    async def acquire(self):
        yield self.conn

    async def fetchrow(self, query, *args):
        return await self.conn.fetchrow(query, *args)


async def _tools():
    mcp = FastMCP(name="task-update-pause-tests")
    register_task_tools(mcp)
    return {tool.name: tool.fn for tool in await mcp.list_tools()}


def _patch_pool(pool):
    return patch("bot_memory_server.tools.tasks.get_pool", return_value=pool)


def _update_query(conn):
    updates = [(query, args) for query, args in conn.queries if query.startswith("UPDATE tasks SET")]
    assert updates, f"no UPDATE issued; queries: {[q for q, _ in conn.queries]}"
    return updates[-1]


@pytest.mark.asyncio
async def test_paused_reason_pauses_active_task():
    """The incident path: paused_reason alone must set status='paused'."""
    conn = TaskUpdateConnection(_task_row())
    conn.update_result = _task_row(status="paused", paused_reason="CT/E2E blocked")
    tools = await _tools()
    with (
        _patch_pool(TaskUpdatePool(conn)),
        patch("bot_memory_server.tools.tasks.bus.publish", new_callable=AsyncMock) as publish,
    ):
        result = await tools["task_update"](external_key=KEY, paused_reason="CT/E2E blocked")
    query, args = _update_query(conn)
    assert "status = $2::task_status" in query
    assert "paused_reason = $3" in query
    assert "status_before_pause" in query
    assert "last_addressed = NOW()" in query
    assert args[0] == KEY
    assert args[1] == "paused"
    assert args[2] == "CT/E2E blocked"
    assert result["status"] == "paused"
    assert result["paused_reason"] == "CT/E2E blocked"
    event = publish.call_args[0][0]
    assert event.type == "task_updated"
    assert event.data["status"] == "paused"


@pytest.mark.asyncio
async def test_paused_reason_with_conflicting_status_rejected():
    conn = TaskUpdateConnection(_task_row())
    tools = await _tools()
    with (
        _patch_pool(TaskUpdatePool(conn)),
        pytest.raises(ValueError, match="Cannot set paused_reason together with status='in_progress'"),
    ):
        await tools["task_update"](external_key=KEY, status="in_progress", paused_reason="blocked")
    assert not [q for q, _ in conn.queries if q.startswith("UPDATE tasks SET")]


@pytest.mark.asyncio
async def test_task_update_cannot_resume_paused_task():
    """Only the unpause endpoint wakes a paused task (REHOR-289 contract)."""
    conn = TaskUpdateConnection(_task_row(status="paused", paused_reason="waiting on humans"))
    tools = await _tools()
    with _patch_pool(TaskUpdatePool(conn)), pytest.raises(ValueError, match="only the unpause endpoint"):
        await tools["task_update"](external_key=KEY, status="in_progress")
    assert not [q for q, _ in conn.queries if q.startswith("UPDATE tasks SET")]


@pytest.mark.asyncio
async def test_reason_refresh_on_paused_task_keeps_the_pause():
    conn = TaskUpdateConnection(
        _task_row(status="paused", paused_reason="old", metadata=json.dumps({"status_before_pause": "in_progress"}))
    )
    tools = await _tools()
    with _patch_pool(TaskUpdatePool(conn)), patch("bot_memory_server.tools.tasks.bus.publish", new_callable=AsyncMock):
        await tools["task_update"](external_key=KEY, paused_reason="still blocked")
    query, args = _update_query(conn)
    assert "paused_reason = $2" in query
    # No status write and no status_before_pause rewrite on an already
    # paused task — the original pause record survives a reason refresh.
    assert "status = $" not in query
    assert "status_before_pause" not in query
    assert args[1] == "still blocked"


@pytest.mark.asyncio
async def test_status_pause_records_status_before_pause():
    conn = TaskUpdateConnection(_task_row(status="pr_open"))
    tools = await _tools()
    with _patch_pool(TaskUpdatePool(conn)), patch("bot_memory_server.tools.tasks.bus.publish", new_callable=AsyncMock):
        await tools["task_update"](external_key=KEY, status="paused")
    query, args = _update_query(conn)
    assert "status = $2::task_status" in query
    assert "status_before_pause" in query
    assert args[1] == "paused"


@pytest.mark.asyncio
async def test_metadata_pause_merge_records_status_before_pause():
    conn = TaskUpdateConnection(_task_row(status="in_progress", metadata=json.dumps({"last_step": "implemented"})))
    tools = await _tools()
    with _patch_pool(TaskUpdatePool(conn)), patch("bot_memory_server.tools.tasks.bus.publish", new_callable=AsyncMock):
        await tools["task_update"](
            external_key=KEY, paused_reason="blocked", metadata={"last_step": "verification_blocked"}
        )
    query, args = _update_query(conn)
    assert "metadata = $" in query
    merged = json.loads(args[-2])
    assert merged["status_before_pause"] == "in_progress"
    assert merged["last_step"] == "verification_blocked"


@pytest.mark.asyncio
async def test_active_task_status_update_flows_after_unpause():
    """Wake-on-unpause: once the dashboard unpause restored an active
    status, ordinary runner status writes flow again."""
    conn = TaskUpdateConnection(_task_row(status="in_progress"))
    conn.update_result = _task_row(status="pr_open", summary="PR opened")
    tools = await _tools()
    with _patch_pool(TaskUpdatePool(conn)), patch("bot_memory_server.tools.tasks.bus.publish", new_callable=AsyncMock):
        result = await tools["task_update"](external_key=KEY, status="pr_open", summary="PR opened")
    query, args = _update_query(conn)
    assert "status = $2::task_status" in query
    assert "status_before_pause" not in query
    assert args[1] == "pr_open"
    assert result["status"] == "pr_open"


@pytest.mark.asyncio
async def test_missing_task_raises_before_update():
    conn = TaskUpdateConnection(None)
    tools = await _tools()
    with _patch_pool(TaskUpdatePool(conn)), pytest.raises(ValueError, match="not found"):
        await tools["task_update"](external_key=KEY, paused_reason="blocked")
    assert conn.queries, "the locked SELECT must run before any pause decision"
