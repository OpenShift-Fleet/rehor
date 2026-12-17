import type { PreflightRunContext } from "./run-context.js";
import type { PersistentStateStore } from "./state.js";

type Entry = {
  store: PersistentStateStore;
  active: boolean;
};

/** Create one independent LRU cache for a preflight module. */
export function createAgentStateCache(): <T>(
  ctx: PreflightRunContext,
  run: (store: PersistentStateStore) => Promise<T>,
) => Promise<T> {
  const agents = new Map<string, Entry>();
  return async (ctx, run) => {
    // Explicit stores retain their existing behavior, including concurrency.
    if (ctx.persistentState !== undefined) return run(ctx.persistentState);
    const key = JSON.stringify([ctx.agentId ?? null, ctx.instanceId]);
    let entry = agents.get(key);
    if (!entry) {
      if (agents.size === 100) {
        const oldestIdle = [...agents].find(([, candidate]) => !candidate.active);
        if (oldestIdle === undefined) throw new Error("Preflight state cache busy; retry later");
        agents.delete(oldestIdle[0]);
      }
      const values = new Map<string, unknown>();
      entry = {
        store: {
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
        },
        active: false,
      };
    }
    // Map insertion order is deterministic, including when hits occur at the same time.
    agents.delete(key);
    agents.set(key, entry);
    // Never queue a callback that could run after its caller times out.
    if (entry.active) throw new Error("Preflight state cache busy; retry later");
    entry.active = true;
    try {
      return await run(entry.store);
    } finally {
      entry.active = false;
    }
  };
}
