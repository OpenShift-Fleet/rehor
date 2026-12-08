import type { Pool } from "pg";
import { z } from "zod";
import { statusFields, updateStatus } from "./bot-status.js";
import type { createEventBus } from "./events.js";
import { type createToolRegistry, resolveInstanceId, toolResult } from "./tools.js";

const nullableString = z.string().nullable().default(null);

export function registerStatusTools(
  tools: ReturnType<typeof createToolRegistry>,
  pool: Pool,
  bus: ReturnType<typeof createEventBus>,
): void {
  tools.register({
    name: "bot_status_update",
    description: `Update the bot's current activity status. Call this at the start and end of each cycle,
and when switching between tasks.
state: 'working', 'idle', 'error'.
message: Human-readable description of what the bot is doing right now.
external_key: The ticket/task being worked on (e.g. Jira key 'RHCLOUD-12345').
repo: The repo being worked in (if any).
Do NOT pass an instance_id parameter: the bot instance identity is bound to the MCP connection.`,
    schema: z.strictObject({
      state: z.string(),
      message: z.string(),
      external_key: nullableString,
      repo: nullableString,
    }),
    async handler(args, headers) {
      const instance_id = resolveInstanceId(headers) ?? null;
      const row = await updateStatus(pool, "mcp", {
        ...args,
        source_type: args.external_key ? "jira" : null,
        instance_id,
      });
      const { source_type: _sourceType, ...fields } = statusFields(row);
      const result = { ...fields, instance_id: row.instance_id || instance_id };
      bus.publish("bot_status", result);
      return toolResult(result);
    },
  });
}
