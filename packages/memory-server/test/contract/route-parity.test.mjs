import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import { mainUrl } from "./urls.mjs";

const paths = Object.assign(
  {},
  ...["../../../../shared/openapi.yaml", "../../openapi.internal.yaml"].map(
    (file) => parse(readFileSync(new URL(file, import.meta.url), "utf8")).paths,
  ),
);
const verbs = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);
// Well-formed but absent from the fresh contract database.
const placeholder = {
  id: "2147483647",
  task_id: "2147483647",
  key: "CONTRACTPROBE-2147483647",
  instance_id: "contract-route-probe",
};
// These writes accept {} and would create rows. Trigger validation before any write.
const probeBody = {
  "/api/costs": { cost_status: "invalid" },
  "/api/cycle-runs": { started_at: "invalid" },
  "/api/instances/{instance_id}/idle": { last_idle_reminder_sent_at: "invalid" },
};

async function isUnmatched(response, method, path) {
  const body = await response.text();
  // Starlette's plain-text router responses (also used by Fastify compatibility routes).
  if (response.status === 405) return body === "Method Not Allowed";
  if (response.status !== 404) return false;
  if (body === "Not Found") return true;
  // Fastify's default 404, not an application error such as { error: "not found" }.
  if (!response.headers.get("content-type")?.startsWith("application/json")) return false;
  const error = JSON.parse(body);
  return (
    error?.statusCode === 404 &&
    error.error === "Not Found" &&
    error.message === `Route ${method}:${path} not found`
  );
}

test("OpenAPI operations reach handlers", async () => {
  const missing = [];
  for (const [template, item] of Object.entries(paths)) {
    const path = template.replace(/\{([^}]+)\}/g, (_, parameter) => {
      assert.ok(Object.hasOwn(placeholder, parameter), `No probe value for ${parameter}`);
      return placeholder[parameter];
    });
    for (const verb of Object.keys(item).filter((key) => verbs.has(key))) {
      const method = verb.toUpperCase();
      const request = { method, redirect: "manual" };
      if (["POST", "PUT", "PATCH"].includes(method)) {
        request.headers = { "Content-Type": "application/json" };
        request.body = JSON.stringify(probeBody[template] ?? {});
      }
      const response = await fetch(new URL(path, mainUrl), request);
      if (await isUnmatched(response, method, path)) missing.push(`${method} ${template}`);
    }
  }
  assert.equal(missing.length, 0, `Missing OpenAPI operations:\n${missing.sort().join("\n")}`);
});
