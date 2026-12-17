---
name: generate-instance
description: >
  Generate dispatcher-managed instance scaffolding with native OpenCode profile,
  registered workflow preflights, and Tier-2 secret references.
when_to_use: >
  During onboarding scaffolding after requirements and target repositories are
  approved. The generator does not provision secrets or publish the runner image.
user-invocable: true
allowed-tools:
  - "Bash(python3 .claude/skills/generate-instance/generate_instance.py *)"
  - Read
---

```bash
python3 .claude/skills/generate-instance/generate_instance.py --stdin <output_dir> 2>&1 <<'REHOR_INSTANCE_REQUIREMENTS'
<json_requirements>
REHOR_INSTANCE_REQUIREMENTS
```

Use the same here-document with `--stdin --validate-only` to exercise input validation and template rendering without writing files. This checks a temporary output only; inspect and validate the actual generated tree before review or publication. Stdin mode avoids shell quoting failures for `${{ secret('name', 'key') }}` references.

## Profile contract

The generator creates `instance/<config_name>/agent/instance.yaml` for a dispatcher-managed OpenCode runner. It always sets:

- `runtime: opencode`
- `env.BOT_EXECUTION_ENGINE: coordinator`
- a stable `env.BOT_INSTANCE_ID`
- an explicit provider and runner image repository/tag
- required registered Jira and PR/MR preflights for the selected workflow
- `envs: []` when no optional runner presets were requested

The default image repository and tag are `quay.io/pending-konflux-tenant/<instance_name>` and `pending-konflux-build`. They are deliberate Phase 2 placeholders, not deployable image references. Replace both with the actual Konflux image repository and released tag before dispatcher enrollment or any deployment-readiness claim.

Requirements can provide `provider`, optional `model`, `image_repository`, `image_tag`, `instance_id`, `schedule`, `sandbox_env`, and additional `preflights`. The `jira-kanban` workflow requires `jira_project`. Workflow preflights are generated automatically; additional entries must reference preflights already registered in the dispatcher.

## Tier-2 secrets

`sandbox_env` maps runner environment names to non-secret literals or dispatcher secret references:

```json
{
  "sandbox_env": {
    "SLACK_WEBHOOK_URL": "${{ secret('team-agent-slack', 'url') }}"
  }
}
```

Credential-shaped names (`TOKEN`, `SECRET`, `PASSWORD`, `CREDENTIAL`, `API_KEY`, `WEBHOOK`) reject literal values. References accept only literal quoted Secret names and keys; this generator does not provision or verify Kubernetes Secrets. Before using one, confirm the target Secret is ESO-synced, labeled `rehor.dev/secret-tier: "2"`, the dispatcher supports rendering, and dispatcher RBAC grants `get` on that Secret only. Never put secret values, Vault paths, Tier-1 credentials, or unresolved secret placeholders in generated files. Tier-2 references in extra preflight `with` values are also supported, but only for registered checks whose schemas and implementations were reviewed for value leakage.

See [`dispatcher-secrets.md`](../../../../../docs/dispatcher-secrets.md) and [`instance-config.md`](../../../../../docs/presets/instance-config.md) for the full contract.

## Requirements JSON example

```json
{
  "instance_name": "my-team-agent-dev",
  "config_name": "my-team-config",
  "team_name": "My Team",
  "instance_id": "my-team-agent",
  "workflow": "jira-sprint",
  "bot_label": "rehor-ai-my-team",
  "envs": ["node"],
  "repos": [
    {
      "name": "my-frontend",
      "url": "https://github.com/MyOrg/my-frontend.git",
      "host": "github"
    }
  ],
  "schedule": {
    "triggers": [
      {
        "timezone": "America/New_York",
        "start": "0 9 * * 1-5",
        "end": "0 18 * * 1-5"
      }
    ]
  },
  "repo_url": "https://github.com/MyOrg/my-team-agent-dev",
  "target_branch": "main"
}
```

## Generated files

```text
<output_dir>/
├── .gitmodules
├── README.md
├── fork-manifest.json
├── setup.sh
└── instance/
    └── <config_name>/
        └── agent/
            ├── AGENTS.md
            ├── instance.yaml
            ├── mcp.json
            ├── project-repos.json
            ├── personas/
            └── skills/
```

No legacy `deploy/template.yaml`, KEDA Deployment template, or generated `CLAUDE.md` is written. The output JSON lists all generated paths and, when supplied, the fork manifest path.

The generated `.gitmodules` declares `dev-bot`, but this file-copy generator cannot create a Git gitlink. After copying scaffolding into the runner repository, add `dev-bot` at the exact verified commit used by the onboarding runner and commit the gitlink. Do not follow remote `master` or use `git submodule update --remote`.

## Validation

- Inspect the actual `instance.yaml`, `AGENTS.md`, `mcp.json`, and `project-repos.json`.
- Parse generated YAML/JSON and verify the profile path equals `instance/<config_name>`.
- Verify workflow, provider/model, image reference, unique instance ID, coordinator runtime, and registered preflights.
- Verify Tier-2 references use only provisioned Secret names/keys and contain no secret values or Vault paths.
- Update placeholder image repository/tag after Konflux produces the runner image; do not enroll the placeholder profile.
- Rerun generation with identical inputs and compare final artifacts before claiming idempotence.
- Build the runner from the repository root with `docker build -f dev-bot/Dockerfile.runner -t <runner-image>:<tag> .`. Konflux pipeline files are added after Component registration.

## Input safety

The schema rejects unknown properties and path traversal. Repo, profile, and persona paths must remain inside the generated tree. Keep `config_name`, profile image details, and `BOT_CONFIG_PATH` consistent across onboarding phases.
