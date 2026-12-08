import assert from "node:assert/strict";
import { test } from "node:test";
import { projectEmbeddings } from "../../dist/memory-projection.js";

test("embedding map preserves empty and small Python projections", () => {
  assert.deepEqual(projectEmbeddings([]), []);
  assert.deepEqual(projectEmbeddings([[0.3, 0.8, 0.2]]), [[0, 0, 0]]);
  assert.deepEqual(
    projectEmbeddings([
      [4, 2, 30],
      [0, 8, 10],
    ]),
    [
      [1, -1, 0],
      [-1, 1, 0],
    ],
  );
  assert.deepEqual(
    projectEmbeddings([
      [4, 2],
      [0, 2],
    ]),
    [
      [1, 0, 0],
      [-1, 0, 0],
    ],
  );
  const f32 = [
    [0.01, 0.25],
    [0.05, -0.25],
  ].map((row) => row.map(Math.fround));
  assert.deepEqual(projectEmbeddings(f32), [
    [-1, 1, 0],
    [0.9999998807907104, -1, 0],
  ]);
});

test("embedding map zeros rank-deficient axes and normalizes active axes", () => {
  const vectors = [
    [-3, 6, 1],
    [-2, 4, 1],
    [2, -4, 1],
    [3, -6, 1],
  ];
  const projected = projectEmbeddings(vectors);
  assert.equal(projected.length, vectors.length);
  for (const point of projected) {
    assert.equal(point.length, 3);
    assert.deepEqual(point.slice(1), [0, 0]);
    assert.ok(Number.isFinite(point[0]) && Math.abs(point[0]) <= 1);
  }
  assert.equal(Math.max(...projected.map(([x]) => Math.abs(x))), 1);
  assert.deepEqual(projectEmbeddings(Array(4).fill([0.5, 0.6, 0.4])), Array(4).fill([0, 0, 0]));
});
