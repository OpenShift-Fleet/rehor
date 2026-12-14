"""Tests for dispatcher-managed instance scaffolding."""

import json
import stat
import subprocess
import sys
from pathlib import Path

import jsonschema
import pytest
import yaml
from generate_instance import _validate_input, generate, validate_output

SPRINT_CONFIG = {
    "instance_name": "test-team-agent-dev",
    "config_name": "test-config",
    "team_name": "Test Team",
    "instance_id": "test-team-agent",
    "workflow": "jira-sprint",
    "envs": ["node"],
    "repos": [
        {
            "name": "test-frontend",
            "url": "https://github.com/RedHatInsights/test-frontend.git",
            "host": "github",
        }
    ],
}

KANBAN_CONFIG = {
    "instance_name": "kanban-team-agent-dev",
    "config_name": "kanban-config",
    "team_name": "Kanban Team",
    "workflow": "jira-kanban",
    "jira_project": "CCXDEV",
    "bot_label": "rehor-ai-kanban",
    "envs": ["go"],
    "repos": [
        {
            "name": "kanban-service",
            "url": "https://github.com/RedHatInsights/kanban-service.git",
        }
    ],
}

BROWSER_CONFIG = {
    "instance_name": "browser-team-agent-dev",
    "workflow": "jira-sprint",
    "envs": ["node", "browser"],
    "repos": [
        {
            "name": "browser-app",
            "url": "https://github.com/RedHatInsights/browser-app.git",
        }
    ],
}

ONBOARDING_CONFIG = {
    "instance_name": "onboarding-agent-dev",
    "config_name": "onboarding-config",
    "team_name": "Onboarding Team",
    "workflow": "onboarding",
    "envs": ["node"],
    "repos": [
        {
            "name": "target-repo",
            "url": "https://github.com/RedHatInsights/target-repo.git",
        }
    ],
}


class TestSchemaValidation:
    def test_valid_sprint_config(self):
        _validate_input(SPRINT_CONFIG)

    def test_valid_kanban_config(self):
        _validate_input(KANBAN_CONFIG)

    def test_valid_browser_config(self):
        _validate_input(BROWSER_CONFIG)

    def test_minimal_config(self):
        _validate_input({"instance_name": "minimal-bot"})

    def test_missing_instance_name(self):
        with pytest.raises(jsonschema.ValidationError, match="instance_name"):
            _validate_input({"workflow": "jira-sprint"})

    def test_invalid_instance_name(self):
        with pytest.raises(jsonschema.ValidationError, match="instance_name"):
            _validate_input({"instance_name": "Bad-Name"})

    def test_invalid_workflow(self):
        with pytest.raises(jsonschema.ValidationError, match="workflow"):
            _validate_input({"instance_name": "test-bot", "workflow": "github-issues"})

    def test_kanban_requires_project_key(self):
        with pytest.raises(jsonschema.ValidationError, match="jira_project"):
            _validate_input({"instance_name": "test-bot", "workflow": "jira-kanban"})

    def test_rejects_legacy_claude_profile_options(self):
        with pytest.raises(jsonschema.ValidationError, match="claude_md_strategy"):
            _validate_input({"instance_name": "test-bot", "claude_md_strategy": "append"})

    def test_rejects_extra_root_fields(self):
        with pytest.raises(jsonschema.ValidationError, match="Additional properties"):
            _validate_input({"instance_name": "test-bot", "unknown_field": "value"})

    def test_repo_missing_url(self):
        with pytest.raises(jsonschema.ValidationError, match="url"):
            _validate_input({"instance_name": "test-bot", "repos": [{"name": "my-repo"}]})

    def test_repo_missing_name(self):
        with pytest.raises(jsonschema.ValidationError, match="name"):
            _validate_input({"instance_name": "test-bot", "repos": [{"url": "https://github.com/org/repo.git"}]})

    def test_rejects_extra_repo_fields(self):
        with pytest.raises(jsonschema.ValidationError, match="Additional properties"):
            _validate_input(
                {
                    "instance_name": "test-bot",
                    "repos": [{"name": "r", "url": "https://github.com/org/r.git", "extra": True}],
                }
            )

    def test_accepts_tier2_reference_for_credential(self):
        _validate_input(
            {
                **SPRINT_CONFIG,
                "sandbox_env": {"SLACK_WEBHOOK_URL": "${{ secret('team-agent-slack', 'url') }}"},
            }
        )

    def test_rejects_literal_credential_value(self):
        with pytest.raises(ValueError, match="must use a Tier-2 secret reference"):
            _validate_input({**SPRINT_CONFIG, "sandbox_env": {"SLACK_WEBHOOK_URL": "https://hooks.example/x"}})

    def test_rejects_malformed_secret_expression(self):
        with pytest.raises(ValueError, match="invalid Tier-2 secret reference"):
            _validate_input({**SPRINT_CONFIG, "sandbox_env": {"FEATURE_FLAG": "${{ secret(name, 'key') }}"}})

    def test_rejects_invalid_secret_key(self):
        with pytest.raises(ValueError, match="invalid Tier-2 Secret name or key"):
            _validate_input(
                {
                    **SPRINT_CONFIG,
                    "sandbox_env": {"SLACK_WEBHOOK_URL": "${{ secret('team-agent-slack', 'bad/key') }}"},
                }
            )

    def test_rejects_known_tier1_secret(self):
        with pytest.raises(ValueError, match="Tier-1 platform Secret"):
            _validate_input(
                {**SPRINT_CONFIG, "sandbox_env": {"JIRA_TOKEN": "${{ secret('devbot-secrets', 'jira-token') }}"}}
            )

    @pytest.mark.parametrize(
        "name",
        ["bot_instance_id", "BOT_INSTANCE_ID", "JIRA_MCP_URL", "REHOR_MODEL_PROXY_URL", "XDG_CACHE_HOME"],
    )
    def test_rejects_runtime_owned_sandbox_environment_names(self, name):
        with pytest.raises((jsonschema.ValidationError, ValueError)):
            _validate_input({**SPRINT_CONFIG, "sandbox_env": {name: "value"}})

    def test_rejects_legacy_secret_template_syntax(self):
        with pytest.raises(ValueError, match="unsupported template syntax"):
            _validate_input({**SPRINT_CONFIG, "sandbox_env": {"FEATURE_FLAG": "{% secret('name') %}"}})

    def test_rejects_invalid_image_tag(self):
        with pytest.raises(jsonschema.ValidationError, match="image_tag"):
            _validate_input({**SPRINT_CONFIG, "image_tag": "bad tag"})


GITLAB_CONFIG = {
    "instance_name": "gitlab-team-agent-dev",
    "workflow": "jira-sprint",
    "repos": [
        {
            "name": "gl-service",
            "url": "https://gitlab.cee.redhat.com/some-org/gl-service.git",
            "host": "gitlab",
        },
        {
            "name": "gl-custom-fork",
            "url": "https://gitlab.cee.redhat.com/some-org/gl-custom-fork.git",
            "host": "gitlab",
            "fork_account": "custom-bot",
            "fork_name": "my-fork",
        },
    ],
}

PERSONAS_CONFIG = {
    "instance_name": "personas-team-agent-dev",
    "workflow": "jira-sprint",
    "repos": [
        {
            "name": "my-app",
            "url": "https://github.com/RedHatInsights/my-app.git",
        }
    ],
    "tech_stacks": [
        {"repo": "my-app", "personas": ["frontend", "backend"], "envs": ["node", "go"]},
    ],
}


class TestProfileRendering:
    def test_sprint_generates_native_profile_and_config(self, tmp_path):
        result = generate(SPRINT_CONFIG, str(tmp_path))
        files = set(result["files"])
        assert ".gitmodules" in files
        assert "setup.sh" in files
        assert "README.md" in files
        assert "instance/test-config/agent/instance.yaml" in files
        assert "instance/test-config/agent/AGENTS.md" in files
        assert "instance/test-config/agent/mcp.json" in files
        assert "instance/test-config/agent/project-repos.json" in files
        assert not any(path.startswith("deploy/") for path in files)
        assert not any(path.endswith("CLAUDE.md") for path in files)

        profile = yaml.safe_load((tmp_path / "instance/test-config/agent/instance.yaml").read_text())
        assert profile["workflow"] == "jira-sprint"
        assert profile["runtime"] == "opencode"
        assert profile["provider"] == "rehor-openai"
        assert profile["image"] == {
            "repository": "quay.io/pending-konflux-tenant/test-team-agent-dev",
            "tag": "pending-konflux-build",
        }
        assert profile["envs"] == ["node"]
        assert profile["env"] == {
            "BOT_INSTANCE_ID": "test-team-agent",
            "BOT_EXECUTION_ENGINE": "coordinator",
        }
        assert profile["preflights"] == [
            "gh-pr-status",
            "gl-mr-status",
            {"id": "jira-sprint", "with": {"label": "rehor-ai-test"}},
        ]
        assert validate_output(str(tmp_path)) == []

    def test_kanban_gets_required_registered_preflight_parameters(self, tmp_path):
        generate(KANBAN_CONFIG, str(tmp_path))
        profile = yaml.safe_load((tmp_path / "instance/kanban-config/agent/instance.yaml").read_text())
        assert profile["preflights"][-1] == {
            "id": "jira-kanban",
            "with": {"project": "CCXDEV", "label": "rehor-ai-kanban"},
        }

    def test_onboarding_profile_has_project_and_schedule(self, tmp_path):
        generate(ONBOARDING_CONFIG, str(tmp_path))
        profile = yaml.safe_load((tmp_path / "instance/onboarding-config/agent/instance.yaml").read_text())
        assert profile["preflights"][-1] == {
            "id": "onboarding",
            "with": {"project": "REHOR", "label": "rehor-ai-onboarding"},
        }
        assert profile["schedule"] == {
            "triggers": [
                {
                    "timezone": "America/New_York",
                    "start": "0 9 * * 1-5",
                    "end": "0 18 * * 1-5",
                }
            ]
        }

    def test_profile_uses_requested_image_and_model(self, tmp_path):
        config = {
            **SPRINT_CONFIG,
            "image_repository": "quay.io/team-tenant/test-runner",
            "image_tag": "2026.12.1",
            "provider": "rehor-openai",
            "model": "gpt-6.1-sol",
        }
        generate(config, str(tmp_path))
        profile = yaml.safe_load((tmp_path / "instance/test-config/agent/instance.yaml").read_text())
        assert profile["image"] == {
            "repository": "quay.io/team-tenant/test-runner",
            "tag": "2026.12.1",
        }
        assert profile["model"] == "gpt-6.1-sol"

    def test_profile_keeps_tier2_reference_without_rendering_it(self, tmp_path):
        ref = "${{ secret('team-agent-slack', 'url') }}"
        generate({**SPRINT_CONFIG, "sandbox_env": {"SLACK_WEBHOOK_URL": ref}}, str(tmp_path))
        profile_text = (tmp_path / "instance/test-config/agent/instance.yaml").read_text()
        profile = yaml.safe_load(profile_text)
        assert profile["sandbox"]["env"]["SLACK_WEBHOOK_URL"] == ref
        assert "secret('team-agent-slack', 'url')" in profile_text
        assert "https://hooks.example" not in profile_text

    def test_profile_converts_legacy_schedule_input(self, tmp_path):
        config = {
            **SPRINT_CONFIG,
            "keda_schedule": {
                "timezone": "Europe/Prague",
                "start": "0 8 * * 1-5",
                "end": "0 18 * * 1-5",
            },
        }
        generate(config, str(tmp_path))
        profile = yaml.safe_load((tmp_path / "instance/test-config/agent/instance.yaml").read_text())
        assert profile["schedule"]["triggers"][0]["timezone"] == "Europe/Prague"

    def test_setup_script_is_executable(self, tmp_path):
        generate(SPRINT_CONFIG, str(tmp_path))
        mode = (tmp_path / "setup.sh").stat().st_mode
        assert mode & stat.S_IXUSR

    def test_generated_json_is_valid(self, tmp_path):
        generate(SPRINT_CONFIG, str(tmp_path))
        for json_file in tmp_path.rglob("*.json"):
            json.loads(json_file.read_text())

    def test_personas_are_generated_as_open_code_instructions(self, tmp_path):
        generate(PERSONAS_CONFIG, str(tmp_path))
        agent_dir = tmp_path / "instance/personas-team-config/agent"
        assert (agent_dir / "personas/frontend/prompt.md").exists()
        assert (agent_dir / "personas/backend/prompt.md").exists()
        assert not (agent_dir / "personas/default").exists()
        assert "React" in (agent_dir / "personas/frontend/prompt.md").read_text()
        assert "Target Repositories" in (agent_dir / "AGENTS.md").read_text()


class TestSchemaSanitization:
    def test_rejects_config_name_with_traversal(self):
        with pytest.raises(jsonschema.ValidationError, match="config_name"):
            _validate_input({"instance_name": "test-bot", "config_name": "../etc"})

    def test_rejects_target_branch_with_space(self):
        with pytest.raises(jsonschema.ValidationError, match="target_branch"):
            _validate_input({"instance_name": "test-bot", "target_branch": "main branch"})

    def test_accepts_valid_target_branch_with_slash(self):
        _validate_input({"instance_name": "test-bot", "target_branch": "release/1.0"})

    def test_rejects_bad_image_repository(self):
        with pytest.raises(jsonschema.ValidationError, match="image_repository"):
            _validate_input({**SPRINT_CONFIG, "image_repository": "../../tmp/runner"})

    def test_rejects_noncanonical_oci_repository_component(self):
        with pytest.raises(ValueError, match="valid OCI repository"):
            _validate_input({**SPRINT_CONFIG, "image_repository": "quay.io/team/runner."})

    def test_rejects_invalid_repo_url(self):
        with pytest.raises(jsonschema.ValidationError, match="url"):
            _validate_input({"instance_name": "test-bot", "repos": [{"name": "r", "url": "file:///etc/passwd"}]})


class TestProjectRepositories:
    def test_gitlab_fork_urls(self, tmp_path):
        generate(GITLAB_CONFIG, str(tmp_path))
        repos = json.loads((tmp_path / "instance/gitlab-team-config/agent/project-repos.json").read_text())
        gl = repos["gl-service"]
        assert gl["url"] == "https://gitlab.cee.redhat.com/platform-experience-services-bot/gl-service.git"
        assert gl["upstream"] == "https://gitlab.cee.redhat.com/some-org/gl-service.git"
        assert gl["host"] == "gitlab"
        assert repos["gl-custom-fork"]["url"] == "https://gitlab.cee.redhat.com/custom-bot/my-fork.git"

    def test_readonly_repositories_preserve_host_behavior(self, tmp_path):
        config = {
            "instance_name": "readonly-agent-dev",
            "repos": [
                {
                    "name": "gl-readonly",
                    "url": "https://gitlab.cee.redhat.com/org/gl-readonly.git",
                    "host": "gitlab",
                    "readonly": True,
                },
                {
                    "name": "gh-readonly",
                    "url": "https://github.com/org/gh-readonly.git",
                    "host": "github",
                    "readonly": True,
                },
            ],
        }
        generate(config, str(tmp_path))
        repos = json.loads((tmp_path / "instance/readonly-config/agent/project-repos.json").read_text())
        assert repos["gl-readonly"]["host"] == "gitlab"
        assert repos["gl-readonly"]["readonly"] is True
        assert "host" not in repos["gh-readonly"]


class TestForkManifest:
    def test_no_repo_url_or_org_skips_manifest(self, tmp_path):
        result = generate({"instance_name": "no-url-agent-dev"}, str(tmp_path))
        assert "fork_manifest" not in result
        assert not (tmp_path / "fork-manifest.json").exists()

    def test_with_repo_url_creates_manifest(self, tmp_path):
        result = generate(
            {"instance_name": "url-agent-dev", "repo_url": "https://github.com/org/url-agent-dev"},
            str(tmp_path),
        )
        assert "fork_manifest" in result
        manifest = json.loads((tmp_path / "fork-manifest.json").read_text())
        assert manifest["repos"][0]["upstream"] == "https://github.com/org/url-agent-dev"


class TestOutputValidation:
    def test_valid_output_no_errors(self, tmp_path):
        generate(SPRINT_CONFIG, str(tmp_path))
        assert validate_output(str(tmp_path)) == []

    def test_stdin_mode_validates_secret_reference_without_shell_quoting(self):
        config = {
            **SPRINT_CONFIG,
            "sandbox_env": {"SLACK_WEBHOOK_URL": "${{ secret('team-agent-slack', 'url') }}"},
        }
        script = Path(__file__).parent.parent / "generate_instance.py"
        result = subprocess.run(
            [sys.executable, str(script), "--stdin", "--validate-only"],
            input=json.dumps(config),
            capture_output=True,
            text=True,
        )
        assert result.returncode == 0
        assert json.loads(result.stdout) == {"valid": True, "errors": []}

    def test_catches_missing_profile(self, tmp_path):
        generate(SPRINT_CONFIG, str(tmp_path))
        (tmp_path / "instance/test-config/agent/instance.yaml").unlink()
        errors = validate_output(str(tmp_path))
        assert any("Missing: instance/test-config/agent/instance.yaml" in error for error in errors)

    def test_rejects_legacy_deployment_output(self, tmp_path):
        generate(SPRINT_CONFIG, str(tmp_path))
        legacy = tmp_path / "deploy/template.yaml"
        legacy.parent.mkdir()
        legacy.write_text("kind: Template\n")
        errors = validate_output(str(tmp_path))
        assert any("Legacy deploy/template.yaml" in error for error in errors)

    def test_cli_fails_closed_if_legacy_deployment_file_is_present(self, tmp_path):
        legacy = tmp_path / "deploy/template.yaml"
        legacy.parent.mkdir()
        legacy.write_text("kind: Template\n")
        script = Path(__file__).parent.parent / "generate_instance.py"
        result = subprocess.run(
            [sys.executable, str(script), json.dumps(SPRINT_CONFIG), str(tmp_path)],
            capture_output=True,
            text=True,
        )
        assert result.returncode != 0
        assert "Legacy deploy/template.yaml" in result.stdout

    def test_rejects_legacy_claude_profile(self, tmp_path):
        generate(SPRINT_CONFIG, str(tmp_path))
        agent_dir = tmp_path / "instance/test-config/agent"
        (agent_dir / "CLAUDE.md").write_text("legacy")
        errors = validate_output(str(tmp_path))
        assert any("Legacy CLAUDE.md" in error for error in errors)

    def test_catches_missing_setup_script(self, tmp_path):
        generate(SPRINT_CONFIG, str(tmp_path))
        (tmp_path / "setup.sh").unlink()
        errors = validate_output(str(tmp_path))
        assert any("setup.sh" in error for error in errors)

    def test_catches_invalid_json(self, tmp_path):
        generate(SPRINT_CONFIG, str(tmp_path))
        (tmp_path / "instance/test-config/agent/mcp.json").write_text("{broken json")
        errors = validate_output(str(tmp_path))
        assert any("Invalid JSON" in error for error in errors)

    def test_catches_invalid_yaml(self, tmp_path):
        generate(SPRINT_CONFIG, str(tmp_path))
        (tmp_path / "instance/test-config/agent/instance.yaml").write_text(":\n  bad:\n    - :\n")
        errors = validate_output(str(tmp_path))
        assert any("Invalid profile YAML" in error for error in errors)


class TestPathContainment:
    def test_config_name_traversal_rejected_during_generate(self, tmp_path):
        with pytest.raises(ValueError, match="config_name escapes"):
            generate({**SPRINT_CONFIG, "config_name": "../../etc"}, str(tmp_path))

    def test_persona_schema_rejects_traversal(self):
        with pytest.raises(jsonschema.ValidationError):
            _validate_input({**SPRINT_CONFIG, "tech_stacks": [{"repo": "x", "personas": ["../../etc"]}]})

    def test_deep_persona_traversal_rejected_during_generate(self, tmp_path):
        config = {**SPRINT_CONFIG, "tech_stacks": [{"repo": "x", "personas": ["../../../../../../tmp"]}]}
        with pytest.raises(ValueError, match="persona escapes"):
            generate(config, str(tmp_path))
