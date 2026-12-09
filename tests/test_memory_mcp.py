import asyncio
import json
from unittest.mock import AsyncMock

import pytest
from mcp.types import CallToolResult, TextContent

from bot import memory_mcp

DOCUMENTS = [{"name": "another-document"}, {"name": "review-ledger-v1"}]


@pytest.mark.parametrize(
    ("result", "expected"),
    [
        (CallToolResult(content=[], structuredContent={"result": []}), []),
        (CallToolResult(content=[TextContent(type="text", text=json.dumps(DOCUMENTS))]), DOCUMENTS),
        (
            CallToolResult(
                content=[TextContent(type="text", text=json.dumps(DOCUMENTS))],
                structuredContent={"result": DOCUMENTS},
            ),
            DOCUMENTS,
        ),
        (CallToolResult(content=[], isError=True), None),
    ],
)
def test_task_document_list_mcp_result(result, expected, monkeypatch):
    session = AsyncMock()
    session.call_tool.return_value = result
    monkeypatch.setattr(memory_mcp, "_ensure_session", AsyncMock(return_value=session))

    assert asyncio.run(memory_mcp._call("task_document_list", {"external_key": "TASK-1"})) == expected


@pytest.mark.parametrize(
    ("result", "message"),
    [
        (CallToolResult(content=[]), "returned no JSON content"),
        (CallToolResult(content=[], structuredContent={"result": None}), "invalid task document listing"),
    ],
)
def test_task_document_list_rejects_missing_or_invalid_payload(result, message, monkeypatch):
    session = AsyncMock()
    session.call_tool.return_value = result
    monkeypatch.setattr(memory_mcp, "_ensure_session", AsyncMock(return_value=session))

    with pytest.raises(ValueError, match=message):
        asyncio.run(memory_mcp._call("task_document_list", {"external_key": "TASK-1"}))
