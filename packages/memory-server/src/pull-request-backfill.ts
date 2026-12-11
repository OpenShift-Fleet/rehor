import type { PoolClient } from "pg";
import { isObject } from "./artifacts.js";

export function pullRequestIdentity(url: string) {
  try {
    const parsed = new URL(url);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password)
      return;
    const path = decodeURIComponent(parsed.pathname);
    const gitlab = /^\/(.+?)\/(?:-\/)?merge_requests\/(\d+)\/?$/.exec(path);
    const match = gitlab ?? /^\/([^/]+\/[^/]+)\/pull\/(\d+)\/?$/.exec(path);
    if (!match) return;
    const number = Number(match[2]);
    if (number < 1 || number > 2147483647) return;
    return { host: gitlab ? "gitlab" : "github", repository: match[1], number, url };
  } catch {
    // Legacy data can contain malformed or unresolvable URLs.
  }
}

// Run within the startup transaction so a failed seed never records completion.
export async function backfillPullRequests(client: PoolClient) {
  const marker = await client.query(
    `INSERT INTO search_backfills (name) VALUES ('pull-request-identities-v1')
     ON CONFLICT DO NOTHING RETURNING name`,
  );
  if (!marker.rowCount) return;
  const { rows } = await client.query<{ id: number; metadata: unknown; artifacts: unknown }>(
    `SELECT id, metadata, artifacts FROM tasks
     WHERE jsonb_typeof(metadata->'prs') = 'array'
        OR jsonb_typeof(metadata->'mrs') = 'array'
        OR jsonb_array_length(CASE WHEN jsonb_typeof(artifacts) = 'array' THEN artifacts ELSE '[]'::jsonb END) > 0
     ORDER BY id`,
  );
  const records = rows.flatMap(({ id, metadata, artifacts }) => {
    const candidates = [artifacts, ...(isObject(metadata) ? [metadata.prs, metadata.mrs] : [])];
    return candidates.filter(Array.isArray).flatMap((entries) =>
      entries.flatMap((entry) => {
        const pr =
          isObject(entry) && typeof entry.url === "string" && pullRequestIdentity(entry.url);
        return pr ? [{ task_id: id, ...pr }] : [];
      }),
    );
  });
  if (records.length) {
    await client.query(
      `INSERT INTO pull_requests (task_id, host, repository, number, url)
       SELECT task_id, host, repository, number, url
       FROM jsonb_to_recordset($1) AS refs(task_id integer, host text, repository text, number integer, url text)
       ON CONFLICT (host, repository, number) DO NOTHING`,
      [JSON.stringify(records)],
    );
  }
  await client.query(
    `DELETE FROM pull_requests pr USING tasks t WHERE t.id = pr.task_id
     AND NOT task_references_pr(t.metadata, t.artifacts, pr.host, pr.repository, pr.number, pr.url, t.source_url)`,
  );
}
