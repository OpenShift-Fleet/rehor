import {
  type CallToolResult,
  type ListToolsResult,
  ProtocolError,
  ProtocolErrorCode,
  type Server,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { createLogger } from "./log.js";

const logger = createLogger("bot_memory_server.tools");
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function resolveInstanceId(headers: Headers): string | undefined {
  const header = headers.get("x-bot-instance-id");
  if (!header) return;
  try {
    return utf8.decode(Buffer.from(header, "latin1"));
  } catch {
    return header;
  }
}

const defaultIssueMessage = z.locales.en().localeError;

type InputSchema = z.core.JSONSchema.BaseSchema;

// Only include path segments described by the schema, never record/unknown keys.
function safePath(path: readonly PropertyKey[], schema: InputSchema): string {
  const segments: string[] = [];
  let current = schema;
  for (const key of path) {
    const next =
      typeof key === "number"
        ? ((Array.isArray(current.prefixItems) ? current.prefixItems[key] : undefined) ??
          current.items)
        : typeof key === "string" && current.properties && Object.hasOwn(current.properties, key)
          ? current.properties[key]
          : undefined;
    if (typeof next !== "object" || next === null || Array.isArray(next)) break;
    segments.push(String(key));
    current = next;
  }
  return segments.join(".");
}

export function createToolRegistry() {
  const tools = new Map<
    string,
    {
      description: string;
      inputSchema: ListToolsResult["tools"][number]["inputSchema"];
      call(input: unknown, headers: Headers): Promise<CallToolResult>;
    }
  >();
  return {
    register<S extends z.ZodObject>(tool: {
      name: string;
      description: string;
      schema: S;
      handler(args: z.output<S>, headers: Headers): CallToolResult | Promise<CallToolResult>;
    }): void {
      const { name, description, schema, handler } = tool;
      if (tools.has(name)) throw new Error(`Duplicate tool: ${name}`);
      const inputSchema = z.toJSONSchema(schema, { io: "input" });
      tools.set(name, {
        description,
        inputSchema: inputSchema as ListToolsResult["tools"][number]["inputSchema"],
        async call(input, headers) {
          // The en locale needs input to name the received type; we never emit the input itself.
          const parsed = await schema.safeParseAsync(input, { reportInput: true });
          if (!parsed.success) {
            const details = parsed.error.issues.map((issue) => {
              const path = safePath(issue.path, inputSchema);
              // Built-in diagnostics describe schema constants and types, not caller values.
              // The exception is the strict-object diagnostic, which lists unknown keys.
              const message =
                issue.code === "unrecognized_keys"
                  ? "Unrecognized key(s)"
                  : defaultIssueMessage(issue as z.core.$ZodRawIssue);
              return `${path ? `${path}: ` : ""}${message} [${issue.code}]`;
            });
            return {
              isError: true,
              content: [
                { type: "text", text: `Invalid arguments for tool ${name}: ${details.join("; ")}` },
              ],
            };
          }
          try {
            return await handler(parsed.data, headers);
          } catch (error) {
            const message = `Error calling tool '${name}'`;
            logger.error(message, error);
            const detail = error instanceof Error ? error.message : String(error);
            return { isError: true, content: [{ type: "text", text: `${message}: ${detail}` }] };
          }
        },
      });
    },
    attach(server: Server): void {
      server.setRequestHandler("tools/list", () => ({
        tools: [...tools].map(([name, { description, inputSchema }]) => ({
          name,
          description,
          inputSchema,
        })),
      }));
      server.setRequestHandler("tools/call", async ({ params }, ctx) => {
        const tool = tools.get(params.name);
        if (!tool) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Tool not found");
        const result = await tool.call(
          params.arguments ?? {},
          ctx.http?.req?.headers ?? new Headers(),
        );
        return server.projectCallToolResult(result, undefined);
      });
    },
  };
}
