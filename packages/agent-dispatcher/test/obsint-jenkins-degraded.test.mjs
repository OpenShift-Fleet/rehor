import assert from "node:assert/strict";
import test from "node:test";
import { createPreflightRegistry, definePreflight } from "@rehor/preflights";
import { createPopulatedRegistry } from "@rehor/preflights/preflights";
import { z } from "zod";
import { runTsPreflight } from "../dist/preflight-engine-ts.js";

test("unconfigured Jenkins does not block another preflight's work", async () => {
  const jenkins = createPopulatedRegistry().get("obsint-jenkins-status");
  const starter = definePreflight({
    id: "other-work",
    input: z.strictObject({}),
    run: async () => ({ status: "start", content: "Other work is available." }),
  });
  const result = await runTsPreflight({
    profile: {
      name: "fixture",
      workflow: "custom",
      preflights: ["obsint-jenkins-status", "other-work"],
    },
    wiring: {
      instanceId: "fixture",
      memory: { baseUrl: "https://memory.example/mcp", token: "fixture-token" },
    },
    registry: createPreflightRegistry([jenkins, starter]),
  });
  assert.equal(result.action, "start");
  assert.equal(result.prompt, "Other work is available.");
  assert.deepEqual(
    result.scripts.map(({ name, status }) => [name, status]),
    [["obsint-jenkins-status", "skip"], ["other-work", "start"]],
  );
});
