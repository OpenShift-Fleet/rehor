import json
from datetime import UTC, datetime
from unittest.mock import AsyncMock

import pytest
from bot_memory_server import api, server
from bot_memory_server.instance_navigation import load_instance_navigation
from starlette.requests import Request

FRAMEWORK = {
    "instance_id": "Řehoř Hrubý z Jelení",
    "handle": "devbot-framework",
    "jira_label": "hcc-ai-bot",
}
MANAGER = {"instance_id": "Karel Čtvrtý", "handle": "devbot-framework-manager", "jira_label": "hcc-ai-bot"}


@pytest.mark.parametrize(
    "raw",
    [
        "[",
        "{}",
        '[{"instance_id":"Bot","handle":"a/b"}]',
        '[{"instance_id":"Bot","handle":"a","jira_label":false}]',
        json.dumps([FRAMEWORK, {**MANAGER, "handle": FRAMEWORK["handle"]}]),
        json.dumps([FRAMEWORK, {**FRAMEWORK, "handle": "other"}]),
    ],
)
def test_invalid_config_disables_metadata(raw, caplog):
    assert load_instance_navigation(raw) == {}
    assert "Invalid INSTANCE_NAVIGATION configuration" in caplog.text


@pytest.mark.parametrize("raw", ["", "[]"])
def test_empty_config_is_valid(raw, caplog):
    assert load_instance_navigation(raw) == {}
    assert not caplog.records


@pytest.mark.asyncio
async def test_startup_logs_invalid_navigation_before_first_request(monkeypatch, caplog):
    monkeypatch.setenv("INSTANCE_NAVIGATION", json.dumps([FRAMEWORK, {"handle": "missing-id"}]))
    monkeypatch.setattr(server, "load_model", lambda: None)
    for name in ("init_pool", "db_gauge_refresh_loop", "close_pool"):
        monkeypatch.setattr(server, name, AsyncMock())

    async with server.lifespan(None):
        assert "Invalid INSTANCE_NAVIGATION configuration" in caplog.text


@pytest.mark.asyncio
async def test_catalog_adds_metadata_only_to_exact_registered_ids(monkeypatch):
    configured = [FRAMEWORK, MANAGER, {"instance_id": "Not yet registered", "handle": "later"}]
    monkeypatch.setenv("INSTANCE_NAVIGATION", json.dumps(configured))

    def row(instance_id):
        return {
            "instance_id": instance_id,
            "state": "idle",
            "message": "",
            "repo": None,
            "cycle_start": None,
            "updated_at": datetime(2026, 1, 1, tzinfo=UTC),
        }

    framework = row(FRAMEWORK["instance_id"])
    pool = AsyncMock()
    pool.fetch.side_effect = [[framework, row(MANAGER["instance_id"]), row("Rehor Hruby z Jeleni")], []]
    pool.fetchrow.return_value = framework
    monkeypatch.setattr(api, "get_pool", lambda: pool)

    response = await api.api_instances(Request({"type": "http"}))
    first, second, third = json.loads(response.body)
    assert first["instance_id"] == FRAMEWORK["instance_id"]
    assert first["handle"] == "devbot-framework"
    assert second["handle"] == "devbot-framework-manager"
    assert first["jira_label"] == second["jira_label"] == "hcc-ai-bot"
    assert "jira_label" not in third and "handle" not in third

    response = await api.api_instance_get(
        Request({"type": "http", "path_params": {"instance_id": FRAMEWORK["instance_id"]}})
    )
    detail = json.loads(response.body)
    assert {key: detail[key] for key in FRAMEWORK} == FRAMEWORK
    pool.fetchrow.assert_awaited_once_with(
        "SELECT * FROM bot_instances WHERE instance_id = $1", FRAMEWORK["instance_id"]
    )
