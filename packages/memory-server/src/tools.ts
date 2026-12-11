import {
  type CallToolResult,
  type ListToolsResult,
  ProtocolError,
  ProtocolErrorCode,
  type Server,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { createLogger } from "./log.js";
import { coerceArgs, formatArgIssues } from "./tool-input.js";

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

export function toolResult(value: object | null, wrap = false): CallToolResult {
  return {
    isError: false,
    content:
      value === null || (Array.isArray(value) && value.length === 0)
        ? []
        : [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: wrap ? { result: value } : value,
    ...(wrap && { _meta: { fastmcp: { wrap_result: true } } }),
  };
}

export type ToolRegistry = ReturnType<typeof createToolRegistry>;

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
          const parsed = await schema.safeParseAsync(coerceArgs(input, inputSchema), {
            reportInput: true,
          });
          if (!parsed.success) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `Invalid arguments for tool '${name}': ${formatArgIssues(parsed.error.issues)}`,
                },
              ],
            };
          }
          try {
            return await handler(parsed.data, headers);
          } catch (error) {
            const message = `Error calling tool '${name}'`;
            logger.error(message, error instanceof Error ? (error.cause ?? error) : error);
            const detail = error instanceof Error ? error.message : String(error);
            return { isError: true, content: [{ type: "text", text: `${message}: ${detail}` }] };
          }
        },
      });
    },
    attach(server: Server, requestRejections?: WeakMap<Request, string>): void {
      server.setRequestHandler("tools/list", () => ({
        tools: [...tools].map(([name, { description, inputSchema }]) => ({
          name,
          description,
          inputSchema,
        })),
      }));
      server.setRequestHandler("tools/call", async ({ params }, ctx) => {
        const request = ctx.http?.req;
        const rejection = request && requestRejections?.get(request);
        if (rejection) throw new ProtocolError(ProtocolErrorCode.InvalidParams, rejection);
        const tool = tools.get(params.name);
        if (!tool) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Tool not found");
        const result = await tool.call(params.arguments ?? {}, request?.headers ?? new Headers());
        return server.projectCallToolResult(result, undefined);
      });
    },
  };
}
