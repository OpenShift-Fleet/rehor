import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMcpJson, readDocumentJson } from "../../dist/document-json.js";

const parse = (data) =>
  parseMcpJson(
    `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"task_document_create","arguments":{"data":${data}}}}`,
  );

test("document number policy uses the last raw token, not the rounded JS value", () => {
  for (const token of ["9007199254740993", "9007199254740994", "-9007199254740993"]) {
    assert.match(parse(`{"nested":[${token}]}`).rejection, /integers in document data/);
  }
  const { body, rejection } = parse('{"n":9007199254740993,"n":1e3,"s":"NaN"}');
  assert.equal(rejection, undefined);
  assert.equal(JSON.stringify(body.params.arguments.data), '{"n":1000.0,"s":"NaN"}');
  assert.equal(parse("[0e400,-0.00e-400]").rejection, undefined);
  for (const token of ["NaN", "Infinity", "-Infinity"]) {
    assert.throws(() => parse(token), SyntaxError);
  }
  assert.equal(
    JSON.stringify(readDocumentJson("[9007199254740993,0.10]")),
    "[9007199254740993,0.10]",
  );
});
