"""
Claim ticket workflow operations.

Consolidates ticket claiming into a single script:
1. get_bot_email - retrieve bot's JIRA email from env
2. resolve_repo - determine repo/branch for task tracking (validated before
   any Jira mutation so an unregistrable ticket is never half-claimed)
3. get_transitions - get available transitions via MCP
4. assign_ticket - assign ticket via MCP
5. transition_to_in_progress - move to "In Progress" via MCP
6. resolve_board - determine board from BOT_BOARD_ID/BOT_BOARD_NAME env vars
7. get_active_sprint - get active sprint via MCP
8. add_to_sprint - add ticket to sprint via MCP
9. task_add - track ticket in memory server via the shared bot-memory MCP
   client (memory_mcp.memory_call, same authenticated transport as wrap-up)

JIRA operations use MCP via jira_call(); memory operations use MCP via
memory_call() — no API tokens needed.
"""

import argparse
import json
import logging
import os
import sys
from dataclasses import dataclass
from enum import Enum
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent.parent.parent))
import memory_mcp
from jira_mcp import jira_call
from memory_mcp import memory_call

TRANSITION_IN_PROGRESS = "In Progress"

# Configure logging
logging.basicConfig(level=logging.INFO, format="%(asctime)s - %(levelname)s - %(message)s")
logger = logging.getLogger(__name__)


class OperationStatus(Enum):
    """Status of an individual operation."""

    SUCCESS = "success"
    FAILED = "failed"
    SKIPPED = "skipped"


@dataclass
class OperationResult:
    """Result of a single operation."""

    operation: str
    status: OperationStatus
    message: str
    details: dict[str, Any] | None = None


@dataclass
class WorkflowResult:
    """Result of the entire workflow."""

    success: bool
    operations: list[OperationResult]
    jira_key: str


def _normalize_repo(name: str) -> str | None:
    """Normalize a repo label/override to its short name; None when it normalizes to nothing."""
    short = name.strip().rstrip("/").rsplit("/", 1)[-1].strip()
    return short or None


class ClaimTicketOperations:
    """Handles all ticket claiming operations."""

    def __init__(
        self,
        memory_url: str,
        dry_run: bool = False,
    ):
        """
        Initialize claim ticket operations handler.

        Args:
            memory_url: Memory server URL (pre-flight validation only; task
                registration itself goes through memory_mcp, which reads
                BOT_MEMORY_URL directly)
            dry_run: If True, log actions without executing them
        """
        self.memory_url = memory_url.rstrip("/")
        self.dry_run = dry_run

        # Workflow state
        self.bot_account_id: str | None = None
        self.transition_id: str | None = None
        self.board_id: str | None = None
        self.sprint_id: int | None = None
        self.repo: str | None = None
        self.branch: str | None = None
        self.title: str | None = None

    def get_bot_email(self) -> OperationResult:
        """
        Get bot's JIRA email from BOT_JIRA_EMAIL env var.

        No MCP call needed — jira_update_issue accepts email strings directly.
        """
        bot_email = os.environ.get("BOT_JIRA_EMAIL")
        if not bot_email:
            error_msg = "BOT_JIRA_EMAIL env var not set"
            logger.error(error_msg)
            return OperationResult(
                operation="get_bot_email",
                status=OperationStatus.FAILED,
                message=error_msg,
            )

        self.bot_account_id = bot_email
        logger.info(f"Using bot email for assignment: {bot_email}")
        return OperationResult(
            operation="get_bot_email",
            status=OperationStatus.SUCCESS,
            message=f"Using bot email: {bot_email}",
            details={"email": bot_email},
        )

    def resolve_repo(
        self,
        jira_key: str,
        repo_override: str | None = None,
        branch_override: str | None = None,
    ) -> OperationResult:
        """
        Resolve the repository and branch used to register the task.

        Explicit overrides win. Otherwise the repository is derived from the
        ticket's ``repo:`` labels via jira_get_issue (matching the workflow's
        repo-label convention) and the branch defaults to ``bot/<jira_key>``.
        Runs before any Jira mutation so a ticket that cannot be registered
        in the memory server is never left half-claimed. Multiple repo
        labels are ambiguous (no workflow convention picks a primary repo)
        and fail in favor of an explicit override.

        Args:
            jira_key: JIRA ticket key (e.g., RHCLOUD-12345)
            repo_override: Explicit repository (e.g., --repo); skips the label lookup
            branch_override: Explicit branch; defaults to bot/<jira_key>

        Returns:
            OperationResult with the resolved repo; FAILED when no repo can
            be determined, or repo labels are ambiguous, and no explicit
            override was given
        """
        logger.info(f"Resolving repo for {jira_key}...")

        if branch_override:
            self.branch = branch_override

        if repo_override:
            normalized = _normalize_repo(repo_override)
            if not normalized:
                error_msg = f"Explicit repo '{repo_override}' is invalid (empty repo name)"
                logger.error(error_msg)
                return OperationResult(
                    operation="resolve_repo",
                    status=OperationStatus.FAILED,
                    message=error_msg,
                )
            self.repo = normalized
            logger.info(f"Using explicit repo: {self.repo}")
            return OperationResult(
                operation="resolve_repo",
                status=OperationStatus.SUCCESS,
                message=f"Using explicit repo: {self.repo}",
                details={"repo": self.repo, "branch": self._branch_for(jira_key), "source": "explicit"},
            )

        if self.dry_run:
            self.repo = "dry-run-repo"
            logger.info(f"[DRY RUN] Would resolve repo for {jira_key}")
            return OperationResult(
                operation="resolve_repo",
                status=OperationStatus.SUCCESS,
                message=f"Resolved repo (dry run): {self.repo}",
                details={"repo": self.repo, "branch": self._branch_for(jira_key)},
            )

        try:
            data = jira_call("jira_get_issue", {"issue_key": jira_key, "fields": "labels,summary"})
            if not data:
                error_msg = "jira_get_issue returned None"
                logger.error(error_msg)
                return OperationResult(
                    operation="resolve_repo",
                    status=OperationStatus.FAILED,
                    message=error_msg,
                )

            fields = data.get("fields", {}) if isinstance(data, dict) else {}
            self.title = fields.get("summary")
            repo_names = sorted(
                set(
                    filter(
                        None,
                        (
                            _normalize_repo(label[len("repo:") :])
                            for label in fields.get("labels") or []
                            if isinstance(label, str) and label.startswith("repo:")
                        ),
                    )
                )
            )
            if not repo_names:
                error_msg = (
                    f"No valid 'repo:' label on {jira_key} and no explicit repo given — "
                    "cannot register the task; refusing to claim (no Jira changes made)"
                )
                logger.error(error_msg)
                return OperationResult(
                    operation="resolve_repo",
                    status=OperationStatus.FAILED,
                    message=error_msg,
                )

            if len(repo_names) > 1:
                error_msg = (
                    f"Multiple 'repo:' labels on {jira_key} ({', '.join(repo_names)}) — "
                    "primary repo is ambiguous; pass an explicit --repo"
                )
                logger.error(error_msg)
                return OperationResult(
                    operation="resolve_repo",
                    status=OperationStatus.FAILED,
                    message=error_msg,
                )

            self.repo = repo_names[0]
            logger.info(f"Resolved repo from labels: {self.repo}")
            return OperationResult(
                operation="resolve_repo",
                status=OperationStatus.SUCCESS,
                message=f"Resolved repo from labels: {self.repo}",
                details={
                    "repo": self.repo,
                    "branch": self._branch_for(jira_key),
                    "source": "labels",
                },
            )
        except Exception as e:
            error_msg = f"Failed to resolve repo: {e!s}"
            logger.error(error_msg)
            return OperationResult(
                operation="resolve_repo",
                status=OperationStatus.FAILED,
                message=error_msg,
            )

    def _branch_for(self, jira_key: str) -> str:
        """Branch used for task tracking: explicit override or bot/<jira_key>."""
        return self.branch or f"bot/{jira_key}"

    def get_transitions(self, jira_key: str) -> OperationResult:
        """
        Get available transitions and find "In Progress" transition ID.

        Args:
            jira_key: JIRA ticket key (e.g., RHCLOUD-12345)

        Returns:
            OperationResult with transition ID
        """
        logger.info(f"Getting transitions for {jira_key}...")

        if self.dry_run:
            self.transition_id = "dry-run-transition-id"
            logger.info(f"[DRY RUN] Would call jira_get_transitions for {jira_key}")
            return OperationResult(
                operation="get_transitions",
                status=OperationStatus.SUCCESS,
                message=f"Found 'In Progress' transition (dry run): {self.transition_id}",
                details={"transition_id": self.transition_id},
            )

        try:
            data = jira_call("jira_get_transitions", {"issue_key": jira_key})
            if not data:
                error_msg = "jira_get_transitions returned None"
                logger.error(error_msg)
                return OperationResult(
                    operation="get_transitions",
                    status=OperationStatus.FAILED,
                    message=error_msg,
                )

            transitions = data if isinstance(data, list) else data.get("transitions", [])

            # Find "In Progress" transition
            in_progress_transition = None
            for transition in transitions:
                if (
                    transition.get("name") == TRANSITION_IN_PROGRESS
                    or transition.get("to", {}).get("name") == TRANSITION_IN_PROGRESS
                ):
                    in_progress_transition = transition
                    break

            if not in_progress_transition:
                available = [t.get("name", "unknown") for t in transitions]
                error_msg = f"'{TRANSITION_IN_PROGRESS}' transition not found. Available: {available}"
                logger.error(error_msg)
                return OperationResult(
                    operation="get_transitions",
                    status=OperationStatus.FAILED,
                    message=error_msg,
                )

            self.transition_id = in_progress_transition["id"]

            logger.info(f"Found 'In Progress' transition ID: {self.transition_id}")
            return OperationResult(
                operation="get_transitions",
                status=OperationStatus.SUCCESS,
                message=f"Found 'In Progress' transition ID: {self.transition_id}",
                details={"transition_id": self.transition_id},
            )
        except Exception as e:
            error_msg = f"Failed to get transitions: {e!s}"
            logger.error(error_msg)
            return OperationResult(
                operation="get_transitions",
                status=OperationStatus.FAILED,
                message=error_msg,
            )

    def assign_ticket(self, jira_key: str) -> OperationResult:
        """
        Assign ticket to bot user via jira_update_issue.

        Args:
            jira_key: JIRA ticket key (e.g., RHCLOUD-12345)

        Returns:
            OperationResult with assignment details
        """
        if not self.bot_account_id:
            error_msg = "Bot account ID not available. Run get_bot_email first."
            logger.error(error_msg)
            return OperationResult(
                operation="assign_ticket",
                status=OperationStatus.FAILED,
                message=error_msg,
            )

        logger.info(f"Assigning {jira_key} to bot user {self.bot_account_id}...")

        if self.dry_run:
            logger.info(f"[DRY RUN] Would assign {jira_key} to {self.bot_account_id}")
            return OperationResult(
                operation="assign_ticket",
                status=OperationStatus.SUCCESS,
                message=f"Assigned {jira_key} to bot user (dry run)",
            )

        try:
            data = jira_call(
                "jira_update_issue",
                {
                    "issue_key": jira_key,
                    "fields": json.dumps({"assignee": self.bot_account_id}),
                },
            )

            if data is None:
                error_msg = "jira_update_issue returned None"
                logger.error(error_msg)
                return OperationResult(
                    operation="assign_ticket",
                    status=OperationStatus.FAILED,
                    message=error_msg,
                )

            logger.info(f"Successfully assigned {jira_key} to bot user")
            return OperationResult(
                operation="assign_ticket",
                status=OperationStatus.SUCCESS,
                message=f"Assigned {jira_key} to bot user",
            )
        except Exception as e:
            error_msg = f"Failed to assign ticket: {e!s}"
            logger.error(error_msg)
            return OperationResult(
                operation="assign_ticket",
                status=OperationStatus.FAILED,
                message=error_msg,
            )

    def transition_to_in_progress(self, jira_key: str) -> OperationResult:
        """
        Transition ticket to "In Progress" status via jira_transition_issue.

        Args:
            jira_key: JIRA ticket key (e.g., RHCLOUD-12345)

        Returns:
            OperationResult with transition details
        """
        if not self.transition_id:
            error_msg = "Transition ID not available. Run get_transitions first."
            logger.error(error_msg)
            return OperationResult(
                operation="transition_to_in_progress",
                status=OperationStatus.FAILED,
                message=error_msg,
            )

        logger.info(f"Transitioning {jira_key} to 'In Progress'...")

        if self.dry_run:
            logger.info(f"[DRY RUN] Would transition {jira_key} to 'In Progress'")
            return OperationResult(
                operation="transition_to_in_progress",
                status=OperationStatus.SUCCESS,
                message=f"Transitioned {jira_key} to 'In Progress' (dry run)",
            )

        try:
            data = jira_call(
                "jira_transition_issue",
                {
                    "issue_key": jira_key,
                    "transition_id": self.transition_id,
                },
            )

            if data is None:
                error_msg = "jira_transition_issue returned None"
                logger.error(error_msg)
                return OperationResult(
                    operation="transition_to_in_progress",
                    status=OperationStatus.FAILED,
                    message=error_msg,
                )

            logger.info(f"Successfully transitioned {jira_key} to 'In Progress'")
            return OperationResult(
                operation="transition_to_in_progress",
                status=OperationStatus.SUCCESS,
                message=f"Transitioned {jira_key} to 'In Progress'",
            )
        except Exception as e:
            error_msg = f"Failed to transition ticket: {e!s}"
            logger.error(error_msg)
            return OperationResult(
                operation="transition_to_in_progress",
                status=OperationStatus.FAILED,
                message=error_msg,
            )

    def resolve_board(self, jira_key: str) -> OperationResult:
        """
        Resolve board from BOT_BOARD_ID or BOT_BOARD_NAME environment variables.

        Args:
            jira_key: JIRA ticket key (used for logging only)

        Returns:
            OperationResult with board ID; SKIPPED when no board is configured
        """
        logger.info(f"Resolving board for {jira_key}...")

        bot_board_id = os.environ.get("BOT_BOARD_ID", "")
        bot_board_name = os.environ.get("BOT_BOARD_NAME", "")

        if self.dry_run:
            self.board_id = bot_board_id or "dry-run-board"
            logger.info(f"[DRY RUN] Would resolve board for {jira_key}")
            return OperationResult(
                operation="resolve_board",
                status=OperationStatus.SUCCESS,
                message=f"Resolved board ID (dry run): {self.board_id}",
                details={"board_id": self.board_id},
            )

        try:
            if bot_board_id:
                self.board_id = bot_board_id
                logger.info(f"Using BOT_BOARD_ID: {self.board_id}")
            elif bot_board_name:
                data = jira_call("jira_get_agile_boards", {"board_name": bot_board_name, "limit": 1})
                if not data:
                    error_msg = f"No board found matching name '{bot_board_name}'"
                    logger.error(error_msg)
                    return OperationResult(
                        operation="resolve_board",
                        status=OperationStatus.FAILED,
                        message=error_msg,
                    )
                boards = data if isinstance(data, list) else data.get("values", [])
                if not boards:
                    error_msg = f"No board found matching name '{bot_board_name}'"
                    logger.error(error_msg)
                    return OperationResult(
                        operation="resolve_board",
                        status=OperationStatus.FAILED,
                        message=error_msg,
                    )
                self.board_id = str(boards[0]["id"])
                logger.info(f"Resolved board '{bot_board_name}' → {self.board_id}")
            else:
                skip_msg = "Neither BOT_BOARD_ID nor BOT_BOARD_NAME is set — skipping board and sprint operations"
                logger.info(skip_msg)
                return OperationResult(
                    operation="resolve_board",
                    status=OperationStatus.SKIPPED,
                    message=skip_msg,
                )

            return OperationResult(
                operation="resolve_board",
                status=OperationStatus.SUCCESS,
                message=f"Resolved board ID: {self.board_id}",
                details={"board_id": self.board_id},
            )
        except Exception as e:
            error_msg = f"Failed to resolve board: {e!s}"
            logger.error(error_msg)
            return OperationResult(
                operation="resolve_board",
                status=OperationStatus.FAILED,
                message=error_msg,
            )

    def get_active_sprint(self) -> OperationResult:
        """
        Get active sprint from the resolved board via jira_get_sprints_from_board.

        Returns:
            OperationResult with sprint ID
        """
        if not self.board_id:
            error_msg = "Board ID not available. Run resolve_board first."
            logger.error(error_msg)
            return OperationResult(
                operation="get_active_sprint",
                status=OperationStatus.FAILED,
                message=error_msg,
            )

        logger.info(f"Getting active sprint from board {self.board_id}...")

        if self.dry_run:
            self.sprint_id = 12345
            logger.info(f"[DRY RUN] Would get active sprint from board {self.board_id}")
            return OperationResult(
                operation="get_active_sprint",
                status=OperationStatus.SUCCESS,
                message=f"Found active sprint (dry run): {self.sprint_id}",
                details={"sprint_id": self.sprint_id},
            )

        try:
            data = jira_call(
                "jira_get_sprints_from_board",
                {
                    "board_id": self.board_id,
                    "state": "active",
                },
            )

            if not data:
                error_msg = "jira_get_sprints_from_board returned None"
                logger.error(error_msg)
                return OperationResult(
                    operation="get_active_sprint",
                    status=OperationStatus.FAILED,
                    message=error_msg,
                )

            sprints = data if isinstance(data, list) else data.get("sprints", [])

            if not sprints:
                error_msg = f"No active sprint found on board {self.board_id}"
                logger.error(error_msg)
                return OperationResult(
                    operation="get_active_sprint",
                    status=OperationStatus.FAILED,
                    message=error_msg,
                )

            self.sprint_id = sprints[0]["id"]

            logger.info(f"Found active sprint ID: {self.sprint_id}")
            return OperationResult(
                operation="get_active_sprint",
                status=OperationStatus.SUCCESS,
                message=f"Found active sprint ID: {self.sprint_id}",
                details={"sprint_id": self.sprint_id, "sprint_name": sprints[0].get("name")},
            )
        except Exception as e:
            error_msg = f"Failed to get active sprint: {e!s}"
            logger.error(error_msg)
            return OperationResult(
                operation="get_active_sprint",
                status=OperationStatus.FAILED,
                message=error_msg,
            )

    def _check_existing_sprint(self, jira_key: str) -> str | None:
        """Return the name of the ticket's current active/future sprint, or None."""
        try:
            data = jira_call(
                "jira_get_issue",
                {"issue_key": jira_key, "fields": "customfield_10020"},
            )
            if not data:
                return None
            fields = data.get("fields", {}) if isinstance(data, dict) else {}
            sprints = fields.get("customfield_10020") or []
            for s in sprints:
                if isinstance(s, dict) and s.get("state") in ("active", "future"):
                    return s.get("name", "unknown")
        except Exception as e:
            logger.warning(f"Could not check existing sprint for {jira_key}: {e}")
        return None

    def add_to_sprint(self, jira_key: str) -> OperationResult:
        """
        Add ticket to the active sprint via jira_add_issues_to_sprint.
        Skips if the ticket already belongs to an active or future sprint.

        Args:
            jira_key: JIRA ticket key (e.g., RHCLOUD-12345)

        Returns:
            OperationResult with sprint addition details
        """
        if not self.sprint_id:
            error_msg = "Sprint ID not available. Run get_active_sprint first."
            logger.error(error_msg)
            return OperationResult(
                operation="add_to_sprint",
                status=OperationStatus.FAILED,
                message=error_msg,
            )

        existing = self._check_existing_sprint(jira_key)
        if existing:
            msg = f"{jira_key} already in sprint '{existing}' — skipping"
            logger.info(msg)
            return OperationResult(
                operation="add_to_sprint",
                status=OperationStatus.SUCCESS,
                message=msg,
                details={"skipped": True, "existing_sprint": existing},
            )

        logger.info(f"Adding {jira_key} to sprint {self.sprint_id}...")

        if self.dry_run:
            logger.info(f"[DRY RUN] Would add {jira_key} to sprint {self.sprint_id}")
            return OperationResult(
                operation="add_to_sprint",
                status=OperationStatus.SUCCESS,
                message=f"Added {jira_key} to sprint {self.sprint_id} (dry run)",
            )

        try:
            data = jira_call(
                "jira_add_issues_to_sprint",
                {
                    "sprint_id": self.sprint_id,
                    "issue_keys": [jira_key],
                },
            )

            if data is None:
                error_msg = "jira_add_issues_to_sprint returned None"
                logger.error(error_msg)
                return OperationResult(
                    operation="add_to_sprint",
                    status=OperationStatus.FAILED,
                    message=error_msg,
                )

            logger.info(f"Successfully added {jira_key} to sprint {self.sprint_id}")
            return OperationResult(
                operation="add_to_sprint",
                status=OperationStatus.SUCCESS,
                message=f"Added {jira_key} to sprint {self.sprint_id}",
            )
        except Exception as e:
            error_msg = f"Failed to add to sprint: {e!s}"
            logger.error(error_msg)
            return OperationResult(
                operation="add_to_sprint",
                status=OperationStatus.FAILED,
                message=error_msg,
            )

    def task_add(self, jira_key: str) -> OperationResult:
        """
        Track ticket in memory server via the shared bot-memory MCP client.

        Uses memory_mcp.memory_call("task_add", ...) — the same authenticated
        MCP transport as the wrap-up skill. The memory server has no
        task-create REST route.

        Instance isolation: the server's task_add sets the task row's
        instance_id from the explicit instance_id tool argument only (the
        X-Bot-Instance-Id header is read by bot_status_update, not task_add),
        so BOT_INSTANCE_ID is passed explicitly when set.

        Args:
            jira_key: JIRA ticket key (e.g., RHCLOUD-12345)

        Returns:
            OperationResult with task tracking details
        """
        if not self.repo:
            error_msg = "Repo not available. Run resolve_repo first or pass an explicit repo."
            logger.error(error_msg)
            return OperationResult(
                operation="task_add",
                status=OperationStatus.FAILED,
                message=error_msg,
            )

        branch = self._branch_for(jira_key)

        task_payload: dict[str, Any] = {
            "external_key": jira_key,
            "repo": self.repo,
            "branch": branch,
            "status": "in_progress",
            "metadata": {
                "assigned_to": self.bot_account_id or "unknown",
                "board_id": self.board_id,
                "sprint_id": self.sprint_id,
            },
        }
        if self.title:
            task_payload["title"] = self.title
        instance_id = os.environ.get("BOT_INSTANCE_ID")
        if instance_id:
            task_payload["instance_id"] = instance_id

        logger.info(f"Adding {jira_key} to memory server (repo={self.repo}, branch={branch})...")

        if self.dry_run:
            logger.info(f"[DRY RUN] Would call memory task_add: {task_payload}")
            return OperationResult(
                operation="task_add",
                status=OperationStatus.SUCCESS,
                message=f"Added {jira_key} to memory server (dry run)",
            )

        result = memory_call("task_add", task_payload)
        if result is None:
            error_msg = f"Memory task_add call failed for {jira_key}"
            logger.error(error_msg)
            return OperationResult(
                operation="task_add",
                status=OperationStatus.FAILED,
                message=error_msg,
            )

        logger.info(f"Successfully added {jira_key} to memory server")
        return OperationResult(
            operation="task_add",
            status=OperationStatus.SUCCESS,
            message=f"Added {jira_key} to memory server",
            details={"repo": self.repo, "branch": branch},
        )


def execute_claim_ticket_workflow(
    jira_key: str,
    memory_url: str | None = None,
    skip_operations: list[str] | None = None,
    dry_run: bool = False,
    repo: str | None = None,
    branch: str | None = None,
) -> WorkflowResult:
    """
    Execute the complete claim ticket workflow.

    Board and sprint operations are skipped (not failed) when no board is
    configured (neither BOT_BOARD_ID nor BOT_BOARD_NAME set); task_add still
    runs. Failures on a configured board remain fail-fast.

    The repository used for task registration is resolved before any Jira
    mutation: an explicit repo argument wins, otherwise the ticket's
    ``repo:`` labels are used. A ticket with no resolvable repo — or with
    ambiguous multiple repo labels — fails the workflow before Jira is
    touched.

    Args:
        jira_key: JIRA ticket key (e.g., RHCLOUD-12345)
        memory_url: Memory server URL (optional; pre-flight validation only —
            must match the BOT_MEMORY_URL endpoint the memory MCP client is
            bound to, otherwise the workflow fails before any Jira mutation)
        skip_operations: List of operation names to skip (optional)
        dry_run: If True, log actions without executing them
        repo: Explicit repository for task tracking (optional; overrides the
            ticket's repo: labels)
        branch: Explicit branch for task tracking (optional; defaults to
            bot/<jira_key>)

    Returns:
        WorkflowResult with success status and operation results
    """
    # Resolve configuration from environment variables
    memory_url = memory_url or os.getenv("BOT_MEMORY_URL")

    # Validate required configuration before any Jira mutation: without a
    # memory endpoint the task cannot be registered, so claiming must not start.
    if not memory_url:
        logger.error("Memory server URL not configured (set BOT_MEMORY_URL)")
        return WorkflowResult(
            success=False,
            operations=[
                OperationResult(
                    operation="config_validation",
                    status=OperationStatus.FAILED,
                    message="Memory server URL not configured",
                )
            ],
            jira_key=jira_key,
        )

    # The memory MCP client binds BOT_MEMORY_URL at import time; a divergent
    # memory_url would validate one endpoint while task_add calls another.
    # Fail closed before any Jira mutation instead of mutating first.
    mcp_memory_url = (getattr(memory_mcp, "MEMORY_MCP_URL", "") or "").rstrip("/")
    if memory_url.rstrip("/") != mcp_memory_url:
        error_msg = (
            f"Memory URL mismatch: memory_url '{memory_url}' does not match the memory MCP "
            f"client endpoint (BOT_MEMORY_URL '{mcp_memory_url or '<unset>'}')"
        )
        logger.error(error_msg)
        return WorkflowResult(
            success=False,
            operations=[
                OperationResult(
                    operation="config_validation",
                    status=OperationStatus.FAILED,
                    message=error_msg,
                )
            ],
            jira_key=jira_key,
        )

    skip_operations = skip_operations or []
    operations = ClaimTicketOperations(
        memory_url=memory_url,
        dry_run=dry_run,
    )

    results: list[OperationResult] = []

    # Execute operations in sequence (fail-fast)
    logger.info(f"Starting claim ticket workflow for {jira_key}...")

    # 1. Get bot account ID
    if "get_bot_email" not in skip_operations:
        result = operations.get_bot_email()
        results.append(result)
        if result.status == OperationStatus.FAILED:
            return WorkflowResult(success=False, operations=results, jira_key=jira_key)
    else:
        results.append(
            OperationResult(
                operation="get_bot_email",
                status=OperationStatus.SKIPPED,
                message="Skipped by user request",
            )
        )

    # 2. Resolve repo (validated before any Jira mutation)
    if "resolve_repo" not in skip_operations:
        result = operations.resolve_repo(jira_key, repo_override=repo, branch_override=branch)
        results.append(result)
        if result.status == OperationStatus.FAILED:
            return WorkflowResult(success=False, operations=results, jira_key=jira_key)
    else:
        # Skipping resolve_repo must not allow Jira mutations to precede a
        # predictable task_add failure: apply an explicit repo if given and
        # valid, otherwise fail now unless task_add is skipped too.
        normalized_repo = _normalize_repo(repo) if repo else None
        if repo and not normalized_repo:
            error_msg = f"Explicit repo '{repo}' is invalid (empty repo name)"
            logger.error(error_msg)
            results.append(
                OperationResult(
                    operation="resolve_repo",
                    status=OperationStatus.FAILED,
                    message=error_msg,
                )
            )
            return WorkflowResult(success=False, operations=results, jira_key=jira_key)
        if normalized_repo:
            operations.repo = normalized_repo
            operations.branch = branch
        elif "task_add" not in skip_operations:
            error_msg = (
                "resolve_repo skipped but task_add requires a repo — pass an explicit repo or skip task_add as well"
            )
            logger.error(error_msg)
            results.append(
                OperationResult(
                    operation="resolve_repo",
                    status=OperationStatus.FAILED,
                    message=error_msg,
                )
            )
            return WorkflowResult(success=False, operations=results, jira_key=jira_key)
        results.append(
            OperationResult(
                operation="resolve_repo",
                status=OperationStatus.SKIPPED,
                message="Skipped by user request",
            )
        )

    # 3. Get transitions
    if "get_transitions" not in skip_operations:
        result = operations.get_transitions(jira_key)
        results.append(result)
        if result.status == OperationStatus.FAILED:
            return WorkflowResult(success=False, operations=results, jira_key=jira_key)
    else:
        results.append(
            OperationResult(
                operation="get_transitions",
                status=OperationStatus.SKIPPED,
                message="Skipped by user request",
            )
        )

    # 4. Assign ticket
    if "assign_ticket" not in skip_operations:
        result = operations.assign_ticket(jira_key)
        results.append(result)
        if result.status == OperationStatus.FAILED:
            return WorkflowResult(success=False, operations=results, jira_key=jira_key)
    else:
        results.append(
            OperationResult(
                operation="assign_ticket",
                status=OperationStatus.SKIPPED,
                message="Skipped by user request",
            )
        )

    # 5. Transition to In Progress
    if "transition_to_in_progress" not in skip_operations:
        result = operations.transition_to_in_progress(jira_key)
        results.append(result)
        if result.status == OperationStatus.FAILED:
            return WorkflowResult(success=False, operations=results, jira_key=jira_key)
    else:
        results.append(
            OperationResult(
                operation="transition_to_in_progress",
                status=OperationStatus.SKIPPED,
                message="Skipped by user request",
            )
        )

    # 6. Resolve board (SKIPPED, not FAILED, when no board is configured)
    board_skipped = False
    if "resolve_board" not in skip_operations:
        result = operations.resolve_board(jira_key)
        results.append(result)
        if result.status == OperationStatus.FAILED:
            return WorkflowResult(success=False, operations=results, jira_key=jira_key)
        if result.status == OperationStatus.SKIPPED:
            board_skipped = True
    else:
        # Explicitly skipping board resolution leaves no board resolved: the
        # dependent sprint operations must skip too (not fail after Jira
        # mutations), and task_add still runs.
        board_skipped = True
        results.append(
            OperationResult(
                operation="resolve_board",
                status=OperationStatus.SKIPPED,
                message="Skipped by user request",
            )
        )

    # 7. Get active sprint (skipped when no board is configured)
    if board_skipped:
        results.append(
            OperationResult(
                operation="get_active_sprint",
                status=OperationStatus.SKIPPED,
                message="Skipped: no board resolved",
            )
        )
    elif "get_active_sprint" not in skip_operations:
        result = operations.get_active_sprint()
        results.append(result)
        if result.status == OperationStatus.FAILED:
            return WorkflowResult(success=False, operations=results, jira_key=jira_key)
    else:
        results.append(
            OperationResult(
                operation="get_active_sprint",
                status=OperationStatus.SKIPPED,
                message="Skipped by user request",
            )
        )

    # 8. Add to sprint (skipped when no board is configured)
    if board_skipped:
        results.append(
            OperationResult(
                operation="add_to_sprint",
                status=OperationStatus.SKIPPED,
                message="Skipped: no board resolved",
            )
        )
    elif "add_to_sprint" not in skip_operations:
        result = operations.add_to_sprint(jira_key)
        results.append(result)
        if result.status == OperationStatus.FAILED:
            return WorkflowResult(success=False, operations=results, jira_key=jira_key)
    else:
        results.append(
            OperationResult(
                operation="add_to_sprint",
                status=OperationStatus.SKIPPED,
                message="Skipped by user request",
            )
        )

    # 9. Task add
    if "task_add" not in skip_operations:
        result = operations.task_add(jira_key)
        results.append(result)
        if result.status == OperationStatus.FAILED:
            return WorkflowResult(success=False, operations=results, jira_key=jira_key)
    else:
        results.append(
            OperationResult(
                operation="task_add",
                status=OperationStatus.SKIPPED,
                message="Skipped by user request",
            )
        )

    logger.info(f"Claim ticket workflow completed successfully for {jira_key}")
    return WorkflowResult(success=True, operations=results, jira_key=jira_key)


def main() -> int:
    """CLI entrypoint for claim ticket workflow."""
    parser = argparse.ArgumentParser(description="Execute claim ticket workflow")
    parser.add_argument("jira_key", help="JIRA ticket key (e.g., RHCLOUD-12345)")
    parser.add_argument("--memory-url", help="Memory server URL (default: env var BOT_MEMORY_URL)")
    parser.add_argument(
        "--repo",
        help="Explicit repository for task tracking (default: derive from the ticket's repo: labels)",
    )
    parser.add_argument(
        "--branch",
        help="Branch for task tracking (default: bot/<jira-key>)",
    )
    parser.add_argument(
        "--skip",
        help="Comma-separated list of operations to skip",
        default="",
    )
    parser.add_argument("--dry-run", action="store_true", help="Log actions without executing them")
    parser.add_argument("--json", action="store_true", help="Output results as JSON")

    args = parser.parse_args()

    skip_operations = [op.strip() for op in args.skip.split(",") if op.strip()]

    result = execute_claim_ticket_workflow(
        jira_key=args.jira_key,
        memory_url=args.memory_url,
        repo=args.repo,
        branch=args.branch,
        skip_operations=skip_operations,
        dry_run=args.dry_run,
    )

    if args.json:
        # Output JSON for programmatic consumption
        output = {
            "success": result.success,
            "jira_key": result.jira_key,
            "operations": [
                {
                    "operation": op.operation,
                    "status": op.status.value,
                    "message": op.message,
                    "details": op.details,
                }
                for op in result.operations
            ],
        }
        print(json.dumps(output, indent=2))
    else:
        # Human-readable output
        print(f"\nClaim ticket workflow for {result.jira_key}:")
        print("=" * 60)
        for op in result.operations:
            if op.status == OperationStatus.SUCCESS:
                status_symbol = "✓"
            elif op.status == OperationStatus.FAILED:
                status_symbol = "✗"
            else:
                status_symbol = "○"
            print(f"{status_symbol} {op.operation}: {op.message}")
        print("=" * 60)
        if result.success:
            print("✓ All operations completed successfully")
        else:
            print("✗ Workflow failed")

    return 0 if result.success else 1


if __name__ == "__main__":
    sys.exit(main())
