import { promisify } from "node:util";
import { zstdDecompress } from "node:zlib";

const decompress = promisify(zstdDecompress);

export async function decompressTranscript(frame: Buffer): Promise<Buffer> {
  try {
    return await decompress(frame);
  } catch (error) {
    throw new Error(`zstd decompressor error: ${error instanceof Error ? error.message : error}`);
  }
}
