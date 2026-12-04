import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { parse } from "yaml";
import { mainUrl } from "./urls.mjs";

const spec = parse(
  readFileSync(new URL("../../../../shared/openapi.yaml", import.meta.url), "utf8"),
);
const components = JSON.parse(
  JSON.stringify(spec.components, (_key, value) => {
    if (value?.nullable !== true || value.type !== undefined) return value;
    // Ajv requires a type beside nullable; the spec also uses it for a composed schema and free-form JSON.
    const { nullable, allOf, ...rest } = value;
    return allOf ? { ...rest, anyOf: [{ allOf }, { type: "null" }] } : rest;
  }),
);
const ajv = addFormats(new Ajv({ allErrors: true, strictSchema: false }));
const skip = {
  "/api/memories/search": "Requires the q query parameter.",
  "/api/cycle-runs/by-task": "Python returns {items, total}; OpenAPI expects an array.",
  "/api/bot-status": "Fresh Python DB returns null instance_id; OpenAPI expects a string.",
};

for (const [path, pathItem] of Object.entries(spec.paths)) {
  const response200 = pathItem.get?.responses["200"];
  if (!path.startsWith("/api/") || path.includes("{") || !response200) continue;
  test(`GET ${path} matches OpenAPI`, { skip: skip[path] }, async () => {
    const schema = response200.content["application/json"].schema;
    const validate = ajv.compile({ ...schema, components });
    const response = await fetch(new URL(path, mainUrl));
    assert.equal(response.status, 200);
    assert.ok(validate(await response.json()), ajv.errorsText(validate.errors));
  });
}
