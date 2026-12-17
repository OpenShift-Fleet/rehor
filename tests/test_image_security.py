"""Security floors from the November 2026 ACS report.

The floors cover the bot's Python dependencies in the root lockfile. The
TypeScript memory-server image is audited via npm audit and Trivy in
.github/workflows/memory-server-image.yml.
"""

import importlib.util
import json
import re
import tomllib
from pathlib import Path

import pytest
from packaging.utils import canonicalize_name
from packaging.version import Version

ROOT = Path(__file__).resolve().parents[1]

# The artifact updater is the single source of truth for which files consume
# which artifacts.lock.yaml pins; load it directly (dash-named module).
_spec = importlib.util.spec_from_file_location("update_artifacts", ROOT / "scripts" / "update-artifacts.py")
update_artifacts = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(update_artifacts)

COMMON_FLOORS = {
    "anyio": "4.14.2",
    "certifi": "2026.10.19",
    "cryptography": "50.0.0",
    "filelock": "4.2.1",
    "idna": "3.15",
    "mcp": "1.30.0",
    "pydantic-settings": "2.14.2",
    "pyjwt": "2.15.0",
    "python-multipart": "0.0.31",
    "starlette": "1.3.1",
}


@pytest.mark.parametrize("lockfile", ["uv.lock"])
def test_frozen_image_dependencies_have_security_fixes(lockfile):
    data = tomllib.loads((ROOT / lockfile).read_text())
    packages = {p["name"]: p["version"] for p in data["package"]}
    floors = dict(COMMON_FLOORS)
    floors["claude-agent-sdk"] = "0.2.121"
    for name, floor in floors.items():
        assert Version(packages[name]) >= Version(floor), f"{lockfile}: {name} must be >= {floor}"


def test_python_preset_tools_are_pinned_and_prefetched():
    lock = tomllib.loads((ROOT / "uv.lock").read_text())
    locked_packages = {package["name"]: package["version"] for package in lock["package"]}
    source_pins = dict(
        re.findall(r"^([A-Za-z0-9_.-]+)==([^\s]+)$", (ROOT / "requirements-python-tools.in").read_text(), re.M)
    )
    assert source_pins.pop("pip") == "26.3.1"
    assert source_pins == {name: locked_packages[name] for name in source_pins}
    assert "mypy" in source_pins
    assert "ruff" not in source_pins
    assert locked_packages["ruff"]  # Keep project Ruff dev/CI dependency intact.

    requirements = (ROOT / "presets/envs/python/requirements-python-tools.txt").read_text().splitlines()
    build_requirements = (ROOT / "presets/envs/python/requirements-build.txt").read_text().splitlines()
    for lines in (requirements, build_requirements):
        package_lines = [
            index for index, line in enumerate(lines) if "==" in line and not line.lstrip().startswith("#")
        ]
        assert package_lines
        for index in package_lines:
            assert lines[index].rstrip().endswith("\\"), lines[index]
            assert lines[index + 1].lstrip().startswith("--hash=sha256:"), lines[index]
        names = [canonicalize_name(lines[index].split("==", 1)[0]) for index in package_lines]
        assert len(names) == len(set(names)), "requirements must pin each package only once"

    tool_names = {
        canonicalize_name(requirements[index].split("==", 1)[0])
        for index in range(len(requirements))
        if "==" in requirements[index] and not requirements[index].lstrip().startswith("#")
    }
    assert {"mypy", "pip", "ast-serialize", "librt"} <= tool_names
    assert "ruff" not in tool_names

    installer = (ROOT / "presets/envs/python/install.sh").read_text()
    manifest = (ROOT / "presets/envs/python/manifest.yaml").read_text()
    preset_project = tomllib.loads((ROOT / "presets/envs/python/pyproject.toml").read_text())
    dockerfile = (ROOT / "Dockerfile.runner").read_text()
    prefetch_docs = (ROOT / "docs/hermetic-builds.md").read_text()
    rpm_inputs = (ROOT / "rpms.in.yaml").read_text()
    assert preset_project["project"]["name"] == "rehor-python-preset-tools"
    assert 'pyenv global "${DEFAULT}"' in installer
    assert "PYTHON_BUILD_CACHE_PATH" in installer
    assert "hermetic_artifact pyenv-2.9.1.tar.gz" in installer
    assert "Python-${version}.tar.xz" in installer
    assert 'PIP_NO_BINARY=:all: "$PYENV_PYTHON" -m pip install --require-hashes --no-deps' in installer
    assert ". /cachi2/cachi2.env" in installer
    assert "rust-toolset" in installer
    assert "command -v ruff" not in installer
    assert 'ln -sf "$(pyenv prefix)/bin/ruff"' not in installer
    assert "/usr/local/bin/ruff" not in installer
    assert 'ln -sf "$(pyenv prefix)/bin/mypy" /usr/local/bin/mypy' in installer
    assert "ruff" not in manifest
    assert "rust-toolset" in rpm_inputs
    assert (
        "COPY dev-bot/presets/envs/python/requirements-python-tools.txt /tmp/requirements-python-tools.txt"
        in dockerfile
    )
    assert '"requirements_build_files":["requirements-build.txt"]' in dockerfile
    assert 'no "binary" filter' in dockerfile
    prefetch_input = json.loads(re.search(r"^INPUT='(.*)'$", prefetch_docs, re.M).group(1))
    assert json.loads(re.search(r"value: '(\[.*?\])'", prefetch_docs, re.S).group(1)) == prefetch_input
    pip_entries = {entry["path"]: entry for entry in prefetch_input if entry["type"] == "pip"}
    main = pip_entries["dev-bot"]
    assert main["requirements_files"] == ["requirements.txt", "requirements-tools.txt"]
    assert main["requirements_build_files"] == ["requirements-build.txt", "requirements-build-source.txt"]
    preset = pip_entries["dev-bot/presets/envs/python"]
    assert preset["requirements_files"] == ["requirements-python-tools.txt"]
    assert preset["requirements_build_files"] == ["requirements-build.txt"]
    assert "binary" not in preset  # Hermeto must prefetch sdists only.
    assert "binary" not in main


def test_runner_builds_kustomize_with_current_go_toolchain():
    recipe = (ROOT / "Dockerfile.runner").read_text()
    assert "go build -o /tmp/kustomize sigs.k8s.io/kustomize/kustomize/v5" in recipe
    assert "COPY --from=executor-client-builder /tmp/kustomize /usr/local/bin/kustomize" in recipe
    assert "kustomize_v5.7.1_linux_" not in recipe
    # the version pin that makes the hermetic gomod prefetch cover kustomize
    executor_mod = (ROOT / "proxy/executor/go.mod").read_text()
    assert "sigs.k8s.io/kustomize/kustomize/v5 v5.7.1" in executor_mod


# Version pins consumed by the hermetic presets and Dockerfile must stay in
# sync with artifacts.lock.yaml (both directions). The consumer map lives in
# scripts/update-artifacts.py; this test reads the lock and asserts every
# versioned entry appears in each of its consumer files, so automated updates
# can never leave the pins behind.
def test_hermetic_artifact_pins_match_artifacts_lock():
    lock = (ROOT / "artifacts.lock.yaml").read_text()
    entries = re.findall(r"download_url: (\S+)\n\s*checksum: \S+\n\s*filename: (\S+)", lock)
    assert entries, "artifacts.lock.yaml has no artifact entries"
    for url, filename in entries:
        version = update_artifacts.url_version(url)
        if version is None:
            # Pinned sources/bootstrap artifacts have no version in their URL;
            # require an explicit consumer reference to the locked filename.
            consumers = update_artifacts.consumers_for(filename)
            assert consumers, f"no consumer pin mapped for {filename} — update CONSUMERS"
            for path in consumers:
                assert filename in path.read_text(), f"{filename} missing from {path.relative_to(ROOT)}"
            continue
        consumers = update_artifacts.consumers_for(filename)
        assert consumers, f"no consumer pin mapped for {filename} — update CONSUMERS in scripts/update-artifacts.py"
        for path in consumers:
            assert version in path.read_text(), f"{version} (from {filename}) missing from {path.relative_to(ROOT)}"


@pytest.mark.parametrize(
    ("recipe", "update"),
    [
        ("Dockerfile", "upgrade -y"),
        ("Dockerfile.runner", "upgrade -y"),
        ("proxy/Dockerfile", "upgrade -y"),
    ],
)
def test_runtime_base_packages_are_updated(recipe, update):
    runtime_stage = (ROOT / recipe).read_text().rsplit("\nFROM ", 1)[-1]
    assert update in runtime_stage


def test_copied_node_libraries_are_patched_in_builder():
    recipe = (ROOT / "Dockerfile.runner").read_text()
    node_builder = recipe.split("AS executor-client-builder", 1)[0]
    assert "upgrade -y" in node_builder


@pytest.mark.parametrize(
    "recipe",
    ["Dockerfile", "Dockerfile.runner", "Makefile", "docker-compose.yml", "artifacts.lock.yaml"],
)
def test_default_go_toolchains_are_supported_patched_releases(recipe):
    # The GOVERSIONS default in the go preset is the single source of truth;
    # reading it dynamically keeps this test valid across artifact updates.
    preset = (ROOT / "presets/envs/go/install.sh").read_text()
    defaults = re.search(r"GOVERSIONS:-([^}\"]+)[}\"]", preset).group(1).split()
    assert len(defaults) >= 2
    versions = re.findall(r"1\.\d+\.\d+", (ROOT / recipe).read_text())
    for want in defaults:
        assert want in versions
    assert "1.24.13" not in versions


def test_proxy_uses_security_constraints():
    recipe = (ROOT / "proxy/Dockerfile").read_text()
    assert "-c /tmp/mcp-constraints.txt mcp-atlassian==0.23.1" in recipe
    constraints = (ROOT / "proxy/constraints.txt").read_text().splitlines()
    proxy_floors = {
        "authlib": "1.9.1",  # proxy-only dependency, absent from the root lock
        "certifi": COMMON_FLOORS["certifi"],
        "pyjwt": COMMON_FLOORS["pyjwt"],
        "anyio": COMMON_FLOORS["anyio"],
        "cryptography": COMMON_FLOORS["cryptography"],
    }
    for name, floor in proxy_floors.items():
        assert f"{name}>={floor}" in constraints
