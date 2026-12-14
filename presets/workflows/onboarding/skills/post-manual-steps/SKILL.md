---
name: post-manual-steps
description: >
  Post dispatcher profile, secret-sync, and smoke verification steps.
  Applies onboarding:manual-steps label.
when_to_use: >
  Invoke after the dispatcher-managed profile and runner image are ready.
  Posts the remaining dispatcher enrollment and profile verification checklist.
user-invocable: true
allowed-tools:
  - "Bash(python3 .claude/skills/post-manual-steps/post_manual_steps.py *)"
  - Read
---

```bash
python3 .claude/skills/post-manual-steps/post_manual_steps.py '<json_config>' 2>&1
```

## Config JSON

```json
{
  "epic_key": "TEAM-12345",
  "bot_label": "rehor-ai-myteam",
  "config_name": "myteam-config",
  "workflow": "jira-sprint"
}
```
