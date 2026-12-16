"""Env preset selection regression tests (installer + shared extractor).

generate_instance.py switched instance.yaml generation to yaml.safe_dump
(feat(onboarding): generate dispatcher-managed profiles). safe_dump emits
block list items at column zero ("- node"), while the installer's legacy
sed pattern only recognized two-space indentation ("  - node"). The
installer selected 0 of the listed presets and silently skipped installs,
shipping runner images without the envs the profile asked for.

These tests pin the contract between the generator, presets/extract-envs.sh
(the parser shared by install-envs.sh and entrypoint.sh), and the installer:

- every representation the generator emits selects all listed presets
- legacy hand-written formats keep working
- malformed or unsupported input fails the build visibly
- empty/absent envs keep their documented skip semantics
"""

import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
EXTRACT_ENVS = ROOT / "presets" / "extract-envs.sh"
INSTALL_ENVS = ROOT / "presets" / "install-envs.sh"
GENERATE_INSTANCE = (
    ROOT / "presets" / "workflows" / "onboarding" / "skills" / "generate-instance" / "generate_instance.py"
)

ALL_ENVS = ["node", "go", "python", "browser", "container-scan", "dev-proxy", "patternfly-mcp", "slack"]
FIVE_ENVS = ["node", "go", "patternfly-mcp", "slack", "container-scan"]


def make_workspace(tmp_path):
    """App-root-like workspace: stub preset installers plus the real parser scripts."""
    work = tmp_path / "app"
    presets = work / "presets"
    presets.mkdir(parents=True)
    shutil.copy2(EXTRACT_ENVS, presets / "extract-envs.sh")
    shutil.copy2(INSTALL_ENVS, presets / "install-envs.sh")
    markers = work / "markers"
    markers.mkdir()
    for env in ALL_ENVS:
        install = presets / "envs" / env / "install.sh"
        install.parent.mkdir(parents=True)
        install.write_text(f'#!/bin/bash\ntouch "{markers}/{env}.marker"\n')
        install.chmod(0o755)
    return work, markers


def write_profile(work, config, text):
    agent = work / "instance" / config / "agent"
    agent.mkdir(parents=True)
    (agent / "instance.yaml").write_text(text)


def run_installer(work):
    return subprocess.run(
        ["bash", "presets/install-envs.sh"],
        cwd=work,
        capture_output=True,
        text=True,
        timeout=60,
    )


def installed(markers):
    return sorted(path.name.removesuffix(".marker") for path in markers.glob("*.marker"))


def run_extractor(tmp_path, text):
    profile = tmp_path / "instance.yaml"
    profile.write_text(text)
    return subprocess.run(
        ["bash", str(EXTRACT_ENVS), str(profile)],
        capture_output=True,
        text=True,
        timeout=10,
    )


def generate_profile(work, envs, config="demo-config"):
    """Run the real onboarding generator so tests exercise its actual output."""
    requirements = {
        "instance_name": "demo-agent-dev",
        "config_name": config,
        "team_name": "Demo Team",
        "instance_id": "Demo Agent",
        "workflow": "jira-sprint",
        "bot_label": "rehor-ai-demo",
        "envs": list(envs),
    }
    result = subprocess.run(
        [sys.executable, str(GENERATE_INSTANCE), json.dumps(requirements), str(work)],
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    return work / "instance" / config / "agent" / "instance.yaml"


class TestGeneratedProfileSelection:
    def test_all_five_presets_selected_from_generated_yaml(self, tmp_path):
        work, markers = make_workspace(tmp_path)
        profile = generate_profile(work, FIVE_ENVS)
        text = profile.read_text()
        # yaml.safe_dump emits block list items at column zero — the exact
        # shape the legacy sed could not read (0/5 selected, silent skip).
        assert "\nenvs:\n- node\n- go\n- patternfly-mcp\n- slack\n- container-scan\n" in text
        result = run_installer(work)
        assert result.returncode == 0, result.stderr
        assert installed(markers) == sorted(FIVE_ENVS)
        assert "Selected envs: container-scan go node patternfly-mcp slack" in result.stdout
        for env in FIVE_ENVS:
            assert f"Installing: {env}" in result.stdout

    def test_generated_empty_list_skips_install(self, tmp_path):
        work, markers = make_workspace(tmp_path)
        profile = generate_profile(work, [])
        assert "envs: []" in profile.read_text()
        result = run_installer(work)
        assert result.returncode == 0, result.stderr
        assert installed(markers) == []
        assert "no envs specified — skipping preset install" in result.stdout


class TestHandWrittenFormats:
    def test_slack_skill_only_preset_builds_with_other_presets(self, tmp_path):
        work, markers = make_workspace(tmp_path)
        slack = work / "presets" / "envs" / "slack"
        shutil.rmtree(slack)
        shutil.copytree(ROOT / "presets" / "envs" / "slack", slack)
        write_profile(work, "cfg", "workflow: jira-sprint\nenvs:\n  - node\n  - slack\n")

        result = run_installer(work)

        assert result.returncode == 0, result.stderr
        assert installed(markers) == ["node"]
        assert "Installing: slack" in result.stdout

    def test_legacy_two_space_indent_still_selected(self, tmp_path):
        # Pre-dispatcher-profile generator output and the e2e fixture format.
        work, markers = make_workspace(tmp_path)
        write_profile(
            work,
            "cfg",
            "workflow: jira-sprint\nsource: jira\nenvs:\n  - node\n  - slack\nclaude_md:\n  strategy: append\n",
        )
        result = run_installer(work)
        assert result.returncode == 0, result.stderr
        assert installed(markers) == ["node", "slack"]

    def test_four_space_indent_selected(self, tmp_path):
        work, markers = make_workspace(tmp_path)
        write_profile(work, "cfg", "workflow: jira-sprint\nenvs:\n    - go\n    - browser\nenv:\n  A: b\n")
        result = run_installer(work)
        assert result.returncode == 0, result.stderr
        assert installed(markers) == ["browser", "go"]

    def test_inline_flow_list_selected(self, tmp_path):
        work, markers = make_workspace(tmp_path)
        write_profile(work, "cfg", "workflow: jira-sprint\nenvs: [node, go]\n")
        result = run_installer(work)
        assert result.returncode == 0, result.stderr
        assert installed(markers) == ["go", "node"]

    def test_union_across_configs_mixed_formats(self, tmp_path):
        work, markers = make_workspace(tmp_path)
        write_profile(work, "one", "workflow: jira-sprint\nenvs:\n  - node\n")
        write_profile(work, "two", "workflow: jira-sprint\nenvs:\n- go\n- slack\n")
        result = run_installer(work)
        assert result.returncode == 0, result.stderr
        assert installed(markers) == ["go", "node", "slack"]

    def test_sentinel_none_is_documented_noop(self, tmp_path):
        # Hand-maintained profiles (e.g. the onboarding instance) use the
        # `_none` sentinel to keep runtime entrypoint selection selective.
        work, markers = make_workspace(tmp_path)
        write_profile(
            work,
            "cfg",
            "workflow: onboarding\nsource: jira\nenvs:\n  # keep sentinel for build and runtime\n  - _none\n",
        )
        result = run_installer(work)
        assert result.returncode == 0, result.stderr
        assert installed(markers) == []
        assert "Skipping no-op sentinel env: _none" in result.stdout

    def test_missing_envs_key_skips_install(self, tmp_path):
        work, markers = make_workspace(tmp_path)
        write_profile(work, "cfg", "workflow: jira-sprint\nsource: jira\n")
        result = run_installer(work)
        assert result.returncode == 0, result.stderr
        assert installed(markers) == []
        assert "no envs specified — skipping preset install" in result.stdout

    def test_no_instance_config_installs_all_presets(self, tmp_path):
        work, markers = make_workspace(tmp_path)
        result = run_installer(work)
        assert result.returncode == 0, result.stderr
        assert installed(markers) == sorted(ALL_ENVS)
        assert "No instance.yaml found — installing all presets (local dev)" in result.stdout


class TestVisibleFailures:
    def test_scalar_envs_fails_build(self, tmp_path):
        work, markers = make_workspace(tmp_path)
        write_profile(work, "cfg", "workflow: jira-sprint\nenvs: node\n")
        result = run_installer(work)
        assert result.returncode != 0
        assert "envs must be a list" in result.stderr
        assert "aborting preset install" in result.stderr
        assert installed(markers) == []

    def test_nested_map_in_envs_block_fails_build(self, tmp_path):
        work, markers = make_workspace(tmp_path)
        write_profile(work, "cfg", "workflow: jira-sprint\nenvs:\n  node: true\n")
        result = run_installer(work)
        assert result.returncode != 0
        assert "unrecognized content in envs block" in result.stderr
        assert "aborting preset install" in result.stderr

    def test_invalid_env_name_fails_build(self, tmp_path):
        work, markers = make_workspace(tmp_path)
        write_profile(work, "cfg", "workflow: jira-sprint\nenvs:\n- Node!\n")
        result = run_installer(work)
        assert result.returncode != 0
        assert "invalid env preset name: 'Node!'" in result.stderr
        assert "aborting preset install" in result.stderr

    def test_unknown_env_preset_fails_build(self, tmp_path):
        work, markers = make_workspace(tmp_path)
        (work / "presets" / "envs" / "browesr").mkdir()
        write_profile(work, "cfg", "workflow: jira-sprint\nenvs:\n- node\n- browesr\n")
        result = run_installer(work)
        assert result.returncode != 0
        assert "unknown env preset(s): browesr" in result.stderr
        assert installed(markers) == []

    def test_error_names_the_offending_file(self, tmp_path):
        work, markers = make_workspace(tmp_path)
        write_profile(work, "cfg", "workflow: jira-sprint\nenvs:\n- go\n- 123\n")
        result = run_installer(work)
        assert result.returncode != 0
        assert "instance/cfg/agent/instance.yaml" in result.stderr


class TestExtractorUnit:
    def test_missing_envs_key_outputs_nothing(self, tmp_path):
        result = run_extractor(tmp_path, "workflow: jira-sprint\nenv:\n  A: b\n")
        assert result.returncode == 0
        assert result.stdout == ""

    @pytest.mark.parametrize("null_literal", ["null", "Null", "NULL", "~"])
    def test_null_envs_outputs_nothing(self, tmp_path, null_literal):
        result = run_extractor(tmp_path, f"workflow: jira-sprint\nenvs: {null_literal}\n")
        assert result.returncode == 0
        assert result.stdout == ""

    @pytest.mark.parametrize(
        ("block", "expected"),
        [
            ("envs:\n- node\n- go\n", ["node", "go"]),  # yaml.safe_dump form
            ("envs:\n  - node\n  - go\n", ["node", "go"]),  # legacy form
            ("envs:\n    - node\n    - go\n", ["node", "go"]),
            ("envs: [node, go]\n", ["node", "go"]),
            ("envs: [node,]\n", ["node"]),  # valid YAML trailing comma
            ("envs: []\n", []),
            ("envs:\n", []),
            ("envs:\n# comment\n\n  - node\n", ["node"]),
            ("envs:\n- 'node'\n", ["node"]),
            ('envs:\n- "node"  # trailing comment\n', ["node"]),
        ],
    )
    def test_accepted_representations(self, tmp_path, block, expected):
        result = run_extractor(tmp_path, f"workflow: jira-sprint\n{block}env:\n  A: b\n")
        assert result.returncode == 0, result.stderr
        assert result.stdout.split() == expected

    @pytest.mark.parametrize(
        "block",
        [
            "envs: node\n",
            "envs:\n  node: true\n",
            "envs:\n- Node!\n",
            "envs:\n- 123\n",
            "envs:\n- node extra\n",
            "envs: [node,,go]\n",
        ],
    )
    def test_malformed_input_fails_with_file_and_line(self, tmp_path, block):
        result = run_extractor(tmp_path, f"workflow: jira-sprint\n{block}")
        assert result.returncode == 3
        assert "instance.yaml:" in result.stderr
        assert "[extract-envs] ERROR:" in result.stderr
