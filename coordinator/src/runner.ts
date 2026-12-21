import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type { CompatibilitySink, PreflightCycleInput } from "./adapters/compatibility";
import { FileCycleAdmission } from "./adapters/file-admission";
import { PythonCoordinatorBridge } from "./bridges/python";
import { type CoordinatorResult, RuntimeCleanupError } from "./coordinator";
import type { PreparedCycleInput, SandboxCycleInput } from "./cycle-input";
import { prepareCycleInput } from "./cycle-input";
import { resolveModelGatewayPorts } from "./deployment-config";
import { providerDiagnostic, runtimeErrorDetails } from "./diagnostics";
import type { RehorRun, RepositorySnapshot, TaskIdentity } from "./domain/run";
import { isOpenCodeRuntime } from "./domain/runtime-selection";
import { sha256Hash } from "./instructions";
import { type LogFields, type Logger, nullLogger } from "./log";
import { type CoordinatorLoopResult, LoopErrorPhase, runCoordinatorLoop } from "./loop";
import type { CompatibilityWriters } from "./ports/compatibility";
import type { PythonBridge } from "./ports/python-bridge";
import type { McpServerConfig } from "./ports/runtime-config";
import { LegacyCompatibilityProjection } from "./projections/compatibility";
import {
  createDefaultRuntimeRegistry,
  createOpenCodeRuntimeFactory,
  executeConfiguredRun,
  type RuntimeFactoryRegistry,
} from "./runtime-factory";
import type {
  OpenCodeDeploymentConfig,
  OpenCodeProviderConfig,
  OpenCodeSupervisorOptions,
} from "./runtimes/opencode";
import {
  OPENCODE_VERTEX_PROXY_URL_ENVIRONMENT,
  resolveVertexProxyUrl,
} from "./runtimes/opencode/environment";
import {
  parseVertexAllowedModels,
  resolveDefaultSmallModel,
} from "./runtimes/opencode/model-defaults";
import { renderOpenCodeConfigForCycle } from "./runtimes/opencode/render";
import { CycleDecision, CycleScheduler, consumeSleepSignal, sleep } from "./scheduler";

const execFileAsync = promisify(execFile);

/**
 * Python cleanup may run `go clean`, `npm cache clean`, and `git gc` with their
 * own timeouts. Bound it independently of the run signal so shutdown still
 * cleans up after an attempt.
 */
const CLEANUP_TIMEOUT_MS = 5 * 60_000;

export interface RunBuildOptions {
  scriptDir: string;
  instanceId: string;
  label: string;
  workspacePath?: string;
  repository?: string;
  snapshot?: RepositorySnapshot;
  task?: TaskIdentity | null;
  policyVersion?: string;
  reasoningEffort?: string;
}

export interface RuntimeRegistryOptions {
  logger?: Logger;
  workspaceRoot: string;
  openCodeDeployment?: OpenCodeDeploymentConfig;
  openCodeCommand?: string;
  openCodeExpectedVersion?: string | RegExp;
  openCodeWorkspaceOwnerUid?: number;
  environment?: NodeJS.ProcessEnv;
}

export interface CoordinatorRunnerOptions {
  logger?: Logger;
  scriptDir: string;
  label: string;
  instanceId: string;
  dataDirectory: string;
  lockPath: string;
  sleepSignalPath: string;
  writers: CompatibilityWriters;
  compatibility?: Pick<CompatibilitySink, "writePreflightCycle">;
  bridge?: PythonBridge;
  pythonExecutable?: string;
  pythonCwd?: string;
  workspaceRoot?: string;
  openCodeDeployment?: OpenCodeDeploymentConfig;
  openCodeCommand?: string;
  openCodeExpectedVersion?: string | RegExp;
  openCodeWorkspaceOwnerUid?: number;
  environment?: NodeJS.ProcessEnv;
  policyVersion?: string;
  initialIntervalSeconds?: number;
  initialIdleIntervalSeconds?: number;
  maxPreflightBackoffSeconds?: number;
  maxCycles?: number;
  once?: boolean;
  /** Dispatcher sandbox input (REHOR-233): one delivered prompt, no preflight. */
  sandboxInput?: SandboxCycleInput;
  signal?: AbortSignal;
  shutdownSignal?: AbortSignal;
  onReady?: () => void;
  onError?: (error: unknown, phase: LoopErrorPhase) => void | Promise<void>;
}

export async function buildRehorRun(
  prepared: PreparedCycleInput,
  options: RunBuildOptions,
): Promise<RehorRun> {
  if (!prepared.prompt) throw new Error("cannot build a run without a prepared prompt");
  const workspacePath = await realpath(options.workspacePath ?? options.scriptDir).catch(
    () => options.workspacePath ?? options.scriptDir,
  );
  const repository =
    options.repository ??
    (await gitValue(workspacePath, ["remote", "get-url", "origin"])) ??
    workspacePath;
  const snapshot = options.snapshot ?? (await inspectSnapshot(workspacePath));

  return {
    schemaVersion: "1",
    runId: randomUUID(),
    attemptId: randomUUID(),
    instanceId: options.instanceId,
    label: options.label,
    workflowId: prepared.config.workflow,
    prompt: prepared.prompt,
    task: options.task ?? null,
    worktree: { path: workspacePath, repository: redactRepository(repository), snapshot },
    instructionHash: prepared.instructionHash,
    configHash: prepared.configHash,
    policyHash: sha256Hash(options.policyVersion ?? "rehor-coordinator-policy-v1"),
    runtimeId: prepared.config.runtimeId,
    provider: {
      id: prepared.config.providerId,
      requestedModel: prepared.config.model,
      ...(options.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: options.reasoningEffort }),
    },
    limits: {
      timeoutMs: Math.max(1, Math.floor(prepared.config.cycleTimeoutSeconds * 1000)),
      budgetUsd: prepared.config.budgetUsd,
    },
    preflightPayloadRef: prepared.preflightPayloadRef,
  };
}

export function validateOpenCodeDeployment(
  prepared: PreparedCycleInput,
  deployment: OpenCodeDeploymentConfig = {},
  environment: NodeJS.ProcessEnv = process.env,
): void {
  if (!isOpenCodeRuntime(prepared.config.runtimeId)) return;
  const gatewayPorts = resolveModelGatewayPorts(deployment.modelGatewayPorts);
  if (deployment.providerId !== undefined && deployment.providerId !== prepared.config.providerId) {
    throw new Error(
      `OpenCode deployment provider '${deployment.providerId}' does not match prepared provider '${prepared.config.providerId}'`,
    );
  }
  if (deployment.model !== undefined && deployment.model !== prepared.config.model) {
    throw new Error(
      `OpenCode deployment model '${deployment.model}' does not match prepared model '${prepared.config.model}'`,
    );
  }
  const providers = deployment.providers ?? [];
  const selectedProvider = providers.find((provider) => provider.id === prepared.config.providerId);
  if (selectedProvider === undefined) {
    throw new Error(
      `OpenCode deployment does not declare prepared provider '${prepared.config.providerId}'; ` +
        "supply a deployment config (--opencode-deployment-config or " +
        "REHOR_OPENCODE_DEPLOYMENT_CONFIG) that declares it",
    );
  }
  if (selectedProvider.id === "rehor-openai-chat" || selectedProvider.id === "vertex") {
    const modelId = prepared.config.model.slice(prepared.config.model.lastIndexOf("/") + 1);
    if (selectedProvider.models?.[modelId] === undefined) {
      throw new Error(
        `OpenCode deployment provider '${selectedProvider.id}' does not declare prepared model '${modelId}'`,
      );
    }
    if (selectedProvider.id === "vertex") {
      const allowedModels = parseVertexAllowedModels(environment.VERTEX_ALLOWED_MODELS);
      if (allowedModels.length === 0) {
        throw new Error("OpenCode Vertex provider requires VERTEX_ALLOWED_MODELS");
      }
      if (!allowedModels.includes(modelId)) {
        throw new Error(`OpenCode Vertex model '${modelId}' is not in VERTEX_ALLOWED_MODELS`);
      }
      const smallModel =
        deployment.smallModel ??
        resolveDefaultSmallModel(
          selectedProvider.id,
          prepared.config.model,
          providers,
          allowedModels,
        ) ??
        prepared.config.model;
      const smallModelId = smallModel.slice(smallModel.lastIndexOf("/") + 1);
      if (smallModelId !== modelId && selectedProvider.models?.[smallModelId] === undefined) {
        throw new Error(`OpenCode Vertex provider does not declare small model '${smallModelId}'`);
      }
      if (!allowedModels.includes(smallModelId)) {
        throw new Error(
          `OpenCode Vertex small model '${smallModelId}' is not in VERTEX_ALLOWED_MODELS`,
        );
      }
    }
  }
  if (selectedProvider.id === "rehor-openai" || selectedProvider.id === "rehor-openai-chat") {
    validateOpenAIGatewayConfig(selectedProvider, environment, gatewayPorts);
  }
  if (selectedProvider.id === "vertex") {
    validateVertexProxyConfig(selectedProvider, environment);
  }
  renderOpenCodeConfigForCycle(
    prepared.config,
    prepared.config.providerId,
    deployment,
    undefined,
    parseVertexAllowedModels(environment.VERTEX_ALLOWED_MODELS),
  );
}

function validateVertexProxyConfig(
  provider: OpenCodeProviderConfig,
  environment: NodeJS.ProcessEnv,
): void {
  if (
    exactEnvironmentReference(provider.settings?.baseURL) !== OPENCODE_VERTEX_PROXY_URL_ENVIRONMENT
  ) {
    throw new Error(
      `OpenCode deployment provider '${provider.id}' baseURL must reference ${OPENCODE_VERTEX_PROXY_URL_ENVIRONMENT}`,
    );
  }

  let parsedProxy: URL;
  try {
    parsedProxy = new URL(resolveVertexProxyUrl(environment));
  } catch {
    throw new Error(
      `OpenCode deployment provider '${provider.id}' has an invalid Vertex proxy URL`,
    );
  }
  if (
    parsedProxy.protocol !== "http:" ||
    !parsedProxy.hostname ||
    parsedProxy.port !== "8443" ||
    (parsedProxy.pathname !== "" && parsedProxy.pathname !== "/") ||
    parsedProxy.username ||
    parsedProxy.password ||
    parsedProxy.search ||
    parsedProxy.hash
  ) {
    throw new Error(
      `OpenCode deployment provider '${provider.id}' proxy URL must be http://<proxy-host>:8443`,
    );
  }
}

function isSandboxHttpsGateway(
  parsedGateway: URL,
  gatewayValue: string,
  environment: NodeJS.ProcessEnv,
  httpsPort: number,
): boolean {
  return (
    environment.REHOR_INPUT_SOURCE === "sandbox" &&
    parsedGateway.protocol === "https:" &&
    Number(parsedGateway.port || 443) === httpsPort &&
    !/[?#]/.test(gatewayValue.trim())
  );
}

function validateOpenAIGatewayConfig(
  provider: OpenCodeProviderConfig,
  environment: NodeJS.ProcessEnv,
  ports: { http: number; https: number },
): void {
  const baseURL = provider.settings?.baseURL;
  if (typeof baseURL !== "string" || !baseURL.trim()) {
    throw new Error(`OpenCode deployment provider '${provider.id}' requires a gateway URL`);
  }
  const gatewayEnvironment = exactEnvironmentReference(baseURL.trim());
  const gatewayValue = gatewayEnvironment ? environment[gatewayEnvironment] : baseURL;
  if (!gatewayValue?.trim()) {
    throw new Error(
      `OpenCode deployment provider '${provider.id}' requires gateway URL environment variable '${gatewayEnvironment}'`,
    );
  }

  let parsedGateway: URL;
  try {
    parsedGateway = new URL(gatewayValue.trim());
  } catch {
    throw new Error(`OpenCode deployment provider '${provider.id}' has an invalid gateway URL`);
  }
  // URL normalizes explicit default ports (:80 and :443) to an empty port.
  const internalGateway =
    parsedGateway.protocol === "http:" && Number(parsedGateway.port || 80) === ports.http;
  const sandboxGateway = isSandboxHttpsGateway(
    parsedGateway,
    gatewayValue,
    environment,
    ports.https,
  );
  if (
    (!internalGateway && !sandboxGateway) ||
    !parsedGateway.hostname ||
    parsedGateway.pathname !== "/v1" ||
    parsedGateway.username ||
    parsedGateway.password ||
    parsedGateway.search ||
    parsedGateway.hash
  ) {
    const allowed =
      environment.REHOR_INPUT_SOURCE === "sandbox"
        ? `http://<proxy-host>:${ports.http}/v1 or https://<proxy-host>:${ports.https}/v1`
        : `http://<proxy-host>:${ports.http}/v1`;
    throw new Error(`OpenCode deployment provider '${provider.id}' gateway URL must be ${allowed}`);
  }

  const tokenEnvironment = exactEnvironmentReference(provider.settings?.apiKey);
  if (!tokenEnvironment) {
    throw new Error(
      `OpenCode deployment provider '${provider.id}' apiKey must reference the bot-to-proxy token environment`,
    );
  }
  if (!environment[tokenEnvironment]?.trim()) {
    throw new Error(
      `OpenCode deployment provider '${provider.id}' requires bot-to-proxy token environment '${tokenEnvironment}'`,
    );
  }
}

function exactEnvironmentReference(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^(?:\{env:([A-Za-z_][A-Za-z0-9_]*)\}|\$\{([A-Za-z_][A-Za-z0-9_]*)\})$/.exec(value);
  return match?.[1] ?? match?.[2];
}

export function createRuntimeRegistryForCycle(
  prepared: PreparedCycleInput,
  options: RuntimeRegistryOptions,
): RuntimeFactoryRegistry {
  const deployment = options.openCodeDeployment ?? {};
  const environment = options.environment ?? process.env;
  const registry = createDefaultRuntimeRegistry({
    env: environment,
    mcpServers: resolveMcpServers(
      prepared.config.mcpServers ?? prepared.config.openCodeMcpServers ?? {},
      environment,
    ),
    allowedTools: prepared.config.allowedTools ?? [],
  });
  validateOpenCodeDeployment(prepared, deployment, environment);
  if (!isOpenCodeRuntime(prepared.config.runtimeId)) return registry;

  const server: OpenCodeSupervisorOptions = {
    logger: options.logger,
    workspaceRoot: options.workspaceRoot,
    ...(options.openCodeCommand === undefined ? {} : { command: options.openCodeCommand }),
    ...(options.openCodeExpectedVersion === undefined
      ? {}
      : { expectedVersion: options.openCodeExpectedVersion }),
    ...(options.openCodeWorkspaceOwnerUid === undefined
      ? {}
      : { workspaceOwnerUid: options.openCodeWorkspaceOwnerUid }),
  };
  registry.register(
    createOpenCodeRuntimeFactory({
      base: options.environment,
      config: deployment,
      ...(prepared.config.declaredEnvVars === undefined
        ? {}
        : { declared: prepared.config.declaredEnvVars }),
      ...(prepared.config.declaredSandboxEnvVars === undefined
        ? {}
        : { declaredSandbox: prepared.config.declaredSandboxEnvVars }),
      ...(prepared.config.declaredEnvLiterals === undefined
        ? {}
        : { declaredLiterals: prepared.config.declaredEnvLiterals }),
      server,
      logger: options.logger,
    }),
  );
  return registry;
}

export async function runCoordinator(
  options: CoordinatorRunnerOptions,
): Promise<CoordinatorLoopResult<CoordinatorResult>> {
  const logger = options.logger ?? nullLogger;
  const errorContexts = new WeakMap<object, LogFields>();
  const bridge =
    options.bridge ??
    new PythonCoordinatorBridge({
      executable: options.pythonExecutable,
      cwd: options.pythonCwd ?? options.scriptDir,
      logger,
    });
  const scheduler = new CycleScheduler({
    intervalMs: secondsToMs(options.initialIntervalSeconds ?? 300, "initialIntervalSeconds"),
    idleIntervalMs: secondsToMs(
      options.initialIdleIntervalSeconds ?? 300,
      "initialIdleIntervalSeconds",
    ),
    ...(options.maxPreflightBackoffSeconds === undefined
      ? {}
      : {
          maxPreflightBackoffMs: secondsToMs(
            options.maxPreflightBackoffSeconds,
            "maxPreflightBackoffSeconds",
          ),
        }),
  });
  const projection = new LegacyCompatibilityProjection(options.writers, logger);
  const workspaceRoot = options.workspaceRoot ?? options.scriptDir;
  const environment = { ...(options.environment ?? process.env) };
  const cleanupBetweenCycles = async (): Promise<void> => {
    logger.log("DEBUG", "Cycle cleanup started");
    const cleanup = await bridge.cleanupBetweenCycles?.(
      { scriptDir: options.scriptDir },
      AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
    );
    if (typeof cleanup?.diskFreeMb === "number") {
      await options.writers.metrics?.observe({
        type: "gauge",
        name: "devbot_disk_free_mb",
        value: cleanup.diskFreeMb,
        labels: {},
      });
    }
    logger.log("INFO", "Cycle cleanup finished", { disk_free_mb: cleanup?.diskFreeMb });
  };

  return runCoordinatorLoop<CoordinatorResult>({
    admission: new FileCycleAdmission(options.lockPath, options.pythonExecutable),
    scheduler,
    prepare: async (signal) => {
      await bridge.runScheduledMaintenance?.({ scriptDir: options.scriptDir }, signal);
      const prepared = await prepareCycleInput(bridge, {
        scriptDir: options.scriptDir,
        label: options.label,
        instanceId: options.instanceId,
        signal,
        ...(options.sandboxInput === undefined ? {} : { sandboxInput: options.sandboxInput }),
      });
      scheduler.updateIntervals({
        intervalMs: secondsToMs(prepared.config.intervalSeconds, "intervalSeconds"),
        idleIntervalMs: secondsToMs(prepared.config.idleIntervalSeconds, "idleIntervalSeconds"),
      });
      // Fail during preparation, with preflight-error backoff, rather than on
      // every run attempt when the deployment cannot serve this selection.
      validateOpenCodeDeployment(prepared, options.openCodeDeployment, environment);
      // Persist the cycle payload where the agent's own tools can reach it.
      // The work prompt is also the model's first message, but agents
      // reliably locate and grep workspace files; a large JSON prompt is
      // otherwise easy to misread as missing (observed: a resolve cycle
      // reporting "searched workspace data and bot log with no matching
      // payload" while the complete resolver context sat in its prompt).
      if (prepared.prompt !== undefined)
        await writeFile(resolve(options.dataDirectory, "cycle-input.json"), prepared.prompt, {
          mode: 0o600,
        });
      logger.log("INFO", "Cycle configuration prepared", {
        runtime: prepared.config.runtimeId,
        provider: prepared.config.providerId,
        model: prepared.config.model,
        workspace: workspaceRoot,
      });
      return prepared;
    },
    run: async (prepared, signal) => {
      const run = await buildRehorRun(prepared, {
        scriptDir: options.scriptDir,
        instanceId: options.instanceId,
        label: options.label,
        workspacePath: options.scriptDir,
        policyVersion: options.policyVersion,
      });
      const context = {
        run_id: run.runId,
        attempt_id: run.attemptId,
        task_key: run.task?.key ?? null,
        model: run.provider.requestedModel,
        runtime: run.runtimeId,
        provider: run.provider.id,
        workspace: run.worktree.path,
      };
      return logger.scope(context, async () => {
        const runLogger = logger.child(context);
        logger.log("INFO", "Run started");
        let terminalLogged = false;
        try {
          if (prepared.config.gitConfigGlobal) {
            environment.GIT_CONFIG_GLOBAL = prepared.config.gitConfigGlobal;
          }
          const registry = createRuntimeRegistryForCycle(prepared, {
            workspaceRoot,
            openCodeDeployment: options.openCodeDeployment,
            openCodeCommand: options.openCodeCommand,
            openCodeExpectedVersion: options.openCodeExpectedVersion,
            openCodeWorkspaceOwnerUid: options.openCodeWorkspaceOwnerUid,
            environment,
            logger: runLogger,
          });
          const result = await executeConfiguredRun(registry, run, {
            signal,
            projection,
            logger: runLogger,
            preparedConfig: prepared.config,
            nativeConfig: prepared.nativeConfig,
          });
          logger.log(
            result.terminal.payload.state === "failed" ? "ERROR" : "INFO",
            "Run terminal",
            {
              state: result.terminal.payload.state,
              duration_ms: result.durationMs,
            },
          );
          terminalLogged = true;
          if (result.error !== undefined) throw result.error;
          const { state, reason } = result.terminal.payload;
          if (
            state === "timed_out" ||
            (state === "failed" &&
              reason !== "budget_exceeded" &&
              reason !== "max_turns" &&
              reason !== "error_max_turns")
          ) {
            throw new Error(
              `runtime returned a ${state} terminal state: ${providerDiagnostic(reason)}`,
            );
          }
          return result;
        } catch (error) {
          if (!terminalLogged)
            logger.log("ERROR", "Run terminal", {
              state: signal.aborted ? "interrupted" : "failed",
            });
          const failure =
            error instanceof Error ? error : new Error("Run failed", { cause: error });
          errorContexts.set(failure, context);
          // Runtime errors can embed request payloads. Classify them rather than logging raw messages.
          logger.log("ERROR", "Run failed", {
            diagnostic: providerDiagnostic(error),
            exc_info: runtimeErrorDetails(error),
          });
          throw failure;
        }
      });
    },
    isRunFailureOnAbort: (error) => error instanceof RuntimeCleanupError,
    afterRun: cleanupBetweenCycles,
    sleepSignal: () => consumeSleepSignal(options.sleepSignalPath),
    sleep: async (delayMs, signal) => {
      logger.log("INFO", "Coordinator sleeping", { delay_ms: delayMs });
      if (!options.once) await sleep(delayMs, signal);
    },
    maxCycles: options.maxCycles ?? (options.once ? 1 : undefined),
    signal: options.signal,
    shutdownSignal: options.shutdownSignal,
    onDecision: async (plan, prepared, signal) => {
      logger.log("INFO", "Preflight outcome", {
        decision: plan.decision,
        action: prepared?.preflight?.action ?? null,
        consecutive_errors: plan.consecutivePreflightErrors,
      });
      options.onReady?.();
      if (plan.decision === CycleDecision.Run) {
        if (prepared?.preflight?.action === "start") {
          await bridge.idlePreflightStart?.(
            { scriptDir: options.scriptDir, instanceId: options.instanceId },
            signal,
          );
          await options.writers.metrics?.observe({
            type: "counter",
            name: "devbot_preflight_outcome_total",
            value: 1,
            labels: { label: options.label, action: "start" },
          });
          await options.writers.metrics?.observe({
            type: "gauge",
            name: "devbot_preflight_consecutive_errors",
            value: plan.consecutivePreflightErrors,
            labels: { label: options.label },
          });
        }
        return;
      }
      const preflight = prepared?.preflight;
      if (plan.decision === CycleDecision.Idle && prepared) {
        await bridge.idlePreflightSkip?.(
          {
            scriptDir: options.scriptDir,
            instanceId: options.instanceId,
            idleCycleLimit: prepared.config.idleCycleLimit,
            cooldownSeconds: prepared.config.idleReminderCooldownSeconds,
          },
          signal,
        );
      }
      const state = plan.decision === CycleDecision.Idle ? "idle" : "error";
      const input: PreflightCycleInput = {
        label: options.label,
        instanceId: options.instanceId,
        state,
        transcript: preflight?.transcript ?? "",
        inputPrompt: preflight?.transcript ?? "",
      };
      await options.writers.metrics?.observe({
        type: "counter",
        name: "devbot_work_type_total",
        value: 1,
        labels: { label: options.label, work_type: state },
      });
      await options.writers.metrics?.observe({
        type: "gauge",
        name: "devbot_preflight_consecutive_errors",
        value: plan.consecutivePreflightErrors,
        labels: { label: options.label },
      });
      await options.compatibility?.writePreflightCycle(input);
      await cleanupBetweenCycles();
    },
    onError: async (error, phase) => {
      const context =
        typeof error === "object" && error !== null ? (errorContexts.get(error) ?? {}) : {};
      return logger.scope(context, async () => {
        if (phase !== LoopErrorPhase.Run)
          logger.log("ERROR", "Coordinator phase failed", { phase }, error);
        // Housekeeping and reporting failures do not change the cycle outcome,
        // so they must not overwrite the status the cycle already published.
        if (phase !== LoopErrorPhase.Cleanup && phase !== LoopErrorPhase.Decision) {
          await options.writers.status?.write({
            state: "error",
            message:
              phase === LoopErrorPhase.Prepare
                ? "Preflight failed — check bot.log"
                : "Coordinator failed — check bot.log",
            instanceId: options.instanceId,
          });
        }
        await options.writers.metrics?.observe({
          type: "counter",
          name: "devbot_coordinator_errors_total",
          value: 1,
          labels: { label: options.label, phase },
        });
        await options.onError?.(error, phase);
      });
    },
  });
}

async function inspectSnapshot(path: string): Promise<RepositorySnapshot> {
  const [ref, commitSha, status] = await Promise.all([
    gitValue(path, ["symbolic-ref", "--short", "HEAD"]),
    gitValue(path, ["rev-parse", "HEAD"]),
    gitValue(path, ["status", "--porcelain", "--untracked-files=all"]),
  ]);
  return {
    ref: ref ?? "unknown",
    commitSha: commitSha ?? "unknown",
    dirty: status === undefined || status.length > 0,
  };
}

async function gitValue(path: string, args: readonly string[]): Promise<string | undefined> {
  try {
    const result = await execFileAsync("git", ["-C", path, ...args], {
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
    });
    const value = String(result.stdout).trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

function redactRepository(value: string): string {
  try {
    const parsed = new URL(value);
    parsed.username = "";
    parsed.password = "";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return value.replace(/\/\/[^/@]+@/, "//");
  }
}

function resolveMcpServers(
  servers: Readonly<Record<string, McpServerConfig>>,
  environment: NodeJS.ProcessEnv,
): Readonly<Record<string, McpServerConfig>> {
  return Object.fromEntries(
    Object.entries(servers).map(([name, server]) => {
      if ("command" in server) {
        return [
          name,
          {
            ...server,
            command: resolveReference(server.command, environment, `${name}.command`),
            ...(server.args === undefined
              ? {}
              : {
                  args: server.args.map((value, index) =>
                    resolveReference(value, environment, `${name}.args[${index}]`),
                  ),
                }),
            ...(server.env === undefined
              ? {}
              : { env: resolveRecord(server.env, environment, `${name}.env`) }),
          },
        ];
      }
      return [
        name,
        {
          ...server,
          url: resolveReference(server.url, environment, `${name}.url`),
          ...(server.headers === undefined
            ? {}
            : { headers: resolveRecord(server.headers, environment, `${name}.headers`) }),
        },
      ];
    }),
  );
}

function resolveRecord(
  values: Readonly<Record<string, string>>,
  environment: NodeJS.ProcessEnv,
  path: string,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key,
      resolveReference(value, environment, `${path}.${key}`),
    ]),
  );
}

function resolveReference(value: string, environment: NodeJS.ProcessEnv, path: string): string {
  return value.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g,
    (_match, dollarName, envName) => {
      const name = dollarName ?? envName;
      const resolved = environment[name];
      if (resolved === undefined)
        throw new Error(`missing environment variable ${name} for MCP ${path}`);
      return resolved;
    },
  );
}

function secondsToMs(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`${name} must be non-negative`);
  const milliseconds = value * 1000;
  if (!Number.isSafeInteger(milliseconds)) throw new RangeError(`${name} is too large`);
  return milliseconds;
}
