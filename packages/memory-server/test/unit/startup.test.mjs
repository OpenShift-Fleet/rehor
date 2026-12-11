import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { modelDir } from "../../dist/embeddings.js";

const skip = !existsSync(modelDir) && !process.env.CI && "Run the fetch-model target first";

test("metrics answer while DB startup is pending, but readonly does not", { skip }, async () => {
  // Hold PostgreSQL's handshake open so startup cannot finish before the scrape.
  const db = createServer();
  const connected = once(db, "connection", { signal: AbortSignal.timeout(10_000) });
  db.listen(0, "127.0.0.1");
  let child;
  let exited;
  let socket;
  try {
    await once(db, "listening");
    child = spawn(
      process.execPath,
      [fileURLToPath(new URL("../../dist/main.js", import.meta.url))],
      {
        env: {
          ...process.env,
          DATABASE_URL: `postgresql://127.0.0.1:${db.address().port}/startup`,
        },
        stdio: "ignore",
      },
    );
    exited = once(child, "exit");
    [socket] = await Promise.race([
      connected,
      exited.then(([code]) => assert.fail(`Server exited during startup: ${code}`)),
    ]);
    const metrics = await fetch("http://127.0.0.1:9091/metrics", {
      signal: AbortSignal.timeout(2000),
    });
    assert.equal(metrics.status, 200);
    assert.match(await metrics.text(), /# TYPE http_requests_total counter/);
    await assert.rejects(
      fetch("http://127.0.0.1:8081/health", { signal: AbortSignal.timeout(2000) }),
      (error) => error.cause?.code === "ECONNREFUSED",
    );
  } finally {
    child?.kill("SIGTERM");
    socket?.destroy();
    db.close();
    await exited;
  }
});
