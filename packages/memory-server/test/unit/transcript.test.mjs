import assert from "node:assert/strict";
import { test } from "node:test";
import { constants, zstdCompressSync } from "node:zlib";
import { decompressTranscript } from "../../dist/transcript.js";

for (const sizeFlag of [0, 1]) {
  test(`decodes complete zstd frames with content size flag ${sizeFlag}`, async () => {
    for (const size of [0, 16_384, 262_149]) {
      const data = Buffer.alloc(size, 0x31);
      const frame = zstdCompressSync(data, {
        params: {
          [constants.ZSTD_c_contentSizeFlag]: sizeFlag,
          [constants.ZSTD_c_checksumFlag]: 1,
        },
      });
      assert.deepEqual(await decompressTranscript(frame), data);
      frame[frame.length - 1] ^= 1;
      await assert.rejects(decompressTranscript(frame), /zstd decompressor error:/);
    }
  });
}

test("accepts a complete skippable frame", async () => {
  const skippable = Buffer.from("502a4d180100000000", "hex");
  assert.deepEqual(await decompressTranscript(skippable), Buffer.alloc(0));
});
