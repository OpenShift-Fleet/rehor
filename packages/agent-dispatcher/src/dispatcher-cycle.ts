import { isPreflightLogDiagnostic, normalizeExecutionDiagnostic, thrownMessage, type JenkinsInstances, type PreflightExecutionDiagnostic, type SlackWebhookConfig } from "@rehor/preflights";
import { agentId } from "./agent-identity.js";
import { discoverAgentProfiles, ProfileYamlError } from "./agent-profiles.js";
import type { AgentProfile } from "./agent-profiles.js";
import { parseConfigRepositories, syncConfigRepositories } from "./config-repositories.js";
import type { SessionCompletion, SessionDispatcher } from "./dispatch-sessions.js";
import { createLifecycleLogger, isolateLifecycleLogger, profileLogValue, repositoryLogValue, type LifecycleDecision, type LifecycleLogger, type LogOptions } from "./logging.js";
import { isPreflightDiagnostic, PreflightConfigurationError, type PreflightDiagnostic } from "./preflight-diagnostics.js";
import { loadInstanceRepos, runTsPreflight, validateRequiredPreflightWiring } from "./preflight-engine-ts.js";
import type { PreflightWiringField, TsPreflightWiring, WorkPreflightResult } from "./preflight-engine-ts.js";
import { mergeProfileEnvironment } from "./runtime-environment.js";
import { isScheduleActive } from "./schedule.js";
import { createSecretValueLedger, type SecretReader, type SecretValueLedger } from "./secret-rendering.js";
export type DispatcherCycleDependencies = {
  parseRepositories: typeof parseConfigRepositories;
  syncRepositories: typeof syncConfigRepositories;
  discoverProfiles: typeof discoverAgentProfiles;
  preflight: typeof runTsPreflight;
};

export type DispatcherCycleOptions = {
  repositoriesJson: string;
  cacheRoot: string;
  /** Complete caller-supplied environment, or a per-profile environment resolver. */
  env: NodeJS.ProcessEnv | ((profile: AgentProfile) => NodeJS.ProcessEnv | Promise<NodeJS.ProcessEnv>);
  dispatcher: SessionDispatcher;
  /** Sandbox launch for a start decision; agentId identifies the session mutex.
   * The repository URL arrives last so session records can name the owner.
   * The secret ledger carries the values this dispatch's preflight entries
   * rendered, in memory only, so the launch path can detect rotation between
   * the preflight reads and sandbox creation. */
  launch: (profile: AgentProfile, agentId: string, prompt: string, decision: Extract<WorkPreflightResult, { action: "start" }>, repository: string, secretLedger?: SecretValueLedger) => Promise<SessionCompletion>;
  /**
   * Mints the short-lived memory credential the preflight engine uses for
   * memory-server task fetches. Called once per cycle; a minting failure
   * fails every profile in the cycle rather than silently dropping
   * authentication.
   */
  memoryCredential?: () => Promise<string>;
  /**
   * Services-gateway base URL: the proxy route whose /jira, /github, and
   * /gitlab path prefixes carry external-system preflight traffic. Absent
   * wiring surfaces as an execution error inside the preflights that need
   * it, never a silent skip.
   */
  serviceGatewayUrl?: URL;
  /**
   * Lifecycle logger for per-profile preflight error reporting; defaults to
   * the process stdout lifecycle logger. Injected for tests.
   */
  logger?: LifecycleLogger;
  /** Persistent preflight state directory; see {@link TsPreflightWiring.stateDir}. */
  preflightStateDir?: string;
  /** Slack webhook channels; see {@link TsPreflightWiring.slackWebhooks}. */
  slackWebhooks?: SlackWebhookConfig;
  writePullRequestSnapshot?: TsPreflightWiring["writePullRequestSnapshot"];
  /** Jenkins endpoints and idp job overrides; see {@link TsPreflightWiring.jenkins}. */
  jenkins?: { instances: JenkinsInstances; idpJobs?: readonly string[] };
  /**
   * Tier-2 Kubernetes Secret reader for preflight `with:` parameters carrying
   * `${{ secret('name','key') }}` references; see
   * {@link TsPreflightOptions.readSecret}. Profiles whose entries declare no
   * references never touch it.
   */
  secretReader?: SecretReader;
  dependencies?: Partial<DispatcherCycleDependencies>;
  /** Monotonic milliseconds; injectable for tests. */
  now?: () => number;
  /** Wall clock for schedule-window evaluation; injectable for tests.
   * Distinct from the monotonic `now`, which carries durations and
   * cooldowns only and must never hold absolute time. */
  scheduleClock?: () => Date;
  signal?: AbortSignal;
};

export type CycleProfileStatus = {
  agentId: string;
  status: "started" | "busy" | "shutdown" | "skip" | "error" | "no-scripts" | "throttled" | "off-schedule";
};

export type DispatcherCycleResult =
  | { status: "invalid-config"; repositories: [] }
  | { status: "complete"; repositories: Array<
      | { index: number; status: "sync-error" | "discovery-error" }
      | { index: number; status: "processed"; profiles: CycleProfileStatus[] }
    > };

// Per-agent check cooldowns. Preflight runs are per agent and in-process
// (the TS engine), so one agent's preflight never blocks another's.
const lastChecks = new WeakMap<SessionDispatcher, Map<string, number>>();
const intervalMs = 5 * 60_000;

/** Best-effort per-profile preflight error log; isolated from logger failures. */
const defaultLogger = isolateLifecycleLogger(createLifecycleLogger());

/** Sanitized instance identity shared by preflight records: fixed
 * identifiers only, with the opaque agentId for correlation. */
function cycleIdentity(profile: string, repository: string, agentId: string): LogOptions {
  const safeProfile = profileLogValue(profile);
  const safeRepository = repositoryLogValue(repository);
  return {
    ...(safeProfile !== undefined ? { profile: safeProfile } : {}),
    ...(safeRepository !== undefined ? { repository: safeRepository } : {}),
    agentId,
  };
}

/** Profile statuses map one-to-one onto the cycle-record decision vocabulary. */
const cycleDecisions: Record<CycleProfileStatus["status"], LifecycleDecision> = {
  started: "start",
  busy: "busy",
  shutdown: "shutdown",
  skip: "skip",
  error: "error",
  "no-scripts": "no-scripts",
  throttled: "throttled",
  "off-schedule": "off-schedule",
};

/** Diagnostics that satisfy the logging contract; malformed items are
 * dropped rather than rejecting the record's identity fields. */
function safeDiagnostics(value: unknown): PreflightDiagnostic[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const diagnostics = value.filter(isPreflightDiagnostic);
  return diagnostics.length > 0 ? diagnostics : undefined;
}

/** Engine skip/error results may carry structured configuration
 * diagnostics; read the optional property defensively and keep only
 * well-formed diagnostic objects. */
function decisionDiagnostics(decision: WorkPreflightResult): PreflightDiagnostic[] | undefined {
  if (decision.action !== "skip" && decision.action !== "error") return undefined;
  if (!("diagnostics" in decision)) return undefined;
  return safeDiagnostics(decision.diagnostics);
}

/**
 * Execute one dispatcher cycle. Preflight error text is logged verbatim and may
 * contain sensitive data; start/skip content and prompts are not logged.
 * Session completion is deliberately not awaited. As with SessionDispatcher,
 * reservations are process-local and unknown outcomes stay reserved.
 */
export async function runDispatcherCycle(options: DispatcherCycleOptions): Promise<DispatcherCycleResult> {
  const deps: DispatcherCycleDependencies = {
    parseRepositories: parseConfigRepositories,
    syncRepositories: syncConfigRepositories,
    discoverProfiles: discoverAgentProfiles,
    preflight: runTsPreflight,
    ...options.dependencies,
  };
  const logger = options.logger ? isolateLifecycleLogger(options.logger) : defaultLogger;
  // A preflight error must identify its owner: fixed identifiers only (the
  // human-meaningful profile name and config repository, plus the opaque
  // agentId for correlation with cycle results). Transcripts never enter logs.
  type PreflightErrorDetails = {
    reason: "configuration" | "execution";
    configurationField?: PreflightWiringField;
    diagnostics?: readonly PreflightDiagnostic[];
    preflightId?: string;
    logDiagnostic?: PreflightExecutionDiagnostic;
    preflightMessage?: string;
    errorDetails?: readonly string[];
  };
  const logPreflightError = (profile: string, repository: string, agentId: string, details: PreflightErrorDetails): void => {
    logger.log("preflight.error", "failure", {
      reason: details.reason,
      ...cycleIdentity(profile, repository, agentId),
      ...(details.configurationField !== undefined ? { configurationField: details.configurationField } : {}),
      ...(details.diagnostics !== undefined ? { diagnostics: details.diagnostics } : {}),
      ...(details.preflightId !== undefined ? { preflightId: details.preflightId } : {}),
      ...(details.logDiagnostic !== undefined ? { logDiagnostic: details.logDiagnostic } : {}),
      ...(details.preflightMessage !== undefined ? { preflightMessage: details.preflightMessage } : {}),
      ...(details.errorDetails !== undefined ? { errorDetails: details.errorDetails } : {}),
    });
  };
  // Best-effort monotonic clock for record durations; never fails a cycle.
  const monotonic = (): number | undefined => {
    try {
      const value = (options.now ?? performance.now)();
      return typeof value === "number" && Number.isFinite(value) ? value : undefined;
    } catch {
      return undefined;
    }
  };
  const elapsed = (startedAt: number | undefined): number | undefined => {
    if (startedAt === undefined) return undefined;
    const endedAt = monotonic();
    return endedAt !== undefined ? Math.max(0, endedAt - startedAt) : undefined;
  };
  // Wall clock for schedule windows, separate from the monotonic clock:
  // absolute times may jump (NTP, DST) where durations and cooldowns must
  // not. Never fails a cycle.
  const wallClock = options.scheduleClock ?? ((): Date => new Date());
  // Mint once per cycle so every profile shares one short-lived credential.
  // null marks a minting failure: fail every profile rather than run unauthenticated.
  let memoryToken: string | null | undefined;
  let memoryError: string | undefined;
  try {
    memoryToken = options.memoryCredential ? await options.memoryCredential() : undefined;
  } catch (error) {
    memoryToken = null;
    memoryError = thrownMessage(error);
  }
  let repositories;
  try {
    repositories = deps.parseRepositories(options.repositoriesJson);
  } catch {
    logger.log("preflight.cycle", "failure", { decision: "invalid-config" });
    return { status: "invalid-config", repositories: [] };
  }

  const results: Extract<DispatcherCycleResult, { status: "complete" }>["repositories"] = [];
  for (const [index, repository] of repositories.entries()) {
    if (options.signal?.aborted) break;
    let checkout;
    const syncStartedAt = monotonic();
    try {
      [checkout] = await deps.syncRepositories(options.cacheRoot, [repository], options.signal);
      if (!checkout) throw new Error("Missing checkout");
    } catch {
      // Repository identity only: a failed sync has no profile to name.
      const safeRepository = repositoryLogValue(repository.url);
      logger.log("preflight.cycle", "failure", {
        decision: "sync-error",
        durationMs: elapsed(syncStartedAt),
        ...(safeRepository !== undefined ? { repository: safeRepository } : {}),
      });
      results.push({ index, status: "sync-error" });
      continue;
    }
    let profiles;
    const discoveryStartedAt = monotonic();
    try {
      profiles = await deps.discoverProfiles(checkout.path);
    } catch (error) {
      // A typed preflight-configuration failure carries the profile and the
      // structured issues: log the safe identity and diagnostics before the
      // fail-closed discovery-error result. Unknown errors are never logged.
      let identity: LogOptions = {};
      if (error instanceof PreflightConfigurationError) {
        const diagnostics = safeDiagnostics(error.diagnostics);
        identity = cycleIdentity(error.profile, repository.url, agentId(repository.url, error.profile));
        logPreflightError(error.profile, repository.url, agentId(repository.url, error.profile), {
          reason: "configuration",
          ...(diagnostics !== undefined ? { diagnostics } : {}),
        });
      } else if (error instanceof ProfileYamlError) {
        identity = {
          ...cycleIdentity(error.profile, repository.url, agentId(repository.url, error.profile)),
          discovery: {
            file: "instance.yaml",
            category: error.yamlCategory,
            ...(/^[a-f0-9]{40}$/.test(checkout.revision) ? { revision: checkout.revision } : {}),
            ...(error.line === undefined ? {} : { line: error.line }),
          },
        };
      } else {
        const safeRepository = repositoryLogValue(repository.url);
        identity = safeRepository !== undefined ? { repository: safeRepository } : {};
      }
      logger.log("preflight.cycle", "failure", { decision: "discovery-error", durationMs: elapsed(discoveryStartedAt), ...identity });
      results.push({ index, status: "discovery-error" });
      continue;
    }
    const profileResults: CycleProfileStatus[] = [];
    results.push({ index, status: "processed", profiles: profileResults });
    for (const profile of profiles) {
      if (options.signal?.aborted) break;
      const id = agentId(repository.url, profile.name);
      const identity = cycleIdentity(profile.name, repository.url, id);
      // Reason for an error decision, reused by the cycle record; skip and
      // busy outcomes have no per-profile detail beyond fixed strings.
      let errorReason: "configuration" | "execution" | undefined;
      const profileStartedAt = monotonic();
      try {
        const status = await (async () => {
          if (options.signal?.aborted) return "shutdown" as const;
          const inherited = typeof options.env === "function" ? await options.env(profile) : options.env;
          const env = mergeProfileEnvironment(inherited, profile.preflightEnv);
          const required = validateRequiredPreflightWiring(env.BOT_INSTANCE_ID, env.BOT_MEMORY_URL, memoryToken);
          if (!required.ok) {
            errorReason = memoryToken === null && required.field === "memory credential" ? "execution" : "configuration";
            logPreflightError(profile.name, repository.url, id, {
              reason: errorReason,
              configurationField: required.field,
              ...(required.field === "memory credential" && memoryError !== undefined ? { preflightMessage: memoryError } : {}),
            });
            return "error" as const;
          }
          // Deployment-provided bot Jira identity: the default for the
          // `email` input of jira preflights. A non-secret identity read
          // from the merged environment (a profile may carry its own, like
          // BOT_INSTANCE_ID); it flows only into the preflight wiring —
          // never logs or cycle results. Wiring transports it verbatim;
          // blank is normalized once, at the run-context factory.
          const botJiraEmail =
            typeof env.BOT_JIRA_EMAIL === "string" ? env.BOT_JIRA_EMAIL : undefined;
          if (options.dispatcher.isInFlight(id)) return "busy" as const;
          if (options.signal?.aborted) return "shutdown" as const;
          // Schedule windows gate new dispatches only: in-flight sessions
          // drain above, and an inactive window returns before the cooldown
          // updates, so the first cycle inside a window dispatches
          // immediately.
          if (profile.schedule !== undefined && !isScheduleActive(profile.schedule.triggers, wallClock())) {
            return "off-schedule" as const;
          }
          let checks = lastChecks.get(options.dispatcher);
          if (!checks) {
            checks = new Map();
            lastChecks.set(options.dispatcher, checks);
          }
          const now = (options.now ?? (() => performance.now()))();
          if (!Number.isFinite(now)) throw new Error("Invalid monotonic clock");
          const last = checks.get(id);
          if (last !== undefined && now - last < intervalMs) return "throttled" as const;
          checks.set(id, now);
          const repos = await loadInstanceRepos(profile.instanceDir);
          // One ledger per dispatch decision: the values this run's preflight
          // entries render, held in memory only for the launch-time rotation
          // guard, then discarded with the decision.
          const secretLedger = createSecretValueLedger();
          const wiring: TsPreflightWiring = {
            ...required.wiring,
            ...(options.serviceGatewayUrl ? { proxyBaseUrl: options.serviceGatewayUrl.href } : {}),
            ...(repos !== undefined ? { repos } : {}),
            ...(options.preflightStateDir ? { stateDir: options.preflightStateDir } : {}),
            ...(options.slackWebhooks ? { slackWebhooks: options.slackWebhooks } : {}),
            ...(options.writePullRequestSnapshot ? { writePullRequestSnapshot: options.writePullRequestSnapshot } : {}),
            ...(options.jenkins ? { jenkins: options.jenkins } : {}),
            ...(botJiraEmail !== undefined ? { jiraEmail: botJiraEmail } : {}),
            // The profile's approved unit only — never the merged
            // environment, never process.env. Discovery validated every
            // name before this point.
            instanceEnv: profile.preflightEnv,
          };
          const decision = await deps.preflight({
            profile,
            wiring,
            signal: options.signal,
            repositoryUrl: repository.url,
            ...(options.secretReader ? { readSecret: options.secretReader } : {}),
            secretLedger,
          });
          if (decision.action === "error") errorReason = decision.reason ?? "execution";
          // One record per preflight entry: id, outcome, and the owner
          // identity. Entry content and transcripts never enter the record;
          // the engine returns no per-entry durations, so none are logged.
          const entryDiagnostics: Array<{ script: typeof decision.scripts[number]; diagnostic?: PreflightExecutionDiagnostic }> = [];
          for (const script of decision.scripts) {
            const logDiagnostic = script.logDiagnostic;
            entryDiagnostics.push({ script, diagnostic: normalizeExecutionDiagnostic(logDiagnostic) });
            logger.log("preflight.run", "success", {
              preflightId: script.name,
              decision: script.status,
              ...(typeof logDiagnostic === "string" && isPreflightLogDiagnostic(logDiagnostic) ? { logDiagnostic } : {}),
              ...identity,
            });
          }
          // Partial failures carry explicit error-only detail, never start/skip content.
          const failedEntries = decision.scripts.filter((script) => script.status === "error");
          for (const { script, diagnostic } of entryDiagnostics) {
            let logDiagnostic = diagnostic;
            if (logDiagnostic?.pullRequest) {
              const repository = logDiagnostic.pullRequest.repository.toLowerCase();
              const configured = script.name === "fabric-review-queue" && Object.values(repos ?? {}).some((entry) => {
                const upstream = typeof entry.upstream === "string" ? entry.upstream : "";
                const match = /^https:\/\/github\.com\/([a-z\d-]+\/[a-z\d_.-]+?)\/?$/i.exec(upstream);
                return match?.[1].replace(/\.git$/i, "").toLowerCase() === repository;
              });
              if (!configured) {
                const { pullRequest: _discarded, ...withoutContext } = logDiagnostic;
                logDiagnostic = withoutContext;
              }
            }
            if (logDiagnostic || script.status === "error" || script.errorDetails?.length) {
              logPreflightError(profile.name, repository.url, id, {
                reason: "execution", preflightId: script.name,
                ...(logDiagnostic ? { logDiagnostic } : script.status === "error" ? { logDiagnostic: { code: "error-result" as const } } : {}),
                ...(script.status === "error" ? { preflightMessage: script.content } : {}),
                ...(script.errorDetails?.length ? { errorDetails: script.errorDetails } : {}),
              });
            }
          }
          // The aggregate record covers configuration failures (structured
          // diagnostics, once) and error decisions with no entry records;
          // an all-error execution decision is fully described by its
          // per-entry records.
          if (decision.action === "error" && (decision.reason === "configuration" || failedEntries.length === 0 || decision.errorDetails?.length)) {
            const diagnostics = decisionDiagnostics(decision);
            logPreflightError(profile.name, repository.url, id, {
              reason: decision.reason ?? "execution",
              ...(diagnostics !== undefined ? { diagnostics } : {}),
              ...(decision.reason !== "configuration" && failedEntries.length === 0 ? { logDiagnostic: { code: "execution-failed" as const } } : {}),
              ...(decision.errorDetails?.length ? { errorDetails: decision.errorDetails } : {}),
            });
          }
          if (options.signal?.aborted) return "shutdown" as const;
          const dispatched = options.dispatcher.dispatch(id, decision, (prompt) => {
            if (decision.action !== "start") return "not-created";
            return options.launch(profile, id, prompt, decision, repository.url, secretLedger);
          });
          if (dispatched.status === "started") {
            // Defensive even if a future dispatcher implementation rejects completion.
            void dispatched.completion.catch(() => {});
          }
          return dispatched.status;
        })();
        profileResults.push({ agentId: id, status });
        // One completion record per profile: the decision, a duration, and
        // the owner identity. Busy explains itself; error defers detail to
        // the preflight.error records.
        logger.log("preflight.cycle", "success", {
          decision: cycleDecisions[status],
          durationMs: elapsed(profileStartedAt),
          ...(status === "busy" ? { reason: "session in progress" as const } : {}),
          ...(status === "error" && errorReason !== undefined ? { reason: errorReason } : {}),
          ...identity,
        });
      } catch (error) {
        logPreflightError(profile.name, repository.url, id, { reason: "execution", logDiagnostic: { code: "execution-failed" }, preflightMessage: thrownMessage(error) });
        profileResults.push({ agentId: id, status: "error" });
        logger.log("preflight.cycle", "success", { decision: "error", reason: "execution", durationMs: elapsed(profileStartedAt), ...identity });
      }
    }
  }
  return { status: "complete", repositories: results };
}
