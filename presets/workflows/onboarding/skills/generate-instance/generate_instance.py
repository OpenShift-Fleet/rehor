#!/usr/bin/env python3
"""Generate all scaffolding files for a new Rehor bot instance runner repo.

Usage:
    python3 generate_instance.py '<json_requirements>' <output_dir>
    python3 generate_instance.py --validate-only '<json_requirements>'

Writes the complete directory tree for a new instance repo.
"""

import json
import os
import re
import stat
import sys
import tempfile
from pathlib import Path

import jsonschema
import yaml
from jinja2 import Environment, FileSystemLoader

GH_FORK_ACCOUNT = "platex-rehor-bot"
GL_FORK_ACCOUNT = "platform-experience-services-bot"

DEFAULT_SCHEDULE_TRIGGER = {
    "timezone": "America/New_York",
    "start": "0 9 * * 1-5",
    "end": "0 18 * * 1-5",
}
IMAGE_TAG_PATTERN = r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$"
IMAGE_COMPONENT_PATTERN = re.compile(r"^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$")
SECRET_REFERENCE_PATTERN = re.compile(r"""\$\{\{\s*secret\(\s*(['"])([^'"]+)\1\s*,\s*(['"])([^'"]+)\3\s*\)\s*\}\}""")
CREDENTIAL_NAME_PATTERN = re.compile(r"TOKEN|SECRET|PASSWORD|CREDENTIAL|API_KEY|WEBHOOK", re.IGNORECASE)
SECRET_NAME_PATTERN = re.compile(
    r"^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$"
)
SECRET_KEY_PATTERN = re.compile(r"^[-._a-zA-Z0-9]+$")
SANDBOX_DENIED_NAMES = {
    "PATH",
    "HOME",
    "USER",
    "SHELL",
    "LANG",
    "XDG_CACHE_HOME",
    "NO_COLOR",
    "TMPDIR",
    "GIT_CONFIG_GLOBAL",
    "JIRA_MCP_URL",
    "EXECUTOR_ADDR",
    "GH_USER_NAME",
    "GH_USER_EMAIL",
    "GL_USER_NAME",
    "GL_USER_EMAIL",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
}

PERSONA_TEMPLATES = {
    "frontend": (
        "Frontend persona for React/PatternFly applications.\n\n"
        "## Stack\n\n"
        "- React + TypeScript\n"
        "- PatternFly component library\n"
        "- Webpack/Vite bundler\n"
        "- Jest + React Testing Library\n\n"
        "## Conventions\n\n"
        "- `npm test` for tests, `npm run lint` for linting\n"
        "- Conventional commits: `fix(scope): description`\n"
        "- CSS modules or PatternFly utility classes\n"
    ),
    "backend": (
        "Backend persona for Go or Python services.\n\n"
        "## Conventions\n\n"
        "- Follow existing test patterns in the repo\n"
        "- Conventional commits: `fix(scope): description`\n"
    ),
    "config": (
        "Config persona for YAML/configuration-heavy repos.\n\n"
        "## Conventions\n\n"
        "- Validate YAML structure before committing\n"
        "- Follow existing naming patterns\n"
    ),
    "tooling": (
        "Tooling persona for infrastructure and build tooling.\n\n"
        "## Conventions\n\n"
        "- Shell scripts must pass shellcheck\n"
        "- Dockerfiles follow multi-stage build patterns\n"
    ),
    "operator": (
        "Operator persona for Kubernetes/OpenShift operators.\n\n"
        "## Stack\n\n"
        "- Go + controller-runtime / operator-sdk\n"
        "- CRDs and reconciliation loops\n\n"
        "## Conventions\n\n"
        "- `make test` for unit tests, `make e2e` for integration\n"
        "- Follow controller-runtime patterns for reconcile logic\n"
        "- Conventional commits: `fix(scope): description`\n"
    ),
}

SKILL_DIR = Path(__file__).parent
TEMPLATES_DIR = SKILL_DIR / "templates"
SCHEMA_PATH = SKILL_DIR / "schema.json"


def _load_jinja_env():
    return Environment(
        loader=FileSystemLoader(str(TEMPLATES_DIR)),
        variable_start_string="<<",
        variable_end_string=">>",
        block_start_string="<%",
        block_end_string="%>",
        comment_start_string="{#",
        comment_end_string="#}",
        keep_trailing_newline=True,
        trim_blocks=True,
        lstrip_blocks=True,
    )


def _validate_input(req):
    schema = json.loads(SCHEMA_PATH.read_text())
    jsonschema.validate(req, schema)
    if "image_repository" in req and not _valid_image_repository(req["image_repository"]):
        raise ValueError("image_repository is not a valid OCI repository name")
    _validate_sandbox_env(req.get("sandbox_env", {}), "sandbox.env")
    for index, preflight in enumerate(req.get("preflights", [])):
        if isinstance(preflight, dict):
            _validate_secret_values(preflight.get("with", {}), f"preflights[{index}].with")


def _validate_sandbox_env(values, location):
    for name in values:
        if (
            name in SANDBOX_DENIED_NAMES
            or name.startswith(("BOT_", "REHOR_", "OPENCODE_"))
            or name.startswith(("XDG_CONFIG_", "XDG_DATA_", "XDG_STATE_"))
            or name.startswith("LC_")
        ):
            raise ValueError(f"{location}.{name} is a runtime-owned environment name")
    _validate_secret_values(values, location)


def _valid_image_repository(repository):
    """Match dispatcher OCI repository validation without accepting tags or digests."""
    if not isinstance(repository, str) or len(repository) > 255:
        return False
    parts = repository.split("/")
    if len(parts) < 2:
        return False
    registry = parts[0].split(":")
    if len(registry) > 2 or not IMAGE_COMPONENT_PATTERN.fullmatch(registry[0]):
        return False
    if len(registry) == 2 and (not registry[1].isdigit() or not 1 <= int(registry[1]) <= 65535):
        return False
    return all(IMAGE_COMPONENT_PATTERN.fullmatch(part) for part in parts[1:])


def _validate_secret_values(values, location):
    """Reject credential-shaped literals and malformed dispatcher secret references."""
    for name, value in values.items():
        if isinstance(value, list):
            for index, item in enumerate(value):
                _validate_secret_values({name: item}, f"{location}.{name}[{index}]")
            continue
        if not isinstance(value, str):
            continue
        if "{%" in value or "%}" in value:
            raise ValueError(f"{location}.{name} contains unsupported template syntax")

        offset = 0
        has_reference = False
        while True:
            start = value.find("${{", offset)
            if start < 0:
                break
            match = SECRET_REFERENCE_PATTERN.match(value, start)
            if match is None:
                raise ValueError(f"{location}.{name} contains an invalid Tier-2 secret reference")
            secret_name, secret_key = match.group(2), match.group(4)
            if (
                len(secret_name) > 253
                or not SECRET_NAME_PATTERN.fullmatch(secret_name)
                or not SECRET_KEY_PATTERN.fullmatch(secret_key)
            ):
                raise ValueError(f"{location}.{name} contains an invalid Tier-2 Secret name or key")
            if secret_name == "devbot-secrets":
                raise ValueError(f"{location}.{name} cannot reference the Tier-1 platform Secret")
            has_reference = True
            offset = match.end()

        if CREDENTIAL_NAME_PATTERN.search(name) and not has_reference:
            raise ValueError(f"{location}.{name} must use a Tier-2 secret reference, not a literal")


def _parse_repo_basename(url, host_domain):
    stripped = url.strip(":/").removesuffix(".git")
    for sep in (f"{host_domain}:", f"{host_domain}/"):
        if sep in stripped:
            return stripped.split(sep, 1)[-1].split("/")[-1]
    return stripped.split("/")[-1]


def _build_project_repos(repos):
    result = {}
    for repo in repos:
        name = repo["name"]
        url = repo["url"]
        host = repo.get("host", "github")
        fork_account = repo.get(
            "fork_account",
            GH_FORK_ACCOUNT if host == "github" else GL_FORK_ACCOUNT,
        )
        fork_repo_name = repo.get("fork_name")
        readonly = repo.get("readonly", False)

        entry = {}
        if readonly:
            entry["url"] = url
            entry["readonly"] = True
            if host != "github":
                entry["host"] = host
        elif host == "github":
            repo_basename = fork_repo_name or _parse_repo_basename(url, "github.com")
            entry["url"] = f"https://github.com/{fork_account}/{repo_basename}.git"
            upstream = url if url.endswith(".git") else f"{url.rstrip('/')}.git"
            entry["upstream"] = upstream
        elif host == "gitlab":
            repo_basename = fork_repo_name or _parse_repo_basename(url, "gitlab.cee.redhat.com")
            entry["url"] = f"https://gitlab.cee.redhat.com/{fork_account}/{repo_basename}.git"
            upstream = url if url.endswith(".git") else f"{url.rstrip('/')}.git"
            entry["upstream"] = upstream
            entry["host"] = "gitlab"
        else:
            entry["url"] = url

        result[name] = entry
    return result


def _build_preflights(req, bot_label):
    """Build a complete explicit preflight list, including the dispatcher's usual defaults.

    An explicit profile list replaces workflow defaults, so re-add PR/MR status
    checks and provide inputs required by the selected Jira workflow.
    """
    workflow = req.get("workflow", "jira-sprint")
    preflights = ["gh-pr-status", "gl-mr-status"]
    if workflow == "jira-sprint":
        with_values = {"label": bot_label}
        if req.get("include_backlog", False):
            with_values["include_backlog"] = True
        preflights.append({"id": "jira-sprint", "with": with_values})
    elif workflow == "jira-kanban":
        preflights.append(
            {
                "id": "jira-kanban",
                "with": {"project": req["jira_project"], "label": bot_label},
            }
        )
    elif workflow == "onboarding":
        preflights.append(
            {
                "id": "onboarding",
                "with": {"project": req.get("jira_project", "REHOR"), "label": bot_label},
            }
        )

    seen = {item if isinstance(item, str) else item["id"] for item in preflights}
    for item in req.get("preflights", []):
        preflight_id = item if isinstance(item, str) else item["id"]
        if preflight_id not in seen:
            preflights.append(item)
            seen.add(preflight_id)
    return preflights


def _build_profile(req):
    """Build native dispatcher-managed OpenCode profile."""
    instance_name = req["instance_name"]
    default_config = instance_name.replace("-agent-dev", "-config").replace("-ai-dev", "-config")
    config_name = req.get("config_name", default_config)
    bot_label = req.get("bot_label", f"rehor-ai-{config_name.removesuffix('-config')}")
    profile = {
        "workflow": req.get("workflow", "jira-sprint"),
        "runtime": "opencode",
        "provider": req.get("provider", "rehor-openai"),
        "image": {
            "repository": req.get(
                "image_repository",
                f"quay.io/pending-konflux-tenant/{instance_name}",
            ),
            "tag": req.get("image_tag", "pending-konflux-build"),
        },
        "envs": req.get("envs", []),
        "env": {
            "BOT_INSTANCE_ID": req.get("instance_id", config_name),
            "BOT_EXECUTION_ENGINE": "coordinator",
        },
        "preflights": _build_preflights(req, bot_label),
    }

    if req.get("model"):
        profile["model"] = req["model"]

    sandbox = {}
    if req.get("sandbox_env"):
        sandbox["env"] = req["sandbox_env"]
    if sandbox:
        profile["sandbox"] = sandbox

    schedule = req.get("schedule")
    if schedule is None and req.get("keda_schedule"):
        schedule = {"triggers": [req["keda_schedule"]]}
    if schedule is None:
        schedule = {"triggers": [DEFAULT_SCHEDULE_TRIGGER]}
    if schedule:
        profile["schedule"] = schedule

    return yaml.safe_dump(profile, sort_keys=False, allow_unicode=True)


def _gen_mcp_json():
    return (
        json.dumps(
            {
                "mcpServers": {
                    "mcp-atlassian": {
                        "type": "http",
                        "url": "${JIRA_MCP_URL}",
                    }
                }
            },
            indent=2,
        )
        + "\n"
    )


def _gen_gitmodules():
    return '[submodule "dev-bot"]\n\tpath = dev-bot\n\turl = https://github.com/OpenShift-Fleet/rehor.git\n'


def validate_output(output_dir):
    root = Path(output_dir)
    errors = []

    required_files = [".gitmodules", "setup.sh", "README.md"]
    for f in required_files:
        if not (root / f).exists():
            errors.append(f"Missing required file: {f}")

    instance_dir = root / "instance"
    if not instance_dir.exists():
        errors.append("Missing instance/ directory")
    else:
        config_dirs = [d for d in instance_dir.iterdir() if d.is_dir()]
        if not config_dirs:
            errors.append("No config directory found under instance/")
        for config_dir in config_dirs:
            agent_dir = config_dir / "agent"
            for f in ("instance.yaml", "AGENTS.md", "mcp.json", "project-repos.json"):
                if not (agent_dir / f).exists():
                    errors.append(f"Missing: instance/{config_dir.name}/agent/{f}")
            if (agent_dir / "CLAUDE.md").exists():
                errors.append(
                    f"Legacy CLAUDE.md is not part of native OpenCode scaffolding: instance/{config_dir.name}/agent"
                )
            profile_file = agent_dir / "instance.yaml"
            if profile_file.exists():
                try:
                    profile = yaml.safe_load(profile_file.read_text()) or {}
                    if profile.get("runtime") != "opencode":
                        errors.append(f"{profile_file.relative_to(root)} must select runtime: opencode")
                    if "claude_md" in profile:
                        errors.append(f"{profile_file.relative_to(root)} must not use legacy claude_md configuration")
                    profile_env = profile.get("env", {})
                    if not isinstance(profile_env, dict):
                        raise TypeError("env must be a mapping")
                    if profile_env.get("BOT_EXECUTION_ENGINE") != "coordinator":
                        errors.append(
                            f"{profile_file.relative_to(root)} must set env.BOT_EXECUTION_ENGINE: coordinator"
                        )
                    if not profile_env.get("BOT_INSTANCE_ID"):
                        errors.append(f"{profile_file.relative_to(root)} must set a unique BOT_INSTANCE_ID")
                    if not isinstance(profile.get("envs"), list):
                        errors.append(f"{profile_file.relative_to(root)} must declare envs as a list")
                    image = profile.get("image", {})
                    if not isinstance(image, dict):
                        raise TypeError("image must be a mapping")
                    if not image.get("repository") or not image.get("tag"):
                        errors.append(f"{profile_file.relative_to(root)} must specify image repository and tag")
                    elif not _valid_image_repository(image["repository"]):
                        errors.append(f"{profile_file.relative_to(root)} has an invalid image repository")
                    elif not re.fullmatch(IMAGE_TAG_PATTERN, str(image["tag"])):
                        errors.append(f"{profile_file.relative_to(root)} has an invalid image tag")
                    if not profile.get("preflights"):
                        errors.append(f"{profile_file.relative_to(root)} must declare workflow preflights")
                    for key, value in profile.get("sandbox", {}).get("env", {}).items():
                        try:
                            _validate_sandbox_env(
                                {key: value},
                                f"{profile_file.relative_to(root)} sandbox.env",
                            )
                        except ValueError as e:
                            errors.append(str(e))
                    for index, preflight in enumerate(profile.get("preflights", [])):
                        if isinstance(preflight, dict):
                            try:
                                _validate_secret_values(
                                    preflight.get("with", {}),
                                    f"{profile_file.relative_to(root)} preflights[{index}].with",
                                )
                            except ValueError as e:
                                errors.append(str(e))
                except (OSError, TypeError, AttributeError, yaml.YAMLError) as e:
                    errors.append(f"Invalid profile YAML in {profile_file.relative_to(root)}: {e}")

    legacy_deploy = root / "deploy" / "template.yaml"
    if legacy_deploy.exists():
        errors.append("Legacy deploy/template.yaml is not part of dispatcher-managed scaffolding")

    for json_file in root.rglob("*.json"):
        try:
            json.loads(json_file.read_text())
        except json.JSONDecodeError as e:
            errors.append(f"Invalid JSON in {json_file.relative_to(root)}: {e}")

    for yaml_file in root.rglob("*.yaml"):
        try:
            yaml.safe_load(yaml_file.read_text())
        except yaml.YAMLError as e:
            errors.append(f"Invalid YAML in {yaml_file.relative_to(root)}: {e}")

    setup_sh = root / "setup.sh"
    if setup_sh.exists() and not (setup_sh.stat().st_mode & stat.S_IXUSR):
        errors.append("setup.sh is not executable")

    return errors


def generate(req, output_dir):
    env = _load_jinja_env()
    root = Path(output_dir)
    instance_name = req["instance_name"]
    config_name = req.get(
        "config_name",
        instance_name.replace("-agent-dev", "-config").replace("-ai-dev", "-config"),
    )
    team_name = req.get("team_name", instance_name)
    image_repository = req.get("image_repository", f"quay.io/pending-konflux-tenant/{instance_name}")
    image_tag = req.get("image_tag", "pending-konflux-build")
    workflow = req.get("workflow", "jira-sprint")
    agent_dir = root / "instance" / config_name / "agent"
    if not agent_dir.resolve().is_relative_to(root.resolve()):
        raise ValueError(f"config_name escapes base directory: {config_name!r}")
    agent_dir.mkdir(parents=True, exist_ok=True)

    (root / ".gitmodules").write_text(_gen_gitmodules())

    setup_tpl = env.get_template("setup.sh.j2")
    (root / "setup.sh").write_text(setup_tpl.render(instance_name=instance_name))
    os.chmod(root / "setup.sh", 0o755)

    readme_tpl = env.get_template("readme.md.j2")
    (root / "README.md").write_text(
        readme_tpl.render(
            instance_name=instance_name,
            team_name=team_name,
            config_name=config_name,
            image_repository=image_repository,
            image_tag=image_tag,
            workflow=workflow,
        )
    )

    (agent_dir / "instance.yaml").write_text(_build_profile(req))
    (agent_dir / "mcp.json").write_text(_gen_mcp_json())
    agents_tpl = env.get_template("agents.md.j2")
    (agent_dir / "AGENTS.md").write_text(
        agents_tpl.render(
            instance_name=instance_name,
            repos=req.get("repos", []),
            tech_stacks=req.get("tech_stacks", []),
        )
    )

    skills_dir = agent_dir / "skills"
    skills_dir.mkdir(parents=True, exist_ok=True)
    (skills_dir / ".gitkeep").touch()

    repos = req.get("repos", [])
    project_repos = _build_project_repos(repos)
    (agent_dir / "project-repos.json").write_text(json.dumps(project_repos, indent=2) + "\n")

    tech_stacks = req.get("tech_stacks", [])
    personas_seen = set()
    for ts in tech_stacks:
        for persona in ts.get("personas", []):
            if persona not in personas_seen:
                personas_seen.add(persona)
                persona_dir = agent_dir / "personas" / persona
                if not persona_dir.resolve().is_relative_to(root.resolve()):
                    raise ValueError(f"persona escapes base directory: {persona!r}")
                persona_dir.mkdir(parents=True, exist_ok=True)
                template = PERSONA_TEMPLATES.get(persona, f"{persona} persona.\n")
                (persona_dir / "prompt.md").write_text(template)
                stub_mcp = {"mcpServers": {}}
                (persona_dir / "mcp.json").write_text(json.dumps(stub_mcp, indent=2) + "\n")

    if not personas_seen:
        persona_dir = agent_dir / "personas" / "default"
        persona_dir.mkdir(parents=True, exist_ok=True)
        (persona_dir / "prompt.md").write_text("Default persona. Adapt to the repo's conventions.\n")
        stub_mcp = {"mcpServers": {}}
        (persona_dir / "mcp.json").write_text(json.dumps(stub_mcp, indent=2) + "\n")

    repo_url = req.get("repo_url", "")
    if not repo_url:
        github_org = req.get("github_org", "")
        repo_url = f"https://github.com/{github_org}/{instance_name}" if github_org else ""

    result_extra = {}
    if repo_url:
        manifest = {
            "repos": [
                {
                    "name": instance_name,
                    "upstream": repo_url,
                    "host": "github",
                }
            ]
        }
        (root / "fork-manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
        result_extra["fork_manifest"] = str(root / "fork-manifest.json")
    else:
        print("WARNING: No repo_url or github_org provided — skipping fork-manifest.json", file=sys.stderr)

    files = sorted(str(p.relative_to(root)) for p in root.rglob("*") if p.is_file())
    return {
        "output_dir": str(root),
        "files": files,
        **result_extra,
    }


def main():
    validate_only = "--validate-only" in sys.argv
    stdin_mode = "--stdin" in sys.argv
    args = [a for a in sys.argv[1:] if a not in ("--validate-only", "--stdin")]

    if stdin_mode:
        expected_args = 0 if validate_only else 1
        if len(args) != expected_args:
            usage = (
                "generate_instance.py --stdin --validate-only"
                if validate_only
                else "generate_instance.py --stdin <output_dir>"
            )
            print(f"Usage: {usage} <<'JSON'", file=sys.stderr)
            sys.exit(1)
        raw_requirements = sys.stdin.read()
        output_dir = None if validate_only else args[0]
    else:
        expected_args = 1 if validate_only else 2
        if len(args) != expected_args:
            usage = (
                "generate_instance.py --validate-only '<json_requirements>'"
                if validate_only
                else "generate_instance.py '<json_requirements>' <output_dir>"
            )
            print(f"Usage: {usage}", file=sys.stderr)
            sys.exit(1)
        raw_requirements = args[0]
        output_dir = None if validate_only else args[1]

    try:
        req = json.loads(raw_requirements)
    except json.JSONDecodeError as e:
        print(json.dumps({"error": f"Invalid JSON: {e}"}))
        sys.exit(1)

    try:
        _validate_input(req)
    except (jsonschema.ValidationError, ValueError) as e:
        message = e.message if isinstance(e, jsonschema.ValidationError) else str(e)
        print(json.dumps({"error": f"Input validation failed: {message}"}))
        sys.exit(1)

    if validate_only:
        with tempfile.TemporaryDirectory() as tmpdir:
            try:
                generate(req, tmpdir)
            except Exception as e:
                print(json.dumps({"error": f"Template rendering failed: {e}"}))
                sys.exit(1)
            errors = validate_output(tmpdir)
        if errors:
            print(json.dumps({"valid": False, "errors": errors}, indent=2))
            sys.exit(1)
        print(json.dumps({"valid": True, "errors": []}))
        sys.exit(0)

    result = generate(req, output_dir)

    errors = validate_output(output_dir)
    if errors:
        print(json.dumps({"error": "Generated output validation failed", "errors": errors}, indent=2))
        sys.exit(1)

    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
