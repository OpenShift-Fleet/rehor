"""Configuration loading for the dev bot."""

from __future__ import annotations

import json
import logging
import os
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path

import yaml

from .constants import _DEFAULT_COOLDOWN_SECONDS

logger = logging.getLogger(__name__)

OPEN_CODE_MCP_URL_ENVIRONMENT = "JIRA_MCP_URL"

DEFAULT_RUNTIME_ID = "claude"
DEFAULT_PROVIDER_ID = "vertex"
DEFAULT_OPENCODE_PROVIDER_ID = "rehor-openai"
DEFAULT_OPENCODE_MODEL = "gpt-6-luna"
OPENCODE_RUNTIME_ID = "opencode"
SUPPORTED_RUNTIME_IDS = frozenset({DEFAULT_RUNTIME_ID, OPENCODE_RUNTIME_ID})
SUPPORTED_PROVIDER_IDS = frozenset({DEFAULT_PROVIDER_ID, "rehor-openai", "rehor-openai-chat"})


def default_provider_for_runtime(runtime: str) -> str:
    if runtime == OPENCODE_RUNTIME_ID:
        return DEFAULT_OPENCODE_PROVIDER_ID
    return DEFAULT_PROVIDER_ID


@dataclass
class Config:
    model: str
    # max_turns is only used by the legacy bot/agent.py direct-agent path; the
    # coordinator enforces a per-cycle USD cost budget instead (budget_usd).
    max_turns: int
    interval: int
    idle_interval: int
    cycle_timeout: int
    board_key: str
    idle_reminder_cooldown_seconds: int = _DEFAULT_COOLDOWN_SECONDS
    opencode_model: str = DEFAULT_OPENCODE_MODEL
    model_tiers: dict[str, str] = field(default_factory=dict)
    opencode_max_tool_calls: int = 200
    budget_usd: float = 5.0


def _nonempty_model(value: object) -> str | None:
    """Return stripped string if non-empty, otherwise None."""
    if not isinstance(value, str):
        return None
    stripped = value.strip()
    return stripped or None


def _load_model_tiers(raw_tiers: object) -> dict[str, str]:
    """Parse claude.modelTiers dict, dropping empty or non-string entries with warnings."""
    logger = logging.getLogger(__name__)
    if not isinstance(raw_tiers, dict):
        return {}
    tiers: dict[str, str] = {}
    for tier, model in raw_tiers.items():
        if not isinstance(tier, str) or not tier.strip():
            continue
        cleaned_tier = tier.strip()
        cleaned_model = _nonempty_model(model)
        if cleaned_model:
            tiers[cleaned_tier] = cleaned_model
        else:
            logger.warning("Dropping invalid or empty model for tier '%s' in claude.modelTiers", tier)
    return tiers


@dataclass
class InstanceConfig:
    """Per-instance preset selection from instance.yaml or env var fallback."""

    workflow: str = "jira-sprint"
    source: str = "jira"
    envs: list[str] | None = None  # None = all available, [] = none
    claude_md_strategy: str = "ignore"  # replace / append / ignore
    idle_cycle_limit: int = 0  # 0 = feature disabled
    cycle_timeout_seconds: int | None = None  # None = config.json claude.cycleTimeoutSeconds
    model: str | None = None
    runtime: str = DEFAULT_RUNTIME_ID
    provider: str = DEFAULT_PROVIDER_ID

    @classmethod
    def from_yaml(cls, path: Path) -> InstanceConfig:
        with open(path) as f:
            data = yaml.safe_load(f) or {}
        claude_md = data.get("claude_md")
        strategy = claude_md.get("strategy", "ignore") if isinstance(claude_md, dict) else "ignore"
        runtime = (
            _nonempty_model(data.get("runtime")) or _nonempty_model(os.environ.get("BOT_RUNTIME")) or DEFAULT_RUNTIME_ID
        )
        provider = (
            _nonempty_model(data.get("provider"))
            or _nonempty_model(os.environ.get("BOT_PROVIDER"))
            or default_provider_for_runtime(runtime)
        )
        return cls(
            workflow=data.get("workflow", "jira-sprint"),
            source=data.get("source", "jira"),
            envs=data.get("envs"),
            claude_md_strategy=strategy,
            idle_cycle_limit=int(data.get("idle_cycle_limit", 0)),
            cycle_timeout_seconds=data.get("cycle_timeout_seconds"),
            model=_nonempty_model(data.get("model")),
            runtime=runtime,
            provider=provider,
        )

    @classmethod
    def from_env(cls) -> InstanceConfig:
        workflow = os.environ.get("BOT_WORKFLOW_PRESET", "jira-sprint")
        envs_str = os.environ.get("BOT_ENV_PRESETS")
        envs: list[str] | None = None
        if envs_str is not None:
            envs = [e.strip() for e in envs_str.split(",") if e.strip()]
        model = _nonempty_model(os.environ.get("BOT_MODEL"))
        runtime = _nonempty_model(os.environ.get("BOT_RUNTIME")) or DEFAULT_RUNTIME_ID
        provider = _nonempty_model(os.environ.get("BOT_PROVIDER")) or default_provider_for_runtime(runtime)
        return cls(workflow=workflow, envs=envs, model=model, runtime=runtime, provider=provider)


def load_instance_config(remote_agent_dir: Path | None) -> InstanceConfig:
    """Load instance.yaml from remote config, or fall back to env vars/defaults."""
    logger = logging.getLogger(__name__)
    if remote_agent_dir:
        yaml_path = remote_agent_dir / "instance.yaml"
        if yaml_path.is_file():
            ic = InstanceConfig.from_yaml(yaml_path)
            if ic.model is None and (env_model := _nonempty_model(os.environ.get("BOT_MODEL"))):
                ic.model = env_model
            logger.info(
                "Loaded instance.yaml: workflow=%s, source=%s, envs=%s, runtime=%s, provider=%s, model=%s, "
                "cycle_timeout=%s",
                ic.workflow,
                ic.source,
                ic.envs,
                ic.runtime,
                ic.provider,
                ic.model,
                ic.cycle_timeout_seconds,
            )
            return ic

    ic = InstanceConfig.from_env()
    logger.info(
        "No instance.yaml — env/defaults: workflow=%s, envs=%s, runtime=%s, provider=%s, model=%s",
        ic.workflow,
        ic.envs,
        ic.runtime,
        ic.provider,
        ic.model,
    )
    return ic


def _valid_cycle_timeout(value: object) -> bool:
    """cycle_timeout_seconds must be a positive int; YAML bools, strings, and floats are invalid."""
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def apply_cycle_timeout_override(config: Config, instance_config: InstanceConfig) -> None:
    """Override the global cycle timeout with instance.yaml ``cycle_timeout_seconds``.

    Effective timeout precedence: instance.yaml ``cycle_timeout_seconds``,
    then config.json ``claude.cycleTimeoutSeconds`` (loaded into
    ``config.cycle_timeout``). ``validate_instance_config`` rejects invalid
    values at startup; the guard here also protects the per-cycle reload in
    run.py, which does not re-run full instance validation.
    """
    logger = logging.getLogger(__name__)
    value = instance_config.cycle_timeout_seconds
    if value is None:
        return
    if not _valid_cycle_timeout(value):
        logger.error("Ignoring invalid cycle_timeout_seconds=%r — must be a positive integer", value)
        return
    logger.info("Cycle timeout: %ds (source=instance)", value)
    config.cycle_timeout = value


def resolve_workflow_dir(
    script_dir: Path,
    workflow: str,
    remote_agent_dir: Path | None = None,
) -> Path:
    """Resolve workflow directory. './' prefix = relative to remote agent dir."""
    if workflow.startswith("./"):
        if remote_agent_dir is None:
            raise SystemExit(f"Workflow '{workflow}' uses relative path but no remote config available")
        return remote_agent_dir / workflow[2:]
    return script_dir / "presets" / "workflows" / workflow


def resolve_active_envs(script_dir: Path, instance_config: InstanceConfig) -> list[str]:
    """Resolve which env presets are active. None = all available."""
    if instance_config.envs is not None:
        return list(instance_config.envs)
    envs_dir = script_dir / "presets" / "envs"
    if not envs_dir.is_dir():
        return []
    return sorted(d.name for d in envs_dir.iterdir() if d.is_dir() and d.name != ".gitkeep")


_ENV_VAR_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
# The profile `env`/`preflight.env` category contract, mirroring the
# dispatcher's instance-variable validation: nonsecret BOT_* names only.
_PROFILE_ENV_NAME = re.compile(r"^BOT_[A-Z0-9_]+$")
_SECRET_NAME = re.compile(r"(?:TOKEN|SECRET|PASSWORD|CREDENTIAL|API_KEY)")
# Deployment-owned memory route: the dispatcher forces its own value and
# never lets a profile redirect it; literal delivery mirrors that.
_PROFILE_LITERAL_EXCLUDED = frozenset({"BOT_MEMORY_URL"})


def _manifest_env_names(requires: object, origin: str) -> set[str]:
    """Collect requires.env_vars and optional_env_vars names from a manifest.

    Names only — values are never read here; the coordinator reads values from
    its own process environment. An entry that is not a valid environment
    variable name can never be set or forwarded, so it fails loudly instead
    of being quietly omitted.
    """
    names: set[str] = set()
    if not isinstance(requires, dict):
        return names
    for key in ("env_vars", "optional_env_vars"):
        values = requires.get(key)
        if not isinstance(values, list):
            continue
        for var in values:
            if isinstance(var, str) and _ENV_VAR_NAME.fullmatch(var):
                names.add(var)
            else:
                raise ValueError(f"{origin} declares invalid env var name {var!r} in {key}")
    return names


def workflow_declared_env_names(
    script_dir: Path,
    instance_config: InstanceConfig,
    remote_agent_dir: Path | None = None,
) -> set[str]:
    """Env var names the selected workflow manifest declares (required or optional)."""
    manifest = load_manifest(script_dir, instance_config.workflow, remote_agent_dir)
    if not isinstance(manifest, dict):
        return set()
    return _manifest_env_names(manifest.get("requires"), f"workflow '{instance_config.workflow}'")


def active_env_declared_env_names(script_dir: Path, active_envs: list[str]) -> set[str]:
    """Env var names the active env preset manifests declare (required or optional)."""
    names: set[str] = set()
    for env_name in active_envs:
        manifest_path = script_dir / "presets" / "envs" / env_name / "manifest.yaml"
        if not manifest_path.is_file():
            continue
        with open(manifest_path) as f:
            manifest = yaml.safe_load(f) or {}
        if isinstance(manifest, dict):
            names |= _manifest_env_names(manifest.get("requires"), f"env preset '{env_name}'")
    return names


def profile_declared_env_names(
    remote_agent_dir: Path | None,
) -> tuple[set[str], set[str], dict[str, str]]:
    """Env var names and nonsecret literals the selected profile declares.

    Returns ``(env_names, sandbox_env_names, env_literals)``: env_names covers
    the ``env`` category (or legacy ``preflight.env``), sandbox_env_names covers
    ``sandbox.env`` (the dispatcher's tier-2 render channel, names only), and
    env_literals carries the env category's validated nonsecret BOT_* literal
    values for fallback delivery when the runner environment lacks them.

    The env/preflight.env category follows the dispatcher's instance-variable
    contract (nonsecret BOT_* names with non-empty string values); violations
    fail loudly instead of being quietly dropped, as do malformed categories
    and the env/preflight.env combination. Sandbox secret references never
    enter env_literals.
    """
    if remote_agent_dir is None:
        return set(), set(), {}
    path = remote_agent_dir / "instance.yaml"
    if not path.is_file():
        return set(), set(), {}
    with open(path) as f:
        data = yaml.safe_load(f) or {}
    if not isinstance(data, dict):
        return set(), set(), {}

    env_category = data.get("env")
    legacy = data.get("preflight")
    if env_category is not None and legacy is not None:
        raise ValueError("instance.yaml uses both env and preflight.env; use one")
    source: object = env_category
    if legacy is not None:
        if not isinstance(legacy, dict) or set(legacy) != {"env"}:
            raise ValueError("instance.yaml preflight category must contain only env")
        source = legacy["env"]

    env_names: set[str] = set()
    env_literals: dict[str, str] = {}
    if source is not None:
        if not isinstance(source, dict):
            raise ValueError("instance.yaml env category must be a mapping")
        for name, value in source.items():
            if not isinstance(name, str) or not _PROFILE_ENV_NAME.fullmatch(name):
                raise ValueError(
                    f"instance.yaml env declares invalid name {name!r}; the category allows nonsecret BOT_* names only"
                )
            if not isinstance(value, str) or not value:
                raise ValueError(f"instance.yaml env declares empty value for {name}")
            if _SECRET_NAME.search(name):
                raise ValueError(
                    f"instance.yaml env declares secret-bearing name {name}; "
                    "use sandbox.env for explicitly authorized secret delivery"
                )
            env_names.add(name)
            if name in _PROFILE_LITERAL_EXCLUDED:
                # Mirrors the dispatcher: the deployment owns this route and
                # a profile value never overrides or supplies it.
                logger.info("Not delivering profile literal for deployment-owned %s", name)
            else:
                env_literals[name] = value

    sandbox_names: set[str] = set()
    sandbox = data.get("sandbox")
    if sandbox is not None:
        if not isinstance(sandbox, dict):
            raise ValueError("instance.yaml sandbox category must be a mapping")
        sandbox_env = sandbox.get("env")
        if sandbox_env is not None:
            if not isinstance(sandbox_env, dict):
                raise ValueError("instance.yaml sandbox.env must be a mapping")
            for name in sandbox_env:
                if not isinstance(name, str) or not _ENV_VAR_NAME.fullmatch(name):
                    raise ValueError(f"instance.yaml sandbox.env declares invalid name {name!r}")
                sandbox_names.add(name)
    return env_names, sandbox_names, env_literals


def declared_environment_names(
    script_dir: Path,
    instance_config: InstanceConfig,
    remote_agent_dir: Path | None = None,
) -> tuple[list[str], list[str], dict[str, str]]:
    """Names and nonsecret literals the selected agent's configuration declares.

    Returns ``(declared, declared_sandbox, declared_literals)``: sorted,
    deduplicated name lists for the manifest/profile declarations and the
    sandbox.env tier-2 channel, plus the env category's validated nonsecret
    literal values for fallback delivery. Apart from those nonsecret
    literals, only names cross this boundary — never values.
    """
    declared = workflow_declared_env_names(script_dir, instance_config, remote_agent_dir)
    declared |= active_env_declared_env_names(script_dir, resolve_active_envs(script_dir, instance_config))
    env_names, sandbox_names, env_literals = profile_declared_env_names(remote_agent_dir)
    declared |= env_names
    return sorted(declared), sorted(sandbox_names), env_literals


def validate_runtime_provider_selection(runtime: str, provider: str) -> list[str]:
    """Return configuration errors for a runtime/provider pair.

    The selection is deliberately validated at the Python/coordinator boundary
    so a canary cannot silently fall back to an unrelated provider. The
    TypeScript Claude adapter currently supports Vertex; OpenCode supports the
    Vertex route, native OpenAI Responses, and OpenAI-compatible Chat Completions.
    """
    errors: list[str] = []
    if runtime not in SUPPORTED_RUNTIME_IDS:
        errors.append(
            f"Unsupported runtime '{runtime}'. Supported runtimes: {', '.join(sorted(SUPPORTED_RUNTIME_IDS))}"
        )
    if provider not in SUPPORTED_PROVIDER_IDS:
        errors.append(
            f"Unsupported provider '{provider}'. Supported providers: {', '.join(sorted(SUPPORTED_PROVIDER_IDS))}"
        )
    if runtime == DEFAULT_RUNTIME_ID and provider != DEFAULT_PROVIDER_ID:
        errors.append(
            f"Runtime '{DEFAULT_RUNTIME_ID}' supports provider '{DEFAULT_PROVIDER_ID}' only; got '{provider}'"
        )
    return errors


def validate_instance_config(
    script_dir: Path,
    instance_config: InstanceConfig,
    remote_agent_dir: Path | None = None,
) -> None:
    """Validate instance config references exist. FATAL on invalid selection/workflow, WARNING on missing env."""
    logger = logging.getLogger(__name__)

    selection_errors = validate_runtime_provider_selection(instance_config.runtime, instance_config.provider)
    if selection_errors:
        for error in selection_errors:
            logger.error("FATAL: %s", error)
        logger.error("Runtime/provider selection validation failed. Check instance.yaml or deployment env.")
        sys.exit(1)

    cycle_timeout = instance_config.cycle_timeout_seconds
    if cycle_timeout is not None and not _valid_cycle_timeout(cycle_timeout):
        logger.error("FATAL: cycle_timeout_seconds must be a positive integer, got %r", cycle_timeout)
        sys.exit(1)

    wf_dir = resolve_workflow_dir(script_dir, instance_config.workflow, remote_agent_dir)
    if not wf_dir.is_dir():
        logger.error("FATAL: Workflow preset '%s' not found at %s", instance_config.workflow, wf_dir)
        sys.exit(1)

    presets = script_dir / "presets"
    if instance_config.envs is not None:
        for env in instance_config.envs:
            env_dir = presets / "envs" / env
            if not env_dir.is_dir():
                logger.warning("Env preset '%s' not found — skipping", env)

    active = resolve_active_envs(script_dir, instance_config)
    for env_name in active:
        manifest_path = presets / "envs" / env_name / "manifest.yaml"
        if not manifest_path.is_file():
            continue
        with open(manifest_path) as f:
            manifest = yaml.safe_load(f) or {}
        requires = manifest.get("requires", {})
        for var in requires.get("env_vars", []):
            if not os.environ.get(var):
                logger.warning("Env preset '%s' requires '%s' (not set)", env_name, var)

    logger.info("Instance config validated: workflow=%s, envs=%s", instance_config.workflow, active)


def load_config(script_dir: Path) -> Config:
    """Load bot configuration from config.json."""
    with open(script_dir / "config.json") as f:
        raw = json.load(f)
    claude_cfg = raw.get("claude", {})
    opencode_cfg = raw.get("opencode", {})
    opencode_model = _nonempty_model(opencode_cfg.get("model")) if isinstance(opencode_cfg, dict) else None
    opencode_max_tool_calls = opencode_cfg.get("maxToolCalls", 200) if isinstance(opencode_cfg, dict) else 200
    if type(opencode_max_tool_calls) is not int or opencode_max_tool_calls <= 0:
        raise ValueError("opencode.maxToolCalls must be a positive integer")
    if budget_override := os.environ.get("REHOR_OPENCODE_MAX_TOOL_CALLS"):
        if not re.fullmatch(r"[0-9]+", budget_override) or int(budget_override, 10) <= 0:
            raise ValueError("REHOR_OPENCODE_MAX_TOOL_CALLS must be a positive base-10 integer")
        opencode_max_tool_calls = int(budget_override, 10)
    return Config(
        model=claude_cfg["model"],
        opencode_model=opencode_model or DEFAULT_OPENCODE_MODEL,
        opencode_max_tool_calls=opencode_max_tool_calls,
        max_turns=claude_cfg["maxTurns"],
        interval=raw["polling"]["intervalSeconds"],
        idle_interval=raw["polling"].get("idleIntervalSeconds", 300),
        cycle_timeout=claude_cfg.get("cycleTimeoutSeconds", 3600),
        board_key=raw["jira"]["boardKey"],
        idle_reminder_cooldown_seconds=raw["polling"].get("idleReminderCooldownSeconds", _DEFAULT_COOLDOWN_SECONDS),
        model_tiers=_load_model_tiers(claude_cfg.get("modelTiers")),
        budget_usd=float(claude_cfg.get("budgetUsd", 5.0)),
    )


def load_mcp_servers(
    script_dir: Path,
    *,
    resolve_env: bool = True,
    include_project: bool = False,
) -> dict:
    """Load the complete merged MCP configuration for each runtime.

    Claude Code can discover the project-level ``.mcp.json`` itself, but the
    provider-neutral coordinator cannot rely on that ambient discovery. The
    OpenCode bridge opts into ``include_project=True`` so it receives the
    protected project servers explicitly; the legacy default remains unchanged.

    ``resolve_env=False`` preserves ``${VAR}`` references for the OpenCode
    renderer; the resolved default remains for the legacy Claude path.
    """
    servers: dict = {}

    # Bot-specific MCP servers (e.g. mcp-atlassian — kept separate from
    # .mcp.json so it doesn't interfere with local dev sessions)
    bot_mcp = script_dir / "bot" / "mcp.json"
    if bot_mcp.exists():
        with open(bot_mcp) as f:
            data = json.load(f)
        for name, cfg in data.get("mcpServers", {}).items():
            servers[name] = _resolve_env_vars(cfg, resolve=resolve_env)

    merged_mcp = script_dir / "data" / "merged-mcp.json"
    if merged_mcp.exists():
        with open(merged_mcp) as f:
            data = json.load(f)
        for name, cfg in data.get("mcpServers", {}).items():
            if name not in servers:
                servers[name] = _resolve_env_vars(cfg, resolve=resolve_env)

    for mcp_file in sorted(script_dir.glob("personas/*/mcp.json")):
        with open(mcp_file) as f:
            data = json.load(f)
        for name, cfg in data.get("mcpServers", {}).items():
            servers[name] = _resolve_env_vars(cfg, resolve=resolve_env)

    # Project-level servers are protected by the merge contract and must win
    # over optional persona definitions. This explicit result is consumed by
    # the OpenCode renderer; Claude's project discovery remains compatible.
    root_mcp = script_dir / ".mcp.json"
    # Validate project discovery too, even when Claude loads it itself.
    if root_mcp.exists():
        with open(root_mcp) as f:
            data = json.load(f)
        for name, cfg in data.get("mcpServers", {}).items():
            resolved = _resolve_env_vars(cfg, resolve=resolve_env)
            if include_project:
                servers[name] = resolved
    return servers


def discover_optional_mcp_servers(script_dir: Path) -> list[str]:
    """Return MCP servers supplied by optional persona and environment layers."""
    names: set[str] = set()

    for mcp_file in sorted(script_dir.glob("personas/*/mcp.json")):
        with open(mcp_file) as f:
            data = json.load(f)
        servers = data.get("mcpServers", {})
        if isinstance(servers, dict):
            names.update(name for name in servers if isinstance(name, str))

    # Environment manifests declare MCP servers under provides.mcp_servers.
    # Every env counts, not only the active ones: ALLOWED_TOOLS lists their
    # wildcards for all instances, so an instance without the env must skip
    # them rather than fail OpenCode config validation.
    for manifest in sorted(script_dir.glob("presets/envs/*/manifest.yaml")):
        names.update(_manifest_mcp_server_names(manifest))

    return sorted(names)


def _manifest_mcp_server_names(path: Path) -> set[str]:
    if not path.is_file():
        return set()
    with open(path) as f:
        manifest = yaml.safe_load(f) or {}
    provided = manifest.get("provides", {}).get("mcp_servers", {})
    if isinstance(provided, dict):
        return {name for name in provided if isinstance(name, str)}
    if isinstance(provided, list):
        return {name for name in provided if isinstance(name, str)}
    return set()


def _resolve_env_vars(obj, *, resolve: bool = True):
    """Validate reserved credentials before optionally resolving MCP references.

    This lets us remove secrets from os.environ before starting the agent
    while still passing them to MCP servers via resolved literal values.
    """
    if isinstance(obj, str):
        if re.search(r"\$\{(?:env:)?UPLOAD_MEMORY_PASSWORD\}", obj):
            raise ValueError("UPLOAD_MEMORY_PASSWORD is reserved for trusted preflight, not MCP configuration")
        return re.sub(r"\$\{(\w+)\}", lambda m: os.environ.get(m.group(1), ""), obj) if resolve else obj
    if isinstance(obj, dict):
        if "UPLOAD_MEMORY_PASSWORD" in obj:
            raise ValueError("UPLOAD_MEMORY_PASSWORD is reserved for trusted preflight, not MCP configuration")
        return {k: _resolve_env_vars(v, resolve=resolve) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_resolve_env_vars(v, resolve=resolve) for v in obj]
    return obj


def load_manifest(
    script_dir: Path,
    workflow: str,
    remote_agent_dir: Path | None = None,
) -> dict | None:
    """Load manifest.yaml for a workflow preset. Returns None if not found."""
    path = resolve_workflow_dir(script_dir, workflow, remote_agent_dir) / "manifest.yaml"
    if not path.is_file():
        return None
    with open(path) as f:
        return yaml.safe_load(f)


def resolve_cycle_model(
    script_dir: Path,
    instance_config: InstanceConfig,
    global_config: Config,
    remote_agent_dir: Path | None = None,
) -> str:
    """Resolve the cycle model following override, workflow-tier, and runtime-default precedence:

    1. instance.yaml `model` (explicit pin)
    2. BOT_MODEL environment variable (deploy overlay, applied in load_instance_config)
    3. workflow manifest.yaml `model_tier` for Claude/Vertex; OpenCode/OpenAI routes reject it until separately mapped
    4. provider-specific global model (`claude.model` or `opencode.model`)

    Presets name a tier, not a model ID, so shared workflows stay provider-neutral;
    only deployment-owned config (instance.yaml, BOT_MODEL, config.json) carries IDs.
    """
    logger = logging.getLogger(__name__)
    if pinned := _nonempty_model(instance_config.model):
        logger.info("Resolved cycle model: %s (source=instance)", pinned)
        return pinned
    manifest = load_manifest(script_dir, instance_config.workflow, remote_agent_dir) or {}
    if tier := _nonempty_model(manifest.get("model_tier")):
        if instance_config.runtime == OPENCODE_RUNTIME_ID and instance_config.provider != "vertex":
            raise ValueError(
                f"Workflow '{instance_config.workflow}' requests model tier '{tier}', but OpenCode provider "
                f"'{instance_config.provider}' has no model-tier mapping; set an explicit model in instance.yaml "
                "or BOT_MODEL"
            )
        if pinned := global_config.model_tiers.get(tier):
            logger.info("Resolved cycle model: %s (source=workflow:%s tier=%s)", pinned, instance_config.workflow, tier)
            return pinned
        logger.error(
            "Workflow '%s' requests model tier '%s' not defined in config.json claude.modelTiers — using default",
            instance_config.workflow,
            tier,
        )
    if instance_config.runtime == OPENCODE_RUNTIME_ID and instance_config.provider == "rehor-openai-chat":
        raise ValueError(
            "OpenCode provider 'rehor-openai-chat' requires an explicit model; set model in instance.yaml or BOT_MODEL"
        )
    if instance_config.runtime == OPENCODE_RUNTIME_ID and instance_config.provider == "rehor-openai":
        logger.info("Resolved cycle model: %s (source=config.json opencode.model)", global_config.opencode_model)
        return global_config.opencode_model
    logger.info("Resolved cycle model: %s (source=config.json claude.model)", global_config.model)
    return global_config.model


def validate_manifest(
    script_dir: Path,
    workflow: str,
    mcp_servers: dict,
    remote_agent_dir: Path | None = None,
    model_tiers: dict[str, str] | None = None,
) -> None:
    """Validate workflow manifest requirements at startup.

    FATAL (sys.exit) on missing required MCP servers, env vars, or unknown model tier.
    WARNING on missing optional env vars or absent manifest.
    """
    logger = logging.getLogger(__name__)
    manifest = load_manifest(script_dir, workflow, remote_agent_dir)
    if manifest is None:
        logger.warning("No manifest.yaml for workflow '%s' — skipping validation", workflow)
        return

    requires = manifest.get("requires", {})
    errors: list[str] = []

    # Collect all available MCP server names: bot/mcp.json + merged + persona
    # servers are in `mcp_servers`; root .mcp.json (SDK-loaded) checked separately.
    available_servers = set(mcp_servers.keys())
    root_mcp = script_dir / ".mcp.json"
    if root_mcp.is_file():
        with open(root_mcp) as f:
            root_data = json.load(f)
        available_servers.update(root_data.get("mcpServers", {}).keys())

    for server in requires.get("mcp_servers", []):
        if server not in available_servers:
            errors.append(f"Required MCP server '{server}' not configured")

    for var in requires.get("env_vars", []):
        if not os.environ.get(var):
            errors.append(f"Required env var '{var}' not set")

    if model_tiers is not None and (tier := _nonempty_model(manifest.get("model_tier"))) and tier not in model_tiers:
        errors.append(f"Model tier '{tier}' not defined in config.json claude.modelTiers")

    if errors:
        for err in errors:
            logger.error("FATAL: %s", err)
        logger.error(
            "Workflow '%s' manifest validation failed — %d error(s). Check deployment config.",
            workflow,
            len(errors),
        )
        sys.exit(1)

    for var in requires.get("optional_env_vars", []):
        if not os.environ.get(var):
            logger.warning("Optional env var '%s' not set", var)

    logger.info("Manifest validation passed for workflow '%s'", workflow)


# Env vars that contain secrets and must be removed before starting
# the agent. MCP servers get resolved values; gh/glab use config files.
SECRET_ENV_VARS = [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GITLAB_TOKEN",
    "JIRA_API_TOKEN",
    "JIRA_MCP_TOKEN",
    "JIRA_USERNAME",
    "GPG_PRIVATE_KEY_B64",
    "GPG_SIGNING_KEY",
    "SSO_USERNAME",
    "SSO_PASSWORD",
    "REHOR_MODEL_PROXY_TOKEN",
]


# Git env vars that override gitconfig — must be removed so
# includeIf per-platform identity works correctly.
GIT_OVERRIDE_VARS = [
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
]


# Retained in the runner, never inherited by agent/tool subprocesses.
_preflight_secret_env: dict[str, str] = {}


def preflight_secret_env() -> dict[str, str]:
    """Credentials reserved for trusted preflight script subprocesses."""
    return dict(_preflight_secret_env)


def sanitize_env() -> None:
    """Remove secret and git-override env vars before starting the agent.

    Call this AFTER load_mcp_servers() (which resolves ${VAR} references)
    and after gh/glab auth setup (which writes tokens to config files).
    """
    ingestion_secret = os.environ.pop("UPLOAD_MEMORY_PASSWORD", None)
    if ingestion_secret:
        _preflight_secret_env["UPLOAD_MEMORY_PASSWORD"] = ingestion_secret
    for var in SECRET_ENV_VARS + GIT_OVERRIDE_VARS:
        os.environ.pop(var, None)


ALLOWED_TOOLS = [
    # Built-in tools
    "Edit",
    "Write",
    "Read",
    "Glob",
    "Grep",
    "Bash",
    "LSP",
    "Skill",
    # Jira MCP tools
    "mcp__mcp-atlassian__jira_search",
    "mcp__mcp-atlassian__jira_get_issue",
    "mcp__mcp-atlassian__jira_add_comment",
    "mcp__mcp-atlassian__jira_update_issue",
    "mcp__mcp-atlassian__jira_get_transitions",
    "mcp__mcp-atlassian__jira_transition_issue",
    "mcp__mcp-atlassian__jira_get_user_profile",
    "mcp__mcp-atlassian__jira_download_attachments",
    "mcp__mcp-atlassian__jira_get_agile_boards",
    "mcp__mcp-atlassian__jira_get_sprints_from_board",
    "mcp__mcp-atlassian__jira_add_issues_to_sprint",
    "mcp__mcp-atlassian__jira_create_issue",
    "mcp__mcp-atlassian__jira_create_issue_link",
    "mcp__mcp-atlassian__jira_get_field_options",
    # Wildcard MCP tools
    "mcp__hcc-patternfly-data-view__*",
    "mcp__chrome-devtools__*",
    "mcp__bot-memory__*",
]
