from post_manual_steps import _build_comment

BASE_CONFIG = {
    "epic_key": "RHCLOUD-123",
    "bot_label": "rehor-ai-test",
    "config_name": "test-config",
    "workflow": "jira-sprint",
}


class TestBuildComment:
    def test_includes_profile_path(self):
        comment = _build_comment(BASE_CONFIG)
        assert "instance/test-config" in comment

    def test_includes_bot_label(self):
        comment = _build_comment(BASE_CONFIG)
        assert "rehor-ai-test" in comment

    def test_sprint_shows_dispatcher_smoke(self):
        comment = _build_comment(BASE_CONFIG)
        assert "dispatched cycle" in comment

    def test_kanban_no_active_sprint(self):
        cfg = {**BASE_CONFIG, "workflow": "jira-kanban"}
        comment = _build_comment(cfg)
        assert "active sprint" not in comment

    def test_kanban_still_has_test_step(self):
        cfg = {**BASE_CONFIG, "workflow": "jira-kanban"}
        comment = _build_comment(cfg)
        assert "Test the bot" in comment

    def test_tier2_secret_check_does_not_request_values(self):
        comment = _build_comment(BASE_CONFIG)
        assert "Tier-2" in comment
        assert "Never paste credentials" in comment

    def test_phase_header(self):
        comment = _build_comment(BASE_CONFIG)
        assert "## [Phase 3/3]" in comment

    def test_defaults_without_optional_fields(self):
        comment = _build_comment({"epic_key": "X-1"})
        assert "Phase 3/3" in comment
        assert "<bot_label>" in comment
        assert "instance/<config_name>" in comment
