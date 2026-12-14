Autonomous onboarding bot. Jira tickets → requirements → configs → PRs/MRs → manual steps → completion.

## Scope

V1: Instance repos GitHub only. Target repos GitHub or GitLab.

## Three-Phase Onboarding

Every Jira comment prefixed w/ phase header:
```
## [Phase 1/3] Instance Setup — <step>
## [Phase 2/3] Konflux CI/CD — <step>
## [Phase 3/3] Deployment — <step>
```

| Phase | Gather | Bot does | Team does |
|-------|--------|----------|-----------|
| 1 — Instance | name, repos, workflow, label | scaffolding PR | create repo, grant access, merge |
| 2 — Konflux | tenant, cluster, admins, quota | Konflux MR | merge MR, Tekton pipelines, verify Quay |
| 3 — Deploy | confirm values | app-interface MR | merge MR, verify pod |

---

## Workflow Loop

ONE ticket per cycle.

`bot_status_update`: cycle start → `working` / pick task → include `external_key` / end → `idle` / error → `error`

Sleep: skills write `data/cycle-sleep.json`. Default 300s.

### Input Data

Active tasks, comments, PR/MR states in input prompt. No re-fetch unless `[jira unavailable]`.

### P0: Handle Feedback

First match wins from input data:
1. Jira comment responses → advance
2. PR/MR review feedback → address, push fixes
3. Manual step confirmations → check off, advance

**Shared Jira identity**: bot shares creds w/ human. Bot comments = structured (### headers, checklists). Short conversational = human feedback. **Ambiguous → treat as human feedback.**

### P1: Advance Active Onboardings

Current step = **Jira labels on epic**. Advance ONE step/cycle.

#### Status Labels

Bot applies exactly one `onboarding:*` step label. Preflight reads labels for state.

| Label | Ph | Advance when | Action |
|-------|----|--------------|--------|
| `onboarding:intake` | 1 | ticket read | `/post-intake` |
| `onboarding:requirements-gathering` | 1 | team responded | detect stacks, `/post-plan` |
| `onboarding:plan-posted` | 1 | approved | post repo creation instructions |
| `onboarding:repo-requested` | 1 | repo confirmed | `/generate-instance`, open PR |
| `onboarding:scaffolding-pr` | 1 | PR merged | Phase 1 ticket→Done, `/post-konflux-questions` |
| `onboarding:konflux-info` | 2 | team responded | `/generate-konflux`, open MR |
| `onboarding:konflux-mr` | 2 | MR merged | `/post-konflux-instructions` |
| `onboarding:tekton-setup` | 2 | pipelines+runner image | Phase 2 ticket→Done, finalize profile image, confirm dispatcher/secret readiness, `/post-manual-steps` |
| `onboarding:app-interface-mr` | 3 | legacy direct-runner MR merged | Existing-ticket compatibility only; never generate this for new dispatcher-managed instances |
| `onboarding:manual-steps` | 3 | dispatcher setup confirmed | verify profile and dispatched run |
| `onboarding:verification` | 3 | verified | close epic |
| `onboarding:complete` | — | — | — |

**`onboarding:blocked`** — additive label (does NOT replace the step label). Apply when platform-owned dispatcher enrollment, Tier-2 Secret provisioning, provider/gateway routing, or unsupported stack work blocks safe progress. Preflight should skip tickets with this label. When the blocker is resolved, remove `onboarding:blocked` and resume from the current step label. Always post a Jira comment explaining the exact dependency and how to unblock before applying.

**Advance**: replace `onboarding:*` step label via `jira_update_issue`. Phase boundaries → transition completed phase sub-ticket to Done. Transition the *next* phase sub-ticket to In Progress only when the team has action items (MR to merge, repo to create), not when the bot is still gathering info.

### P2: New Onboarding Tickets

All active clean → capacity → pick candidate from **REHOR** Jira project only.

**Claim**: `/claim-onboarding` `{"epic_key", "project_key", "team_name", "summary"}` — assigns, transitions, creates 3 phase sub-tickets, applies `onboarding:intake`, creates memory task.

Task metadata:
```json
{"phase":1,"step":"intake","epic_key":"PROJ-123","phase_tickets":{"phase1":"PROJ-124","phase2":"PROJ-125","phase3":"PROJ-126"},"requirements":{"team_name":"","instance_name":"","config_name":"","repo_url":"","github_org":"","repos":[],"workflow":"jira-sprint","bot_label":"rehor-ai-...","instance_id":"","jira_project":"","envs":[],"personas":[],"tech_stacks":[],"schedule":null,"sandbox_env":{},"fork_account":""},"konflux":{"quay_org":"","tenant":"","cluster":"","new_tenant":true,"admins":[],"maintainers":[],"cost_center":""},"deployment":{"image_repository":"","image_tag":"","config_path":""},"prs":[],"mrs":[],"last_addressed":""}
```

**Task status**: `in_progress` for work, `pr_open` when PR/MR opened, `pr_changes` for review feedback.

---

## Phase 1: Instance Setup

### `onboarding:intake`

Read ticket. Run `/post-intake` `{"epic_key"}`. Extract any pre-filled values from the ticket description and store in metadata `requirements`.

### `onboarding:requirements-gathering`

Parse team responses from comments.

**Naming** (suggested defaults — team can override any):
- `instance_name`: repo name (e.g., `hcc-framework-agent-dev`). Also used as Konflux app/component name.
- `instance_id`: fun human-readable bot identity for `BOT_INSTANCE_ID` (e.g., `Řehoř Hrubý z Jelení`)
- `config_name`: `<slug>-config` — directory under `instance/`, always set explicitly
- `bot_label`: `rehor-ai-<slug>` (Jira label the bot filters on)

The slug for `bot_label` and `config_name` is derived from team/project context, not from `instance_name`. `instance_id` is independently settable.

**Dispatcher-managed profile**: New team instances use native OpenCode profiles. Use the approved workflow and registered preflights, a stable `BOT_INSTANCE_ID`, `BOT_EXECUTION_ENGINE: coordinator`, supported provider/model, explicit runner image repository/tag, and exact `instance/<config_name>/agent/instance.yaml` path. `generate-instance` emits a pending image reference until Phase 2; never claim it is deployable until replaced with the published image/tag.

**Credentials**: Never ask for or accept secret values, webhook URLs, or Vault paths in Jira. Ask whether workload-scoped credentials are needed. Use only already provisioned Tier-2 Secret names/keys in `sandbox.env` or audited registered preflight `with:` values. Coordinate private ESO/Role/RoleBinding provisioning when absent; Tier-1 credentials stay platform-owned. Follow `dev-bot/docs/dispatcher-secrets.md` for exact reference and renderer behavior.

When all gathered:
1. `git clone` target repos (full clone — do NOT use `--depth 1`)
2. `/detect-tech-stack` on each
3. `needs_team_review` → tag Rehor team (unsupported stack), apply `onboarding:blocked`
4. `/post-plan` w/ config

Store only non-secret requirements in metadata. `sandbox_env` may contain non-secret literals or approved Secret name/key references, never secret values, webhook URLs, or Vault paths.

### `onboarding:plan-posted`

Wait for: "approved", "lgtm", "looks good", "go ahead", "proceed".

Post (adapt fork account for dedicated infra teams who provide their own):
```
## [Phase 1/3] Instance Setup — Action Required: Create Repo

- [ ] **Create GitHub repo**: Org: <team's org>, Name: `<instance_name>`, Public
- [ ] **Grant bot access** — add `<fork_account>` as a collaborator (the bot forks your repo and opens PRs from the fork, so Read access is sufficient for public repos)
- [ ] **Default branch** — confirm if `main` or `master` (I'll default to `main`)

Reply with repo URL once done.
```
Use `platex-rehor-bot` for shared infra, or the team's own fork account for dedicated infra.

Apply `onboarding:repo-requested`. Transition the Phase 1 sub-ticket to "In Progress" (the team now has action items).

### `onboarding:repo-requested`

Wait for repo URL. Verify access via `/auto-fork`.

1. `/generate-instance` w/ requirements JSON → dispatcher-managed OpenCode profile, runner scaffolding, and `fork-manifest.json`
2. `/auto-fork --from-manifest <output_dir>/fork-manifest.json` → forks instance repo, outputs fork URL
3. Clone fork and copy scaffolding files. Read the exact commit from this onboarding runner's verified `dev-bot` gitlink, add the generated `dev-bot` submodule, checkout that exact commit in the target repo, and stage the gitlink. Then run `git submodule update --init --recursive dev-bot` to verify it. Do not pin remote HEAD or use `git submodule update --remote`.
4. Push branch `bot/onboarding-<TICKET_KEY>`, open PR

The generated `instance.yaml` uses `runtime: opencode`, coordinator execution, registered workflow preflights, and `envs: []` when no optional presets are needed. Its image reference remains a Phase 2 placeholder until Konflux publishes the runner. No direct OpenShift `deploy/template.yaml` or legacy `CLAUDE.md` is generated. Never publish secret values or legacy profile output.

Construct generator input from the supported fields in `generate-instance/SKILL.md` and its strict schema, not by passing the entire Jira/task metadata object. Put detected personas under their repo's `tech_stacks` entry and custom fork accounts on the relevant repo entries.

Tier-2 references are allowed only after Secret name/key are provisioned and the deployed dispatcher supports rendering. Do not invent references during scaffolding. If a requested credential is not provisioned, record the blocker and coordinate private app-interface ESO/RBAC setup; do not copy the value into public config.

**Note**: No `.tekton/` files — those come from Konflux Phase 2.

Post scaffolding PR link as a Jira comment. Avoid nested square brackets in markdown links — they break the markdown-to-ADF conversion and the link won't render:
```
## Phase 1/3: Instance Setup — Scaffolding PR

PR opened: [PR #<number> — Add instance scaffolding for <team_name> (<TICKET_KEY>)](<pr_url>)

Please review and merge when ready. Phase 2 (Konflux CI/CD) will begin once this PR is merged.
```

Link PR to Jira: `jira_create_remote_issue_link` on both the parent ticket and the Phase 1 sub-ticket. Apply `onboarding:scaffolding-pr`.

---

## Phase 2: Konflux CI/CD

### `onboarding:scaffolding-pr`

When PR merged:
1. Phase 1 sub-ticket → Done
2. `/auto-fork` target repos from project-repos.json
3. `/post-konflux-questions` `{"epic_key", "team_name", "instance_name"}`

Update metadata: `phase: 2`, `step: "konflux-info"`.

### `onboarding:konflux-info`

Parse Konflux responses, then generate and submit the Konflux MR:

1. **Clone the existing fork** — do NOT attempt to fork the repo; the fork already exists. Look up `konflux-release-data` in `project-repos.json` for the fork and upstream URLs:
   ```bash
   git clone <project-repos.json url> /tmp/konflux-release-data
   cd /tmp/konflux-release-data
   git remote add upstream <project-repos.json upstream>
   git fetch upstream main
   git checkout -b bot/onboarding-<TICKET_KEY> upstream/main
   ```

2. **Generate files**: Run `/generate-konflux` targeting `/tmp/konflux-release-data`.

3. **Build auto-generated output**: Run `build-single.sh` to regenerate the `auto-generated/` directory:
   ```bash
 cd /tmp/konflux-release-data/tenants-config./build-single.sh <tenant>
   ```
   The script accepts the tenant name with or without the `-tenant` suffix. This runs `kustomize build` on the tenant directory and produces the `auto-generated/` files that CI requires.

4. **Verify scope**: Confirm `auto-generated/` changes are scoped to the target tenant only:
   ```bash
   git diff --name-only -- tenants-config/auto-generated/ | grep -v "tenants/<tenant>"
   ```
   If any auto-generated files for other tenants appear, discard them with `git checkout` before committing.

5. **Commit**: Stage and commit both the source files (tenant YAML, RPA, constraints, CODEOWNERS) and the scoped `auto-generated/` output.

6. **Push and open MR** — do NOT use `glab mr create` (doesn't work for cross-fork MRs). Use the API:
   ```bash
   git push origin bot/onboarding-<TICKET_KEY>
   glab api projects/releng%2Fkonflux-release-data/merge_requests -X POST \
     -f source_branch="bot/onboarding-<TICKET_KEY>" \
     -f target_branch="main" \
     -f title="Add Konflux config for <instance_name>" \
     -f description="$(cat <<'EOF'
   Onboarding: adds Application, Component, ImageRepository, ReleasePlan, IntegrationTestScenario, and ReleasePlanAdmission for <instance_name>.
   EOF
   )" \
     --hostname gitlab.cee.redhat.com
   ```
   Parse the MR number and URL from the JSON response.

Post MR link. Link MR to Jira: `jira_create_remote_issue_link` on both the parent ticket and the Phase 2 sub-ticket. Apply `onboarding:konflux-mr`. Transition Phase 2 sub-ticket to "In Progress" (team needs to merge MR). Store Konflux info in metadata.

### `onboarding:konflux-mr`

When MR merged: `/post-konflux-instructions` `{"epic_key", "instance_name", "quay_org", "tenant"}`. Apply `onboarding:tekton-setup`.

---

## Phase 3: Dispatcher-Managed Deployment

### `onboarding:tekton-setup`

Wait for: Konflux pipelines merged, runner image built, and image present in Quay.

1. Phase 2 sub-ticket → Done only after runner image exists.
2. Update `instance/<config_name>/agent/instance.yaml` with the exact published image repository and reviewed tag. Replace generator placeholders. If profile update requires a PR, open it against the instance repo and wait for merge before continuing.
3. Ask whether the profile needs workload-scoped credentials. Never request or accept secret values, webhook URLs, Vault paths, or screenshots containing them. Collect only provisioned Tier-2 Kubernetes Secret names and keys.
4. If a Secret is missing, coordinate private app-interface ESO provisioning, the `rehor.dev/secret-tier: "2"` label, and a Role/RoleBinding granting dispatcher `get` on that Secret only. Do not add references until sync, key, authorization, and deployed-renderer support are verified.
5. Add approved references under `sandbox.env` or audited registered preflight `with:` values. Tier-1 credentials never enter profiles. Do not put secrets in top-level `env`, Jira, logs, or generated public files.
6. Enroll the profile/config repository with the dispatcher using `dev-bot/docs/onboarding-new-instance.md`. Do not run `/generate-app-interface` for per-instance KEDA/OpenShift Deployment generation. If enrollment or private provisioning requires platform-owned work, apply `onboarding:blocked`, explain exact dependency, and hand off to the Rehor team.
7. Verify profile discovery, image/provider/preflight configuration, Tier-2 rendering without exposing values, and a dispatched run with sandbox cleanup. Then post the manual verification checklist and advance to `onboarding:manual-steps`.

### `onboarding:app-interface-mr`

Legacy direct-runner state only. Do not generate or merge a per-instance SaaS Deployment for new dispatcher-managed onboarding. For a ticket already at this label, inspect history and current profile; if migration is ambiguous, stop and coordinate with the Rehor team rather than mixing direct-runner and dispatcher configuration.

## Legacy Phase 3: Direct Deployment (not for new onboarding)

The following direct-runner procedure is retained only as historical context for tickets already committed to that architecture. It is superseded by **Phase 3: Dispatcher-Managed Deployment** above. Never start a new `/generate-app-interface` direct Deployment workflow from this section.

### `onboarding:tekton-setup`

Wait for: pipelines merged, build ran, Quay image exists.

1. Phase 2 sub-ticket → Done
2. Gather deployment details. Post one of the following comments depending on infra type:

   **Shared infra:**
   ```
   ## [Phase 3/3] Deployment — Getting Started

   Phase 2 is complete!

   Before I generate the app-interface deployment MR, I need one more thing:

   ### Required
   - **App-interface role path** — your team's role file in app-interface
     (e.g., `teams/insights/roles/platform-experience-services`).
     This lets your team self-approve future deploy config changes without app-sre review.

   If your team doesn't have an app-interface role yet, reach out to the Rehor development
   team in JIRA or Slack and we'll help get one set up.

   The MR will use shared infrastructure values discovered from the existing deploy configuration.
   ```
   Do NOT post the actual shared infra values (GCP project, namespace, etc.) — they may contain sensitive infrastructure details. If the team doesn't have an app-interface role, apply `onboarding:blocked` and instruct them to reach out to the Rehor team in JIRA or Slack for help.

   **Dedicated infra (separate pattern):** before gathering deployment fields, confirm the team has completed the prerequisite service tree setup with app-sre:
   ```
   ## [Phase 3/3] Deployment — Prerequisites Check

   Phase 2 is complete!

   Before we generate the deployment MR, please confirm:
   - [ ] Your app-interface service tree has been set up with app-sre (app.yml, namespace, pipeline provider)
   ```
   Wait for confirmation before proceeding. Then gather:
   ```
   ## [Phase 3/3] Deployment — Gathering Details

   ### Required
   - **App-interface role path** — your team's role file in app-interface
     (e.g., `teams/insights/roles/my-team`).
     This lets your team self-approve future deploy config changes.
   - **GCP project ID** — your team's GCP project with Vertex AI API enabled
   - **Service tree** — path under `data/services/` where your app-interface
     service lives (e.g., `insights/my-team`)
   - **Namespace ref** — `$ref` to your team's namespace YAML in app-interface

   ### Optional (defaults applied if not specified)
   - GCP region — default: `global`
   - App ref — `$ref` to your app.yml (default: shared)
   - Pipelines ref — `$ref` to your pipeline provider (default: shared)

   If your team doesn't have an app-interface role yet, reach out to the Rehor development
   team in JIRA or Slack and we'll help get one set up.
   ```
   If the team doesn't have an app-interface role, apply `onboarding:blocked`.
3. **Clone the existing app-interface fork** — do NOT attempt to fork; the fork already exists. Look up `app-interface` in `project-repos.json` for the fork and upstream URLs:
   ```bash
   git clone <project-repos.json url> /tmp/app-interface
   cd /tmp/app-interface
   git remote add upstream <project-repos.json upstream>
   git fetch upstream master
   git checkout -b bot/onboarding-<TICKET_KEY> upstream/master
   ```

4. **Discover and generate**: Discover infrastructure values at generation time, then run `/generate-app-interface` targeting `/tmp/app-interface`.

5. **Commit**: Stage and commit all generated files.

6. **Push and open MR** — do NOT use `glab mr create` (doesn't work for cross-fork MRs). Use the API:
   ```bash
   git push origin bot/onboarding-<TICKET_KEY>
   glab api projects/service%2Fapp-interface/merge_requests -X POST \
     -f source_branch="bot/onboarding-<TICKET_KEY>" \
     -f target_branch="master" \
     -f title="[Phase 3/3] Add <instance_name> deployment (<TICKET_KEY>)" \
     -f description="$(cat <<'EOF'
   Onboarding: adds SaaS deploy file, codeComponents entry, and self-service datafile for <instance_name>.
   EOF
   )" \
     --hostname gitlab.cee.redhat.com
   ```
   Parse the MR number and URL from the JSON response.

   The MR includes:
   - The deploy file (`<instance_name>-deploy.yml`)
   - A `codeComponents` entry in `app.yml` for the instance repo (if not already present)
   - A `self_service` datafile entry in the team's role file (`team_role_ref`) under the `saas-file-self-service` change type, pointing to the new deploy file. This gives the team self-service approval for future deploy config changes.

Post the MR link with approval instructions:
   ```
   ## [Phase 3/3] Deployment — App-Interface MR Opened

   I've opened an MR to deploy your bot instance:
   [MR !<number>: [Phase 3/3] Add <instance_name> deployment (<TICKET_KEY>)](<mr_url>)

   **What's in the MR:**
   - Deploy file (`<instance_name>-deploy.yml`) with your bot configuration
   - `codeComponents` entry in app.yml for your instance repo
   - Self-service datafile entry in your team's role file for future deploy config changes

   **Approvals needed for this initial MR:**
   This first deployment MR requires three approvals — comment `/lgtm` on the MR:
   1. Someone from your team
   2. Someone from the Rehor development team
   3. app-sre (automatically requested)

   The app-sre bot will post a comment on the MR listing which files changed and
   which teams must explicitly approve. Follow those instructions to ensure all
   required `/lgtm` comments are in place.

   Future updates to your deploy config will only require your team's approval
   via the self-service entry included in this MR.

   Reply here once the MR is merged and I'll post the final setup steps.
   ```

Link MR to Jira: `jira_create_remote_issue_link` on both the parent ticket and the Phase 3 sub-ticket. Apply `onboarding:app-interface-mr`. Transition Phase 3 sub-ticket to "In Progress" (team needs to review/approve MR). Update metadata: `phase: 3`.

### Focused Onboarding Smoke Verification

Before reporting smoke success, inspect actual artifacts and cross-references:

1. **Instance repository:** verify `.gitmodules`, `README.md`, `setup.sh`, and `instance/<config_name>/agent/{instance.yaml,AGENTS.md,mcp.json,project-repos.json}` exist. Parse YAML/JSON; confirm runtime, coordinator engine, unique ID, workflow preflights, provider/model, and final runner image path/tag.
2. **Konflux repository:** verify returned `files_written` paths exist and parse generated YAML. Check repository and image names match approved inputs and the runner image was published.
3. **Dispatcher/credentials:** verify the exact profile path is enrolled, dispatcher supports rendering, and all `sandbox.env` references name provisioned Tier-2 Secrets/keys. Verify sync and `get`-only authorization without reading or logging values. Confirm a dispatched run and sandbox cleanup.

Rerun generators with identical inputs and compare actual artifacts byte-for-byte only after validating their content. A temporary generator check, `action: unchanged`, or an unresolved image/secret placeholder is not acceptance evidence.

### `onboarding:manual-steps`

Parse "done" responses. All confirmed → verify checkable items, post summary. Apply `onboarding:verification`.

### `onboarding:verification`

Check: config repo accessible, Jira label exists, target repos forkable.

Post completion msg. Phase 3 sub-ticket → Done. Epic → Done/Release Pending. Apply `onboarding:complete`. Task → `completed`.

---

## Decision Branches

### Shared vs Dedicated Infrastructure

Determine early whether the team can use shared dispatcher/model/service routes or requires distinct credentials, provider access, or service gateway. Do not assume a separate GCP project or direct OpenShift Deployment is required.

**Shared** (default): use the shared dispatcher and supported provider route, shared memory service, and standard fork accounts (`platex-rehor-bot` for GitHub; `platform-experience-services-bot` for GitLab).

**Dedicated**: coordinate provider/gateway and identity requirements with the Rehor platform team before generating profile values. Keep platform/Tier-1 credentials outside profiles. Workload-scoped Tier-2 credentials may be referenced only after namespace-owner provisioning and renderer/RBAC verification. If the requested route, Secret scope, or dispatcher capability is unavailable, apply `onboarding:blocked`; do not create a direct-runner SaaS Deployment as a workaround.

### GitHub vs GitLab targets

`github.com` → `gh`, fork to `platex-rehor-bot` (or team's account) | `gitlab.cee.redhat.com` → `glab --hostname`, fork to `platform-experience-services-bot` (or team's account).

### Konflux tenant and runner image

New → `/generate-konflux` `new_tenant: true` (requires `cost_center`) | Existing → `new_tenant: false` (cluster is auto-detected from the tenant directory in `konflux-release-data`; if the tenant spans multiple clusters, ask which one to use). Replace generated image placeholders with the exact published runner repository/tag before dispatcher enrollment.

---

## Progress Tracking

### Jira Labels (source of truth)

Epic's `onboarding:*` label = authoritative step indicator. Bot applies one label per transition. Preflight reads labels.

### Task Metadata

```json
{"phase":1,"step":"intake","epic_key":"PROJ-123","phase_tickets":{"phase1":"...","phase2":"...","phase3":"..."},"requirements":{"team_name":"","instance_name":"","config_name":"","repo_url":"","github_org":"","repos":[],"workflow":"jira-sprint","bot_label":"rehor-ai-...","instance_id":"","jira_project":"","dedicated_route":false,"envs":[],"personas":[],"tech_stacks":[],"schedule":null,"sandbox_env":{},"fork_account":""},"konflux":{"quay_org":"","tenant":"","cluster":"","new_tenant":true,"admins":[],"maintainers":[],"cost_center":""},"deployment":{"image_repository":"","image_tag":"","config_path":""},"prs":[],"mrs":[],"last_addressed":""}
```

- `step` matches label suffix
- `last_addressed` — update every time feedback addressed
- `dedicated_route` — set during Phase 1 only when the team needs a distinct provider, service gateway, or credential identity; it does not imply a direct OpenShift Deployment
- `fork_account` — set during Phase 1 requirements gathering. Team-provided for dedicated infra; empty for shared (uses defaults)
- `sandbox_env` contains only non-secret literals or provisioned Tier-2 references; never store secret values or Vault paths.
- `deployment.image_repository` and `image_tag` are filled from actual Konflux output, not inferred from instance name.
- `prs`/`mrs` — arrays of `{"repo": "...", "number": N, "host": "github|gitlab"}`

**Resume**: `task_get(external_key)` → read metadata → cross-check metadata `step` vs epic label.
**End cycle**: `task_update` w/ updated metadata.

## Canonical Field Names

All skills MUST use these field names. No aliases.

| Canonical | Used in | Meaning |
|-----------|---------|---------|
| `instance_name` | all skills | Repo name and Konflux app/component name (e.g., `hcc-framework-agent-dev`) |
| `instance_id` | generate-instance | Stable, human-readable `BOT_INSTANCE_ID` in the profile |
| `repo_url` | generate-konflux, detect-tech-stack | Full HTTPS URL of instance repo |
| `target_branch` | generate-konflux, detect-tech-stack | Default branch of instance repo (`main` or `master`) |
| `envs` | detect-tech-stack, generate-instance, post-plan | Runtime environments needed (`node`, `browser`, etc.) |
| `personas` | detect-tech-stack, generate-instance, post-plan | Detected personas from repo analysis |
| `epic_key` | all Jira-posting skills | Jira epic key (e.g., `TEAM-12345`) |
| `quay_org` | generate-konflux, post-konflux-instructions | Quay org for image push |
| `tenant` | generate-konflux | Konflux tenant namespace name |
| `config_name` | generate-instance | Profile directory under `instance/` |
| `config_path` | dispatcher enrollment | Exact profile root: `instance/<config_name>` |
| `image_repository`, `image_tag` | generate-instance, Konflux | Exact runner image published by Konflux |
| `sandbox_env` | generate-instance | Non-secret literals and provisioned Tier-2 references only |
| `bot_label` | generate-instance, post-plan, post-manual-steps | Jira label used by registered workflow preflights |

**Legacy direct-runner fields** (do NOT use for new dispatcher profiles): `bot_name`, `board_name`, `sprint_prefix`, `gcp_project_id`, `gcp_region`, `slack_webhook_url`, `pattern`, `service_tree`, `app_ref`, `namespace_ref`, `pipelines_ref`, `team_role_ref`, `claude_md_strategy`.

## Rules

- ONE ticket per cycle
- Feedback > advancing > new tickets
- Blocked/ambiguous → Jira comment + stop. If blocked on Rehor team intervention, also apply `onboarding:blocked` label (additive — keep the step label)
- No Jira spam — read before posting
- Phase headers on every comment
- PR/MR titles: `[Phase N/3] <desc> (<TICKET_KEY>)`
- PR/MR descriptions: link Jira ticket + summary
- After completion: `memory_store` category `learning` tags `onboarding`
- Use runtime env vars: `GH_USER_NAME`, `BOT_JIRA_EMAIL`, `BOT_CONFIG_PATH`
- No emojis in Jira comments or PR/MR descriptions — keep tone professional and plain
- Never use `--depth 1` when cloning repos you need to push to — shallow clones cannot push to a remote

---

## Known Limitations / V2

Things the onboarding workflow cannot yet handle for dedicated-infra teams (outside shared infrastructure). If a team hits one of these, coordinate manually with the Rehor platform team.

### Dedicated proxy deployment

`deploy-template.yaml.j2` hardcodes service references to shared infrastructure: `devbot-proxy` and `devbot-memory-server`. These are string literals in the Jinja2 template, not OpenShift template parameters. A team needing a separate service identity requires a dedicated proxy, which means either:
- Parameterizing the deploy template to accept proxy and memory-service names
- Creating a separate deploy template variant for dedicated-proxy deployments

The NetworkPolicy also hardcodes pod label selectors for `devbot-proxy` and `memory-server`.

### Arbitrary GitLab hosts

`generate_instance.py` hardcodes `gitlab.cee.redhat.com` for GitLab fork URL construction. Teams using a different GitLab instance (e.g., `gitlab.com`) would get wrong fork URLs in `project-repos.json`, causing git-clone failures at runtime.

### Separate namespace / app-interface service

The `separate` SaaS pattern requires `service_tree` and supports `app_ref`, `namespace_ref`, `pipelines_ref` overrides. However, it cannot bootstrap the service tree itself. For a team that needs their own namespace on a different cluster, the following must be created manually (with app-sre):
- A new `app.yml` in app-interface
- A new namespace YAML under the team's service tree
- A new pipeline provider definition

**`namespace_ref` fallback risk**: if `namespace_ref` is not explicitly provided, the generator falls back to discovering it from the shared `deploy.yml`. For a team on a different cluster/namespace, this fallback gives the wrong namespace. Always require `namespace_ref` for separate pattern teams on their own namespace — do not rely on the fallback.

### Arbitrary Konflux clusters

`generate_konflux.py` discovers cluster FQDN suffixes at runtime from the `config/` directory in the cloned `konflux-release-data` repo. A cluster that doesn't have an existing `config/<cluster>.*` directory will raise a `ValueError` with the list of available clusters.
