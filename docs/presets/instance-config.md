# Instance Configuration

## Dispatcher-managed profiles

In a configured repository, the dispatcher reads `instance/<name>/agent/instance.yaml`. Each profile chooses a workflow, runner image, and registered preflights. The runner image must launch with `BOT_EXECUTION_ENGINE=coordinator`; set `runtime: opencode` in the profile.

```yaml
workflow: jira-sprint
runtime: opencode
provider: rehor-openai
image:
  repository: quay.io/example/rehor-runner
  tag: reviewed-build
envs:
  - node
env:
  BOT_INSTANCE_ID: example-agent
  BOT_EXECUTION_ENGINE: coordinator
sandbox:
  env:
    SLACK_WEBHOOK_URL: ${{ secret('myteam-slack-webhook', 'url') }}
  egress:
    - host: downloads.example.com
      port: 443
preflights:
  - gh-pr-status
  - gl-mr-status
  - id: jira-sprint
    with:
      label: example-agent
schedule:
  triggers:
    - timezone: Europe/Prague
      start: "0 8 * * 1-5"
      end: "0 18 * * 1-5"
```

| Field | Meaning |
|---|---|
| `workflow` | Built-in workflow name or `./workflows/<name>` within the agent directory. |
| `image.repository`, `image.tag` | Runner image. Set an explicit reviewed build tag; omission uses `latest`. |
| `envs` | Environment presets for the runner build; `null` enables all, `[]` disables all. |
| `env` | Allowed non-secret `BOT_*` profile settings, shared by dispatcher wiring and the sandbox runner. Set a stable, unique `BOT_INSTANCE_ID`; the deployment owns the memory route. |
| `sandbox.env` | Sandbox runner environment values delivered per dispatch. Plain strings pass through; `${{ secret('name','key') }}` placeholders render before sandbox creation from tier-2 Kubernetes Secrets (Vault-synced by ESO, labeled `rehor.dev/secret-tier: "2"`). Secret names are provisioned per the `<team-prefix>-<name>` convention — see [Dispatcher Credentials and Secrets](../dispatcher-secrets.md). Fail-closed: an unresolvable, denied, or malformed reference creates no sandbox, and values never appear in logs or diagnostics. Tier-1 credentials (`devbot-secrets`) and runtime-owned names are rejected. Usable once a dispatcher with rendering support is deployed; see [Dispatcher Credentials and Secrets](../dispatcher-secrets.md). The key `PROXY_URL` is reserved: it selects the per-profile services gateway (see [Per-profile services gateway](#per-profile-services-gateway)). |
| `sandbox.egress` | Optional list of at most 32 requested extra sandbox egress destinations, each exactly `host` plus `port: 443` — an exact lowercase public DNS hostname. Wildcards, IP literals, URLs, other ports, and raw policy are not expressible. Absent or `[]` leaves the sandbox policy unchanged; a well-formed request is granted directly when `AGENT_DISPATCHER_PUBLIC_EGRESS_ENABLED=true`, otherwise the session fails before sandbox creation. See [Sandbox egress requests](#sandbox-egress-requests). |
| `sandbox.filesystem.read_write` | Optional list of additional writable paths for this profile's sandbox. Absent or `[]` leaves the core filesystem policy unchanged. Paths must be canonical absolute paths other than `/`; globs, traversal components, control characters, and duplicates are rejected. Paths lexically overlapping protected read-only core paths are rejected before sandbox resources are created. The profile owns its requested paths; no central per-path approval is required. See [Additional writable paths](#additional-writable-paths). |
| `sandbox.binaries` | Optional list of at most 32 additional network client executables for this profile's sandbox. Absent or `[]` leaves the sandbox policy unchanged. Paths must be canonical absolute literal paths other than `/`; globs, traversal components, control characters, and duplicates are rejected. Declared paths are appended to every network policy rule in the sandbox policy. The profile owns its requested binaries; no central per-binary approval is required. See [Additional network client binaries](#additional-network-client-binaries). |
| `preflights` | Registered check IDs and literal parameters. See [Dispatcher Preflights](custom-preflight.md) for defaults and contribution rules, and the [Preflight Reference](preflight-reference.md) for each check's inputs. |
| `schedule` | Optional KEDA-style cron windows (`triggers` with `timezone`, `start`, `end` five-field crons). Gates only new dispatches; in-flight sessions drain. Malformed declarations fail discovery. See [Agent Scheduling](../scheduling.md). |
| `cycle_timeout_seconds` | Optional per-instance timeout override. |

## Sandbox egress requests

`sandbox.egress` optionally requests additional direct egress destinations for the sandbox runner. The shape is closed — an exact hostname and port, nothing else:

```yaml
sandbox:
  egress:
    - host: downloads.example.com
      port: 443
```

Declaration is strict. A malformed declaration fails profile discovery for the whole repository:

- At most 32 entries, no duplicate hosts, and each entry contains only `host` and `port`.
- `port` is exactly `443`.
- `host` is an exact lowercase ASCII DNS hostname: multiple labels containing `a-z`, `0-9`, or `-` (no leading or trailing hyphen), at most 253 characters total. Wildcards, IP literals, URLs, punycode (`xn--` labels), and local or reserved suffixes are rejected.

Older dispatcher builds reject the declaration at discovery; deploy a supporting build before declaring it.

A well-formed request is granted directly when the deployment runs with `AGENT_DISPATCHER_PUBLIC_EGRESS_ENABLED=true`; there is no platform approval step. With the flag off (the default), any non-empty request fails the session at policy construction — before any sandbox or workspace is created — while an absent or empty (`[]`) declaration leaves the sandbox policy unchanged. Destination choice is team-owned: request only public, non-credential-bearing download destinations, and own the destinations you name — the dispatcher enforces the shape and core boundaries, not the choice of host.

The grant is layer-4 TCP 443 with TLS passthrough — the sandbox's own TLS validation stays normal. It is not HTTPS enforcement: HTTP methods and paths cannot be restricted, and no credentials belong on requested hosts. Route authenticated or protocol-level access through the platform's authenticated gateway instead; gateway-only destinations and hosts overlapping existing policy destinations are never grantable. Only the reviewed system toolset (git, curl, Python, Node.js, uv, Grype, Go) may open these connections. See [Agent Dispatcher Deployment](../agent-dispatcher-deployment.md) for the enforcement points, invariants, and rollout and rollback.

## Per-profile services gateway

The reserved `sandbox.env` key `PROXY_URL` selects a per-profile services-gateway origin instead of the deployment-global one:

```yaml
sandbox:
  env:
    PROXY_URL: https://team-gateway.example.com:8454
    # or rendered from a tier-2 secret:
    # PROXY_URL: ${{ secret('myteam-gateway', 'url') }}
```

The value must be a bare HTTPS origin — https scheme, hostname, optional explicit port; no path, query, userinfo, or fragment. It renders through the ordinary `sandbox.env` machinery (plain literal or tier-2 `${{ secret(...) }}` reference) and is delivered into the sandbox environment like any other value. When admitted, the sandbox's `service_gateway_*` policy rules and the derived `JIRA_MCP_URL`, `EXECUTOR_HTTP_URL`, and `GH_RELEASE_UPLOAD_URL` coordinates use this origin; the memory and model routes never change, and `REHOR_MODEL_PROXY_URL` stays deployment-global.

A well-formed value grants nothing by itself. The deployment must run with `AGENT_DISPATCHER_PROFILE_GATEWAY_ENABLED=true` — the flag is the deployment kill-switch. An empty, whitespace, or malformed rendered value fails at launch, before the session starts; a hostname collision or a disabled flag fails at policy construction, before any sandbox or workspace is created. An empty rendered value is a configuration error, never a fallback to the deployment gateway. Gateway choice is team-owned, mirroring `sandbox.egress` under the profile-declared egress model (#699): there is no approval registry, the requesting team owns the origin it names, and the dispatcher enforces the shape and host-disjointness boundaries, not the choice of origin. Because the sandbox presents the dispatcher-minted short-lived bearer to the gateway host, that residual risk is accepted and documented under team ownership rather than centrally curated. See [Agent Dispatcher Deployment](../agent-dispatcher-deployment.md) for the enforcement points, the residual risk, and rollback.

## Additional writable paths

`sandbox.filesystem.read_write` requests additional writable paths for the requesting profile's sandbox:

```yaml
sandbox:
  filesystem:
    read_write:
      - /dev/shm
```

The field is optional. When absent or empty (`[]`), the core filesystem policy remains unchanged. Each entry must be a canonical absolute literal path other than `/`. Globs, traversal components, control characters, and duplicate paths are invalid. Requests lexically overlapping known read-only core paths are rejected before OpenShell resources are created. Gateway-added read-only conflicts are checked at readiness, after sandbox creation but before the runner starts. Checks do not resolve symlinks.

Path selection is profile-owned; there is no central per-path approval list. A grant adds write access only to the requesting sandbox and does not replace existing policy grants. It does not create paths or mounts. Writable paths are accessible to every process in the sandbox, not only the agent; request only paths appropriate for the workload. This setting does not guarantee symlink, mount, or IPC isolation. For example, requesting `/dev/shm` does not itself create a shared-memory mount or guarantee isolation of shared memory or IPC.

## Additional network client binaries

`sandbox.binaries` requests additional network client executables for the requesting profile's sandbox:

```yaml
sandbox:
  binaries:
    - /usr/bin/curl
```

The field is optional. When absent or empty (`[]`), the sandbox policy remains unchanged. Each entry must be a canonical absolute literal path other than `/`. Globs, traversal components, control characters, and duplicate paths are invalid. Declared paths are appended to the `binaries` list of every network policy rule in the sandbox policy — there is no per-rule targeting.

The supervisor matches the kernel-resolved executable path, so declare exact installed paths; symlinks are resolved before matching. Binary selection is profile-owned; there is no central per-binary approval list.

Older dispatcher builds reject the declaration at discovery; deploy a supporting build before declaring it.

## Runtime and provider selection

Dispatched sandboxes use `runtime: opencode`. The `provider` and optional `model` must match the configured model route and allowlist. OpenCode defaults to `rehor-openai` when no provider is selected; select a different provider only when its route is available to the sandbox. See [Model Configuration](../models.md) for provider and model resolution.

Keep credential values and backend paths out of `instance.yaml`. See [Dispatcher Credentials and Secrets](../dispatcher-secrets.md) for Tier 2 sandbox environment references and the platform authentication boundary.

Existing profiles may continue using `preflight.env` during migration; it has
the same behavior as `env`. Do not declare both in one profile: discovery rejects
ambiguous configuration. Deploy a dispatcher supporting `env` before migrating
an existing profile. Only nonempty string `BOT_*` entries without secret-bearing
names are accepted; `BOT_MEMORY_URL` remains deployment-owned. Preflight `with`
values are explicit literals, not interpolated from `env`. `envs` selects build
presets and is unrelated to `env`.

## OpenCode environment forwarding

With `runtime: opencode`, variable names declared by the selected workflow
manifest, the active env preset manifests, and this profile's `env` (or
`preflight.env`) category are forwarded to the OpenCode child when present in
the runner environment. A declared name that looks like a credential
(`TOKEN`, `SECRET`, `PASSWORD`, `CREDENTIAL`, or `API_KEY` in the name) is not
copied from ambient values; declare it under `sandbox.env` instead. Values set
in `env` are a fallback only — a deployment-provided value always wins — and
`BOT_MEMORY_URL` is never supplied by a profile. `sandbox.env` names forward
values only on dispatched sandbox runs, where the dispatcher has rendered any
tier-2 secret references into the runner environment. A declared name that is not
a valid environment variable name, or that names a protected platform
runtime, loader, or security control, fails the cycle with the variable named
(never its value) instead of being silently dropped. The whole ambient
environment is never forwarded. See the
[operational child environment](../migrations/opencode-migration.md#operational-child-environment)
section of the OpenCode migration guide for the full rules.
