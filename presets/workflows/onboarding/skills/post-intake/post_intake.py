#!/usr/bin/env python3
"""Post Phase 1 intake questions on the onboarding epic.

Usage:
    python3 post_intake.py '<json_config>'
"""

import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from jira_mcp import jira_cleanup
from onboarding_helpers import apply_label, post_comment

LABEL = "onboarding:requirements-gathering"

COMMENT = """\
## [Phase 1/3] Instance Setup — Getting Started

Welcome! I'll be helping you set up your Rehor bot instance. This is a 3-phase process:

1. **Instance Setup** (we're here) — configure and scaffold your bot repo
2. **Konflux CI/CD** — register with Konflux and build your container image
3. **Dispatcher Setup** — enroll the OpenCode profile, verify secrets and run a dispatcher smoke

I've created sub-tickets for each phase in this issue so you can track progress as we go.

To get started, I need some details about your instance:

### Required
- **Repo name** — name for your instance GitHub repo and Konflux application/component \
(e.g., `hcc-framework-agent-dev`). Convention: `<team-or-project>-agent-dev`.
- **GitHub org** — the org that will own your instance repo (e.g., `RedHatInsights`)
- **Target repo URL(s)** — the repo(s) your bot will work on (GitHub and/or GitLab)
- **Team name** — your team's display name, used in docs and Jira comments \
(e.g., *HCC Framework*)
- **Bot identity** — a fun, human-readable name for your bot (used as `BOT_INSTANCE_ID` \
in the memory server). Examples: *Řehoř Hrubý z Jelení*, *Phoenix*, *Arclight*. \
Doesn't have to be your team name — get creative!
- **Jira project key** — project your bot will pick up tickets from; required for `jira-kanban`
- **Infrastructure: shared or dedicated?** — see FAQ below. (Default: shared)

### Required — Workflow-specific
- **Workflow** — `jira-sprint` or `jira-kanban`

### Optional (defaults applied if not specified)
- Default branch — default branch of your instance repo: `main` \
(let us know if your org uses `master` or another branch)
- Active hours and timezone — default: weekdays 9am–6pm America/New_York. See FAQ below.
- Fork accounts — default: `platex-rehor-bot` (GitHub), \
`platform-experience-services-bot` (GitLab). See FAQ below.
- Optional runner capabilities — e.g. `node`, `go`, or `browser`
- Workload-scoped credentials — tell us which capability needs a credential, but **never paste a credential or webhook URL into Jira**. Secret name/key are added only after private Tier-2 provisioning.

### Heads up for Phase 2 & 3
These aren't needed yet, but good to start thinking about:
- **Konflux tenant** — do you have an existing Konflux tenant namespace, or will we create one?
- **Runner image** — Konflux publishes the image referenced by the profile; the profile stays pending until the exact image/tag is available.
- **Tier-2 Secret provisioning** — workload-scoped credentials require a private app-interface `ExternalSecret`, a target Secret labeled `rehor.dev/secret-tier: "2"`, and dispatcher get-only RBAC. This can add lead time.

Please provide these details and I'll put together an onboarding plan for your approval.

---

### FAQ

**Shared vs. dedicated infrastructure?**
Most teams use the shared dispatcher, supported model/service routes, memory service, \
and fork accounts. This works across orgs. **Dedicated setup** is for teams needing \
distinct identity, provider, or service-gateway routes; coordinate those with the Rehor \
platform team. It does not mean generating a separate legacy OpenShift Deployment.

**What's the difference between repo name and bot identity?**
The **repo name** (e.g., `hcc-framework-agent-dev`) is the name of your instance GitHub repo \
and Konflux application/component — it's used everywhere in infrastructure. \
The **bot identity** (e.g., *Řehoř Hrubý z Jelení*) is a fun, human-readable name set as \
`BOT_INSTANCE_ID` — it's how the bot identifies itself in the memory server and task system. \
They serve different purposes and are set independently.

**What are fork accounts and why does the bot need them?**
The bot opens pull requests on your target repos by pushing branches from a fork. \
The fork accounts (`platex-rehor-bot` for GitHub, `platform-experience-services-bot` for \
GitLab) are shared bot accounts that already have access to most orgs. Ensure they have \
appropriate access to your org and repos — the bot will attempt to auto-fork. If you're using \
dedicated infrastructure, you'll need to provide your own bot accounts with fork access \
to your repos.

**How does the schedule work?**
The dispatcher uses the profile's timezone and cron windows to gate new dispatches. \
The default is weekdays 9am–6pm America/New_York. You can provide active hours and \
a timezone to match when your team works; in-flight sessions are allowed to finish.

**Can we change these settings later?**
Yes — profile settings like workflow, schedule, runner capabilities, registered \
preflights, image tag, and Tier-2 secret references can be updated after onboarding. \
Secret values and Vault paths remain in private platform configuration, never Jira or Git.
"""


def main():
    if len(sys.argv) < 2:
        print("Usage: post_intake.py '<json_config>'", file=sys.stderr)
        sys.exit(1)

    try:
        config = json.loads(sys.argv[1])
    except json.JSONDecodeError as e:
        print(f"ERROR: Invalid JSON: {e}", file=sys.stderr)
        sys.exit(1)

    epic_key = config.get("epic_key")
    if not epic_key:
        print("ERROR: epic_key is required", file=sys.stderr)
        sys.exit(1)

    try:
        ok = post_comment(epic_key, COMMENT)
        if not ok:
            sys.exit(1)

        if not apply_label(epic_key, LABEL):
            sys.exit(1)

        print(json.dumps({"epic_key": epic_key, "label": LABEL, "posted": True}))
    finally:
        jira_cleanup()


if __name__ == "__main__":
    main()
