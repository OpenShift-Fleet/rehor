import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

export function queryOf(request: FastifyRequest) {
  const mark = request.url.indexOf("?");
  const query = new URLSearchParams(mark < 0 ? "" : request.url.slice(mark));
  return (key: string) => query.getAll(key).at(-1);
}

export function json(reply: FastifyReply, body: unknown) {
  // Unlike Fastify's object replies, Starlette's JSONResponse has no charset parameter.
  return reply.type("application/json").send(Buffer.from(JSON.stringify(body)));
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
    return reply.code(500).type("text/plain; charset=utf-8").send("Internal Server Error");
  });
}
