/**
 * Generated native Effect-plugin bridge for OpenCode V2.1.2.
 * Effect is supplied by the native plugin host, requiring no configured
 * package. The policy plugin registers one RPC mirroring the native Tool
 * snapshot algebra: `whollyDisabled` ordered rule matching over the selected
 * agent's and the session's rulesets, registry listing, and the CodeMode
 * `execute` definition rule. Results carry tool names and statuses only.
 */
import { CATALOG_GATE_RPC_ID, CATALOG_GATE_RPC_METHOD } from "./catalog-gate";

export const OPEN_CODE_CATALOG_GATE_BRIDGE = String.raw`
    // Mirrors native Wildcard.match exactly so gating never disagrees with
    // the native permission evaluation.
    const rehorGateMatch = (input, pattern) => {
      if (typeof input !== "string" || typeof pattern !== "string") return false;
      const normalized = input.replaceAll("\\", "/");
      let escaped = pattern
        .replaceAll("\\", "/")
        .replace(/[.+^\${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*")
        .replace(/\?/g, ".");
      if (escaped.endsWith(" .*")) escaped = escaped.slice(0, -3) + "( .*)?";
      return new RegExp("^" + escaped + "$", process.platform === "win32" ? "si" : "s").test(normalized);
    };
    // Mirrors the native whollyDisabled check the Tool snapshot applies per tool.
    const rehorGateDisabled = (action, rules) => {
      let disabled = false;
      for (const rule of rules) {
        if (typeof rule?.action !== "string" || !rehorGateMatch(action, rule.action)) continue;
        disabled = rule?.resource === "*" && rule?.effect === "deny";
      }
      return disabled;
    };
    const rehorGateRules = (value) =>
      Array.isArray(value) ? value.filter((rule) => rule !== null && typeof rule === "object") : [];
    // Plugin-host agent reads are wrapped as {location, data}.
    const rehorGateData = (value) => {
      if (value === undefined || value === null || typeof value !== "object") return undefined;
      return Object.hasOwn(value, "data") ? value.data : value;
    };
    yield* ctx.rpc.register(
      {
        id: ${JSON.stringify(CATALOG_GATE_RPC_ID)},
        methods: {
          [${JSON.stringify(CATALOG_GATE_RPC_METHOD)}]: {
            input: {
              type: "object",
              properties: {
                sessionID: { type: "string" },
                tools: { type: "array", items: { type: "string" } },
              },
              required: ["sessionID", "tools"],
            },
            output: {
              type: "object",
              properties: {
                agent: { type: "string" },
                execute: {
                  type: "object",
                  properties: { available: { type: "boolean" } },
                  required: ["available"],
                },
                tools: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      name: { type: "string" },
                      registered: { type: "boolean" },
                      allowed: { type: "boolean" },
                      codemode: { type: "boolean" },
                    },
                    required: ["name", "registered", "allowed", "codemode"],
                  },
                },
              },
              required: ["agent", "execute", "tools"],
            },
            errors: {
              "rehor.session_not_found": { type: "object" },
            },
          },
        },
        events: {},
      },
      {
        [${JSON.stringify(CATALOG_GATE_RPC_METHOD)}]: (rehorInput, rehorCall) =>
          Effect.gen(function* () {
            const rehorSessionExit = yield* Effect.exit(ctx.session.get({ sessionID: rehorInput.sessionID }));
            const rehorSession = Exit.isSuccess(rehorSessionExit) ? rehorSessionExit.value : undefined;
            if (rehorSession === undefined || rehorSession === null || typeof rehorSession !== "object") {
              return yield* Effect.fail(
                rehorCall.error(
                  "rehor.session_not_found",
                  "OpenCode session was not found: " + rehorInput.sessionID,
                  {},
                ),
              );
            }
            const rehorAgentID =
              typeof rehorSession.agent === "string" && rehorSession.agent.length > 0
                ? rehorSession.agent
                : undefined;
            // Native Agent.select resolves an explicit session agent directly.
            // An agent id with no loadable info contributes no rules, and native
            // permission semantics turn that into deny-all.
            let rehorAgentTools = undefined;
            let rehorAgentLabel = "build";
            if (rehorAgentID !== undefined) {
              const rehorAgentExit = yield* Effect.exit(ctx.agent.get({ agentID: rehorAgentID }));
              rehorAgentTools = Exit.isSuccess(rehorAgentExit)
                ? rehorGateData(rehorAgentExit.value)
                : undefined;
              rehorAgentLabel = rehorAgentID;
            } else {
              // Native selectedDefault(): the configured default_agent, then
              // "build", then the first selectable agent. Agent.list() places
              // that selection first, so the leading entry is the agent this
              // session's context.select would resolve.
              const rehorListExit = yield* Effect.exit(ctx.agent.list());
              const rehorAgents = Exit.isSuccess(rehorListExit)
                ? rehorGateData(rehorListExit.value)
                : undefined;
              const rehorSelected = Array.isArray(rehorAgents)
                ? rehorAgents.find((item) => item !== null && typeof item === "object")
                : undefined;
              rehorAgentTools = rehorSelected;
              if (typeof rehorSelected?.id === "string" && rehorSelected.id.length > 0)
                rehorAgentLabel = rehorSelected.id;
            }
            // Config-level permissions are pushed into every agent by the native
            // config agent plugin, so this matches the native composition
            // exactly: selected agent rules first, then session rules.
            const rehorRules = [
              ...(Array.isArray(rehorAgentTools?.permissions)
                ? rehorGateRules(rehorAgentTools.permissions)
                : [{ action: "*", resource: "*", effect: "deny" }]),
              ...rehorGateRules(rehorSession.permissions),
            ];
            const rehorRegistered = yield* ctx.tool.list();
            const rehorRows = (Array.isArray(rehorInput?.tools) ? rehorInput.tools : [])
              .filter((name) => typeof name === "string")
              .map((name) => {
                const rehorTool = rehorRegistered.find((item) => item?.id === name);
                return {
                  name,
                  registered: rehorTool !== undefined,
                  allowed: !rehorGateDisabled(rehorTool?.options?.permission ?? name, rehorRules),
                  codemode: rehorTool?.options?.codemode !== false,
                };
              });
            return {
              agent: rehorAgentLabel,
              // Native Tool.snapshot emits the CodeMode execute definition
              // whenever the rules do not wholly deny it, independent of the
              // currently registered inventory.
              execute: { available: !rehorGateDisabled("execute", rehorRules) },
              tools: rehorRows,
            };
          }),
      },
    );
`;
