import type { FastifyInstance } from "fastify";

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
