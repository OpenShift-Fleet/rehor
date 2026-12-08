"""Unit tests for claim-ticket operations with MCP."""

from unittest.mock import patch

import pytest
from scripts.claim_ticket_operations import (
    ClaimTicketOperations,
    OperationStatus,
)


@pytest.fixture
def operations():
    """Create ClaimTicketOperations instance for testing."""
    return ClaimTicketOperations(
        memory_url="https://test-memory.example.com",
        dry_run=False,
    )


class TestGetBotEmail:
    """Test get_bot_email operation."""

    def test_get_bot_email_success(self, operations):
        """Test successful bot email retrieval from env var."""
        result = operations.get_bot_email()

        assert result.status == OperationStatus.SUCCESS
        assert result.operation == "get_bot_email"
        assert "bot@example.com" in result.message
        assert result.details["email"] == "bot@example.com"
        assert operations.bot_account_id == "bot@example.com"

    def test_get_bot_email_missing_env_var(self, monkeypatch):
        """Test failure when BOT_JIRA_EMAIL is not set."""
        monkeypatch.delenv("BOT_JIRA_EMAIL", raising=False)
        ops = ClaimTicketOperations(memory_url="https://test.example.com")
        result = ops.get_bot_email()

        assert result.status == OperationStatus.FAILED
        assert "BOT_JIRA_EMAIL" in result.message


class TestGetTransitions:
    """Test get_transitions operation."""

    @patch("scripts.claim_ticket_operations.jira_call")
    def test_get_transitions_success(self, mock_jira_call, operations):
        """Test successful transition retrieval."""
        mock_jira_call.return_value = {
            "transitions": [
                {"id": "11", "name": "To Do"},
                {"id": "21", "name": "In Progress"},
                {"id": "31", "name": "Done"},
            ]
        }

        result = operations.get_transitions("RHCLOUD-12345")

        assert result.status == OperationStatus.SUCCESS
        assert result.details["transition_id"] == "21"
        assert operations.transition_id == "21"

        mock_jira_call.assert_called_once_with("jira_get_transitions", {"issue_key": "RHCLOUD-12345"})

    @patch("scripts.claim_ticket_operations.jira_call")
    def test_get_transitions_flat_list(self, mock_jira_call, operations):
        """Test transition retrieval when MCP returns flat list."""
        mock_jira_call.return_value = [
            {"id": "11", "name": "To Do"},
            {"id": "21", "name": "In Progress"},
        ]

        result = operations.get_transitions("RHCLOUD-12345")

        assert result.status == OperationStatus.SUCCESS
        assert operations.transition_id == "21"

    @patch("scripts.claim_ticket_operations.jira_call")
    def test_get_transitions_not_found(self, mock_jira_call, operations):
        """Test when In Progress transition not found."""
        mock_jira_call.return_value = {"transitions": [{"id": "11", "name": "To Do"}]}

        result = operations.get_transitions("RHCLOUD-12345")

        assert result.status == OperationStatus.FAILED
        assert "not found" in result.message


class TestAssignTicket:
    """Test assign_ticket operation."""

    @patch("scripts.claim_ticket_operations.jira_call")
    def test_assign_ticket_success(self, mock_jira_call, operations):
        """Test successful ticket assignment using email string."""
        operations.bot_account_id = "bot@example.com"
        mock_jira_call.return_value = {}

        result = operations.assign_ticket("RHCLOUD-12345")

        assert result.status == OperationStatus.SUCCESS
        mock_jira_call.assert_called_once_with(
            "jira_update_issue",
            {"issue_key": "RHCLOUD-12345", "fields": '{"assignee": "bot@example.com"}'},
        )

    def test_assign_ticket_no_account_id(self, operations):
        """Test when bot account ID not set."""
        result = operations.assign_ticket("RHCLOUD-12345")

        assert result.status == OperationStatus.FAILED
        assert "Bot account ID not available" in result.message


class TestTransitionToInProgress:
    """Test transition_to_in_progress operation."""

    @patch("scripts.claim_ticket_operations.jira_call")
    def test_transition_success(self, mock_jira_call, operations):
        """Test successful transition."""
        operations.transition_id = "21"
        mock_jira_call.return_value = {}

        result = operations.transition_to_in_progress("RHCLOUD-12345")

        assert result.status == OperationStatus.SUCCESS
        mock_jira_call.assert_called_once_with(
            "jira_transition_issue",
            {"issue_key": "RHCLOUD-12345", "transition_id": "21"},
        )

    def test_transition_no_transition_id(self, operations):
        """Test when transition ID not set."""
        result = operations.transition_to_in_progress("RHCLOUD-12345")

        assert result.status == OperationStatus.FAILED
        assert "Transition ID not available" in result.message


class TestResolveBoard:
    """Test resolve_board operation."""

    @patch("scripts.claim_ticket_operations.jira_call")
    def test_resolve_board_from_env_id(self, mock_jira_call, operations, monkeypatch):
        """Test board resolution from BOT_BOARD_ID env var."""
        monkeypatch.setenv("BOT_BOARD_ID", "9297")

        result = operations.resolve_board("RHCLOUD-12345")

        assert result.status == OperationStatus.SUCCESS
        assert operations.board_id == "9297"
        mock_jira_call.assert_not_called()

    @patch("scripts.claim_ticket_operations.jira_call")
    def test_resolve_board_from_env_name(self, mock_jira_call, operations, monkeypatch):
        """Test board resolution from BOT_BOARD_NAME env var via Jira lookup."""
        monkeypatch.delenv("BOT_BOARD_ID", raising=False)
        monkeypatch.setenv("BOT_BOARD_NAME", "Platform Experience UI")
        mock_jira_call.return_value = {"values": [{"id": 9297, "name": "Platform Experience UI"}]}

        result = operations.resolve_board("RHCLOUD-12345")

        assert result.status == OperationStatus.SUCCESS
        assert operations.board_id == "9297"
        mock_jira_call.assert_called_once_with(
            "jira_get_agile_boards", {"board_name": "Platform Experience UI", "limit": 1}
        )

    @patch("scripts.claim_ticket_operations.jira_call")
    def test_resolve_board_name_not_found(self, mock_jira_call, operations, monkeypatch):
        """Test board resolution when name lookup returns empty."""
        monkeypatch.delenv("BOT_BOARD_ID", raising=False)
        monkeypatch.setenv("BOT_BOARD_NAME", "Nonexistent Board")
        mock_jira_call.return_value = {"values": []}

        result = operations.resolve_board("RHCLOUD-12345")

        assert result.status == OperationStatus.FAILED
        assert "No board found" in result.message

    def test_resolve_board_no_env_vars(self, operations, monkeypatch):
        """Test board resolution is skipped when no env vars set."""
        monkeypatch.delenv("BOT_BOARD_ID", raising=False)
        monkeypatch.delenv("BOT_BOARD_NAME", raising=False)

        result = operations.resolve_board("RHCLOUD-12345")

        assert result.status == OperationStatus.SKIPPED
        assert "Neither BOT_BOARD_ID nor BOT_BOARD_NAME" in result.message


class TestResolveRepo:
    """Test resolve_repo operation."""

    @patch("scripts.claim_ticket_operations.jira_call")
    def test_resolve_repo_from_label(self, mock_jira_call, operations):
        """Test repo derived from the ticket's repo: label."""
        mock_jira_call.return_value = {"fields": {"labels": ["repo:pdf-generator"], "summary": "Fix thing"}}

        result = operations.resolve_repo("RHCLOUD-12345")

        assert result.status == OperationStatus.SUCCESS
        assert operations.repo == "pdf-generator"
        assert operations.title == "Fix thing"
        mock_jira_call.assert_called_once_with(
            "jira_get_issue", {"issue_key": "RHCLOUD-12345", "fields": "labels,summary"}
        )

    @patch("scripts.claim_ticket_operations.jira_call")
    def test_resolve_repo_org_prefixed_label(self, mock_jira_call, operations):
        """Test org-prefixed repo label is normalized to its short name."""
        mock_jira_call.return_value = {"fields": {"labels": ["repo:RedHatInsights/insights-chrome"]}}

        result = operations.resolve_repo("RHCLOUD-12345")

        assert result.status == OperationStatus.SUCCESS
        assert operations.repo == "insights-chrome"

    @patch("scripts.claim_ticket_operations.jira_call")
    def test_resolve_repo_multiple_labels_ambiguous(self, mock_jira_call, operations):
        """Test multiple repo labels fail as ambiguous instead of picking an arbitrary primary."""
        mock_jira_call.return_value = {"fields": {"labels": ["repo:beta-repo", "repo:alpha-repo"]}}

        result = operations.resolve_repo("RHCLOUD-12345")

        assert result.status == OperationStatus.FAILED
        assert "ambiguous" in result.message
        assert "explicit" in result.message
        assert operations.repo is None

    @patch("scripts.claim_ticket_operations.jira_call")
    def test_resolve_repo_invalid_explicit_override(self, mock_jira_call, operations):
        """Test an explicit repo that normalizes to empty fails instead of producing a blank repo."""
        result = operations.resolve_repo("RHCLOUD-12345", repo_override="/")

        assert result.status == OperationStatus.FAILED
        assert "invalid" in result.message
        assert operations.repo is None
        mock_jira_call.assert_not_called()

    @patch("scripts.claim_ticket_operations.jira_call")
    def test_resolve_repo_blank_labels_invalid(self, mock_jira_call, operations):
        """Test blank/slash repo labels are discarded, leaving no valid repo."""
        mock_jira_call.return_value = {"fields": {"labels": ["repo:", "repo:/", "unrelated"]}}

        result = operations.resolve_repo("RHCLOUD-12345")

        assert result.status == OperationStatus.FAILED
        assert "No valid 'repo:' label" in result.message
        assert operations.repo is None

    @patch("scripts.claim_ticket_operations.jira_call")
    def test_resolve_repo_label_variants_deduplicated(self, mock_jira_call, operations):
        """Test the same repo expressed as multiple label variants is one repo, not ambiguity."""
        mock_jira_call.return_value = {
            "fields": {"labels": ["repo:insights-chrome", "repo:RedHatInsights/insights-chrome"]}
        }

        result = operations.resolve_repo("RHCLOUD-12345")

        assert result.status == OperationStatus.SUCCESS
        assert operations.repo == "insights-chrome"

    @patch("scripts.claim_ticket_operations.jira_call")
    def test_resolve_repo_no_label(self, mock_jira_call, operations):
        """Test failure when the ticket has no repo: label and no override."""
        mock_jira_call.return_value = {"fields": {"labels": ["unrelated"]}}

        result = operations.resolve_repo("RHCLOUD-12345")

        assert result.status == OperationStatus.FAILED
        assert "refusing to claim" in result.message
        assert operations.repo is None

    @patch("scripts.claim_ticket_operations.jira_call")
    def test_resolve_repo_explicit_override(self, mock_jira_call, operations):
        """Test explicit repo override skips the Jira label lookup."""
        result = operations.resolve_repo("RHCLOUD-12345", repo_override="org/custom-name", branch_override="custom")

        assert result.status == OperationStatus.SUCCESS
        assert operations.repo == "custom-name"
        assert operations.branch == "custom"
        mock_jira_call.assert_not_called()

    @patch("scripts.claim_ticket_operations.jira_call")
    def test_resolve_repo_dry_run(self, mock_jira_call):
        """Test dry run resolves a placeholder repo without a Jira call."""
        ops = ClaimTicketOperations(memory_url="https://test.example.com", dry_run=True)

        result = ops.resolve_repo("RHCLOUD-12345")

        assert result.status == OperationStatus.SUCCESS
        assert ops.repo == "dry-run-repo"
        mock_jira_call.assert_not_called()


class TestGetActiveSprint:
    """Test get_active_sprint operation."""

    @patch("scripts.claim_ticket_operations.jira_call")
    def test_get_active_sprint_success(self, mock_jira_call, operations):
        """Test successful active sprint retrieval."""
        operations.board_id = "9297"
        mock_jira_call.return_value = {"sprints": [{"id": 12345, "name": "Sprint 42"}]}

        result = operations.get_active_sprint()

        assert result.status == OperationStatus.SUCCESS
        assert operations.sprint_id == 12345
        mock_jira_call.assert_called_once_with("jira_get_sprints_from_board", {"board_id": "9297", "state": "active"})

    @patch("scripts.claim_ticket_operations.jira_call")
    def test_get_active_sprint_flat_list(self, mock_jira_call, operations):
        """Test sprint retrieval when MCP returns flat list."""
        operations.board_id = "9297"
        mock_jira_call.return_value = [{"id": 12345, "name": "Sprint 42"}]

        result = operations.get_active_sprint()

        assert result.status == OperationStatus.SUCCESS
        assert operations.sprint_id == 12345

    @patch("scripts.claim_ticket_operations.jira_call")
    def test_get_active_sprint_no_active(self, mock_jira_call, operations):
        """Test when no active sprint found."""
        operations.board_id = "9297"
        mock_jira_call.return_value = {"sprints": []}

        result = operations.get_active_sprint()

        assert result.status == OperationStatus.FAILED
        assert "No active sprint" in result.message


class TestAddToSprint:
    """Test add_to_sprint operation."""

    @patch("scripts.claim_ticket_operations.jira_call")
    def test_add_to_sprint_success(self, mock_jira_call, operations):
        """Test successful sprint addition when ticket has no sprint."""
        operations.sprint_id = 12345
        mock_jira_call.side_effect = [
            {"fields": {"customfield_10020": []}},
            {},
        ]

        result = operations.add_to_sprint("RHCLOUD-12345")

        assert result.status == OperationStatus.SUCCESS
        assert mock_jira_call.call_count == 2
        mock_jira_call.assert_any_call(
            "jira_get_issue",
            {"issue_key": "RHCLOUD-12345", "fields": "customfield_10020"},
        )
        mock_jira_call.assert_any_call(
            "jira_add_issues_to_sprint",
            {"sprint_id": 12345, "issue_keys": ["RHCLOUD-12345"]},
        )

    @patch("scripts.claim_ticket_operations.jira_call")
    def test_add_to_sprint_skips_existing(self, mock_jira_call, operations):
        """Test sprint addition is skipped when ticket already has an active sprint."""
        operations.sprint_id = 12345
        mock_jira_call.return_value = {
            "fields": {"customfield_10020": [{"id": 99999, "name": "CCXDEV Sprint 169", "state": "active"}]}
        }

        result = operations.add_to_sprint("CCXDEV-16393")

        assert result.status == OperationStatus.SUCCESS
        assert "already in sprint" in result.message
        assert result.details["skipped"] is True
        assert result.details["existing_sprint"] == "CCXDEV Sprint 169"
        mock_jira_call.assert_called_once_with(
            "jira_get_issue",
            {"issue_key": "CCXDEV-16393", "fields": "customfield_10020"},
        )


class TestTaskAdd:
    """Test task_add operation."""

    @patch("scripts.claim_ticket_operations.memory_call")
    def test_task_add_success(self, mock_memory_call, operations):
        """Test successful task registration via the shared memory MCP client."""
        operations.bot_account_id = "bot@example.com"
        operations.repo = "9297-repo"
        operations.title = "Test ticket"
        operations.board_id = "9297"
        operations.sprint_id = 12345
        mock_memory_call.return_value = {"id": 1, "external_key": "RHCLOUD-12345"}

        result = operations.task_add("RHCLOUD-12345")

        assert result.status == OperationStatus.SUCCESS
        mock_memory_call.assert_called_once()
        tool_name, payload = mock_memory_call.call_args.args
        assert tool_name == "task_add"
        assert payload["external_key"] == "RHCLOUD-12345"
        assert payload["repo"] == "9297-repo"
        assert payload["branch"] == "bot/RHCLOUD-12345"
        assert payload["status"] == "in_progress"
        assert payload["title"] == "Test ticket"
        assert payload["metadata"]["board_id"] == "9297"
        assert payload["metadata"]["sprint_id"] == 12345
        assert payload["metadata"]["assigned_to"] == "bot@example.com"

    @patch("scripts.claim_ticket_operations.memory_call")
    def test_task_add_passes_instance_id(self, mock_memory_call, operations, monkeypatch):
        """Test BOT_INSTANCE_ID is passed explicitly for server-side task row instance isolation."""
        monkeypatch.setenv("BOT_INSTANCE_ID", "test-instance")
        operations.repo = "test-repo"
        mock_memory_call.return_value = {}

        result = operations.task_add("RHCLOUD-12345")

        assert result.status == OperationStatus.SUCCESS
        assert mock_memory_call.call_args.args[1]["instance_id"] == "test-instance"

    @patch("scripts.claim_ticket_operations.memory_call")
    def test_task_add_omits_instance_id_when_unset(self, mock_memory_call, operations, monkeypatch):
        """Test instance_id is omitted when BOT_INSTANCE_ID is not set (global task)."""
        monkeypatch.delenv("BOT_INSTANCE_ID", raising=False)
        operations.repo = "test-repo"
        mock_memory_call.return_value = {}

        result = operations.task_add("RHCLOUD-12345")

        assert result.status == OperationStatus.SUCCESS
        assert "instance_id" not in mock_memory_call.call_args.args[1]

    @patch("scripts.claim_ticket_operations.memory_call")
    def test_task_add_failure(self, mock_memory_call, operations):
        """Test failure when the memory MCP call returns None (error/transport)."""
        operations.repo = "test-repo"
        mock_memory_call.return_value = None

        result = operations.task_add("RHCLOUD-12345")

        assert result.status == OperationStatus.FAILED
        assert "failed" in result.message

    @patch("scripts.claim_ticket_operations.memory_call")
    def test_task_add_missing_repo(self, mock_memory_call, operations):
        """Test failure when no repo was resolved."""
        result = operations.task_add("RHCLOUD-12345")

        assert result.status == OperationStatus.FAILED
        assert "Repo not available" in result.message
        mock_memory_call.assert_not_called()

    @patch("scripts.claim_ticket_operations.memory_call")
    def test_task_add_dry_run(self, mock_memory_call):
        """Test dry run skips the memory MCP call."""
        ops = ClaimTicketOperations(memory_url="https://test.example.com", dry_run=True)
        ops.repo = "dry-run-repo"

        result = ops.task_add("RHCLOUD-12345")

        assert result.status == OperationStatus.SUCCESS
        mock_memory_call.assert_not_called()
