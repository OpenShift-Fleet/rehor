/**
 * Secret-rendered Slack webhook `with:` parameters, shared by the obsint
 * report preflights (the compact watchduty report, the weekly-status
 * announcement).
 *
 * Webhook URLs are credentials. They arrive either through dispatcher-side
 * wiring (deployment-owned configuration on the run context) or — through
 * the per-entry `with:` secret rendering (#694) — as optional parameters
 * rendered from tier-2 Kubernetes Secrets immediately before the entry
 * executes: fresh read per entry, post-render schema validation (the
 * parameter schema below), rotation-ledger recording, and the rendered
 * values never appear in logs, diagnostics, or preflight results.
 * Registered preflight code is platform-reviewed; these preflights must
 * never echo a webhook value into start/skip content — it flows only into
 * the shared Slack client's webhook configuration.
 *
 * Precedence: a with-parameter webhook wins over the dispatcher wiring;
 * absent parameters keep the wiring exactly as before; no wiring at all
 * degrades the report to the preflight's "Slack skipped" path, never an
 * error.
 */
import { z } from "zod";
import type { SlackClient, SlackWebhookConfig } from "../../shared/slack.js";
import { createSlackClient } from "../../shared/slack.js";

/**
 * One optional webhook `with:` parameter: a non-empty string after trim
 * that must be an absolute https URL. The schema runs on the fully
 * rendered map (post-render validation), so a malformed or rotated value
 * fails closed as a per-entry configuration error before the preflight
 * executes — the value itself never appears in the failure message.
 */
export const SLACK_WEBHOOK_PARAMETER = z
  .string()
  .trim()
  .min(1, "webhook must not be blank")
  .refine(isHttpsUrl, "webhook must be an https URL");

/** Whether the value is an absolute URL on the https scheme. */
function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * The Slack channel name of the weekly-status webhook override — the
 * Python `WEEKLY_STATUS_SLACK_WEBHOOK_URL` env var's engine counterpart.
 */
export const WEEKLY_STATUS_SLACK_CHANNEL = "weeklyStatus";

/**
 * Resolve the compact report preflight's Slack client from its `webhook`
 * parameter: a single default webhook, no named channels. A present
 * parameter wins over the dispatcher wiring; an absent one keeps the
 * wiring untouched.
 */
export function compactReportSlackClient(
  webhook: string | undefined,
  wired: SlackClient | undefined,
): SlackClient | undefined {
  return webhook === undefined ? wired : createSlackClient({ webhooks: { default: webhook } });
}

/**
 * Resolve the weekly-status preflight's Slack client from its `webhook`
 * and `weeklyStatusWebhook` parameters: `webhook` backs the default
 * channel, `weeklyStatusWebhook` the named override. `sendTo("weeklyStatus",
 * …)` still falls back to the default webhook when only `webhook` is
 * declared — the Python `WEEKLY_STATUS_SLACK_WEBHOOK_URL or
 * SLACK_WEBHOOK_URL` behavior. Present parameters win over the dispatcher
 * wiring; both absent keep the wiring untouched.
 */
export function weeklyStatusSlackClient(
  webhook: string | undefined,
  weeklyStatusWebhook: string | undefined,
  wired: SlackClient | undefined,
): SlackClient | undefined {
  if (webhook === undefined && weeklyStatusWebhook === undefined) return wired;
  const webhooks: SlackWebhookConfig = {
    ...(webhook === undefined ? {} : { default: webhook }),
    ...(weeklyStatusWebhook === undefined
      ? {}
      : { channels: { [WEEKLY_STATUS_SLACK_CHANNEL]: weeklyStatusWebhook } }),
  };
  return createSlackClient({ webhooks });
}
