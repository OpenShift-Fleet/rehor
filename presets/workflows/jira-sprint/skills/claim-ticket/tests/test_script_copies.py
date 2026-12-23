"""Contract tests loading each workflow's claim-ticket script copy explicitly.

``scripts`` is a namespace package spanning both workflow skill dirs, so a
plain ``import scripts.claim_ticket_operations`` resolves to only one copy
(the kanban dir wins the sys.path ordering in presets/conftest.py). These
tests load each copy by file path so both are genuinely executed.

Scenario-level behavior (board fail-closed, repo-missing guard, skip
semantics) is covered by test_integration.py; the byte-identity test below
guarantees the copy not exercised there is the same code.
"""

import importlib.util
from pathlib import Path
from unittest.mock import patch

import memory_mcp
import pytest

REPO_ROOT = Path(__file__).resolve().parents[6]

SCRIPT_PATHS = sorted(
    (REPO_ROOT / "presets" / "workflows").glob("*/skills/claim-ticket/scripts/claim_ticket_operations.py")
)

# Canonical memory-server task_add schema (bot_memory_server/tools/tasks.py):
# required params plus every optional param the tool accepts.
TASK_ADD_REQUIRED_PARAMS = {"external_key", "repo", "branch"}
TASK_ADD_KNOWN_PARAMS = {
    "external_key",
    "repo",
    "branch",
    "status",
    "category",
    "source_type",
    "title",
    "summary",
    "metadata",
    "instance_id",
}

TEST_MEMORY_URL = "https://test-memory.example.com"

JIRA_RESPONSES = {
    "jira_get_issue": {"fields": {"labels": ["repo:test-repo"], "summary": "Test ticket"}},
    "jira_get_transitions": {"transitions": [{"id": "21", "name": "In Progress"}]},
    "jira_update_issue": {},
    "jira_transition_issue": {},
}


@pytest.fixture
def no_board_env(monkeypatch):
    """Run without board configuration and with the memory client bound to the test URL."""
    monkeypatch.delenv("BOT_BOARD_ID", raising=False)
    monkeypatch.delenv("BOT_BOARD_NAME", raising=False)
    monkeypatch.setattr(memory_mcp, "MEMORY_MCP_URL", TEST_MEMORY_URL)


def _load_script(script_path: Path):
    """Load a claim-ticket script copy by explicit file path."""
    workflow_name = script_path.parents[3].name
    spec = importlib.util.spec_from_file_location(f"claim_ops_{workflow_name}", script_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize("script_path", SCRIPT_PATHS, ids=lambda p: p.parents[3].name)
class TestBothScriptCopies:
    """Verify every workflow's claim-ticket copy behaves identically."""

    def test_task_add_uses_canonical_mcp_contract(self, script_path, no_board_env, monkeypatch):
        """No board: sprint ops skipped, task registered via memory_call task_add with a schema-valid payload."""
        monkeypatch.setenv("BOT_INSTANCE_ID", "test-instance")
        module = _load_script(script_path)

        with (
            patch.object(module, "jira_call", side_effect=lambda tool, args: JIRA_RESPONSES.get(tool)),
            patch.object(module, "memory_call", return_value={"id": 1}) as mock_memory,
        ):
            result = module.execute_claim_ticket_workflow(
                jira_key="RHCLOUD-12345",
                memory_url=TEST_MEMORY_URL,
            )

        assert result.success is True
        skipped = [op.operation for op in result.operations if op.status.name == "SKIPPED"]
        assert skipped == ["resolve_board", "get_active_sprint", "add_to_sprint"]
        mock_memory.assert_called_once()
        tool_name, payload = mock_memory.call_args.args
        assert tool_name == "task_add"
        # Required params present, no unknown params (contract pin against the
        # memory-server task_add schema).
        assert set(payload) >= TASK_ADD_REQUIRED_PARAMS
        assert set(payload) <= TASK_ADD_KNOWN_PARAMS
        assert payload["external_key"] == "RHCLOUD-12345"
        assert payload["repo"] == "test-repo"
        assert payload["branch"] == "bot/RHCLOUD-12345"
        assert payload["status"] == "in_progress"
        # Instance isolation via the explicit argument (task_add does not read
        # the X-Bot-Instance-Id header).
        assert payload["instance_id"] == "test-instance"
        # No-board run registers the task without board/sprint data.
        assert payload["metadata"]["board_id"] is None
        assert payload["metadata"]["sprint_id"] is None


def test_script_copies_are_identical():
    """Both workflow copies of the script stay byte-identical."""
    contents = {path.read_bytes() for path in SCRIPT_PATHS}
    assert len(contents) == 1, "claim-ticket script copies have diverged between workflows"
