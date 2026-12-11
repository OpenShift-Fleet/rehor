import type { Pool } from "pg";
import { z } from "zod";
import { type createToolRegistry, toolResult } from "./tools.js";

const membership = z.strictObject({ username: z.string(), org: z.string() });
type Member = { username: string; org: string; is_member: boolean; checked_at: string };
const cacheTtl = 24 * 60 * 60 * 1000;

export function registerOrgMemberTools(
  tools: ReturnType<typeof createToolRegistry>,
  pool: Pool,
  trustedBots: ReadonlySet<string>,
): void {
  tools.register({
    name: "check_org_member",
    description: `Check if a GitHub user is a member of an org. Returns cached result if fresh (24h TTL).
If cache miss or stale, returns {cached: false} — caller should check via
\`gh api orgs/{org}/members/{username}\` and then call store_org_member with the result.
Known bot accounts (sourcery-ai[bot], coderabbitai[bot], red-hat-konflux[bot]) are
always returned as trusted without checking.`,
    schema: membership,
    async handler({ username, org }) {
      if (trustedBots.has(username.toLowerCase())) {
        return toolResult({ cached: true, username, org, is_member: true, is_bot: true });
      }
      const {
        rows: [row],
      } = await pool.query<Pick<Member, "is_member" | "checked_at">>(
        "SELECT is_member, checked_at FROM org_members WHERE username = $1 AND org = $2",
        [username.toLowerCase(), org.toLowerCase()],
      );
      if (row && Date.now() - Date.parse(row.checked_at) < cacheTtl) {
        return toolResult({ cached: true, username, org, ...row });
      }
      return toolResult({ cached: false, username, org });
    },
  });
  tools.register({
    name: "store_org_member",
    description: `Store the result of a GitHub org membership check.
Call this after checking \`gh api orgs/{org}/members/{username}\` (204 = member, 404 = not).`,
    schema: membership.extend({ is_member: z.boolean() }),
    async handler({ username, org, is_member }) {
      const {
        rows: [row],
      } = await pool.query<Member>(
        `INSERT INTO org_members (username, org, is_member, checked_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (username, org)
         DO UPDATE SET is_member = $3, checked_at = NOW()
         RETURNING username, org, is_member, checked_at`,
        [username.toLowerCase(), org.toLowerCase(), is_member],
      );
      return toolResult({
        username: row.username,
        org: row.org,
        is_member: row.is_member,
        checked_at: row.checked_at,
      });
    },
  });
}
