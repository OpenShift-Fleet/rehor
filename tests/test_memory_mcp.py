import asyncio
import json
import subprocess
import sys
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from mcp.types import CallToolResult, ImageContent, TextContent

from bot import memory_mcp


@pytest.fixture
def mcp_session(monkeypatch):
    session = AsyncMock()
    monkeypatch.setattr(memory_mcp, "_session", session)
    return session


@pytest.mark.parametrize(
    ("tool_name", "result", "expected"),
    [
        pytest.param(
            "task_document_list", CallToolResult(content=[], structuredContent={"result": []}), [], id="empty-documents"
        ),
        pytest.param("task_list", CallToolResult(content=[], structuredContent={"result": []}), [], id="empty-tasks"),
        pytest.param(
            "task_get", CallToolResult(content=[], structuredContent={"result": None}), None, id="missing-task"
        ),
        pytest.param(
            "task_document_list",
            CallToolResult(
                content=[
                    ImageContent(type="image", data="", mimeType="image/png"),
                    TextContent(type="text", text='[{"name": "first"}]'),
                    TextContent(type="text", text='[{"name": "second"}]'),
                ],
                structuredContent={"result": [{"name": "structured"}]},
            ),
            [{"name": "first"}],
            id="first-text-wins",
        ),
        pytest.param(
            "memory_search",
            CallToolResult(content=[], structuredContent={"result": [{"id": 1}]}),
            [{"id": 1}],
            id="populated-list",
        ),
        pytest.param(
            "task_get",
            CallToolResult(content=[], structuredContent={"external_key": "TASK-1"}),
            {"external_key": "TASK-1"},
            id="unwrapped-object",
        ),
        pytest.param("task_get", CallToolResult(content=[], structuredContent={}), {}, id="empty-object"),
        pytest.param(
            "task_list",
            CallToolResult(
                content=[TextContent(type="text", text="[]")], structuredContent={"result": []}, isError=True
            ),
            None,
            id="mcp-error-before-decoding",
        ),
    ],
)
def test_memory_mcp_decodes_result(tool_name, result, expected, mcp_session):
    mcp_session.call_tool.return_value = result

    assert asyncio.run(memory_mcp._call(tool_name, {})) == expected


def test_memory_mcp_rejects_invalid_text_without_falling_back(mcp_session):
    mcp_session.call_tool.return_value = CallToolResult(
        content=[TextContent(type="text", text="not JSON")], structuredContent={"result": []}
    )

    with pytest.raises(json.JSONDecodeError):
        asyncio.run(memory_mcp._call("task_document_list", {}))


def test_memory_mcp_rejects_missing_json(mcp_session):
    mcp_session.call_tool.return_value = CallToolResult(content=[])

    with pytest.raises(ValueError, match="Bot Memory task_list returned no JSON content"):
        asyncio.run(memory_mcp._call("task_list", {}))


def test_memory_call_preserves_empty_list_but_returns_none_on_failure(mcp_session, monkeypatch):
    monkeypatch.setattr(memory_mcp, "MEMORY_MCP_URL", "https://memory.example/mcp")
    mcp_session.call_tool.side_effect = [
        CallToolResult(content=[], structuredContent={"result": []}),
        CallToolResult(content=[]),
    ]

    with asyncio.Runner() as runner:
        runner.get_loop()
        assert memory_mcp.memory_call("task_list", {}) == []
        assert memory_mcp.memory_call("task_list", {}) is None


def test_skill_memory_import_reexports_bot_client():
    skills = Path(__file__).resolve().parents[1] / ".claude/skills"
    script = (
        "import sys\n"
        "sys.path.insert(0, sys.argv[1])\n"
        "from memory_mcp import memory_call, memory_cleanup\n"
        "from bot import memory_mcp\n"
        "assert memory_call is memory_mcp.memory_call\n"
        "assert memory_cleanup is memory_mcp.memory_cleanup\n"
    )
    # Exclude the working directory and the editable install from sys.path.
    subprocess.run([sys.executable, "-I", "-S", "-c", script, str(skills)], check=True, timeout=10)
