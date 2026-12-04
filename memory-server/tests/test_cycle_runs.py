"""Tests for cycle-runs REST API and MCP tools."""

import base64
import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from asyncpg import ForeignKeyViolationError
from bot_memory_server.api import api_cycle_run_transcript, api_cycle_runs, api_cycle_runs_by_task
from conftest import requires_real_database
from httpx import ASGITransport, AsyncClient
from starlette.applications import Starlette
from starlette.routing import Route

app = Starlette(
    routes=[
        Route("/api/cycle-runs", api_cycle_runs, methods=["GET", "POST"]),
        Route("/api/cycle-runs/by-task", api_cycle_runs_by_task, methods=["GET"]),
        Route(
            "/api/cycle-runs/{id}/transcript",
            api_cycle_run_transcript,
            methods=["GET"],
        ),
    ]
)


def _fake_cycle_run_row(id=1, task_id=42, **kwargs):
    """Build a dict that looks like an asyncpg Record for cycle_runs.

    Uses ``has_transcript`` (bool) to match the SQL alias produced by
    ``_CYCLE_RUN_LIST_COLUMNS``.  The MCP-tool tests still pass
    ``transcript`` (raw bytes) through their own column set, so we
    keep that key as a fallback.
    """
    now = datetime.now(UTC)
    return {
        "id": id,
        "task_id": task_id,
        "cycle_type": kwargs.get("cycle_type", "task_work"),
        "instance_id": kwargs.get("instance_id", "test-instance"),
        "started_at": kwargs.get("started_at", now),
        "finished_at": kwargs.get("finished_at", now),
        "tool_calls": kwargs.get("tool_calls", 50),
        "tokens_used": kwargs.get("tokens_used", 100000),
        "progress": kwargs.get("progress", json.dumps({"last_step": "implemented"})),
        "created_at": kwargs.get("created_at", now),
        "has_transcript": kwargs.get("has_transcript", False),
    }


def _fake_by_task_row(**kwargs):
    now = datetime.now(UTC)
    return {
        "task_id": kwargs.get("task_id", 42),
        "external_key": kwargs.get("external_key", "RHCLOUD-100"),
        "source_type": kwargs.get("source_type", "jira"),
        "title": kwargs.get("title", "Fix login"),
        "task_status": kwargs.get("task_status", "in_progress"),
        "repo": kwargs.get("repo", "test-repo"),
        "cycle_count": kwargs.get("cycle_count", 3),
        "transcript_count": kwargs.get("transcript_count", 1),
        "total_tool_calls": kwargs.get("total_tool_calls", 100),
        "total_tokens": kwargs.get("total_tokens", 250000),
        "first_cycle": kwargs.get("first_cycle", now),
        "last_cycle": kwargs.get("last_cycle", now),
    }


@pytest.fixture
def mock_pool():
    pool = MagicMock()
    pool.fetchval = AsyncMock(return_value=1)
    pool.fetchrow = AsyncMock(side_effect=lambda q, *a: _fake_cycle_run_row(id=1, task_id=a[0]))
    pool.fetch = AsyncMock(return_value=[_fake_cycle_run_row()])
    pool.execute = AsyncMock()
    with patch("bot_memory_server.api.get_pool", return_value=pool):
        yield pool


# --- REST API: POST /api/cycle-runs ---


@pytest.mark.asyncio
async def test_post_cycle_run_basic(mock_pool):
    # UPDATE (no orphan found → None), then INSERT
    mock_pool.fetchrow = AsyncMock(side_effect=[None, _fake_cycle_run_row(id=1, task_id=42)])
    body = {
        "task_id": 42,
        "cycle_type": "task_work",
        "instance_id": "hcc-ai-framework",
        "progress": {"last_step": "pr_opened", "files_changed": ["src/foo.py"]},
    }

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post("/api/cycle-runs", json=body)

    assert resp.status_code == 201
    data = resp.json()
    assert data["id"] == 1
    assert data["task_id"] == 42
    assert data["cycle_type"] == "task_work"
    assert mock_pool.fetchrow.call_count == 2


@pytest.mark.asyncio
async def test_post_cycle_run_with_transcript(mock_pool):
    transcript_data = b'{"role": "assistant", "content": "hello"}\n'

    import zstandard as zstd

    compressor = zstd.ZstdCompressor(level=19)
    compressed = compressor.compress(transcript_data)

    # First fetchrow = UPDATE (no orphan found → None), second = INSERT
    mock_pool.fetchrow = AsyncMock(side_effect=[None, _fake_cycle_run_row(id=1, task_id=42, has_transcript=True)])

    body = {
        "task_id": 42,
        "cycle_type": "task_work",
        "instance_id": "test",
        "transcript_b64": base64.b64encode(compressed).decode(),
    }

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post("/api/cycle-runs", json=body)

    assert resp.status_code == 201
    data = resp.json()
    assert data["has_transcript"] is True


@pytest.mark.asyncio
async def test_post_cycle_run_transcript_links_to_orphan(mock_pool):
    """When a progress_store record exists, the transcript UPDATE should find and attach to it."""
    transcript_data = b'{"role": "assistant", "content": "hello"}\n'
    early_start = datetime(2026, 6, 10, 15, 16, 14, tzinfo=UTC)

    import zstandard as zstd

    compressor = zstd.ZstdCompressor(level=19)
    compressed = compressor.compress(transcript_data)

    # UPDATE finds the orphan → returns updated row
    mock_pool.fetchrow = AsyncMock(return_value=_fake_cycle_run_row(id=99, task_id=42, has_transcript=True))

    body = {
        "task_id": 42,
        "cycle_type": "error",
        "instance_id": "test-instance",
        "started_at": early_start.isoformat(),
        "finished_at": "2026-06-10T15:26:35+00:00",
        "tool_calls": 40,
        "tokens_used": 12000,
        "progress": {
            "summary": "Cycle timed out after 1800s",
            "notes": "Cycle timed out after 1800s",
        },
        "transcript_b64": base64.b64encode(compressed).decode(),
    }

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post("/api/cycle-runs", json=body)

    assert resp.status_code == 201
    data = resp.json()
    assert data["has_transcript"] is True
    assert data["id"] == 99
    # Only one fetchrow call — the UPDATE succeeded, no INSERT needed
    assert mock_pool.fetchrow.call_count == 1
    args = mock_pool.fetchrow.call_args[0]
    query = args[0]
    assert "UPDATE cycle_runs" in query
    assert "NULLIF($3, 0)" in query
    assert "NULLIF($4, 0)" in query
    assert "$8 < started_at" in query
    assert "$9::text = 'error'" in query
    assert "|| COALESCE($10::jsonb" in query
    # Accurate started_at / cycle_type / progress from the final payload are applied
    assert args[8] == early_start
    assert args[9] == "error"
    assert "timed out" in args[10]


@pytest.mark.asyncio
async def test_post_cycle_run_no_task(mock_pool):
    mock_pool.fetchrow = AsyncMock(side_effect=lambda q, *a: _fake_cycle_run_row(id=2, task_id=None, cycle_type="idle"))
    body = {
        "cycle_type": "idle",
        "instance_id": "test",
    }

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post("/api/cycle-runs", json=body)

    assert resp.status_code == 201
    data = resp.json()
    assert data["task_id"] is None
    assert data["cycle_type"] == "idle"


@pytest.mark.asyncio
async def test_post_cycle_run_unknown_task_id_keeps_record(mock_pool):
    """A supplied task_id matching no tasks row must not fail the POST with a
    cycle_runs_task_id_fkey 500 (which would lose the transcript): the record
    is stored without the task link and the mismatch is surfaced."""
    mock_pool.fetchval = AsyncMock(return_value=None)  # task lookup misses
    # No external_key in progress → no resolution call; UPDATE misses, INSERT stores
    mock_pool.fetchrow = AsyncMock(side_effect=[None, _fake_cycle_run_row(id=60, task_id=None, has_transcript=True)])
    body = {
        "task_id": 4358,
        "cycle_type": "task_work",
        "instance_id": "renovate-registry",
        "progress": {"summary": "Cycle complete"},
        "transcript_b64": base64.b64encode(b"transcript-bytes").decode(),
    }

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post("/api/cycle-runs", json=body)

    assert resp.status_code == 201
    data = resp.json()
    assert data["task_id"] is None
    assert data["supplied_task_id"] == 4358
    assert data["has_transcript"] is True
    insert_args = mock_pool.fetchrow.call_args[0]
    assert "INSERT INTO cycle_runs" in insert_args[0]
    assert insert_args[1] is None  # task_id
    assert json.loads(insert_args[8])["supplied_task_id"] == 4358


@pytest.mark.asyncio
async def test_post_cycle_run_unknown_task_id_falls_back_to_external_key(mock_pool):
    """When the supplied task_id is invalid but progress carries a resolvable
    external_key, the valid association is restored while the mismatch is surfaced."""
    mock_pool.fetchval = AsyncMock(return_value=None)  # task id lookup misses
    mock_pool.fetchrow = AsyncMock(
        side_effect=[
            {"id": 1411},  # external_key resolution
            None,  # UPDATE finds no orphan
            _fake_cycle_run_row(id=61, task_id=1411, has_transcript=True),
        ]
    )
    body = {
        "task_id": 4358,
        "cycle_type": "task_work",
        "instance_id": "renovate-registry",
        "progress": {"external_key": "renovate-fix:org-repo#12", "summary": "Cycle complete"},
        "transcript_b64": base64.b64encode(b"transcript-bytes").decode(),
    }

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post("/api/cycle-runs", json=body)

    assert resp.status_code == 201
    data = resp.json()
    assert data["task_id"] == 1411
    assert data["supplied_task_id"] == 4358
    resolution_query = mock_pool.fetchrow.call_args_list[0][0][0]
    assert "external_key" in resolution_query


@pytest.mark.asyncio
async def test_post_cycle_run_fk_race_retries_unlinked(mock_pool, caplog):
    """SELECT-before-INSERT race: the task passes validation but its row is
    gone by the time cycle_runs is written; the ForeignKeyViolationError
    recovery stores the record unlinked instead of failing the POST."""
    mock_pool.fetchval = AsyncMock(return_value=42)  # validation passes
    # First store attempt (UPDATE) hits the FK violation; retry stores unlinked.
    mock_pool.fetchrow = AsyncMock(
        side_effect=[
            ForeignKeyViolationError("cycle_runs_task_id_fkey"),
            _fake_cycle_run_row(id=63, task_id=None, has_transcript=True),
        ]
    )
    body = {
        "task_id": 42,
        "cycle_type": "task_work",
        "instance_id": "renovate-registry",
        "progress": {"summary": "Cycle complete"},
        "transcript_b64": base64.b64encode(b"transcript-bytes").decode(),
    }

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post("/api/cycle-runs", json=body)

    assert resp.status_code == 201
    data = resp.json()
    assert data["task_id"] is None
    assert data["supplied_task_id"] == 42
    assert data["has_transcript"] is True
    retry_args = mock_pool.fetchrow.call_args[0]
    assert retry_args[5] is None  # task_id on the retrying UPDATE
    assert json.loads(retry_args[10])["supplied_task_id"] == 42
    assert any("lost task 42 to deletion" in r.getMessage() for r in caplog.records)


@pytest.mark.asyncio
async def test_post_cycle_run_valid_task_id_skips_mismatch_handling(mock_pool):
    """A valid task_id passes the existence check unchanged and surfaces no mismatch."""
    mock_pool.fetchval = AsyncMock(return_value=42)  # task lookup hits
    mock_pool.fetchrow = AsyncMock(side_effect=[None, _fake_cycle_run_row(id=62, task_id=42)])
    body = {
        "task_id": 42,
        "cycle_type": "task_work",
        "instance_id": "test",
        "progress": {"summary": "Cycle complete"},
    }

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post("/api/cycle-runs", json=body)

    assert resp.status_code == 201
    data = resp.json()
    assert data["task_id"] == 42
    assert "supplied_task_id" not in data
    insert_args = mock_pool.fetchrow.call_args[0]
    assert json.loads(insert_args[8]) == {"summary": "Cycle complete"}


@pytest.mark.asyncio
async def test_post_cycle_run_with_timestamps(mock_pool):
    # UPDATE (no orphan found → None), then INSERT
    mock_pool.fetchrow = AsyncMock(side_effect=[None, _fake_cycle_run_row(id=1, task_id=42)])
    body = {
        "task_id": 42,
        "cycle_type": "task_work",
        "instance_id": "test",
        "started_at": "2026-06-10T12:00:00+00:00",
        "finished_at": "2026-06-10T12:05:00+00:00",
        "tool_calls": 87,
        "tokens_used": 150000,
    }

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post("/api/cycle-runs", json=body)

    assert resp.status_code == 201
    # call_args is from the INSERT call (UPDATE returned None, INSERT was second)
    call_args = mock_pool.fetchrow.call_args[0]
    assert call_args[6] == 87  # tool_calls ($6 in INSERT)
    assert call_args[7] == 150000  # tokens_used ($7 in INSERT)


# --- Real-database coverage for the UPDATE merge semantics (REHOR-207) ---
# The mock tests above only assert SQL substrings; this test executes the
# actual UPDATE (NULLIF keeps existing counts, started_at min, cycle_type
# error override, progress jsonb merge) against a real PostgreSQL.

SCHEMA_PATH = Path(__file__).parent.parent / "bot_memory_server" / "schema.sql"


@pytest.mark.asyncio
async def test_post_cycle_run_merge_semantics_through_real_database(db):
    await db.execute(SCHEMA_PATH.read_text())

    # Seed an orphan row the way progress_store creates one mid-cycle:
    # progress + counts present, no transcript yet.
    orphan_id = await db.fetchval(
        """
        INSERT INTO cycle_runs (cycle_type, instance_id, started_at, tool_calls, tokens_used, progress)
        VALUES ('task_work', 'merge-instance', NOW() - INTERVAL '10 minutes', 7, 4000,
                '{"last_step": "editing files", "repo": "org/repo"}'::jsonb)
        RETURNING id
        """
    )

    early_start = datetime.now(UTC) - timedelta(minutes=30)
    transcript_bytes = b'{"role": "assistant", "content": "partial"}\n'
    body = {
        "cycle_type": "error",
        "instance_id": "merge-instance",
        "started_at": early_start.isoformat(),
        "finished_at": datetime.now(UTC).isoformat(),
        "tool_calls": None,
        "tokens_used": 0,
        "progress": {"summary": "Cycle timed out after 3600s"},
        "transcript_b64": base64.b64encode(transcript_bytes).decode(),
    }

    with patch("bot_memory_server.api.get_pool", return_value=db):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            resp = await client.post("/api/cycle-runs", json=body)

    assert resp.status_code == 201
    assert resp.json()["id"] == orphan_id

    row = await db.fetchrow("SELECT * FROM cycle_runs WHERE id = $1", orphan_id)
    assert row["transcript"] == transcript_bytes
    # NULLIF: zero/None counts must not clobber the progress_store values
    assert row["tool_calls"] == 7
    assert row["tokens_used"] == 4000
    # cycle_type error override
    assert row["cycle_type"] == "error"
    # earlier started_at wins
    assert row["started_at"] <= datetime.now(UTC) - timedelta(minutes=29)
    # progress merged: old keys survive, new keys applied
    progress = json.loads(row["progress"])
    assert progress["last_step"] == "editing files"
    assert progress["repo"] == "org/repo"
    assert progress["summary"] == "Cycle timed out after 3600s"


@pytest.mark.asyncio
@requires_real_database
async def test_post_cycle_run_invalid_task_id_preserves_transcript_through_real_database(db):
    """Audit regression (2026-12-04): a supplied task_id matching no tasks row
    used to fail the POST with cycle_runs_task_id_fkey, losing the transcript.
    The record must be stored, the mismatch surfaced, and a resolvable
    external_key association preserved."""
    await db.execute(SCHEMA_PATH.read_text())
    task = await db.fetchrow(
        """
        INSERT INTO tasks (external_key, source_type, status, repo, branch, metadata)
        VALUES ('RHCLOUD-1411', 'jira', 'in_progress', 'org/repo', 'bot/x', '{}')
        RETURNING id
        """
    )
    real_task_id = task["id"]
    transcript_bytes = b'{"role": "assistant", "content": "completion"}\n'
    body = {
        "task_id": 4358,  # matches no tasks row in the fresh database
        "cycle_type": "task_work",
        "instance_id": "renovate-registry",
        "progress": {"external_key": "RHCLOUD-1411", "summary": "Cycle complete"},
        "transcript_b64": base64.b64encode(transcript_bytes).decode(),
    }

    with patch("bot_memory_server.api.get_pool", return_value=db):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            resp = await client.post("/api/cycle-runs", json=body)

    assert resp.status_code == 201
    data = resp.json()
    assert data["supplied_task_id"] == 4358
    assert data["task_id"] == real_task_id
    row = await db.fetchrow("SELECT task_id, transcript, progress FROM cycle_runs WHERE id = $1", data["id"])
    assert row["task_id"] == real_task_id
    assert row["transcript"] == transcript_bytes
    assert json.loads(row["progress"])["supplied_task_id"] == 4358


@pytest.mark.asyncio
@requires_real_database
async def test_post_cycle_run_fk_race_recovery_through_real_database(db):
    """End-to-end FK race on a real PostgreSQL: the task row is deleted after
    validation but before the cycle_runs INSERT. The recovery path must store
    the record (and transcript) unlinked and surface the lost task id."""
    await db.execute(SCHEMA_PATH.read_text())
    task = await db.fetchrow(
        """
        INSERT INTO tasks (external_key, source_type, status, repo, branch, metadata)
        VALUES ('RHCLOUD-RACE', 'jira', 'in_progress', 'org/repo', 'bot/x', '{}')
        RETURNING id
        """
    )
    task_id = task["id"]

    class RacingPool:
        """Pool proxy that hard-deletes the task right before the first
        cycle_runs INSERT, winning the race against the earlier validation."""

        def __init__(self, conn):
            self.conn = conn
            self.raced = False

        async def fetchval(self, query, *args):
            return await self.conn.fetchval(query, *args)

        async def fetchrow(self, query, *args):
            if not self.raced and "INSERT INTO cycle_runs" in query:
                self.raced = True
                await self.conn.execute("DELETE FROM tasks WHERE id = $1", task_id)
            return await self.conn.fetchrow(query, *args)

    transcript_bytes = b'{"role": "assistant", "content": "completion"}\n'
    body = {
        "task_id": task_id,
        "cycle_type": "task_work",
        "instance_id": "renovate-race",
        "progress": {"summary": "Cycle complete"},
        "transcript_b64": base64.b64encode(transcript_bytes).decode(),
    }

    with patch("bot_memory_server.api.get_pool", return_value=RacingPool(db)):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            resp = await client.post("/api/cycle-runs", json=body)

    assert resp.status_code == 201
    data = resp.json()
    assert data["task_id"] is None
    assert data["supplied_task_id"] == task_id
    row = await db.fetchrow("SELECT task_id, transcript, progress FROM cycle_runs WHERE id = $1", data["id"])
    assert row["task_id"] is None
    assert row["transcript"] == transcript_bytes
    assert json.loads(row["progress"])["supplied_task_id"] == task_id


# --- REST API: POST /api/cycle-runs — merge without transcript (REHOR-102) ---


@pytest.mark.asyncio
async def test_post_cycle_run_no_transcript_merges_into_orphan(mock_pool):
    """REHOR-102: When record_transcript posts without a transcript (file not found),
    it should still UPDATE the existing progress_store row instead of creating a duplicate."""
    # UPDATE finds the orphan → returns updated row
    mock_pool.fetchrow = AsyncMock(return_value=_fake_cycle_run_row(id=50, task_id=42, has_transcript=False))

    body = {
        "task_id": 42,
        "cycle_type": "task_work",
        "instance_id": "test-instance",
        "tool_calls": 30,
        "tokens_used": 80000,
    }

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post("/api/cycle-runs", json=body)

    assert resp.status_code == 201
    data = resp.json()
    assert data["id"] == 50
    assert mock_pool.fetchrow.call_count == 1
    query = mock_pool.fetchrow.call_args[0][0]
    assert "UPDATE cycle_runs" in query
    assert "COALESCE($1, transcript)" in query


@pytest.mark.asyncio
async def test_post_cycle_run_no_transcript_no_orphan_inserts(mock_pool):
    """REHOR-102: When no orphan exists and no transcript provided, fall through to INSERT."""
    mock_pool.fetchrow = AsyncMock(side_effect=[None, _fake_cycle_run_row(id=51, task_id=42)])

    body = {
        "task_id": 42,
        "cycle_type": "task_work",
        "instance_id": "test-instance",
        "tool_calls": 25,
        "tokens_used": 60000,
    }

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post("/api/cycle-runs", json=body)

    assert resp.status_code == 201
    data = resp.json()
    assert data["id"] == 51
    assert mock_pool.fetchrow.call_count == 2
    insert_query = mock_pool.fetchrow.call_args[0][0]
    assert "INSERT INTO cycle_runs" in insert_query


@pytest.mark.asyncio
async def test_post_cycle_run_no_instance_id_skips_update(mock_pool):
    """Without instance_id, skip the UPDATE path entirely and INSERT directly."""
    mock_pool.fetchrow = AsyncMock(return_value=_fake_cycle_run_row(id=52, task_id=None, cycle_type="idle"))

    body = {
        "cycle_type": "idle",
    }

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post("/api/cycle-runs", json=body)

    assert resp.status_code == 201
    assert mock_pool.fetchrow.call_count == 1
    query = mock_pool.fetchrow.call_args[0][0]
    assert "INSERT INTO cycle_runs" in query


# --- REST API: GET /api/cycle-runs ---


@pytest.mark.asyncio
async def test_get_cycle_runs_list(mock_pool):
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/api/cycle-runs")

    assert resp.status_code == 200
    data = resp.json()
    assert "items" in data
    assert "total" in data
    assert len(data["items"]) == 1
    assert data["items"][0]["cycle_type"] == "task_work"


@pytest.mark.asyncio
async def test_get_cycle_runs_filter_by_task(mock_pool):
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/api/cycle-runs?task_id=42")

    assert resp.status_code == 200
    call_args = mock_pool.fetch.call_args
    query = call_args[0][0]
    assert "task_id = $1" in query


@pytest.mark.asyncio
async def test_get_cycle_runs_filter_by_instance(mock_pool):
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/api/cycle-runs?instance_id=hcc-ai-framework")

    assert resp.status_code == 200
    call_args = mock_pool.fetch.call_args
    query = call_args[0][0]
    assert "instance_id = $" in query


@pytest.mark.asyncio
async def test_get_cycle_runs_filter_by_cycle_type(mock_pool):
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/api/cycle-runs?cycle_type=idle")

    assert resp.status_code == 200
    call_args = mock_pool.fetch.call_args
    query = call_args[0][0]
    assert "cycle_type = $" in query


@pytest.mark.asyncio
async def test_get_cycle_runs_by_task_returns_paginated(mock_pool):
    """REHOR-79: by-task endpoint must return {items, total}, not a plain array."""
    mock_pool.fetch = AsyncMock(return_value=[_fake_by_task_row(), _fake_by_task_row(external_key="RHCLOUD-200")])

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/api/cycle-runs/by-task")

    assert resp.status_code == 200
    data = resp.json()
    assert "items" in data
    assert "total" in data
    assert data["total"] == 2
    assert len(data["items"]) == 2
    assert data["items"][0]["external_key"] == "RHCLOUD-100"


@pytest.mark.asyncio
async def test_get_cycle_runs_by_task_empty(mock_pool):
    mock_pool.fetch = AsyncMock(return_value=[])

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/api/cycle-runs/by-task")

    data = resp.json()
    assert data == {"items": [], "total": 0}


@pytest.mark.asyncio
async def test_get_cycle_runs_no_transcript_in_list(mock_pool):
    """Listing should never include transcript data."""
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/api/cycle-runs")

    data = resp.json()
    for item in data["items"]:
        assert "transcript" not in item
        assert "transcript_b64" not in item


# --- REST API: GET /api/cycle-runs/{id}/transcript ---


@pytest.mark.asyncio
async def test_get_transcript_not_found(mock_pool):
    mock_pool.fetchrow = AsyncMock(return_value=None)

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/api/cycle-runs/999/transcript")

    assert resp.status_code == 404


@pytest.mark.asyncio
async def test_get_transcript_no_transcript_stored(mock_pool):
    mock_pool.fetchrow = AsyncMock(return_value={"transcript": None})

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/api/cycle-runs/1/transcript")

    assert resp.status_code == 404
    assert "no transcript" in resp.json()["error"]


@pytest.mark.asyncio
async def test_get_transcript_raw(mock_pool):
    raw_bytes = b"compressed-data-here"
    mock_pool.fetchrow = AsyncMock(return_value={"transcript": raw_bytes})

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get(
            "/api/cycle-runs/1/transcript",
            headers={"accept": "application/octet-stream"},
        )

    assert resp.status_code == 200
    assert "application/zstd" in resp.headers["content-type"]
    assert resp.content == raw_bytes


@pytest.mark.asyncio
@pytest.mark.parametrize("write_content_size", [True, False], ids=["known-size", "unknown-size"])
async def test_get_transcript_decompressed(mock_pool, write_content_size):
    transcript_text = b'{"role": "assistant"}\n{"role": "user"}\n'

    import zstandard as zstd

    compressor = zstd.ZstdCompressor(write_content_size=write_content_size, write_checksum=True)
    compressed = compressor.compress(transcript_text)
    expected_size = len(transcript_text) if write_content_size else zstd.CONTENTSIZE_UNKNOWN
    assert zstd.get_frame_parameters(compressed).content_size == expected_size

    mock_pool.fetchrow = AsyncMock(return_value={"transcript": compressed})

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/api/cycle-runs/1/transcript?decompress=true")

    assert resp.status_code == 200
    assert resp.content == transcript_text
    assert resp.headers["content-type"] == "application/x-ndjson"


@pytest.mark.asyncio
@pytest.mark.parametrize("transcript", [b"", b"not a zstd frame"], ids=["empty", "invalid"])
async def test_get_transcript_decompressed_invalid(mock_pool, transcript):
    mock_pool.fetchrow = AsyncMock(return_value={"transcript": transcript})

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/api/cycle-runs/1/transcript?decompress=true")

    assert resp.status_code == 500
    assert resp.json()["error"].startswith("Decompression failed: ")


@pytest.mark.asyncio
@pytest.mark.parametrize("write_content_size", [True, False], ids=["known-size", "unknown-size"])
async def test_get_transcript_decompressed_truncated(mock_pool, write_content_size):
    import zstandard as zstd

    transcript_text = b'{"role": "assistant"}\n{"role": "user"}\n'
    compressed = zstd.ZstdCompressor(write_content_size=write_content_size, write_checksum=True).compress(
        transcript_text
    )
    truncated = compressed[:-1]
    decompressor = zstd.ZstdDecompressor().decompressobj()
    assert decompressor.decompress(truncated) == transcript_text
    assert not decompressor.eof
    mock_pool.fetchrow = AsyncMock(return_value={"transcript": truncated})

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/api/cycle-runs/1/transcript?decompress=true")

    assert resp.status_code == 500
    assert resp.json()["error"].startswith("Decompression failed: ")


# --- MCP tools: progress_store / progress_load ---


async def _get_tool_fn(mcp_instance, tool_name):
    """Get the underlying function for an MCP tool by name."""
    tools = await mcp_instance.list_tools()
    for t in tools:
        if t.name == tool_name:
            return t.fn
    raise KeyError(f"Tool {tool_name} not found")


@pytest.fixture
def mock_pool_for_tools():
    pool = MagicMock()
    pool.fetchrow = AsyncMock(side_effect=lambda q, *a: _fake_cycle_run_row(id=1, task_id=a[0]))
    pool.fetch = AsyncMock(
        return_value=[
            _fake_cycle_run_row(id=1),
            _fake_cycle_run_row(id=2, progress=json.dumps({"last_step": "tests_passing"})),
        ]
    )
    with patch("bot_memory_server.tools.cycles.get_pool", return_value=pool):
        yield pool


@pytest.fixture
def mcp_with_tools(mock_pool_for_tools):
    from bot_memory_server.tools.cycles import register_cycle_tools
    from fastmcp import FastMCP

    mcp = FastMCP(name="test")
    register_cycle_tools(mcp)
    return mcp


@pytest.mark.asyncio
async def test_progress_store(mock_pool_for_tools, mcp_with_tools):
    store_fn = await _get_tool_fn(mcp_with_tools, "progress_store")

    result = await store_fn(
        task_id=42,
        instance_id="test-instance",
        cycle_type="task_work",
        progress={"last_step": "implemented", "files_changed": ["a.py"]},
        tool_calls=50,
        tokens_used=100000,
    )

    assert result["id"] == 1
    assert result["task_id"] == 42
    mock_pool_for_tools.fetchrow.assert_called_once()
    query = mock_pool_for_tools.fetchrow.call_args[0][0]
    assert "INSERT INTO cycle_runs" in query


@pytest.mark.asyncio
async def test_progress_store_null_task(mock_pool_for_tools, mcp_with_tools):
    mock_pool_for_tools.fetchrow = AsyncMock(side_effect=lambda q, *a: _fake_cycle_run_row(id=3, task_id=None))

    store_fn = await _get_tool_fn(mcp_with_tools, "progress_store")

    result = await store_fn(
        task_id=0,
        instance_id="test",
        cycle_type="idle",
    )

    assert result["task_id"] is None
    call_args = mock_pool_for_tools.fetchrow.call_args[0]
    assert call_args[1] is None  # resolved_task_id


@pytest.mark.asyncio
async def test_progress_store_external_key_resolution(mcp_with_tools):
    """progress_store resolves task_id from external_key when task_id is not provided."""
    pool = MagicMock()
    # First call: lookup task by external_key → returns id=99
    # Second call: INSERT → returns cycle_run row
    pool.fetchrow = AsyncMock(
        side_effect=[
            {"id": 99},  # task lookup result
            _fake_cycle_run_row(id=5, task_id=99),  # INSERT result
        ]
    )
    with patch("bot_memory_server.tools.cycles.get_pool", return_value=pool):
        store_fn = await _get_tool_fn(mcp_with_tools, "progress_store")
        result = await store_fn(
            instance_id="test",
            external_key="RHCLOUD-1234",
            cycle_type="task_work",
        )

    assert result["task_id"] == 99
    assert pool.fetchrow.call_count == 2
    # First call should be the task lookup
    lookup_query = pool.fetchrow.call_args_list[0][0][0]
    assert "external_key" in lookup_query
    # Second call is the INSERT with resolved task_id=99
    insert_args = pool.fetchrow.call_args_list[1][0]
    assert "INSERT INTO cycle_runs" in insert_args[0]
    assert insert_args[1] == 99  # resolved_task_id


@pytest.mark.asyncio
async def test_progress_load(mock_pool_for_tools, mcp_with_tools):
    load_fn = await _get_tool_fn(mcp_with_tools, "progress_load")

    results = await load_fn(task_id=42, limit=5)

    assert len(results) == 2
    assert results[0]["id"] == 1
    mock_pool_for_tools.fetch.assert_called_once()
    query = mock_pool_for_tools.fetch.call_args[0][0]
    assert "task_id = $1" in query
    assert "ORDER BY created_at DESC" in query


@pytest.mark.asyncio
async def test_progress_load_with_instance_filter(mock_pool_for_tools, mcp_with_tools):
    load_fn = await _get_tool_fn(mcp_with_tools, "progress_load")

    await load_fn(task_id=42, instance_id="hcc-ai-framework", limit=3)

    query = mock_pool_for_tools.fetch.call_args[0][0]
    assert "instance_id = $2" in query


@pytest.mark.asyncio
async def test_progress_load_limit_capped(mock_pool_for_tools, mcp_with_tools):
    load_fn = await _get_tool_fn(mcp_with_tools, "progress_load")

    await load_fn(task_id=42, limit=999)

    call_args = mock_pool_for_tools.fetch.call_args[0]
    assert call_args[2] == 50  # capped at 50
