import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { loadConfig } from "../../dist/config.js";

const credentials = {
  PGSQL_USER: "worker",
  PGSQL_PASSWORD: "fake@pw/x:y%",
  PGSQL_DATABASE: "memory",
};

for (const [name, env, expected] of [
  [
    "explicit URL wins",
    { DATABASE_URL: "postgres://user@db/memory?sslmode=require", PGSQL_PORT: "invalid" },
    "postgres://user@db/memory?sslmode=require",
  ],
  [
    "default host and port; encode credentials",
    credentials,
    "postgresql://worker:fake%40pw%2Fx%3Ay%25@localhost:5432/memory",
  ],
  [
    "empty URL falls back with custom host, port and SSL",
    {
      ...credentials,
      DATABASE_URL: "",
      PGSQL_USER: "user:name",
      PGSQL_HOSTNAME: "db.test",
      PGSQL_PORT: "55436",
      PGSQL_SSLMODE: "verify-full",
    },
    "postgresql://user%3Aname:fake%40pw%2Fx%3Ay%25@db.test:55436/memory?sslmode=verify-full",
  ],
  [
    "empty SSL mode is omitted",
    { ...credentials, PGSQL_SSLMODE: "" },
    "postgresql://worker:fake%40pw%2Fx%3Ay%25@localhost:5432/memory",
  ],
]) {
  test(`database URL: ${name}`, () => assert.equal(loadConfig(env).databaseUrl, expected));
}

for (const field of Object.keys(credentials)) {
  test(`${field} is required without DATABASE_URL`, () => {
    assert.throws(() => loadConfig({ ...credentials, [field]: undefined }), new RegExp(field));
  });
}

test("PGSQL_SSLMODE=require enforces TLS without requiring a trusted server certificate", () => {
  const { databaseUrl } = loadConfig({ ...credentials, PGSQL_SSLMODE: "require" });
  assert.deepEqual(new pg.Client({ connectionString: databaseUrl }).ssl, {
    rejectUnauthorized: false,
  });
});

test("rejects invalid DB configuration", () => {
  assert.throws(() => loadConfig({ DATABASE_URL: "https://db.test/memory" }), /Invalid URL/);
  assert.throws(() => loadConfig({ ...credentials, PGSQL_PORT: "65536" }), /PGSQL_PORT/);
});

test("only DEBUG=true enables debug logging", () => {
  for (const value of [undefined, "1", "True", "true ", "false", "true"]) {
    assert.equal(loadConfig({ ...credentials, DEBUG: value }).debug, value === "true");
  }
});

test("reads the optional memory upload password without normalizing it", () => {
  for (const value of [undefined, "", "test password "]) {
    assert.equal(
      loadConfig({ ...credentials, UPLOAD_MEMORY_PASSWORD: value }).uploadMemoryPassword,
      value,
    );
  }
});

test("integration config reads secrets and normalizes the configured bot account list", () => {
  const defaults = loadConfig(credentials);
  assert.equal(defaults.slackWebhookUrl, undefined);
  assert.equal(defaults.kubearchiveToken, undefined);
  assert.equal(defaults.trustedBotAccounts.size, 0);
  const config = loadConfig({
    ...credentials,
    SLACK_WEBHOOK_URL: "https://example.test/services/synthetic",
    KUBEARCHIVE_TOKEN: "synthetic",
    TRUSTED_BOT_ACCOUNTS: " Bot[bot] ,  , BOT[bot] , second[bot]",
  });
  assert.equal(config.slackWebhookUrl, "https://example.test/services/synthetic");
  assert.equal(config.kubearchiveToken, "synthetic");
  assert.deepEqual([...config.trustedBotAccounts], ["bot[bot]", "second[bot]"]);
});

for (const [name, value, expected] of [
  ["defaults when unset", undefined, ["stone-prd-rh01.pg1f.p1.openshiftapps.com"]],
  [
    "normalizes the configured list",
    " Alpha.example.test, , BETA.example.test, ",
    ["alpha.example.test", "beta.example.test"],
  ],
  ["allows no clusters when explicitly empty", " , , ", []],
]) {
  test(`Konflux cluster allowlist ${name}`, () => {
    const config = loadConfig({ ...credentials, KONFLUX_ALLOWED_CLUSTERS: value });
    assert.deepEqual(config.konfluxClusters, new Set(expected));
  });
}

test("static assets default to the Python tree; STATIC_DIR can override it", () => {
  assert.equal(
    loadConfig(credentials).staticDir,
    fileURLToPath(new URL("../../../../memory-server/bot_memory_server/static", import.meta.url)),
  );
  assert.equal(
    loadConfig({ ...credentials, STATIC_DIR: "local/dashboard" }).staticDir,
    resolve("local/dashboard"),
  );
});
