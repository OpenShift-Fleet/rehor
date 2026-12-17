import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const modelDir = resolve(
  process.env.MODEL_DIR ?? fileURLToPath(new URL("../model", import.meta.url)),
);
const manifest = JSON.parse(
  await readFile(new URL("model-manifest.json", import.meta.url), "utf8"),
);
const baseUrl = `https://huggingface.co/${manifest.repo}/resolve/${manifest.revision}`;

async function sha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

for (const [file, expected] of Object.entries(manifest.sha256)) {
  const path = join(modelDir, file);
  const actual = await sha256(path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (actual === expected) continue;

  console.log(`Downloading ${file}`);
  const response = await fetch(`${baseUrl}/${file}`, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`Download failed for ${file}: HTTP ${response.status}`);
  const data = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(data).digest("hex") !== expected) {
    throw new Error(`SHA-256 mismatch for ${file}`);
  }

  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, data);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}
console.log(`Verified model files in ${modelDir}`);
