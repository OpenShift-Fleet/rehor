import type { Pool } from "pg";
import { z } from "zod";
import type { createEventBus } from "./events.js";
import { createLogger } from "./log.js";
import { type DigestTask, formatDigest } from "./slack-digest.js";
import { type createToolRegistry, toolResult } from "./tools.js";

const logger = createLogger("bot_memory_server.tools.slack");
const cooldown = 48 * 60 * 60 * 1000;
const nullableText = z.string().nullable().default(null);
const missingWebhook = "SLACK_WEBHOOK_URL not configured";
const insertNotification = `INSERT INTO slack_notifications (external_key, source_type, event_type, message)
                             VALUES ($1, $2, $3, $4)`;

async function postWebhook(url: string, payload: { text: string } | { msg: string }) {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    await response.arrayBuffer();
    if (response.ok) return;
    return `HTTP ${response.status}`;
  } catch (error) {
    // Fetch errors (and their causes) can contain the entire webhook URL.
    return error instanceof Error && error.name === "TimeoutError" ? "" : "Request failed";
  }
}

export function registerSlackTools(
  tools: ReturnType<typeof createToolRegistry>,
  pool: Pool,
  bus: ReturnType<typeof createEventBus>,
  configuredWebhook?: string,
): void {
  tools.register({
    name: "slack_notify",
    description: `Send a Slack notification. Deduplicates by external_key (48h cooldown per ticket, any event type).

In daily_digest mode, suppresses the notification (digest reads from tasks table directly).

external_key: The external identifier (e.g. Jira key 'RHCLOUD-12345').
source_type: Source system — 'jira', 'github', etc.
event_type: 'pr_created', 'release_pending', 'needs_help', 'infra_error', 'review_reminder'.
message: Human-readable message to post. Keep it concise (1-2 sentences + links).
webhook_url: Slack webhook URL. Defaults to SLACK_WEBHOOK_URL env var on the memory server.
instance_id: Bot instance identifier (optional, used for digest grouping).
notify_mode: 'immediate' (default) or 'daily_digest'. Passed by the caller from its env.

Returns {"sent": true/false, "reason": "..."} or {"suppressed": true} in digest mode.`,
    schema: z.strictObject({
      external_key: z.string(),
      event_type: z.string().default(""),
      message: z.string().default(""),
      webhook_url: nullableText,
      source_type: z.string().default("jira"),
      instance_id: nullableText,
      notify_mode: z.string().default("immediate"),
    }),
    async handler({ external_key, event_type, message, webhook_url, source_type, notify_mode }) {
      const url = webhook_url ?? configuredWebhook;
      if (!url) return toolResult({ sent: false, reason: missingWebhook });
      if (notify_mode === "daily_digest") {
        return toolResult({
          sent: false,
          suppressed: true,
          reason: "Suppressed — daily digest mode active",
        });
      }
      const {
        rows: [recent],
      } = await pool.query<{ event_type: string; sent_at: string }>(
        `SELECT id, event_type, sent_at FROM slack_notifications
         WHERE external_key = $1 AND sent_at > $2
         ORDER BY sent_at DESC LIMIT 1`,
        [external_key, new Date(Date.now() - cooldown)],
      );
      if (recent) {
        return toolResult({
          sent: false,
          reason: `Cooldown active — last ${recent.event_type} for ${external_key} sent ${recent.sent_at}`,
        });
      }
      const failure = await postWebhook(
        url,
        url.includes("/services/") ? { text: message } : { msg: message },
      );
      if (failure !== undefined) {
        logger.error(`Slack webhook failed: ${failure}`);
        return toolResult({ sent: false, reason: `Webhook error: ${failure}` });
      }
      await pool.query(insertNotification, [external_key, source_type, event_type, message]);
      bus.publish("slack_notification", { external_key, event_type, message });
      return toolResult({ sent: true, reason: "ok" });
    },
  });
  tools.register({
    name: "slack_send_digest",
    description: `Send a daily digest of open PRs from the tasks table.

Queries tasks with status pr_open or pr_changes and formats a
snapshot summary. This is NOT event-based — it always reflects the
current state of open PRs.

Timing and weekend checks are handled by the caller (bot runner).
This tool handles sent-today deduplication via digest_key in
slack_notifications table.

instance_id: Filter tasks by bot instance (optional).
webhook_url: Slack webhook URL. Defaults to SLACK_WEBHOOK_URL env var.
digest_key: Deterministic key (e.g. digest-instance-2026-07-28) for
    sent-today deduplication. If already in slack_notifications, skips.

Returns {"sent": true/false, "count": N, "reason": "..."}.`,
    schema: z.strictObject({
      instance_id: nullableText,
      webhook_url: nullableText,
      digest_key: nullableText,
    }),
    async handler({ instance_id, webhook_url, digest_key }) {
      const url = webhook_url ?? configuredWebhook;
      if (!url) return toolResult({ sent: false, count: 0, reason: missingWebhook });
      if (digest_key) {
        const { rows } = await pool.query(
          "SELECT id FROM slack_notifications WHERE external_key = $1",
          [digest_key],
        );
        if (rows.length)
          return toolResult({
            sent: false,
            count: 0,
            reason: `Digest already sent: ${digest_key}`,
          });
      }
      const statuses = ["pr_open", "pr_changes"];
      const { rows } = await pool.query<DigestTask>(
        `SELECT external_key, status, title, repo, artifacts, metadata, created_at
         FROM tasks
         WHERE status = ANY($1::task_status[])
         ${instance_id ? "AND instance_id = $2" : ""}
         ORDER BY created_at ASC`,
        instance_id ? [statuses, instance_id] : [statuses],
      );
      const count = rows.length;
      if (!count) return toolResult({ sent: false, count, reason: "No open PRs to report" });
      const digest = formatDigest(instance_id, rows, new Date());
      const failure = await postWebhook(url, { msg: digest });
      if (failure !== undefined) {
        logger.error(`Slack digest webhook failed: ${failure}`);
        return toolResult({ sent: false, count, reason: `Webhook error: ${failure}` });
      }
      if (digest_key)
        await pool.query(insertNotification, [digest_key, "digest", "daily_digest", digest]);
      bus.publish("slack_digest_sent", { instance_id, count });
      return toolResult({ sent: true, count, reason: "ok" });
    },
  });
}
