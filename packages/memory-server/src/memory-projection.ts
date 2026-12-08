function dot(a: number[], b: number[]): number {
  return a.reduce((sum, value, i) => sum + value * b[i], 0);
}

export function projectEmbeddings(vectors: number[][]): number[][] {
  if (!vectors.length) return [];
  if (vectors.length === 1) return [[0, 0, 0]];
  const first = vectors[0];
  if (vectors.length === 2) {
    // NumPy preserves the pgvector decoder's float32 dtype on this path.
    const points = [
      [0, 0, 0],
      [0, 0, 0],
    ];
    for (let j = 0; j < Math.min(2, first.length); j++) {
      const mean = Math.fround(Math.fround(first[j] + vectors[1][j]) / 2);
      const a = Math.fround(first[j] - mean);
      const b = Math.fround(vectors[1][j] - mean);
      const max = Math.max(Math.abs(a), Math.abs(b));
      if (max) {
        points[0][j] = Math.fround(a / max);
        points[1][j] = Math.fround(b / max);
      }
    }
    return points;
  }
  const means = first.map((_, j) => vectors.reduce((sum, row) => sum + row[j], 0) / vectors.length);
  const centered = vectors.map((row) => row.map((value, j) => value - means[j]));

  const points = vectors.map(() => [0, 0, 0]);
  const axes = Math.min(3, vectors.length - 1, first.length);
  // Deflate each component; leave residual axes zero below the rank tolerance.
  const tolerance = Math.max(...centered.map((row) => Math.sqrt(dot(row, row)))) * 1e-12;
  for (let axis = 0; axis < axes; axis++) {
    const norms = centered.map((row) => dot(row, row));
    const maxNorm = Math.max(...norms);
    if (Math.sqrt(maxNorm) <= tolerance) break;
    let direction = centered[norms.indexOf(maxNorm)].map((value) => value / Math.sqrt(maxNorm));
    for (let step = 0; step < 32; step++) {
      const weights = centered.map((row) => dot(row, direction));
      const next = first.map((_, j) =>
        centered.reduce((sum, row, i) => sum + row[j] * weights[i], 0),
      );
      const norm = Math.sqrt(dot(next, next));
      if (norm === 0) break;
      direction = next.map((value) => value / norm);
    }
    const values = centered.map((row) => dot(row, direction));
    const max = Math.max(...values.map(Math.abs));
    if (max <= tolerance) break;
    for (const [i, row] of centered.entries()) {
      points[i][axis] = values[i] / max;
      for (let j = 0; j < row.length; j++) row[j] -= values[i] * direction[j];
    }
  }
  return points;
}
