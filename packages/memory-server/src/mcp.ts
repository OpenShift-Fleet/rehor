import { randomUUID } from "node:crypto";
import { toNodeHandler } from "@modelcontextprotocol/node";
import {
  createMcpHandler,
  isInitializeRequest,
  isJsonContentType,
  isLegacyRequest,
  ProtocolErrorCode,
  Server,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import type { FastifyInstance } from "fastify";
import { parseMcpJson } from "./document-json.js";
import { createLogger } from "./log.js";
import { recordMcpRequest } from "./metrics.js";
import type { createToolRegistry } from "./tools.js";

const legacyVersion = "2025-11-25";
// Python mcp 1.30.0 and TS SDK overlap, newest first for the SDK's fallback.
const legacyVersions = [legacyVersion, "2025-06-18", "2025-03-26", "2024-11-05"];
const modernVersion = "2026-07-28";
const modernVersions = [modernVersion];
const logger = createLogger("bot_memory_server.mcp");
const utf8 = new TextDecoder("utf-8", { fatal: true });

function reportSdkError(): void {
  // SDK callbacks can carry the entire invalid message, even at debug level.
  logger.debug("MCP SDK reported a request or transport error");
}

function rpcError(status: number, code: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", id: null, error: { code, message } }, { status });
}

const rejectionMessages: Partial<Record<number, string>> = {
  [ProtocolErrorCode.ParseError]: "Parse error",
  [ProtocolErrorCode.InvalidRequest]: "Invalid Request",
  [ProtocolErrorCode.MethodNotFound]: "Method not found",
  [ProtocolErrorCode.InvalidParams]: "Invalid params",
  [ProtocolErrorCode.InternalError]: "Internal error",
  [ProtocolErrorCode.UnsupportedProtocolVersion]: "Unsupported protocol version",
  [-32020]: "Bad Request: the request headers and body disagree",
};

async function sanitizeRejection(
  response: Response,
  supportedVersions: readonly string[],
  documentRejection?: string,
): Promise<Response> {
  if (!response.headers.get("content-type")?.startsWith("application/json")) return response;
  const text = await response.text();
  const { jsonrpc, id, error } = JSON.parse(text);
  if (!error) return new Response(text, response);
  const { code } = error;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return Response.json(
    {
      jsonrpc,
      id,
      error: {
        code,
        message:
          code === ProtocolErrorCode.InvalidParams && error.message === documentRejection
            ? documentRejection
            : (rejectionMessages[code] ?? "MCP request failed"),
        ...(code === ProtocolErrorCode.UnsupportedProtocolVersion && {
          data: { supported: supportedVersions },
        }),
      },
    },
    { status: response.status, headers },
  );
}

class LegacySessionTransport extends WebStandardStreamableHTTPServerTransport {
  #versions = legacyVersions;

  get versions(): readonly string[] {
    return this.#versions;
  }

  setProtocolVersion(version: string): void {
    // Once initialize negotiates a version, only that version is valid for this session.
    this.#versions = [version];
    this.setSupportedProtocolVersions(this.#versions);
  }
}

export function mountMcp(app: FastifyInstance, tools: ReturnType<typeof createToolRegistry>): void {
  // Associate the guard result with the SDK's request context, not its session.
  const requestRejections = new WeakMap<Request, string>();
  const makeServer = (supportedProtocolVersions: string[]) => {
    const server = new Server(
      { name: "Bot Memory", version: "0.0.0" },
      { capabilities: { tools: {} }, supportedProtocolVersions },
    );
    tools.attach(server, requestRejections);
    server.onerror = reportSdkError;
    return server;
  };
  const modern = createMcpHandler(() => makeServer(modernVersions), {
    legacy: "reject",
    onerror: reportSdkError,
  });
  const sessions = new Map<string, LegacySessionTransport>();
  app.addHook("preClose", async () => {
    await Promise.all([
      modern.close(),
      ...[...sessions.values()].map((session) => session.close()),
    ]);
  });

  app.route({
    method: ["GET", "POST", "DELETE"],
    url: "/mcp",
    exposeHeadRoute: false,
    // The sanctioned adapter owns bounded body reads and the SSE response stream.
    async onRequest(request, reply) {
      reply.hijack();
      let version: string = "unknown";
      const handle = toNodeHandler(
        {
          async fetch(webRequest) {
            const isPost = webRequest.method === "POST";
            let body: unknown;
            let rejection: ReturnType<typeof parseMcpJson>["rejection"];
            if (isPost && isJsonContentType(webRequest.headers.get("content-type"))) {
              const bytes = await webRequest.clone().arrayBuffer();
              try {
                ({ body, rejection } = parseMcpJson(utf8.decode(bytes)));
              } catch (error) {
                // Invalid UTF-8 or excessive nesting must not reach the SDK's lossy decoder.
                if (!(error instanceof SyntaxError)) return rpcError(400, -32700, "Parse error");
                // Let the SDK handle malformed JSON as before.
              }
            }
            if (rejection) requestRejections.set(webRequest, rejection);
            // Let the modern handler reject missing, malformed or non-JSON POST bodies.
            if ((isPost && body === undefined) || !(await isLegacyRequest(webRequest, body))) {
              version = modernVersion;
              return sanitizeRejection(
                await modern.fetch(webRequest, { parsedBody: body }),
                modernVersions,
                rejection,
              );
            }

            const sessionId = webRequest.headers.get("mcp-session-id");
            let transport = sessionId ? sessions.get(sessionId) : undefined;
            if (!sessionId && isPost && isInitializeRequest(body)) {
              const session = new LegacySessionTransport({
                sessionIdGenerator: randomUUID,
                onsessioninitialized: (id) => {
                  sessions.set(id, session);
                },
              });
              session.onclose = () => {
                if (session.sessionId) sessions.delete(session.sessionId);
              };
              await makeServer(legacyVersions).connect(session);
              transport = session;
            }
            if (!transport) {
              return sessionId
                ? rpcError(404, -32001, "Session not found")
                : rpcError(400, -32000, "Bad Request: Mcp-Session-Id header is required");
            }
            // Keep the existing legacy-era metric label.
            version = legacyVersion;
            return sanitizeRejection(
              await transport.handleRequest(webRequest, { parsedBody: body }),
              transport.versions,
            );
          },
        },
        { onerror: reportSdkError },
      );
      try {
        await handle(request.raw, reply.raw);
      } finally {
        recordMcpRequest(version);
      }
    },
    handler: () => {}, // All MCP responses are written by the Node adapter.
  });
}
