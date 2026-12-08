import assert from "node:assert/strict";
import { test } from "node:test";
import { registerTaskDocumentTools } from "../../dist/task-document-tools.js";

test("document guard fields accept only integers, digit strings and null", () => {
  const schemas = new Map();
  registerTaskDocumentTools({ register: ({ name, schema }) => schemas.set(name, schema) });
  for (const action of ["update", "delete"]) {
    const schema = schemas.get(`task_document_${action}`);
    const args = {
      external_key: "fixture",
      name: "document",
      ...(action === "update" && { data: null }),
    };
    for (const field of ["expected_id", "expected_revision"]) {
      for (const [input, value] of [
        [undefined, null],
        [null, null],
        [1, 1n],
        ["1", 1n],
        ["+02", 2n],
        ["-3", -3n],
        ["9007199254740993", 9007199254740993n],
      ]) {
        assert.equal(schema.parse({ ...args, [field]: input })[field], value);
      }
      for (const input of [true, false, "1_0", "1.0", " 1 ", "1\n", "1e2", 1.5]) {
        assert.equal(
          schema.safeParse({ ...args, [field]: input }).success,
          false,
          JSON.stringify(input),
        );
      }
    }
  }
});
