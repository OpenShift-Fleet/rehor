import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { DIMENSIONS, embed, modelDir } from "../../dist/embeddings.js";

const modelAvailable = existsSync(modelDir);
const missingModel = `Model directory not found: ${modelDir}. Run the fetch-model target.`;
const skip = !modelAvailable && !process.env.CI && missingModel;

test("embeddings match Python sentence-transformers", { skip }, async (t) => {
  assert.ok(modelAvailable, missingModel);
  const { cases } = JSON.parse(
    await readFile(new URL("../fixtures/embedding-golden.json", import.meta.url), "utf8"),
  );
  const results = [];
  for (const { text, vector } of cases) {
    const label = JSON.stringify(text.length > 100 ? `${text.slice(0, 100)}…` : text);
    const actual = await embed(text);
    assert.equal(vector.length, DIMENSIONS, label);
    assert.equal(actual.length, DIMENSIONS, label);
    const norm = Math.hypot(...actual);
    assert.ok(Math.abs(norm - 1) <= 1e-5, `Norm ${norm} for ${label}`);
    const dot = actual.reduce((sum, value, i) => sum + value * vector[i], 0);
    results.push({ cosine: dot / (norm * Math.hypot(...vector)), label });
  }

  const worst = results.reduce((a, b) => (a.cosine <= b.cosine ? a : b));
  const mean = results.reduce((sum, result) => sum + result.cosine, 0) / results.length;
  t.diagnostic(
    `${results.length} texts: min cosine ${worst.cosine.toFixed(15)}, mean ${mean.toFixed(15)}; worst: ${worst.label}`,
  );
  for (const { cosine, label } of results) {
    assert.ok(cosine >= 0.9999, `Cosine ${cosine} below 0.9999 for ${label}`);
  }
});
