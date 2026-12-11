import { strip, whitespace } from "./text.js";
import { isoFraction } from "./time.js";

const levels = { DEBUG: 10, INFO: 20, WARNING: 30, ERROR: 40 } as const;
let threshold: number = levels.INFO;
const secretPatterns: [RegExp, string][] = [
  [new RegExp(`(Bearer[${whitespace}]+)[A-Za-z0-9_.~+/-]+=*`, "giu"), "$1[REDACTED]"],
  [new RegExp(`://([^:${whitespace}]+):([^@${whitespace}]+)@`, "gu"), "://$1:[REDACTED]@"],
  [/(gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{22,})/g, "[REDACTED]"],
  [/glpat-[A-Za-z0-9-]{20,}/g, "[REDACTED]"],
  [/sk-ant-[A-Za-z0-9_-]{20,}/g, "[REDACTED]"],
  [/sk-[A-Za-z0-9_-]{20,}/g, "[REDACTED]"],
  [/https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/g, "[REDACTED_SLACK_WEBHOOK]"],
  [/xox[baprs]-[A-Za-z0-9-]{10,}/g, "[REDACTED]"],
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    "[REDACTED PRIVATE KEY]",
  ],
];
const secretEnvName = /TOKEN|SECRET|KEY|PASSWORD|AUTH|CREDENTIAL/i;
const maxFieldLength = 8192;

let envSecrets: string[] | undefined;

function readEnvSecrets(): string[] {
  const secrets: string[] = [];
  for (const [name, value] of Object.entries(process.env)) {
    if (!secretEnvName.test(name) || !value) continue;
    const secret = strip(value);
    if ([...secret].length >= 6) secrets.push(secret);
  }
  return secrets;
}

export function setupLogging(debug: boolean): void {
  threshold = debug ? levels.DEBUG : levels.INFO;
  envSecrets = readEnvSecrets();
}

function redact(text: string): string {
  for (const [pattern, replacement] of secretPatterns) text = text.replace(pattern, replacement);
  // Configuration can fail before setupLogging; redact that startup error too.
  envSecrets ??= readEnvSecrets();
  for (const secret of envSecrets) text = text.replaceAll(secret, "[REDACTED]");
  return text;
}

function truncate(value: string): string {
  if (value.length <= maxFieldLength) return value;
  const chars = [...value];
  return chars.length > maxFieldLength
    ? `${chars.slice(0, maxFieldLength - 15).join("")}...[TRUNCATED]`
    : value;
}

export function logTimestamp(date: Date): string {
  return date
    .toISOString()
    .replace(/\.(\d{3})Z$/, (_, digits: string) => `${isoFraction(digits)}+00:00`);
}

export function createLogger(logger: string) {
  function at(level: keyof typeof levels) {
    return (message: string, error?: unknown) => {
      if (levels[level] < threshold) return;
      const record = {
        timestamp: logTimestamp(new Date()),
        level,
        logger,
        message: truncate(redact(message)),
        run_id: null,
        task_key: null,
        model: null,
        cost: null,
        ...(error === undefined
          ? {}
          : {
              exc_info: truncate(
                redact(error instanceof Error ? (error.stack ?? String(error)) : String(error)),
              ),
            }),
      };
      process.stdout.write(`${JSON.stringify(record)}\n`);
    };
  }
  return {
    debug: at("DEBUG"),
    info: at("INFO"),
    warn: at("WARNING"),
    error: at("ERROR"),
  };
}
