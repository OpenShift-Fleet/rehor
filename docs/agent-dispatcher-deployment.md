# Agent Dispatcher Deployment

The [agent dispatcher](https://github.com/OpenShift-Fleet/rehor/blob/master/packages/agent-dispatcher/README.md) runs as a long-lived OpenShift `Deployment`. This guide describes its runtime contract independently of the system used to build images or deliver deployment changes.

## Preflight execution engine

The dispatcher runs registered TypeScript preflights from `@rehor/preflights`. Agent repositories supply configuration only. [Contribute new checks to this repository](presets/custom-preflight.md); the dispatcher does not discover or run instance-provided scripts.

Per-instance declaration:

- Each agent's `instance.yaml` declares its preflights in the `preflights:` field: shorthand entries (`- jira-triage`) or parameterized entries (`- id: jira-sprint` with a `with:` map of plain literal values). Entries are parsed strictly at profile discovery — a malformed entry fails the whole repository's discovery with a message naming the instance, entry, parameter, and reason (`fleetshift-config: preflights[1].with.label: Invalid input: expected string, received number (got 5)`), never a silent drop.
- An omitted `preflights:` field inherits the central default set registered for the workflow (`workflowDefaults` in the package, e.g. `jira-sprint` → `gh-pr-status`, `gl-mr-status`). A custom workflow has no central default.
- A profile with neither a declaration nor a registered workflow default returns an error. An explicit `preflights: []` returns `no-scripts` when required wiring is present.
- Before execution, every entry is validated against the registry. Any `start` among non-errored entries dispatches; the agent prompt contains only `start` results.

### Services-gateway wiring

The engine's Jira, GitHub, and GitLab traffic always uses the `/jira`, `/github`, and `/gitlab` routes on `AGENT_DISPATCHER_SERVICE_GATEWAY_URL`; the dispatcher never contacts those vendors directly. Preflights needing these services fail if the gateway is not configured. The dispatcher authenticates the dispatcher-to-proxy hop with a per-cycle short-lived minted bearer; the proxy alone injects vendor credentials on the upstream leg. Task fetches use the same minted memory credential; `BOT_INSTANCE_ID` is the instance filter. Each profile requires a nonblank ID, and its `env` takes precedence over the deployment value. Allowed profile settings are also forwarded to the sandbox runner. Legacy `preflight.env` remains supported, but a profile cannot declare both forms. The deployment must provide `BOT_MEMORY_URL` as the exact HTTPS `/mcp` route on the authenticated `/health` origin. Missing or invalid deployment routes fail startup when repositories are configured. Missing or blank IDs or minted credentials fail the affected profile before preflight or sandbox execution, including for an empty `preflights: []` declaration. Each entry's execution is bounded at 120 seconds, and the transport honors dispatcher abort during active requests.

For optional PR/MR label search, the dispatcher writes snapshots to a private memory-server origin using a [dedicated write token](global-search.md#snapshot-ingestion-configuration). Neither the private origin nor the token is supplied by profiles or passed to sandboxes.

### Error reporting and instance identity

Each failed profile emits a `preflight.error` lifecycle event with `agentId`, `reason` (`configuration` or `execution`), `profile`, and `repository`; individual failed entries include `preflightId` and their full error content as `message`, even when the aggregate decision is `start` or `skip`. Caught exception messages are logged verbatim, and explicit `errorDetails` may carry additional caught or partial-failure messages. Fabric review queue events may include a `pullRequest` with configured GitHub repository and PR number, and can report partial failures even when the queue starts or skips. Error text may contain URLs, upstream response bodies, credentials, or other sensitive data visible in internal cluster logs; preflight authors must account for this risk. Some upstream clients summarize or discard causes before they reach the dispatcher. Profile names support Unicode; nonprinting characters are escaped and SSH userinfo is removed. Invalid or oversized identity fields are omitted while `agentId` remains. Configuration-validation failures expose structured diagnostics naming the instance identity and every invalid entry's issue path, issue code, message, and received value. Required-wiring failures also identify `configurationField`. Engine error transcripts identify the profile and repository; transcripts, prompts, and start/skip content are not logged wholesale. Any actionable `start` among non-errored entries wins the aggregate decision, and the agent prompt contains `start` content only.

### Cycle and per-entry lifecycle records

Every lifecycle record carries an ISO 8601 `time` field, so records are orderable and correlatable with cluster logs. Each cycle emits one `preflight.cycle` completion record per profile: the `decision` (`start`, `skip`, `busy`, `error`, `no-scripts`, `throttled`, `shutdown`), a `durationMs`, a fixed-vocab `reason` where applicable (`busy` → `session in progress`; `error` → `configuration` or `execution`), and the profile/repository/agentId identity. Repository-level failures log one failure record each (`sync-error`, `discovery-error`, or `invalid-config` as the decision, with repository identity when parseable). Each preflight entry execution emits one `preflight.run` record naming the `preflightId`, the entry's `decision` (`start`, `skip`, or `error`), and the owner identity; the engine returns no per-entry durations, so none are claimed. `sandbox.session` and `sandbox.cleanup` records carry the same session identity. Session failures also carry the failing `stage`, a closed-vocab `errorCode` (including `resource_exhausted` for Connect `Code.ResourceExhausted`, for example the Gateway's durable-mutation admission limit), the exact canonical Connect `rpcStatus` for every RPC error, and an `errorMessage` — the Gateway's RPC status message only, redacted (credential patterns and session-known secret values), control-character-free, and bounded to 256 characters; non-RPC failures keep the `other` fallback without a message, and stacks, headers, and response bodies are never logged. Cheap steps (`configuration`, `kubernetes.token_request`, `memory.*`, `gateway.authentication`) log a single completion record with `durationMs`; only the long-running stages (`startup`, `sandbox.session`, `shutdown`) keep a start record so a hang remains diagnosable. `gateway.oidc` logs nothing for cached-token provider hits and one completion record per real token acquisition or refresh (failures at `error` level).

## Deployed objects

The repository's [deployment template](https://github.com/OpenShift-Fleet/rehor/blob/master/deploy/agent-dispatcher-template.yaml) defines these runtime objects:

| Object | Name | Purpose |
|--------|------|---------|
| ServiceAccount | `rehor-agent-dispatcher` | Runtime identity with the narrowly scoped permission to request memory-service credentials |
| Deployment | `rehor-agent-dispatcher` | Long-running dispatcher process (non-HTTP) |

There is deliberately no Service, Route, or HTTP listener, and no liveness/readiness probes.

## Configuration surface

| Setting | Requirement |
|---|---|
| Dispatcher image | Immutable image reference containing the dispatcher and its declared runtime dependencies. |
| Replica count | One or more for active dispatch; zero disables dispatch. Per-agent locking coordinates replicas. |
| `AGENT_DISPATCHER_CONFIG_REPOS` | Non-empty JSON array of configuration repositories. Invalid values fail startup. |
| `AGENT_DISPATCHER_RUNTIME_LAYOUT` | `legacy` or `private`; runner image and sandbox policy must agree on layout. |
| Platform memory authentication | Protected platform-owned configuration for short-lived credential minting and memory endpoint validation. Never configure in an instance repository. |
| Platform Gateway authentication | Protected platform-owned configuration for dispatcher-to-Gateway authentication. Never configure in an instance repository. |
| `AGENT_DISPATCHER_SERVICE_GATEWAY_URL` | Optional authenticated HTTPS origin for services used by preflights and the sandbox. Required when configured checks or runtime services need it. |
| `AGENT_DISPATCHER_MODEL_PROXY_URL` | Optional exact HTTPS `/v1` model-gateway endpoint. Required for model providers routed through that gateway. |
| `AGENT_DISPATCHER_SESSION_LOCK_TTL_MS` | Positive lease duration in milliseconds; defaults to `1800000`. `0` disables the per-agent mutex. |
| `AGENT_DISPATCHER_PUBLIC_EGRESS_ENABLED` | Exact `true` or `false`; defaults to `false`. Single gate for centrally reviewed public egress and team-declared profile egress; no separate flag exists. The global entries it enables are unchanged, and activation requires independent security signoff. |
| `AGENT_DISPATCHER_PROFILE_GATEWAY_ENABLED` | Exact `true` or `false`; defaults to `false`. Opt-in for per-profile services-gateway selection via the reserved `sandbox.env` `PROXY_URL` name (see [Per-profile services gateway](#per-profile-services-gateway-reserved-sandboxenv-proxy_url)). Deployment-level only; no per-agent override. |

The deployment supplies protected credentials and service coordinates; an instance profile cannot override those platform-owned values. Profiles may supply only permitted non-secret runtime settings. See [credentials and secrets](dispatcher-secrets.md) for disclosure-impact tiers. The dispatcher owns sandbox policy and cleanup.

`AGENT_DISPATCHER_SESSION_LOCK_TTL_MS` controls the cluster-wide per-agent session mutex: whole milliseconds, validated fail-closed at startup, defaulting to `1800000` (30 minutes) when unset; `0` disables the mutex entirely and preserves single-replica behavior. Before creating a sandbox session the dispatcher acquires a lock from the memory server (`POST /api/locks/acquire` on the configured memory endpoint) keyed by the agent's opaque ID, renews it at one third of the TTL while the session runs, and releases it once the session settles. Contention means another replica already runs the agent and is logged as a `sandbox.lock` success, not a failure. The TTL bounds how long a hard-killed replica (no drain, no release) can block an agent: the lease simply expires and another replica takes over. SIGTERM drain waits for running sessions and each session releases its lock in the same `finally` block as its completion, so rolling updates do not leave zombie locks. The settlement release is exact-token and idempotent server-side, so a transient credential or memory failure at finalization is retried a bounded three attempts (one second apart, a fresh credential each) before the single `sandbox.lock` failure is logged and the lease is left to TTL expiry.

### Durable session registry and startup reconciliation

The lock covers graceful shutdown; the session registry covers hard kills. It is enabled exactly when the mutex is (`AGENT_DISPATCHER_SESSION_LOCK_TTL_MS > 0`) and lives in the memory server (`/api/session-registry` on the same origin), which acts as dumb storage — the dispatcher owns every lifecycle transition:

- **Record per session**: before a session starts, the launch path registers an open record with the run ID, agent ID, pod hostname (holder), and the session lock's token. Once the sandbox is created and verified, the record is updated with the generated workspace/sandbox/provider/profile names. When the session settles — including failures — the record is updated to `completed` with the session's outcome, cleanup, and completion. That final patch is idempotent (a plain field update keyed by run ID), so a transient credential or memory failure at settlement is retried a bounded three attempts with a fresh credential each, keeping a live pod from stranding its own record open (the startup reconciler skips its own holder). All of this is **best effort**: the registry is durability bookkeeping, not admission control. A registry outage is logged as a `sandbox.registry` failure and dispatch continues, unlike the lock, which stays fail-closed.
- **Startup reconciliation**: after gateway connect and before the dispatch loop starts, a replacement pod lists all open records and reconciles each one (bounded by a five-minute startup guard; a hung reconciliation is logged as `sandbox.reconcile` failure with reason `startup-timeout` and the loop proceeds — the mutex prevents duplicate sessions either way). Records owned by the current pod are skipped (its own in-flight sessions). For every other record the gateway state decides:
  - **No provisioned names** (the pod died before sandbox provisioning): marked `abandoned` (`never-provisioned`), lock released. At most a transient workspace leaked; that window is seconds and accepted.
  - **Workspace gone**: nothing to clean up; marked `abandoned` (`workspace-gone`), lock released.
  - **Sandbox gone, workspace remains**: leftover provider/profile/workspace are deleted best effort (each deletion tolerates an already-missing resource); marked `abandoned` (`sandbox-gone`), lock released.
  - **Sandbox terminal** (not running): sandbox plus dependencies deleted; marked `completed` (`reconciled-terminal`), lock released.
  - **Sandbox still running**: **adopted** — polled every 30 seconds for up to one hour. When it terminates, resources are cleaned up, the record is marked `completed` (`adopted`), and the lock is released. On timeout the record is marked `abandoned` (`adopt-timeout`), resources are left untouched (never delete a possibly-still-running sandbox), and the lock is deliberately left to TTL expiry so a second concurrent session for the agent cannot start.
  - Deletions are guarded by the session's run-ID labels, mirroring the session cleanup path: a resource whose `rehor-run-id` label does not match the record is never deleted.
- **Failure semantics**: each record is reconciled in isolation. A registry, lock, or gateway failure during one record is logged as a `sandbox.reconcile` failure and the record stays open, so the next restart retries it. Locks are released with the token stored in the record; if the lease already expired and another replica holds it, the release simply fails and is logged.

### Profile-requested sandbox egress

An instance profile may request additional sandbox egress destinations with `sandbox.egress` (REHOR-285); the authoring contract and strict declaration rules are in [Instance Configuration](presets/instance-config.md). The request surface is closed — at most 32 entries of exactly `host` plus `port: 443`, an exact lowercase public DNS hostname — so a profile cannot declare wildcards, IP literals, URLs, arbitrary ports or protocols, or raw policy. The feature adds no deployment setting of its own: it is gated by the existing `AGENT_DISPATCHER_PUBLIC_EGRESS_ENABLED` flag, and the centrally compiled global rules (REHOR-253) and their destination entries are unchanged.

Enforcement is fail-closed at two points before any sandbox exists:

- **Discovery**: a malformed `sandbox.egress` declaration fails the whole repository's profile discovery, naming the instance and entry; entries are never silently dropped.
- **Session admission**: requests are evaluated at sandbox policy construction, before any OpenShell workspace, sandbox, provider profile, or sandbox-provider credential is created (the session lock and registry requests do mint short-lived memory-server tokens during launch). Absent or empty requests leave the policy unchanged. With the flag off, or for any destination the core boundary refuses, the session fails with a `permission_denied`-class error and `not-created` completion — no gateway resource is created. A structurally invalid request that reaches the session fails with `invalid_argument` at the same point.

Destinations are team-owned; the dispatcher keeps no approval registry by design:

- A compile-time, per-repository/per-profile approval list is central curation the profile mechanism was built to eliminate — an ever-growing list nobody can or wants to curate. The requesting team owns the responsibility for the destinations it requests: they must be public, non-credential-bearing download destinations.
- The dispatcher enforces only the core boundary: the closed request shape (revalidated at session admission in addition to discovery), 443-only, the gateway-only exclusion, no overlap with existing policy destinations, the reviewed system toolset, and the deployment flag.
- Grants are hostname-only — the same trust model the legacy Squid `dstdomain` allowlist used for years and the central public list uses. The residual risk, accepted under team ownership: the supervisor resolves the hostname at connection time and its exact-host path admits private DNS answers (only always-blocked addresses and control-plane ports are unconditionally refused), and client TLS verification is available to well-behaved clients but not policy-enforced — so a DNS compromise can direct the grant at internal TCP 443 services. Address pins are not part of this model; the sandbox's own client TLS verification is the trust boundary.

The granted access is deliberately narrow: layer-4 TCP 443 with TLS passthrough. The supervisor does not intercept the connection, the sandbox's normal client TLS validation stays in effect, no provider credential is ever bound to these endpoints, and only the reviewed system toolset may open them. It is not HTTPS or protocol enforcement — HTTP methods and paths cannot be restricted — so credential-bearing or protocol-level access must stay on the authenticated services gateway. Gateway-only destinations and hosts overlapping existing policy destinations (memory, model gateway, public egress) are refused outright.

Effective policy is verified before the runner executes: session readiness requires the gateway-reported policy to contain the profile rule exactly — endpoints and TLS mode — and a missing rule, widened TLS mode, or changed endpoint set prevents input delivery and runner execution. While a profile rule is active, the gateway-attached reserved provider rule must remain endpointless.

### Per-profile services gateway (reserved sandbox.env PROXY_URL)

An instance profile may select its own services-gateway origin with the reserved `sandbox.env` key `PROXY_URL`. The value follows the ordinary `sandbox.env` contract — a plain string literal or a `${{ secret('name','key') }}` tier-2 reference — and renders through the existing secret-rendering machinery (one fetch per distinct Secret, launch-time rotation ledger) before sandbox policy construction; there is no separate rendering path. An unset `PROXY_URL` keeps the deployment-global `AGENT_DISPATCHER_SERVICE_GATEWAY_URL` behavior byte-identically.

Why the feature is gated: the sandbox presents the dispatcher-minted short-lived service-account bearer to the gateway host (credential binding on the `service_gateway_*` rules; the gateway validates it via oauth-proxy TokenReview/SAR). An unrestricted profile-chosen URL would let a malicious or compromised instance repository point that bearer at an origin it controls and exfiltrate it. Like profile-declared egress, there is no approval registry: a compile-time, per-repository/per-profile origin list hardcoded in the core dispatcher is central curation the profile mechanism was built to eliminate — an ever-growing list nobody can or wants to curate. The requesting team owns the choice and responsibility for its gateway origin. The dispatcher enforces the core boundary — the bare-HTTPS-origin shape, canonical-hostname disjointness from the memory and model-gateway hosts, and the deployment flag — and the residual risk is accepted and documented rather than centrally curated: under this ownership model, the short-lived bearer being presented to a team-chosen gateway host is the requesting team's responsibility, exactly as its `sandbox.egress` destinations are. The deployment-level flag `AGENT_DISPATCHER_PROFILE_GATEWAY_ENABLED` (exact `true` or `false`, default `false`) is the deployment kill-switch — a rollout switch owned by the dispatcher deployment, never a per-team or per-instance knob. `PROXY_URL` set while the flag is off fails the session at policy construction.

Validation is fail-closed at two points, both before any OpenShell resource is allocated and before the sandbox-provider credential is minted (the session lock and registry requests do mint short-lived memory-server tokens before session admission — the guarantee is no OpenShell allocation and no sandbox-provider credential, not zero launch-related mints):

- **Launch**: the rendered value's shape is validated before the session starts — before the session lock, the registry, and any session code — so an empty or malformed rendered origin allocates nothing and mints nothing. The value must be a bare HTTPS origin — https scheme, hostname, optional explicit port; no path, query, userinfo, or fragment — mirroring the shape rules of `AGENT_DISPATCHER_SERVICE_GATEWAY_URL`. An empty or whitespace-only value after rendering is a configuration error, never a fallback to the deployment gateway.
- **Session admission**: the origin shape is re-validated and the disjointness and flag gates are evaluated at sandbox policy construction — the session stage. A `PROXY_URL` that collides with the memory or model-gateway hostname or is set with the flag off fails here with `invalid_argument`- or `permission_denied`-class errors and `not-created` completion — no gateway resource is created and no sandbox-provider credential is minted. (Empty or malformed values were already rejected at launch; if one reaches this stage anyway, it fails the same way.) Host disjointness compares canonical hostnames: ports do not participate — a different port on the memory or model-gateway host still collides — and terminal DNS dots are stripped, so a fully-qualified spelling cannot evade the comparison.

When admitted, the `service_gateway_jira`, `service_gateway_executor`, `service_gateway_screenshots`, and `service_gateway_git` rules pin the per-profile origin's hostname and port instead of the deployment `AGENT_DISPATCHER_SERVICE_GATEWAY_URL`, and the derived sandbox coordinates `JIRA_MCP_URL`, `EXECUTOR_HTTP_URL`, and `GH_RELEASE_UPLOAD_URL` derive from the per-profile origin. The memory and model rules and every other policy rule are unchanged, and `REHOR_MODEL_PROXY_URL` stays deployment-global. `PROXY_URL` itself is delivered into the sandbox environment like any other `sandbox.env` value — resolved values are intentionally agent-visible by design. Session readiness verifies the per-profile rules against the gateway-reported effective policy exactly as for the deployment gateway: a missing or changed rule, host, port, or credential binding prevents input delivery and runner execution.

### Profile-requested writable filesystem paths

An instance profile may request additional writable filesystem paths through `sandbox.filesystem.read_write`; see [Instance Configuration](presets/instance-config.md#additional-writable-paths) for the profile syntax. The field is optional, and an absent or empty list leaves core filesystem policy unchanged. Each entry must be a canonical absolute literal path other than `/`; globs, traversal components, control characters, and duplicates are invalid. Requests lexically overlapping protected read-only core paths are rejected.

Path syntax and known read-only conflicts are checked before OpenShell resources are created. Gateway-added read-only conflicts are checked at readiness, after sandbox creation but before the runner starts. Checks are lexical and do not resolve symlinks. Paths are profile-owned; there is no central per-path approval list. Each grant is additive and applies only to the requesting sandbox. It does not create paths or mounts. Writable access applies to every process in that sandbox, not only the agent, so profiles should request only paths appropriate for their workload.

For example, a profile may request `/dev/shm` when its workload needs it. The request does not create a shared-memory mount or guarantee symlink, mount, or IPC isolation; those boundaries depend on the deployed sandbox.

### Profile-requested network client binaries

An instance profile may request additional network client executables through `sandbox.binaries`; see [Instance Configuration](presets/instance-config.md#additional-network-client-binaries) for the profile syntax. The field is optional, and an absent or empty list leaves the sandbox policy unchanged. Each entry must be a canonical absolute literal path other than `/`; globs, traversal components, control characters, and duplicates are invalid.

Validation is fail-closed at two points before any sandbox exists: a malformed declaration fails the whole repository's profile discovery, and the session revalidates the request at sandbox policy construction — before any OpenShell workspace, sandbox, provider profile, or sandbox-provider credential is created — failing with an `invalid_argument`-class error. Declared paths are appended to every network policy rule's `binaries` list, with no per-rule targeting and no curated list.

The supervisor matches the kernel-resolved executable path, so profiles declare exact installed paths; symlinks are resolved at match time. Binary selection is profile-owned; there is no central per-binary approval list. Session readiness verifies the merged rules against the gateway-reported effective policy exactly as before.

## Deployment semantics

- **Fail-closed startup**: partial, empty, or malformed auth/Gateway/config-repo configuration exits the process at startup. The Deployment restart policy (`Always`) surfaces misconfiguration as CrashLoopBackOff.
- **No probes**: the dispatcher has no HTTP listener. Fatal errors exit non-zero and restart the pod; a hung-but-running process is not auto-detected (see [Observability](#observability)).
- **Shutdown**: on SIGTERM the process drains in-flight sandbox sessions within an internal 22-minute deadline; `terminationGracePeriodSeconds` is 1500s and must stay above it.
- **Session registry is durable**: every session is tracked in the memory-server registry before it starts and reconciled by the replacement pod on startup (adopt or clean up abandoned sessions, release their locks). A registry outage degrades to best-effort bookkeeping while admission remains fail-closed; interrupted reconciliations leave records open for retry after restart.
- **Per-agent session mutex**: with multiple replicas, only one active sandbox session per agent exists cluster-wide. Admission acquires a memory-server lock before the session is created (a contended or failed acquisition creates nothing and reports `not-created`); crashed replicas are covered by TTL expiry of their lease, not by release. Disable with `AGENT_DISPATCHER_SESSION_LOCK_TTL_MS: '0'`.
- **Egress**: the namespace has no egress NetworkPolicy; the dispatcher reaches the Kubernetes API, memory endpoint, Gateway, and config repositories (HTTPS Git) directly. Config-repository fetches are not mediated by Squid in this deployment.

## Rollout plan

Apply changes in order using the deployment mechanism for your cluster:

1. **Select a published dispatcher image.** Use an immutable image reference containing the intended dispatcher revision.
2. **Verify protected credentials** are provisioned for the dispatcher without inspecting values.
3. **Create the Deployment with replicas set to `0`** so prerequisites can be verified before dispatch is enabled.
4. **Scale to `1`** and verify startup: `oc logs deployment/rehor-agent-dispatcher` must show `startup` and `ready` lifecycle events — memory credential preflight, Gateway authentication, and config-repo synchronization all pass before the loop starts.
5. **Enable preflights** by keeping `AGENT_DISPATCHER_CONFIG_REPOS` pointed at the onboarding agent repository; preflight cycles run at most once per agent every five minutes. No sandbox session is created until a preflight returns an actionable `start`.
6. **Pilot**: rebuild the onboarding runner image with the private-layout `Dockerfile.runner`, switch `AGENT_DISPATCHER_RUNTIME_LAYOUT` to `private`, and validate end-to-end sandbox sessions with confirmed cleanup. Legacy onboarding stays paused/untouched until the pilot is approved.
7. **Validate profile-requested egress in isolated staging** before relying on it. Use a synthetic public endpoint controlled by the platform — no real third-party endpoints and no production probes — and treat nothing as verified until each check has actually run and been observed:
   - Exercise one declared profile request end to end; confirm a disabled flag and a structurally invalid request each fail at policy construction with no sandbox, workspace, or credential created.
   - Verify the gateway-reported effective policy matches the requested rule exactly, and that an invalid request never produces a sandbox.
   - Validate the actual deployed images — the dispatcher build and the deployed OpenShell supervisor/gateway images — not only the source tree: the running builds must carry the profile-rule enforcement.
   - Ensure the supervisor's opt-in hostname re-resolution at CONNECT time stays off in the deployed configuration.
   - Enabling `AGENT_DISPATCHER_PUBLIC_EGRESS_ENABLED` — the single existing gate for both central public egress and profile egress — requires independent security signoff. The existing global entries are unchanged by this work.

Existing polling instances are not migrated by deploying the dispatcher. Avoid enrolling an instance in both paths at once.

## Rollback

- **Disable dispatching**: set `AGENT_DISPATCHER_REPLICAS: '0'` using the deployment system. The pod terminates with the 22-minute drain.
- **Full removal**: remove the Deployment and its ServiceAccount using the deployment system.
- **Profile-requested egress**: remove the `sandbox.egress` request from the profile — destination control is team-owned, so revocation is a profile change, not a dispatcher rebuild. With `AGENT_DISPATCHER_PUBLIC_EGRESS_ENABLED=false` — the unchanged default — any non-empty request is rejected before sandbox creation and centrally compiled public egress is disabled too; absent or empty requests keep the sandbox policy unchanged. No defaults change.
- **Per-profile services gateway**: remove the `PROXY_URL` entry from the profile — gateway choice is team-owned, so revocation is a profile change, not a dispatcher rebuild. With `AGENT_DISPATCHER_PROFILE_GATEWAY_ENABLED=false` — the unchanged default — any profile declaring `PROXY_URL` fails closed before sandbox creation: it does not execute using the deployment gateway fallback. Profiles without `PROXY_URL` keep the deployment-global `AGENT_DISPATCHER_SERVICE_GATEWAY_URL`, and an unset `PROXY_URL` never changes behavior. No defaults change.
- **After any dispatcher removal/restart with in-flight sessions**: the replacement pod's startup reconciliation adopts or cleans up abandoned sessions and releases their locks automatically. Verify no orphaned Gateway resources remain for records marked `abandoned` with reason `adopt-timeout` (resources intentionally left in place) or after interrupted reconciliations (logged as `sandbox.reconcile` failures; they retry on the next restart). Ambiguous or interrupted cleanups still require manual reconciliation through the Gateway before the agent's in-flight reservation is considered released.
- **Image regression**: restore the previous known-good image reference.

Ad-hoc test Jobs remain available for experiments but are no longer required for routine dispatcher operation.

## Observability

- **Lifecycle logs**: the dispatcher emits structured JSON lifecycle events with ISO 8601 timestamps (`startup`, `configuration`, `kubernetes.token_request`, `memory.*`, `gateway.authentication`, `gateway.oidc`, `preflight.cycle`, `preflight.error`, `preflight.run`, `sandbox.session`, `sandbox.cleanup`, `sandbox.lock`, `sandbox.registry`, `sandbox.reconcile`, `shutdown`) to stdout. Cheap steps log one completion record; per-profile cycle decisions and per-entry preflight outcomes carry the profile/repository/agentId identity. Inspect with `oc logs deployment/rehor-agent-dispatcher`.
- **Alerting**: monitor available replicas against desired replicas and alert on sustained unavailability. Suppress alerts when dispatch is intentionally scaled to zero.
- **Limitations**: no metrics port and no in-process hang detection. Preflight cycles and cleanup failures are visible in logs and (for completed work) in the memory-server dashboard; GlitchTip/metrics integration is a follow-up if operational need arises.
