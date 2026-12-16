import { unescape as unescapePath } from "node:querystring";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

export function queryParamsOf(request: FastifyRequest) {
  const mark = request.url.indexOf("?");
  return new URLSearchParams(mark < 0 ? "" : request.url.slice(mark));
}

export function lastParam(query: URLSearchParams, key: string): string | undefined {
  return query.getAll(key).at(-1);
}

export function queryOf(request: FastifyRequest) {
  const query = queryParamsOf(request);
  return (key: string) => lastParam(query, key);
}

export function decodePath(url: string): string {
  return unescapePath(url.split("?", 1)[0]);
}

export class QueryError extends Error {}

export function positiveId(value: string, error: string): number {
  const text = value.trim();
  const id = Number(text);
  if (!/^\+?\d+$/.test(text) || id < 1 || id > 2147483647) throw new QueryError(error);
  return id;
}

export function json(reply: FastifyReply, body: unknown) {
  // Unlike Fastify's object replies, Starlette's JSONResponse has no charset parameter.
  return reply.type("application/json").send(Buffer.from(JSON.stringify(body)));
}

export function internalServerError(reply: FastifyReply) {
  return reply.code(500).type("text/plain; charset=utf-8").send("Internal Server Error");
}

export function configureRawBodyRoutes(
  routes: FastifyInstance,
  logError: (error: unknown) => void,
): void {
  // Python reads JSON regardless of Content-Type. Let handlers decode it.
  routes.removeAllContentTypeParsers();
  routes.addContentTypeParser("*", { parseAs: "string" }, (_request, body, done) =>
    done(null, body),
  );
  routes.setErrorHandler((error, _request, reply) => {
    logError(error);
    return internalServerError(reply);
  });
}
