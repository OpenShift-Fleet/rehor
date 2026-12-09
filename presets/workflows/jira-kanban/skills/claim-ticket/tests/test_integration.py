"""Integration tests for claim-ticket workflow with MCP."""

from unittest.mock import patch

import memory_mcp
import pytest
from conftest import TEST_JIRA_KEY, TEST_MEMORY_URL
from scripts.claim_ticket_operations import (
    OperationStatus,
    execute_claim_ticket_workflow,
)


@pytest.fixture(autouse=True)
def set_board_env(monkeypatch):
    """Set BOT_BOARD_NAME and align the memory MCP client endpoint for all integration tests."""
    monkeypatch.setenv("BOT_BOARD_NAME", "Test Board")
    monkeypatch.delenv("BOT_BOARD_ID", raising=False)
    # The workflow fails closed when memory_url differs from the endpoint the
    # memory MCP client bound at import time; point both at the test URL.
    monkeypatch.setattr(memory_mcp, "MEMORY_MCP_URL", TEST_MEMORY_URL)


class TestWorkflow:
    """Test complete workflow execution."""

    @patch("scripts.claim_ticket_operations.jira_call")
    @patch("scripts.claim_ticket_operations.memory_call")
    def test_successful_workflow(self, mock_memory_call, mock_jira_call, successful_jira_responses):
        """Test successful end-to-end workflow."""
        mock_jira_call.side_effect = lambda tool_name, args: successful_jira_responses.get(tool_name)
        mock_memory_call.return_value = {"id": 1, "external_key": TEST_JIRA_KEY}

        result = execute_claim_ticket_workflow(
            jira_key=TEST_JIRA_KEY,
            memory_url=TEST_MEMORY_URL,
        )

        assert result.success is True
        assert len(result.operations) == 9
        assert all(op.status == OperationStatus.SUCCESS for op in result.operations)
        mock_memory_call.assert_called_once()
        tool_name, payload = mock_memory_call.call_args.args
        assert tool_name == "task_add"
        assert payload["external_key"] == TEST_JIRA_KEY
        assert payload["repo"] == "test-repo"
        assert payload["branch"] == f"bot/{TEST_JIRA_KEY}"

    @patch("scripts.claim_ticket_operations.jira_call")
    @patch("scripts.claim_ticket_operations.memory_call")
    def test_workflow_fails_on_first_error(self, mock_memory_call, mock_jira_call, successful_jira_responses):
        """Test workflow stops on first failure."""

        def jira_side_effect(tool_name, args):
            if tool_name == "jira_get_transitions":
                return None
            return successful_jira_responses.get(tool_name)

        mock_jira_call.side_effect = jira_side_effect

        result = execute_claim_ticket_workflow(
            jira_key=TEST_JIRA_KEY,
            memory_url=TEST_MEMORY_URL,
        )

        assert result.success is False
        assert len(result.operations) == 3
        assert result.operations[0].status == OperationStatus.SUCCESS
        assert result.operations[0].operation == "get_bot_email"
        assert result.operations[1].status == OperationStatus.SUCCESS
        assert result.operations[1].operation == "resolve_repo"
        assert result.operations[2].status == OperationStatus.FAILED
        assert result.operations[2].operation == "get_transitions"
        mock_memory_call.assert_not_called()

    def test_workflow_missing_memory_url(self):
        """Test workflow fails without memory URL."""
        result = execute_claim_ticket_workflow(
            jira_key=TEST_JIRA_KEY,
            memory_url=None,
        )

        assert result.success is False
        assert result.operations[0].operation == "config_validation"

    @patch("scripts.claim_ticket_operations.jira_call")
    @patch("scripts.claim_ticket_operations.memory_call")
    def test_workflow_memory_url_mismatch_fails_before_mutation(self, mock_memory_call, mock_jira_call):
        """Test a memory_url diverging from the memory MCP client endpoint fails before any Jira call."""
        result = execute_claim_ticket_workflow(
            jira_key=TEST_JIRA_KEY,
            memory_url="https://other-memory.example.com",
        )

        assert result.success is False
        assert result.operations[0].operation == "config_validation"
        assert "mismatch" in result.operations[0].message
        mock_jira_call.assert_not_called()
        mock_memory_call.assert_not_called()

    @patch("scripts.claim_ticket_operations.jira_call")
    @patch("scripts.claim_ticket_operations.memory_call")
    def test_workflow_skip_resolve_repo_without_repo_fails_before_mutation(
        self, mock_memory_call, mock_jira_call, successful_jira_responses
    ):
        """Test skipping resolve_repo without an explicit repo fails before any Jira mutation."""
        mock_jira_call.side_effect = lambda tool_name, args: successful_jira_responses.get(tool_name)

        result = execute_claim_ticket_workflow(
            jira_key=TEST_JIRA_KEY,
            memory_url=TEST_MEMORY_URL,
            skip_operations=["resolve_repo"],
        )

        assert result.success is False
        repo_op = next(op for op in result.operations if op.operation == "resolve_repo")
        assert repo_op.status == OperationStatus.FAILED
        assert "pass an explicit repo" in repo_op.message
        mock_jira_call.assert_not_called()
        mock_memory_call.assert_not_called()

    @patch("scripts.claim_ticket_operations.jira_call")
    @patch("scripts.claim_ticket_operations.memory_call")
    def test_workflow_skip_resolve_repo_with_repo_registers_task(
        self, mock_memory_call, mock_jira_call, successful_jira_responses
    ):
        """Test skipping resolve_repo with an explicit repo still registers the task."""
        mock_jira_call.side_effect = lambda tool_name, args: successful_jira_responses.get(tool_name)
        mock_memory_call.return_value = {"id": 1}

        result = execute_claim_ticket_workflow(
            jira_key=TEST_JIRA_KEY,
            memory_url=TEST_MEMORY_URL,
            skip_operations=["resolve_repo"],
            repo="explicit-repo",
        )

        assert result.success is True
        tool_name, payload = mock_memory_call.call_args.args
        assert tool_name == "task_add"
        assert payload["repo"] == "explicit-repo"

    @patch("scripts.claim_ticket_operations.jira_call")
    @patch("scripts.claim_ticket_operations.memory_call")
    def test_workflow_preserves_positional_signature(self, mock_memory_call, mock_jira_call, successful_jira_responses):
        """Test the historical positional order (jira_key, memory_url, skip_operations, dry_run)."""
        mock_jira_call.side_effect = lambda tool_name, args: successful_jira_responses.get(tool_name)
        mock_memory_call.return_value = {"id": 1}

        result = execute_claim_ticket_workflow(TEST_JIRA_KEY, TEST_MEMORY_URL, ["add_to_sprint"], False)

        assert result.success is True
        skipped = [op for op in result.operations if op.status == OperationStatus.SKIPPED]
        assert [op.operation for op in skipped] == ["add_to_sprint"]
        assert mock_memory_call.call_args.args[0] == "task_add"

    @patch("scripts.claim_ticket_operations.jira_call")
    @patch("scripts.claim_ticket_operations.memory_call")
    def test_workflow_with_skip_operations(self, mock_memory_call, mock_jira_call, successful_jira_responses):
        """Test workflow with skipped operations."""
        mock_jira_call.side_effect = lambda tool_name, args: successful_jira_responses.get(tool_name)
        mock_memory_call.return_value = {"id": 1}

        result = execute_claim_ticket_workflow(
            jira_key=TEST_JIRA_KEY,
            memory_url=TEST_MEMORY_URL,
            skip_operations=["get_transitions", "assign_ticket", "transition_to_in_progress", "add_to_sprint"],
        )

        assert result.success is True
        skipped = [op for op in result.operations if op.status == OperationStatus.SKIPPED]
        assert len(skipped) == 4

    @patch("scripts.claim_ticket_operations.jira_call")
    @patch("scripts.claim_ticket_operations.memory_call")
    def test_workflow_with_board_id_env(self, mock_memory_call, mock_jira_call, successful_jira_responses, monkeypatch):
        """Test workflow uses BOT_BOARD_ID when set (skips name lookup)."""
        monkeypatch.setenv("BOT_BOARD_ID", "8070")
        monkeypatch.delenv("BOT_BOARD_NAME", raising=False)

        mock_jira_call.side_effect = lambda tool_name, args: successful_jira_responses.get(tool_name)
        mock_memory_call.return_value = {"id": 1}

        result = execute_claim_ticket_workflow(
            jira_key=TEST_JIRA_KEY,
            memory_url=TEST_MEMORY_URL,
        )

        assert result.success is True
        board_op = next(op for op in result.operations if op.operation == "resolve_board")
        assert board_op.details["board_id"] == "8070"

    @patch("scripts.claim_ticket_operations.jira_call")
    @patch("scripts.claim_ticket_operations.memory_call")
    def test_workflow_no_board_config(self, mock_memory_call, mock_jira_call, successful_jira_responses, monkeypatch):
        """Test workflow skips board/sprint ops but still registers the task when no board env vars set."""
        monkeypatch.delenv("BOT_BOARD_ID", raising=False)
        monkeypatch.delenv("BOT_BOARD_NAME", raising=False)

        mock_jira_call.side_effect = lambda tool_name, args: successful_jira_responses.get(tool_name)
        mock_memory_call.return_value = {"id": 1}

        result = execute_claim_ticket_workflow(
            jira_key=TEST_JIRA_KEY,
            memory_url=TEST_MEMORY_URL,
        )

        assert result.success is True
        skipped = [op for op in result.operations if op.status == OperationStatus.SKIPPED]
        assert [op.operation for op in skipped] == ["resolve_board", "get_active_sprint", "add_to_sprint"]
        board_op = next(op for op in result.operations if op.operation == "resolve_board")
        assert "Neither BOT_BOARD_ID nor BOT_BOARD_NAME" in board_op.message

        task_op = next(op for op in result.operations if op.operation == "task_add")
        assert task_op.status == OperationStatus.SUCCESS
        mock_memory_call.assert_called_once()
        tool_name, payload = mock_memory_call.call_args.args
        assert tool_name == "task_add"
        assert payload["external_key"] == TEST_JIRA_KEY
        assert payload["repo"] == "test-repo"
        assert payload["branch"] == f"bot/{TEST_JIRA_KEY}"
        assert payload["metadata"]["board_id"] is None
        assert payload["metadata"]["sprint_id"] is None
        # Instance isolation: server task_add sets the task row's instance_id
        # from this explicit argument (the MCP header is not read by task_add).
        assert payload["instance_id"] == "test-instance"

    @patch("scripts.claim_ticket_operations.jira_call")
    @patch("scripts.claim_ticket_operations.memory_call")
    def test_workflow_configured_board_failure_fails_closed(
        self, mock_memory_call, mock_jira_call, successful_jira_responses
    ):
        """Test workflow fails without task registration when configured board lookup fails."""
        responses = dict(successful_jira_responses)
        responses["jira_get_agile_boards"] = {"values": []}
        mock_jira_call.side_effect = lambda tool_name, args: responses.get(tool_name)

        result = execute_claim_ticket_workflow(
            jira_key=TEST_JIRA_KEY,
            memory_url=TEST_MEMORY_URL,
        )

        assert result.success is False
        board_op = next(op for op in result.operations if op.operation == "resolve_board")
        assert board_op.status == OperationStatus.FAILED
        assert "No board found" in board_op.message
        assert all(op.operation != "task_add" for op in result.operations)
        mock_memory_call.assert_not_called()

    @patch("scripts.claim_ticket_operations.jira_call")
    @patch("scripts.claim_ticket_operations.memory_call")
    def test_workflow_repo_missing_fails_before_jira_mutation(
        self, mock_memory_call, mock_jira_call, successful_jira_responses
    ):
        """Test a ticket without a repo: label fails before any Jira mutation."""
        responses = dict(successful_jira_responses)
        responses["jira_get_issue"] = {"fields": {"labels": [], "summary": "No repo"}}
        mock_jira_call.side_effect = lambda tool_name, args: responses.get(tool_name)

        result = execute_claim_ticket_workflow(
            jira_key=TEST_JIRA_KEY,
            memory_url=TEST_MEMORY_URL,
        )

        assert result.success is False
        repo_op = next(op for op in result.operations if op.operation == "resolve_repo")
        assert repo_op.status == OperationStatus.FAILED
        assert "refusing to claim" in repo_op.message
        # No Jira mutation and no task registration happened.
        assert all(op.operation not in ("assign_ticket", "transition_to_in_progress") for op in result.operations)
        mock_jira_call.assert_called_once()  # only the jira_get_issue label lookup
        mock_memory_call.assert_not_called()

    @pytest.mark.parametrize(
        ("labels", "repo", "skip_operations"),
        [
            pytest.param(["repo:"], None, None, id="blank-label"),
            pytest.param(["repo:   "], None, None, id="whitespace-label"),
            pytest.param(["repo:/"], None, None, id="slash-label"),
            pytest.param(["repo:valid-repo"], "/", None, id="invalid-explicit-repo"),
            pytest.param(["repo:valid-repo"], "/", ["resolve_repo"], id="invalid-skip-override"),
        ],
    )
    @patch("scripts.claim_ticket_operations.memory_call")
    @patch("scripts.claim_ticket_operations.jira_call")
    def test_workflow_invalid_repo_fails_before_jira_mutation(
        self, mock_jira_call, mock_memory_call, successful_jira_responses, labels, repo, skip_operations
    ):
        """Blank/slash repo labels and invalid explicit repos fail before any Jira mutation."""
        responses = dict(successful_jira_responses)
        responses["jira_get_issue"] = {"fields": {"labels": labels, "summary": "Test ticket"}}
        mock_jira_call.side_effect = lambda tool_name, args: responses.get(tool_name)

        result = execute_claim_ticket_workflow(
            jira_key=TEST_JIRA_KEY,
            memory_url=TEST_MEMORY_URL,
            repo=repo,
            skip_operations=skip_operations,
        )

        assert result.success is False
        repo_op = next(op for op in result.operations if op.operation == "resolve_repo")
        assert repo_op.status == OperationStatus.FAILED
        mutated = [
            c
            for c in mock_jira_call.call_args_list
            if c.args[0] in ("jira_update_issue", "jira_transition_issue", "jira_add_issues_to_sprint")
        ]
        assert not mutated
        mock_memory_call.assert_not_called()

    @patch("scripts.claim_ticket_operations.jira_call")
    @patch("scripts.claim_ticket_operations.memory_call")
    def test_workflow_skip_resolve_board_skips_sprint_ops(
        self, mock_memory_call, mock_jira_call, successful_jira_responses
    ):
        """Test skipping resolve_board skips the dependent sprint ops and still registers the task."""
        mock_jira_call.side_effect = lambda tool_name, args: successful_jira_responses.get(tool_name)
        mock_memory_call.return_value = {"id": 1}

        result = execute_claim_ticket_workflow(
            jira_key=TEST_JIRA_KEY,
            memory_url=TEST_MEMORY_URL,
            skip_operations=["resolve_board"],
        )

        assert result.success is True
        skipped = [op for op in result.operations if op.status == OperationStatus.SKIPPED]
        assert [op.operation for op in skipped] == ["resolve_board", "get_active_sprint", "add_to_sprint"]
        # No board-dependent Jira calls happened.
        board_calls = [
            c
            for c in mock_jira_call.call_args_list
            if c.args[0] in ("jira_get_agile_boards", "jira_get_sprints_from_board")
        ]
        assert not board_calls
        task_op = next(op for op in result.operations if op.operation == "task_add")
        assert task_op.status == OperationStatus.SUCCESS
        assert mock_memory_call.call_args.args[0] == "task_add"

    @patch("scripts.claim_ticket_operations.jira_call")
    @patch("scripts.claim_ticket_operations.memory_call")
    def test_workflow_explicit_repo(self, mock_memory_call, mock_jira_call, successful_jira_responses):
        """Test explicit repo argument overrides the label lookup."""
        mock_jira_call.side_effect = lambda tool_name, args: successful_jira_responses.get(tool_name)
        mock_memory_call.return_value = {"id": 1}

        result = execute_claim_ticket_workflow(
            jira_key=TEST_JIRA_KEY,
            memory_url=TEST_MEMORY_URL,
            repo="RedHatInsights/custom-repo",
            branch="custom-branch",
        )

        assert result.success is True
        repo_op = next(op for op in result.operations if op.operation == "resolve_repo")
        assert repo_op.details["source"] == "explicit"
        tool_name, payload = mock_memory_call.call_args.args
        assert tool_name == "task_add"
        assert payload["repo"] == "custom-repo"
        assert payload["branch"] == "custom-branch"
