import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { parse } from "yaml";

export const spec = parse(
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

export function validateGet(path, status, body, knownErrors = []) {
  const { schema } = spec.paths[path].get.responses[status].content["application/json"];
  const validate = ajv.compile({ ...schema, components });
  validate(body);
  const seen = new Set();
  const unexpected = (validate.errors ?? []).filter((error) => {
    const segments = error.instancePath.slice(1).split("/");
    const field = segments.map((segment) => (/^\d+$/.test(segment) ? "*" : segment)).join("/");
    const value = segments.reduce((parent, segment) => parent?.[segment], body);
    const mismatch =
      error.keyword === "type" && value === null
        ? `null ${field}`
        : error.keyword === "additionalProperties"
          ? `extra ${field}/${error.params.additionalProperty}`
          : undefined;
    if (!knownErrors.includes(mismatch)) return true;
    seen.add(mismatch);
    return false;
  });
  assert.equal(unexpected.length, 0, ajv.errorsText(unexpected));
  assert.deepEqual([...seen].sort(), [...knownErrors].sort(), "update the known mismatch list");
}
