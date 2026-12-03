import type { PreflightRunContext } from "./run-context.js";
import type { PersistentStateStore } from "./state.js";

/** Create one independent LRU cache for a single preflight module. */
export function createAgentStateCache(): (ctx: PreflightRunContext) => PersistentStateStore {
  const agents = new Map<string, PersistentStateStore>();
  return (ctx) => {
    const key = JSON.stringify([ctx.agentId ?? null, ctx.instanceId]);
    let store = agents.get(key);
    if (!store) {
      const values = new Map<string, unknown>();
      store = {
        async get<T>(name: string): Promise<T | undefined> {
          return values.get(name) as T | undefined;
        },
        async set(name, value) {
          values.set(name, value);
        },
        async delete(name) {
          values.delete(name);
        },
        async has(name) {
          return values.has(name);
        },
      };
    }
    // Map insertion order is deterministic, including when hits occur at the same time.
    agents.delete(key);
    agents.set(key, store);
    if (agents.size > 100) agents.delete(agents.keys().next().value as string);
    return store;
  };
}
