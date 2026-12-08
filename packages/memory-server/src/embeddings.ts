import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { FeatureExtractionPipeline } from "@huggingface/transformers";

export const DIMENSIONS = 384;
export const modelDir = resolve(
  process.env.MODEL_DIR ?? fileURLToPath(new URL("../model", import.meta.url)),
);

let extractor: Promise<FeatureExtractionPipeline> | undefined;

async function loadModel(): Promise<FeatureExtractionPipeline> {
  const { env, pipeline } = await import("@huggingface/transformers");
  env.allowRemoteModels = false;
  env.useFSCache = false;
  const { max_seq_length: maxLength } = JSON.parse(
    await readFile(join(modelDir, "sentence_bert_config.json"), "utf8"),
  );
  const model = await pipeline("feature-extraction", modelDir, { device: "cpu", dtype: "fp32" });
  model.tokenizer = new Proxy(model.tokenizer, {
    apply(tokenizer, _receiver, [text]: [string]) {
      const inputs = tokenizer(text, { truncation: true, max_length: maxLength });
      // Transformers.js slices off [SEP]; Python reserves its slot before truncating.
      const ids = inputs.input_ids.data as BigInt64Array;
      if (ids.length === maxLength) ids[maxLength - 1] = BigInt(tokenizer.sep_token_id);
      return inputs;
    },
  });
  return model;
}

export async function embed(text: string): Promise<number[]> {
  extractor ??= loadModel();
  const model = await extractor;
  const output = await model(text, { pooling: "mean", normalize: true });
  return Array.from(output.data as Float32Array);
}
