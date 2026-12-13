---
name: claim-ticket
description: >
  Consolidates ticket claiming operations (assign, transition, add to sprint, track)
  into a single efficient operation, reducing ~10 tool calls per new-work cycle
when_to_use: >
  Invoke when claiming a new JIRA ticket. Triggers on: "claim ticket", "assign ticket",
  "pick up work", "start new ticket". Replaces manual jira_update_issue + jira_transition +
  jira_add_issues_to_sprint + task_add calls.
user-invocable: true
allowed-tools:
  - "Bash(python3 .claude/skills/claim-ticket/scripts/claim_ticket_operations.py *)"
  - Read
---

Execute the claim-ticket workflow after selecting a ticket:

```bash
python3.claude/skills/claim-ticket/scripts/claim_ticket_operations.py TEAM-12345 2>&1
```

Use `--dry-run` to preview without executing:

```bash
python3.claude/skills/claim-ticket/scripts/claim_ticket_operations.py TEAM-12345 --dry-run 2>&1
```

Override the repository/branch used for task tracking (default: the ticket's `repo:` labels and `bot/<KEY>`):

```bash
python3.claude/skills/claim-ticket/scripts/claim_ticket_operations.py TEAM-12345 --repo=org/repo --branch=bot/TEAM-12345 2>&1
```

The script executes 9 operations in sequence:

1. **get_bot_email** - Read bot's JIRA email from BOT_JIRA_EMAIL
2. **resolve_repo** - Determine repo/branch for task tracking (explicit `--repo` or the ticket's `repo:` labels); validated BEFORE any Jira mutation so an unregistrable ticket is never half-claimed
3. **get_transitions** - Get available transitions via jira_get_transitions
4. **assign_ticket** - Assign ticket via jira_update_issue
5. **transition_to_in_progress** - Move to "In Progress" via jira_transition_issue
6. **resolve_board** - Determine board from BOT_BOARD_ID or BOT_BOARD_NAME env var
7. **get_active_sprint** - Get active sprint via jira_get_sprints_from_board
8. **add_to_sprint** - Add to sprint via jira_add_issues_to_sprint
9. **task_add** - Track in memory server via the shared bot-memory MCP client

All operations use **fail-fast error handling**: if any operation fails, execution stops immediately. Board and sprint operations are *skipped* (not failed) when no board is configured; task registration still runs.

## Configuration

Set these environment variables:

```bash
# JIRA MCP Server (required)
export JIRA_MCP_URL=http://proxy:8090

# Bot JIRA identity (required) — email of the bot's Jira service account (from Vault)
export BOT_JIRA_EMAIL=<your-bot-jira-email>

# Memory Server (required) — MCP endpoint; the memory MCP client binds it at startup
export BOT_MEMORY_URL=http://memory-server:8080/mcp
# A --memory-url that differs from BOT_MEMORY_URL fails the workflow before any Jira mutation.

# Board Configuration (optional; sprint assignment skipped when neither is set)
# WARNING: These are EXAMPLES — use your instance's actual board ID/name.
# Using wrong board IDs overwrites the ticket's existing sprint.
export BOT_BOARD_ID=<your-board-id>               # Direct board ID (skips lookup)
export BOT_BOARD_NAME="<Your Board Name>"         # Lookup board by name via Jira
```

## Authentication

JIRA operations use MCP via jira_call. No API tokens needed - the mcp-atlassian server handles authentication. Bot identity for ticket assignment comes from `BOT_JIRA_EMAIL`.

Memory server operations use the shared `memory_mcp` client (MCP `task_add` tool over `BOT_MEMORY_URL`). Task instance isolation: the server's `task_add` sets the task row's `instance_id` from the explicit `instance_id` argument (the connection header is only read by `bot_status_update`), so the script passes `BOT_INSTANCE_ID` explicitly when set. There is no task-create REST route; direct HTTP POSTs to the memory server do not work.

## Repository Resolution

Determines the repository recorded by task tracking:
- `--repo` argument → used directly (skips the Jira lookup)
- Otherwise → the ticket's `repo:` label via `jira_get_issue` (org-prefixed labels are shortened to the repo name)
- No label, or multiple `repo:` labels (ambiguous primary) → the workflow fails BEFORE any Jira mutation; pass `--repo`
- Branch defaults to `bot/<TICKET-KEY>`; override with `--branch`

## Board Resolution

Resolves board from environment variables (same as new-work skill):
- `BOT_BOARD_ID` set → use directly (fast path, no API call)
- `BOT_BOARD_NAME` set → lookup via `jira_get_agile_boards`
- Neither set → skip board and sprint operations (task registration still runs)

## Error Handling

Fail-fast approach: if any operation fails, execution stops immediately and reports the error.
