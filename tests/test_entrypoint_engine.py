"""Exercise engine selection without starting an agent or running preflights."""

import json
import shutil
import socket
import subprocess
from pathlib import Path

import pytest

ENTRYPOINT = Path(__file__).resolve().parents[1] / "entrypoint.sh"
EXTRACT_ENVS = Path(__file__).resolve().parents[1] / "presets" / "extract-envs.sh"


@pytest.mark.parametrize("engine", [None, "", "python", "unsupported"])
def test_sandbox_rejects_non_coordinator_before_setup(tmp_path, engine):
    env = {"PATH": str(tmp_path), "REHOR_INPUT_SOURCE": "sandbox"}
    if engine is not None:
        env["BOT_EXECUTION_ENGINE"] = engine
    result = subprocess.run(["/bin/bash", str(ENTRYPOINT)], env=env, capture_output=True, text=True, timeout=5)
    assert result.returncode == 64
    assert "sandbox dispatch requires BOT_EXECUTION_ENGINE=coordinator" in result.stderr
    assert "Missing required tools" not in result.stderr
    assert not result.stdout


@pytest.fixture
def legacy_runner(tmp_path):
    bindir = tmp_path / "bin"
    bindir.mkdir()
    for name in ("gh", "glab", "git", "gpg", "sed"):
        stub = bindir / name
        stub.write_text("#!/bin/bash\nexit 0\n")
        stub.chmod(0o755)
    uv = bindir / "uv"
    uv.write_text('#!/bin/bash\nprintf "FAKE_UV:%s\\n" "$*"\n')
    uv.chmod(0o755)

    home = tmp_path / "home"
    home.mkdir()
    # Keep deployment git configuration and system profiles outside the test.
    script = tmp_path / "entrypoint.sh"
    script.write_text(
        ENTRYPOINT.read_text()
        .replace("/home/botuser", str(home))
        .replace("/etc/profile.d/*.sh", str(tmp_path / "no-profiles" / "*.sh"))
    )
    env = {
        "PATH": f"{bindir}:/usr/bin:/bin",
        "HOME": str(home),
        "BOT_LABEL": "test",
        "BOT_MEMORY_URL": "http://example.invalid/mcp",
        "GH_USER_EMAIL": "test@example.invalid",
        "GL_USER_EMAIL": "test@example.invalid",
        "GH_USER_NAME": "test",
        "GL_USER_NAME": "test",
    }
    return script, env


def run_legacy(script, env, tmp_path):
    with socket.socket(socket.AF_INET) as executor:
        executor.bind(("127.0.0.1", 0))
        executor.listen()
        env["EXECUTOR_ADDR"] = f"127.0.0.1:{executor.getsockname()[1]}"
        return subprocess.run(
            ["/bin/bash", str(script)], cwd=tmp_path, env=env, capture_output=True, text=True, timeout=5
        )


@pytest.mark.parametrize("source", [None, "", "legacy"])
@pytest.mark.parametrize("engine", [None, "", "python"])
def test_legacy_default_python_executes_uv_without_agent(tmp_path, legacy_runner, source, engine):
    script, env = legacy_runner
    if source is not None:
        env["REHOR_INPUT_SOURCE"] = source
    if engine is not None:
        env["BOT_EXECUTION_ENGINE"] = engine
    result = run_legacy(script, env, tmp_path)
    assert result.returncode == 0, result.stderr
    assert "FAKE_UV:run dev-bot --label test" in result.stdout
    assert "sandbox dispatch requires" not in result.stderr


@pytest.mark.parametrize("instance", ["instance", "Řehoř Hrubý z Jelení", "agent 🦊", None, ""])
def test_legacy_memory_header_encodes_utf8_as_latin1(tmp_path, legacy_runner, instance):
    script, env = legacy_runner
    config_path = tmp_path / ".mcp.json"
    config = {"mcpServers": {"bot-memory": {"headers": {"Authorization": "existing"}}}}
    config_path.write_text(json.dumps(config))
    if instance is not None:
        env["BOT_INSTANCE_ID"] = instance

    for _ in range(2):
        result = run_legacy(script, env, tmp_path)
        assert result.returncode == 0, result.stderr
        headers = json.loads(config_path.read_text())["mcpServers"]["bot-memory"]["headers"]
        expected = {"Authorization": "existing"}
        if instance:
            expected["X-Bot-Instance-Id"] = instance.encode("utf-8").decode("latin-1")
        assert headers == expected


@pytest.mark.parametrize("profile_changes_engine", [False, True])
def test_sandbox_coordinator_selection_is_preserved(tmp_path, profile_changes_engine):
    bindir = tmp_path / "bin"
    bindir.mkdir()
    for name in ("gh", "glab", "git", "gpg"):
        stub = bindir / name
        stub.write_text("#!/bin/bash\nexit 0\n")
        stub.chmod(0o755)
    node = bindir / "node"
    node.write_text('#!/bin/bash\nprintf "FAKE_NODE:%s\\n" "$*"\n')
    node.chmod(0o755)
    profile = tmp_path / "profile.sh"
    profile.write_text("BOT_EXECUTION_ENGINE=python\n" if profile_changes_engine else ":\n")
    script = tmp_path / "entrypoint.sh"
    script.write_text(ENTRYPOINT.read_text().replace("/etc/profile.d/*.sh", str(profile)))
    bundle = tmp_path / "coordinator" / "dist" / "cli.js"
    bundle.parent.mkdir(parents=True)
    bundle.touch()
    env = {
        "PATH": f"{bindir}:/usr/bin:/bin",
        "HOME": str(tmp_path),
        "BOT_LABEL": "test",
        "BOT_EXECUTION_ENGINE": "coordinator",
        "REHOR_INPUT_SOURCE": "sandbox",
        "REHOR_PRIVATE_RUNTIME": "1",
    }
    result = subprocess.run(
        ["/bin/bash", str(script)], cwd=tmp_path, env=env, capture_output=True, text=True, timeout=5
    )
    if profile_changes_engine:
        assert result.returncode == 64
        assert "sandbox dispatch requires BOT_EXECUTION_ENGINE=coordinator" in result.stderr
        assert "FAKE_NODE" not in result.stdout
    else:
        assert result.returncode == 0, result.stderr
        assert f"FAKE_NODE:{bundle} --label test --once" in result.stdout


@pytest.mark.parametrize("failure", [None, "gateway", "plaintext", "identity", "private", "no-identities"])
def test_sandbox_validates_signing_setup_without_exporting_key_ids(tmp_path, failure):
    bindir = tmp_path / "bin"
    bindir.mkdir()
    for name in ("gh", "glab", "git"):
        stub = bindir / name
        stub.write_text("#!/bin/bash\nexit 0\n")
        stub.chmod(0o755)
    gpg = bindir / "gpg"
    gpg.write_text('#!/bin/bash\nprintf "%s\\n" "$*" >> "$GPG_TEST_LOG"\nexit 1\n')
    gpg.chmod(0o755)
    node = bindir / "node"
    node.write_text(
        '#!/bin/bash\nprintf "%s\\n" "${GH_GPG_SIGNING_KEY-unset}" "${GL_GPG_SIGNING_KEY-unset}" > "$NODE_TEST_LOG"\n'
    )
    node.chmod(0o755)
    script = tmp_path / "entrypoint.sh"
    script.write_text(ENTRYPOINT.read_text().replace("/etc/profile.d/*.sh", str(tmp_path / "no-profiles" / "*.sh")))
    bundle = tmp_path / "coordinator" / "dist" / "cli.js"
    bundle.parent.mkdir(parents=True)
    bundle.touch()
    baseline = tmp_path / ".gitconfig"
    baseline.write_text("# bootstrap gateway config\n")
    env = {
        "PATH": f"{bindir}:/usr/bin:/bin",
        "HOME": str(tmp_path),
        "BOT_LABEL": "test",
        "BOT_EXECUTION_ENGINE": "coordinator",
        "REHOR_INPUT_SOURCE": "sandbox",
        "REHOR_PRIVATE_RUNTIME": "1",
        "EXECUTOR_HTTP_URL": "https://gateway.example/executor/execute",
        "EXECUTOR_TOKEN": "openshell:resolve:env:provider",
        "GH_USER_NAME": "gh",
        "GH_USER_EMAIL": "gh@example.invalid",
        "GL_USER_NAME": "gl",
        "GL_USER_EMAIL": "gl@example.invalid",
        "GPG_TEST_LOG": str(tmp_path / "gpg-log"),
        "NODE_TEST_LOG": str(tmp_path / "node-log"),
    }
    if failure == "gateway":
        del env["EXECUTOR_HTTP_URL"]
    if failure == "plaintext":
        env["EXECUTOR_HTTP_URL"] = "http://proxy:9090/executor/execute"
    if failure == "identity":
        del env["GL_USER_EMAIL"]
    if failure == "private":
        del env["REHOR_PRIVATE_RUNTIME"]
    if failure == "no-identities":
        for name in ("GH_USER_NAME", "GH_USER_EMAIL", "GL_USER_NAME", "GL_USER_EMAIL"):
            del env[name]
    result = subprocess.run(
        ["/bin/bash", str(script)], cwd=tmp_path, env=env, capture_output=True, text=True, timeout=5
    )
    assert baseline.read_text() == "# bootstrap gateway config\n"
    if failure:
        assert result.returncode != 0
        assert "FATAL: sandbox Git" in result.stderr
        assert not (tmp_path / "node-log").exists()
    else:
        assert result.returncode == 0, result.stderr
        assert (tmp_path / "node-log").read_text().splitlines() == ["unset", "unset"]
    assert not (tmp_path / "gpg-log").exists()


def test_preset_entrypoints_run_only_for_generated_profile_envs(tmp_path, legacy_runner):
    """Generated instance.yaml uses yaml.safe_dump (column-zero list items);
    entrypoint must run entrypoints for exactly the listed envs, not all."""
    script, env = legacy_runner
    presets = tmp_path / "presets"
    presets.mkdir()
    shutil.copy2(EXTRACT_ENVS, presets / "extract-envs.sh")
    for env_name in ("node", "slack", "browser"):
        entry_dir = presets / "envs" / env_name / "entrypoint.d"
        entry_dir.mkdir(parents=True)
        stub = entry_dir / "10-run.sh"
        stub.write_text(f'#!/bin/bash\nprintf "%s\\n" "{env_name}" >> "$ENTRYPOINT_LOG"\n')
        stub.chmod(0o755)
    agent = tmp_path / "instance" / "demo-config" / "agent"
    agent.mkdir(parents=True)
    (agent / "instance.yaml").write_text(
        "workflow: jira-sprint\n"
        "runtime: opencode\n"
        "envs:\n"
        "- node\n"
        "- slack\n"
        "env:\n"
        "  BOT_INSTANCE_ID: demo\n"
    )
    env["ENTRYPOINT_LOG"] = str(tmp_path / "entrypoint-log")
    result = run_legacy(script, env, tmp_path)
    assert result.returncode == 0, result.stderr
    assert "FAKE_UV:run dev-bot --label test" in result.stdout
    assert sorted((tmp_path / "entrypoint-log").read_text().split()) == ["node", "slack"]


def test_malformed_profile_envs_fail_entrypoint_visibly(tmp_path, legacy_runner):
    """Malformed envs content must abort the container start loudly
    instead of guessing (or running every preset entrypoint)."""
    script, env = legacy_runner
    presets = tmp_path / "presets"
    presets.mkdir()
    shutil.copy2(EXTRACT_ENVS, presets / "extract-envs.sh")
    agent = tmp_path / "instance" / "demo-config" / "agent"
    agent.mkdir(parents=True)
    (agent / "instance.yaml").write_text("workflow: jira-sprint\nenvs: node\n")
    result = run_legacy(script, env, tmp_path)
    assert result.returncode != 0
    assert "FATAL: cannot parse envs" in result.stderr
    assert "FAKE_UV" not in result.stdout
