import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const defaultStaticDir = fileURLToPath(new URL("../static", import.meta.url));
const postgresUrl = z.url({ protocol: /^postgres(?:ql)?$/ });
const pgsql = z.object({
  PGSQL_HOSTNAME: z.string().default("localhost"),
  PGSQL_PORT: z
    .string()
    .regex(/^\d+$/)
    .default("5432")
    .pipe(z.coerce.number<string>().int().min(1).max(65535)),
  PGSQL_USER: z.string(),
  PGSQL_PASSWORD: z.string(),
  PGSQL_DATABASE: z.string(),
  PGSQL_SSLMODE: z.string().optional(),
});

function databaseUrl(env: NodeJS.ProcessEnv): string {
  if (env.DATABASE_URL) return postgresUrl.parse(env.DATABASE_URL);
  const {
    PGSQL_HOSTNAME: host,
    PGSQL_PORT: port,
    PGSQL_USER: user,
    PGSQL_PASSWORD: password,
    PGSQL_DATABASE: database,
    PGSQL_SSLMODE: sslmode,
  } = pgsql.parse(env);
  const base = `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(database)}`;
  if (!sslmode) return postgresUrl.parse(base);
  // The shared deployment uses asyncpg's `require`: enforce TLS without a CA bundle.
  const compat = sslmode === "require" ? "&uselibpqcompat=true" : "";
  return postgresUrl.parse(`${base}?sslmode=${encodeURIComponent(sslmode)}${compat}`);
}

export function jiraBrowseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return `${(env.JIRA_URL ?? "").replace(/\/+$/, "")}/browse`;
}

export function resolveModelDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.MODEL_DIR ?? fileURLToPath(new URL("../model", import.meta.url)));
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  return {
    databaseUrl: databaseUrl(env),
    debug: env.DEBUG === "true",
    staticDir: env.STATIC_DIR === undefined ? defaultStaticDir : resolve(env.STATIC_DIR),
    readonlyKey: env.READONLY_API_KEY,
    instanceNavigation: env.INSTANCE_NAVIGATION ?? "",
    jiraBrowse: jiraBrowseUrl(env),
    uploadMemoryPassword: env.UPLOAD_MEMORY_PASSWORD,
    prSnapshotWriteToken: env.PR_SNAPSHOT_WRITE_TOKEN,
    slackWebhookUrl: env.SLACK_WEBHOOK_URL,
    kubearchiveToken: env.KUBEARCHIVE_TOKEN,
    konfluxClusters: new Set(
      (env.KONFLUX_ALLOWED_CLUSTERS ?? "stone-prd-rh01.pg1f.p1.openshiftapps.com")
        .split(",")
        .map((cluster) => cluster.trim().toLowerCase())
        .filter(Boolean),
    ),
    trustedBotAccounts: new Set(
      (env.TRUSTED_BOT_ACCOUNTS ?? "")
        .split(",")
        .map((account) => account.trim().toLowerCase())
        .filter(Boolean),
    ),
  };
}
