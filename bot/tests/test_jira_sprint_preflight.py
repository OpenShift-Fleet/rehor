"""Tests for jira_sprint_preflight combined module."""

import json
import sys
from pathlib import Path

import pytest

SHARED_DIR = Path(__file__).resolve().parent.parent.parent / "presets" / "shared" / "preflight"
SKILLS_DIR = Path(__file__).resolve().parent.parent.parent / ".claude" / "skills"
sys.path.insert(0, str(SHARED_DIR))
sys.path.insert(0, str(SKILLS_DIR))

from jira_sprint_preflight import (
    JIRA_COMMENT_LIMIT,
    _comments_may_be_truncated,
    _fmt_candidate,
    _has_new_jira_feedback,
    main,
)

# --- _has_new_jira_feedback ---


def test_new_feedback_detected():
    comments = [{"created": "2026-07-01T10:00:00", "body": "Hey can you check this?"}]
    assert _has_new_jira_feedback(comments, "2026-06-30T10:00:00") is True


def test_old_feedback_ignored():
    comments = [{"created": "2026-06-30T08:00:00", "body": "Hey can you check this?"}]
    assert _has_new_jira_feedback(comments, "2026-06-30T10:00:00") is False


def test_bot_structured_comment_not_feedback():
    comments = [{"created": "2026-07-01T10:00:00", "body": "### Analysis\n\n| col1 | col2 |\n|---|---|\n| a | b |"}]
    assert _has_new_jira_feedback(comments, "2026-06-30T10:00:00") is False


def test_pr_link_not_feedback():
    comments = [{"created": "2026-07-01T10:00:00", "body": "PR: https://github.com/org/repo/pull/42"}]
    assert _has_new_jira_feedback(comments, "2026-06-30T10:00:00") is False


def test_empty_comments():
    assert _has_new_jira_feedback([], "2026-06-30T10:00:00") is False


def test_same_minute_after_last_addressed_detected():
    """Comment posted seconds after last_addressed in the same minute counts.

    Regression for RHCLOUD-53177: Jira comment 19450291 at
    2026-11-10T08:59:41 vs last_addressed 08:59:05 — both truncated to
    '2026-11-10T08:59' by the [:16] comparison, so feedback was missed.
    """
    comments = [{"created": "2026-11-10T08:59:41.053+0000", "body": "can you read it and implement it?"}]
    assert _has_new_jira_feedback(comments, "2026-11-10T08:59:05.470894+00:00") is True


def test_same_minute_before_last_addressed_ignored():
    comments = [{"created": "2026-11-10T08:59:05.053+0000", "body": "can you read it and implement it?"}]
    assert _has_new_jira_feedback(comments, "2026-11-10T08:59:41.470894+00:00") is False


# --- main() decision logic ---


def _mock_tasks(active=None, done=None, paused=None):
    items = []
    for t in active or []:
        items.append({**t, "status": t.get("status", "in_progress")})
    for t in done or []:
        items.append({**t, "status": "done"})
    for t in paused or []:
        items.append({**t, "status": "paused"})
    return items


@pytest.fixture
def env_vars(monkeypatch, tmp_path):
    monkeypatch.setattr("jira_sprint_preflight.INSTANCE_ID", "test-instance")
    monkeypatch.setattr("jira_sprint_preflight.BOT_LABEL", "hcc-ai-test")
    monkeypatch.setattr("jira_sprint_preflight.BOT_JIRA_EMAIL", "bot@test.com")
    monkeypatch.setattr("jira_sprint_preflight.save_state", lambda x: None)
    return tmp_path


def test_no_active_no_candidates_returns_skip(env_vars, monkeypatch, capsys):
    tasks = _mock_tasks()
    monkeypatch.setattr("jira_sprint_preflight.get_tasks", lambda: tasks)
    monkeypatch.setattr("jira_sprint_preflight.get_capacity", lambda: (0, 10))
    monkeypatch.setattr("jira_sprint_preflight.load_project_repos", lambda: {})
    monkeypatch.setattr("jira_sprint_preflight.build_repo_lookup", lambda x: {})
    monkeypatch.setattr("jira_sprint_preflight._get_candidates", lambda rl: [])
    monkeypatch.setattr("jira_sprint_preflight.jira_cleanup", lambda: None)

    main()
    out = json.loads(capsys.readouterr().out.strip())
    assert out["status"] == "skip"
    assert "No eligible work" in out["content"]


def test_no_active_with_candidates_returns_start(env_vars, monkeypatch, capsys):
    tasks = _mock_tasks()
    candidates = [
        {
            "key": "TEST-1",
            "summary": "Fix bug",
            "status": "New",
            "priority": "High",
            "type": "Bug",
            "labels": ["hcc-ai-test", "repo:my-repo"],
            "repos": ["my-repo"],
            "description": "Fix it",
            "comments": [],
            "links": [],
        }
    ]
    monkeypatch.setattr("jira_sprint_preflight.get_tasks", lambda: tasks)
    monkeypatch.setattr("jira_sprint_preflight.get_capacity", lambda: (0, 10))
    monkeypatch.setattr("jira_sprint_preflight.load_project_repos", lambda: {})
    monkeypatch.setattr("jira_sprint_preflight.build_repo_lookup", lambda x: {})
    monkeypatch.setattr("jira_sprint_preflight._get_candidates", lambda rl: candidates)
    monkeypatch.setattr("jira_sprint_preflight.jira_cleanup", lambda: None)

    main()
    out = json.loads(capsys.readouterr().out.strip())
    assert out["status"] == "start"
    assert "TEST-1" in out["content"]


def test_active_with_feedback_returns_start(env_vars, monkeypatch, capsys):
    tasks = _mock_tasks(
        active=[
            {
                "external_key": "TEST-2",
                "status": "pr_open",
                "repo": "my-repo",
                "last_addressed": "2026-06-30T10:00:00",
                "metadata": {"prs": [{"repo": "my-repo", "number": 1, "host": "github"}]},
            }
        ]
    )
    jira_data = {
        "fields": {
            "status": {"name": "In Progress"},
            "labels": [],
            "issuelinks": [],
        },
        "comments": [
            {
                "created": "2026-07-01T10:00:00",
                "body": "Can you check this?",
                "author": {"displayName": "Human"},
            }
        ],
    }
    monkeypatch.setattr("jira_sprint_preflight.get_tasks", lambda: tasks)
    monkeypatch.setattr("jira_sprint_preflight.get_capacity", lambda: (1, 10))
    monkeypatch.setattr("jira_sprint_preflight._jira_issue", lambda key: jira_data)
    monkeypatch.setattr("jira_sprint_preflight.jira_cleanup", lambda: None)

    main()
    out = json.loads(capsys.readouterr().out.strip())
    assert out["status"] == "start"
    assert "JIRA FEEDBACK" in out["content"]


def test_active_with_feedback_legacy_path(env_vars, monkeypatch, capsys):
    """Fallback: comments under fields.comment.comments still works."""
    tasks = _mock_tasks(
        active=[
            {
                "external_key": "TEST-2b",
                "status": "pr_open",
                "repo": "my-repo",
                "last_addressed": "2026-06-30T10:00:00",
                "metadata": {"prs": [{"repo": "my-repo", "number": 1, "host": "github"}]},
            }
        ]
    )
    jira_data = {
        "fields": {
            "status": {"name": "In Progress"},
            "labels": [],
            "issuelinks": [],
            "comment": {
                "comments": [
                    {
                        "created": "2026-07-01T10:00:00",
                        "body": "Can you check this?",
                        "author": {"displayName": "Human"},
                    }
                ]
            },
        }
    }
    monkeypatch.setattr("jira_sprint_preflight.get_tasks", lambda: tasks)
    monkeypatch.setattr("jira_sprint_preflight.get_capacity", lambda: (1, 10))
    monkeypatch.setattr("jira_sprint_preflight._jira_issue", lambda key: jira_data)
    monkeypatch.setattr("jira_sprint_preflight.jira_cleanup", lambda: None)

    main()
    out = json.loads(capsys.readouterr().out.strip())
    assert out["status"] == "start"
    assert "JIRA FEEDBACK" in out["content"]


def test_active_all_clean_no_candidates_returns_skip(env_vars, monkeypatch, capsys):
    """Active tasks all Jira-clean, falls through to Phase 2, no candidates → skip."""
    tasks = _mock_tasks(
        active=[
            {
                "external_key": "TEST-3",
                "status": "pr_open",
                "repo": "my-repo",
                "last_addressed": "2026-07-01T12:00:00",
                "metadata": {"prs": [{"repo": "my-repo", "number": 1, "host": "github"}]},
            }
        ]
    )
    jira_data = {
        "fields": {
            "status": {"name": "Code Review"},
            "labels": [],
            "issuelinks": [],
            "comment": {"comments": []},
        }
    }
    monkeypatch.setattr("jira_sprint_preflight.get_tasks", lambda: tasks)
    monkeypatch.setattr("jira_sprint_preflight.get_capacity", lambda: (1, 10))
    monkeypatch.setattr("jira_sprint_preflight._jira_issue", lambda key: jira_data)
    monkeypatch.setattr("jira_sprint_preflight.load_project_repos", lambda: {})
    monkeypatch.setattr("jira_sprint_preflight.build_repo_lookup", lambda x: {})
    monkeypatch.setattr("jira_sprint_preflight._get_candidates", lambda rl: [])
    monkeypatch.setattr("jira_sprint_preflight.jira_cleanup", lambda: None)

    main()
    out = json.loads(capsys.readouterr().out.strip())
    assert out["status"] == "skip"
    assert "No eligible work" in out["content"]


def test_active_all_clean_with_candidates_returns_start(env_vars, monkeypatch, capsys):
    """Active tasks all Jira-clean but capacity + candidates → start (the bug fix)."""
    tasks = _mock_tasks(
        active=[
            {
                "external_key": "TEST-3",
                "status": "pr_open",
                "repo": "my-repo",
                "last_addressed": "2026-07-01T12:00:00",
                "metadata": {"prs": [{"repo": "my-repo", "number": 1, "host": "github"}]},
            }
        ]
    )
    jira_data = {
        "fields": {
            "status": {"name": "Code Review"},
            "labels": [],
            "issuelinks": [],
            "comment": {"comments": []},
        }
    }
    candidates = [
        {
            "key": "TEST-99",
            "summary": "New feature",
            "status": "New",
            "priority": "High",
            "type": "Story",
            "labels": ["hcc-ai-test", "repo:my-repo"],
            "repos": ["my-repo"],
            "description": "Build it",
            "comments": [],
            "links": [],
        }
    ]
    monkeypatch.setattr("jira_sprint_preflight.get_tasks", lambda: tasks)
    monkeypatch.setattr("jira_sprint_preflight.get_capacity", lambda: (1, 10))
    monkeypatch.setattr("jira_sprint_preflight._jira_issue", lambda key: jira_data)
    monkeypatch.setattr("jira_sprint_preflight.load_project_repos", lambda: {})
    monkeypatch.setattr("jira_sprint_preflight.build_repo_lookup", lambda x: {})
    monkeypatch.setattr("jira_sprint_preflight._get_candidates", lambda rl: candidates)
    monkeypatch.setattr("jira_sprint_preflight.jira_cleanup", lambda: None)

    main()
    out = json.loads(capsys.readouterr().out.strip())
    assert out["status"] == "start"
    assert "TEST-99" in out["content"]


def test_at_capacity_investigation_only(env_vars, monkeypatch, capsys):
    tasks = _mock_tasks()
    inv_candidates = [
        {
            "key": "TEST-4",
            "summary": "Investigate outage",
            "status": "New",
            "priority": "High",
            "type": "Task",
            "labels": ["hcc-ai-test", "needs-investigation"],
            "repos": [],
            "description": "Look into it",
            "comments": [],
            "links": [],
        }
    ]
    monkeypatch.setattr("jira_sprint_preflight.get_tasks", lambda: tasks)
    monkeypatch.setattr("jira_sprint_preflight.get_capacity", lambda: (10, 10))
    monkeypatch.setattr("jira_sprint_preflight.load_project_repos", lambda: {})
    monkeypatch.setattr("jira_sprint_preflight.build_repo_lookup", lambda x: {})
    monkeypatch.setattr("jira_sprint_preflight._get_investigation_candidates", lambda rl: inv_candidates)
    monkeypatch.setattr("jira_sprint_preflight.jira_cleanup", lambda: None)

    main()
    out = json.loads(capsys.readouterr().out.strip())
    assert out["status"] == "start"
    assert "Investigation" in out["content"]


def test_at_capacity_no_investigations_returns_skip(env_vars, monkeypatch, capsys):
    tasks = _mock_tasks()
    monkeypatch.setattr("jira_sprint_preflight.get_tasks", lambda: tasks)
    monkeypatch.setattr("jira_sprint_preflight.get_capacity", lambda: (10, 10))
    monkeypatch.setattr("jira_sprint_preflight.load_project_repos", lambda: {})
    monkeypatch.setattr("jira_sprint_preflight.build_repo_lookup", lambda x: {})
    monkeypatch.setattr("jira_sprint_preflight._get_investigation_candidates", lambda rl: [])
    monkeypatch.setattr("jira_sprint_preflight.jira_cleanup", lambda: None)

    main()
    out = json.loads(capsys.readouterr().out.strip())
    assert out["status"] == "skip"
    assert "capacity" in out["content"].lower()


def test_candidates_without_repo_labels_returns_skip(env_vars, monkeypatch, capsys):
    """Candidates exist but none have repo: labels → skip (the RHCLOUD-48805 fix)."""
    tasks = _mock_tasks()
    candidates = [
        {
            "key": "RHCLOUD-48805",
            "summary": "No repo label ticket",
            "status": "New",
            "priority": "Major",
            "type": "Story",
            "labels": ["hcc-ai-framework"],
            "repos": [],
            "description": "Missing repo label",
            "comments": [],
            "links": [],
        }
    ]
    monkeypatch.setattr("jira_sprint_preflight.get_tasks", lambda: tasks)
    monkeypatch.setattr("jira_sprint_preflight.get_capacity", lambda: (0, 10))
    monkeypatch.setattr("jira_sprint_preflight.load_project_repos", lambda: {})
    monkeypatch.setattr("jira_sprint_preflight.build_repo_lookup", lambda x: {})
    monkeypatch.setattr("jira_sprint_preflight._get_candidates", lambda rl: candidates)
    monkeypatch.setattr("jira_sprint_preflight.jira_cleanup", lambda: None)

    main()
    out = json.loads(capsys.readouterr().out.strip())
    assert out["status"] == "skip"
    assert "lack repo: labels" in out["content"]


def test_mixed_candidates_only_starts_with_repos(env_vars, monkeypatch, capsys):
    """Mix of candidates with and without repos → start, but only shows those with repos."""
    tasks = _mock_tasks()
    candidates = [
        {
            "key": "TEST-10",
            "summary": "Has repo",
            "status": "New",
            "priority": "High",
            "type": "Bug",
            "labels": ["hcc-ai-test", "repo:my-repo"],
            "repos": ["my-repo"],
            "description": "Fix it",
            "comments": [],
            "links": [],
        },
        {
            "key": "TEST-11",
            "summary": "No repo",
            "status": "New",
            "priority": "Major",
            "type": "Story",
            "labels": ["hcc-ai-test"],
            "repos": [],
            "description": "Missing label",
            "comments": [],
            "links": [],
        },
    ]
    monkeypatch.setattr("jira_sprint_preflight.get_tasks", lambda: tasks)
    monkeypatch.setattr("jira_sprint_preflight.get_capacity", lambda: (0, 10))
    monkeypatch.setattr("jira_sprint_preflight.load_project_repos", lambda: {})
    monkeypatch.setattr("jira_sprint_preflight.build_repo_lookup", lambda x: {})
    monkeypatch.setattr("jira_sprint_preflight._get_candidates", lambda rl: candidates)
    monkeypatch.setattr("jira_sprint_preflight.jira_cleanup", lambda: None)

    main()
    out = json.loads(capsys.readouterr().out.strip())
    assert out["status"] == "start"
    assert "TEST-10" in out["content"]
    assert "1 with matching repos, 1 without" in out["content"]


def test_missing_instance_id_returns_error(monkeypatch, capsys):
    monkeypatch.setattr("jira_sprint_preflight.INSTANCE_ID", "")

    main()
    out = json.loads(capsys.readouterr().out.strip())
    assert out["status"] == "error"


def test_interrupted_task_returns_start(env_vars, monkeypatch, capsys):
    tasks = _mock_tasks(
        active=[
            {
                "external_key": "TEST-5",
                "status": "in_progress",
                "repo": "my-repo",
                "metadata": {"last_step": "implemented"},
            }
        ]
    )
    jira_data = {
        "fields": {
            "status": {"name": "In Progress"},
            "labels": [],
            "issuelinks": [],
            "comment": {"comments": []},
        }
    }
    monkeypatch.setattr("jira_sprint_preflight.get_tasks", lambda: tasks)
    monkeypatch.setattr("jira_sprint_preflight.get_capacity", lambda: (1, 10))
    monkeypatch.setattr("jira_sprint_preflight._jira_issue", lambda key: jira_data)
    monkeypatch.setattr("jira_sprint_preflight.jira_cleanup", lambda: None)

    main()
    out = json.loads(capsys.readouterr().out.strip())
    assert out["status"] == "start"
    assert "INTERRUPTED" in out["content"]


# --- interrupted blocked-task cooldown ---


def test_interrupted_blocked_recently_addressed_waits(env_vars, monkeypatch, capsys):
    """Blocked task whose last clean cycle just ran must not re-trigger every cycle.

    Regression for the Ctibor/CCXDEV-17030 spin: 37 no-op cycles in 4 hours,
    each ending with metadata.blockers set and a fresh last_addressed stamp.
    """
    from datetime import UTC, datetime, timedelta

    recently = (datetime.now(UTC) - timedelta(minutes=1)).isoformat()
    tasks = _mock_tasks(
        active=[
            {
                "external_key": "TEST-5",
                "status": "in_progress",
                "repo": "my-repo",
                "last_addressed": recently,
                "metadata": {"last_step": "assessment_blocked", "blockers": ["prod SBOM copy Forbidden"]},
            }
        ]
    )
    jira_data = {
        "fields": {
            "status": {"name": "In Progress"},
            "labels": [],
            "issuelinks": [],
            "comment": {"comments": []},
        }
    }
    monkeypatch.setattr("jira_sprint_preflight.get_tasks", lambda: tasks)
    monkeypatch.setattr("jira_sprint_preflight.get_capacity", lambda: (1, 10))
    monkeypatch.setattr("jira_sprint_preflight._jira_issue", lambda key: jira_data)
    monkeypatch.setattr("jira_sprint_preflight.jira_cleanup", lambda: None)

    main()
    out = json.loads(capsys.readouterr().out.strip())
    assert out["status"] == "skip"
    assert "INTERRUPTED" not in out["content"]
    assert "CLEAN" in out["content"]


def test_interrupted_blocked_stale_last_addressed_retries(env_vars, monkeypatch, capsys):
    """Blocked task past the retry cooldown re-triggers (poll for external state)."""
    from datetime import UTC, datetime, timedelta

    stale = (datetime.now(UTC) - timedelta(minutes=45)).isoformat()
    tasks = _mock_tasks(
        active=[
            {
                "external_key": "TEST-5",
                "status": "in_progress",
                "repo": "my-repo",
                "last_addressed": stale,
                "metadata": {"last_step": "assessment_blocked", "blockers": ["prod SBOM copy Forbidden"]},
            }
        ]
    )
    jira_data = {
        "fields": {
            "status": {"name": "In Progress"},
            "labels": [],
            "issuelinks": [],
            "comment": {"comments": []},
        }
    }
    monkeypatch.setattr("jira_sprint_preflight.get_tasks", lambda: tasks)
    monkeypatch.setattr("jira_sprint_preflight.get_capacity", lambda: (1, 10))
    monkeypatch.setattr("jira_sprint_preflight._jira_issue", lambda key: jira_data)
    monkeypatch.setattr("jira_sprint_preflight.jira_cleanup", lambda: None)

    main()
    out = json.loads(capsys.readouterr().out.strip())
    assert out["status"] == "start"
    assert "INTERRUPTED" in out["content"]


def test_interrupted_unblocked_recently_addressed_resumes(env_vars, monkeypatch, capsys):
    """No declared blockers → mid-work resume stays immediate (no cooldown)."""
    from datetime import UTC, datetime, timedelta

    recently = (datetime.now(UTC) - timedelta(minutes=1)).isoformat()
    tasks = _mock_tasks(
        active=[
            {
                "external_key": "TEST-5",
                "status": "in_progress",
                "repo": "my-repo",
                "last_addressed": recently,
                "metadata": {"last_step": "implemented"},
            }
        ]
    )
    jira_data = {
        "fields": {
            "status": {"name": "In Progress"},
            "labels": [],
            "issuelinks": [],
            "comment": {"comments": []},
        }
    }
    monkeypatch.setattr("jira_sprint_preflight.get_tasks", lambda: tasks)
    monkeypatch.setattr("jira_sprint_preflight.get_capacity", lambda: (1, 10))
    monkeypatch.setattr("jira_sprint_preflight._jira_issue", lambda key: jira_data)
    monkeypatch.setattr("jira_sprint_preflight.jira_cleanup", lambda: None)

    main()
    out = json.loads(capsys.readouterr().out.strip())
    assert out["status"] == "start"
    assert "INTERRUPTED" in out["content"]


# --- _comments_may_be_truncated ---


def test_truncated_when_at_limit_and_updated():
    """Exactly JIRA_COMMENT_LIMIT comments + updated after last_addressed → truncated."""
    comments = [{"created": f"2026-06-{i:02d}T10:00:00"} for i in range(1, JIRA_COMMENT_LIMIT + 1)]
    jira_data = {"updated": "2026-08-01T10:00:00"}
    assert _comments_may_be_truncated(jira_data, comments, "2026-07-01T10:00:00") is True


def test_not_truncated_when_under_limit():
    """Fewer than JIRA_COMMENT_LIMIT comments → never truncated regardless of updated."""
    comments = [{"created": "2026-06-01T10:00:00"}]
    jira_data = {"updated": "2026-08-01T10:00:00"}
    assert _comments_may_be_truncated(jira_data, comments, "2026-07-01T10:00:00") is False


def test_not_truncated_when_not_updated():
    """At limit but updated before last_addressed → not truncated."""
    comments = [{"created": f"2026-06-{i:02d}T10:00:00"} for i in range(1, JIRA_COMMENT_LIMIT + 1)]
    jira_data = {"updated": "2026-06-15T10:00:00"}
    assert _comments_may_be_truncated(jira_data, comments, "2026-07-01T10:00:00") is False


def test_not_truncated_when_no_last_addressed():
    """No last_addressed → not truncated (first encounter)."""
    comments = [{"created": f"2026-06-{i:02d}T10:00:00"} for i in range(1, JIRA_COMMENT_LIMIT + 1)]
    jira_data = {"updated": "2026-08-01T10:00:00"}
    assert _comments_may_be_truncated(jira_data, comments, "") is False


def test_not_truncated_when_no_jira_data():
    assert _comments_may_be_truncated(None, [], "2026-07-01T10:00:00") is False


def test_truncated_with_fields_updated_path():
    """updated under fields.updated also works."""
    comments = [{"created": f"2026-06-{i:02d}T10:00:00"} for i in range(1, JIRA_COMMENT_LIMIT + 1)]
    jira_data = {"fields": {"updated": "2026-08-01T10:00:00"}}
    assert _comments_may_be_truncated(jira_data, comments, "2026-07-01T10:00:00") is True


# --- truncation fallback in main() ---


def test_truncated_comments_trigger_feedback(env_vars, monkeypatch, capsys):
    """When comments are truncated and issue was updated, task is treated as feedback."""
    tasks = _mock_tasks(
        active=[
            {
                "external_key": "TEST-TRUNC",
                "status": "pr_open",
                "repo": "my-repo",
                "last_addressed": "2026-07-01T10:00:00",
                "metadata": {"prs": [{"repo": "my-repo", "number": 1, "host": "github"}]},
            }
        ]
    )
    old_comments = [
        {
            "created": f"2026-06-{(i % 28) + 1:02d}T10:00:00",
            "body": f"Old comment {i}",
            "author": {"displayName": "Human"},
        }
        for i in range(JIRA_COMMENT_LIMIT)
    ]
    jira_data = {
        "updated": "2026-08-05T19:52:00",
        "fields": {
            "status": {"name": "Code Review"},
            "labels": [],
            "issuelinks": [],
        },
        "comments": old_comments,
    }
    monkeypatch.setattr("jira_sprint_preflight.get_tasks", lambda: tasks)
    monkeypatch.setattr("jira_sprint_preflight.get_capacity", lambda: (1, 10))
    monkeypatch.setattr("jira_sprint_preflight._jira_issue", lambda key: jira_data)
    monkeypatch.setattr("jira_sprint_preflight.jira_cleanup", lambda: None)

    main()
    out = json.loads(capsys.readouterr().out.strip())
    assert out["status"] == "start"
    assert "JIRA FEEDBACK" in out["content"]


# --- _fmt_candidate pickup label (RHCLOUD-53222/53224 wasted cycles) ---


def _mock_candidate(labels):
    return {
        "key": "TEST-53222",
        "summary": "Fix the thing",
        "status": "New",
        "priority": "High",
        "type": "Task",
        "labels": labels,
        "repos": [],
        "description": "",
        "comments": [],
        "links": [],
    }


def test_fmt_candidate_shows_verified_pickup_label(env_vars):
    """Pickup label + unrelated tags: label echoed as verified, not in labels."""
    out = _fmt_candidate(_mock_candidate(["hcc-ai-test", "Security", "team:platform"]))
    assert "pickup_label: hcc-ai-test (verified by preflight Jira search" in out
    assert "labels: Security,team:platform" in out
    assert "labels: hcc-ai-test" not in out


def test_fmt_candidate_without_pickup_label_omits_line(env_vars):
    """Negative: candidate without BOT_LABEL gets no pickup_label line."""
    out = _fmt_candidate(_mock_candidate(["Security"]))
    assert "pickup_label" not in out
    assert "labels: Security" in out
