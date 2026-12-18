import { type CommentRecord, issueComments, record, type RecordData } from "./snapshot.js";

export type ResolveSource = {
  key: string;
  kind: "control" | "epic" | "child" | "external";
  priority: number;
  limit: number;
  total: number;
  comments: RecordData[];
};

export type ResolveWatermark = { time: string; last_ids: string[] };

/** Restore the latest structured built-in verdict for each Epic child. */
export function builtinTriageVerdicts(controlKey: string, comments: readonly CommentRecord[], childKeys: ReadonlySet<string>, startedAt?: string) {
  const latest = new Map<string, RecordData>();
  for (const comment of comments) {
    if (comment.botAuthor !== true || !/^[1-9][0-9]*$/.test(comment.id)) continue;
    if (startedAt && comment.created != null && instant(comment.created) > instant(startedAt)) continue;
    const lines = comment.body.trim().split(/\r?\n/).map((line) => line.trim());
    if (!/^Coordinator action: (?:triage-[1-9][0-9]*|auto-triage-[A-Za-z0-9-]+)$/.test(lines.at(-1) ?? "")) continue;
    const parsed: { key: string; verdict: string; reason: string; evidence: string; line: string }[] = [];
    const seen = new Set<string>();
    let invalid = false;
    for (const line of lines) {
      if (!line.startsWith("[triage-verdict]")) continue;
      const match = /^\[triage-verdict\] ([A-Z][A-Z0-9_]*-[1-9][0-9]*): (ready|clarify|split|close) · ([^·\r\n]+) · ([^·\r\n]+)$/.exec(line);
      if (!match || seen.has(match[1]) || (match[2] === "close" && !/^(?:already_done|duplicate|obsolete): .+/.test(match[3]))) {
        invalid = true;
        break;
      }
      seen.add(match[1]);
      if (childKeys.has(match[1])) parsed.push({ key: match[1], verdict: match[2], reason: match[3], evidence: match[4], line });
    }
    if (invalid) continue;
    for (const item of parsed) latest.set(item.key, {
      key: item.key, verdict: item.verdict, reason: item.reason, evidence: item.evidence, source: "builtin",
      citation: { type: "comment", ticket: controlKey, comment_id: comment.id, quote: item.line.slice(0, 200) },
      receipt_body: item.line, receipt_author: "Coordinator",
    });
  }
  return [...latest.values()].sort((a, b) => String(a.key).localeCompare(String(b.key)));
}

/** Check Fullsend completion against the queue command, author, and label. */
export function fullsendBatchProgress(
  controlKey: string,
  controlComments: readonly CommentRecord[],
  sources: readonly ResolveSource[],
  ticketLabels: Readonly<Record<string, readonly string[]>>,
  ownAccountId: string,
  fullsendAccountId: string | undefined,
  now: string,
  completionLabel = "triaged",
  timeoutHours = 24,
) {
  const current = instant(now);
  if (!/^[A-Za-z0-9:_-]+$/.test(completionLabel) || !Number.isFinite(timeoutHours) || timeoutHours <= 0)
    throw new Error("Invalid Fullsend completion settings");
  const sourceByKey = new Map(sources.map((source) => [source.key, source]));
  const batches = [];
  for (const receipt of controlComments) {
    if (receipt.botAuthor !== true) continue;
    if (receipt.created != null && instant(receipt.created) > current) continue;
    const lines = receipt.body.trim().split(/\r?\n/).map((line) => line.trim());
    const marker = lines.at(-1);
    const match = marker && /^Coordinator action: triage-batch-([1-9][0-9]*)-([0-9a-f]{16})-done$/.exec(marker);
    const queuedLine = lines.find((line) => /^Queued in batch [1-9][0-9]* · /.test(line));
    if (!match || !queuedLine) continue;
    const keys = [...new Set(queuedLine.match(/\b[A-Z][A-Z0-9_]*-[1-9][0-9]*\b/g) ?? [])];
    const tickets = keys.map((key) => {
      const source = sourceByKey.get(key);
      if (!source) return { key, status: "not_queued", queued_at: null };
      let anchor = false;
      let queuedAt: string | undefined;
      const issueHistory = issueComments(source.comments, ownAccountId);
      for (const comment of issueHistory) {
        if (comment.botAuthor !== true) continue;
        if (instant(comment.created) > current) continue;
        const body = comment.body.trim()
          .replace(/\[([A-Z][A-Z0-9_]*-[1-9][0-9]*#[1-9][0-9]*)\]\([^\n)]+\)/g, "$1")
          .replace(/\\#/g, "#");
        if (body.startsWith("Coordinator triage request: "))
          anchor = body === `Coordinator triage request: ${controlKey}#${match[1]} /fs-triage`;
        else if (anchor && body === "/fs-triage") {
          queuedAt = String(comment.created);
          anchor = false;
        }
      }
      if (!queuedAt) return { key, status: "not_queued", queued_at: null };
      const queued = instant(queuedAt);
      const result = Boolean(fullsendAccountId) && issueHistory.some((comment) =>
        comment.authorId === fullsendAccountId && instant(comment.created) > queued && instant(comment.created) <= current,
      );
      const status = result && (ticketLabels[key] ?? []).includes(completionLabel)
        ? "done"
        : current - queued >= timeoutHours * 60 * 60 * 1000 ? "timed_out" : "in_progress";
      return { key, status, queued_at: queuedAt };
    });
    batches.push({ request_comment_id: match[1], batch_id: match[2], tickets,
                   complete: tickets.every((ticket) => ticket.status === "done" || ticket.status === "timed_out") });
  }
  return batches;
}

export function readResolveSettings(comments: readonly CommentRecord[]) {
  const defaults: Record<string, string> = {
    "resolve-answers": "auto-factual",
    "resolve-after-triage": "false",
    "resolve-on-unblock": "true",
    "resolve-on-comments": "false",
    "resolve-comment-limit": "30 50 10 5 100",
  };
  const recorded = new Map<string, { request: bigint; value: string }>();
  for (const comment of comments) {
    if (comment.botAuthor !== true) continue;
    const lines = comment.body.trim().split(/\r?\n/);
    if (!lines[0]?.startsWith("COORDINATOR: Coordinator update - Step settings #")) continue;
    const receipt = /^Coordinator action: reply-([1-9][0-9]*)$/.exec(lines.at(-1)?.trim() ?? "");
    const marker = lines.at(-2)?.trim() ?? "";
    const prefix = "Coordinator step settings: ";
    if (!receipt || !marker.startsWith(prefix)) continue;
    const changes = record(JSON.parse(marker.slice(prefix.length)));
    if (!changes) throw new Error("Invalid resolver step settings receipt");
    for (const [key, value] of Object.entries(changes)) {
      if (!Object.hasOwn(defaults, key)) continue;
      if (typeof value !== "string") throw new Error("Invalid resolver step setting");
      const valid = key === "resolve-answers"
        ? ["auto-factual", "confirm-all"].includes(value)
        : key === "resolve-comment-limit"
          ? (() => {
              const numbers = value.split(" ").map(Number);
              return numbers.length === 5 && numbers.every((item) => Number.isSafeInteger(item) && item > 0) && numbers[1] <= 50;
            })()
          : ["true", "false"].includes(value);
      if (!valid) throw new Error("Invalid resolver step setting");
      const id = BigInt(receipt[1]);
      const previous = recorded.get(key);
      if (!previous || id > previous.request) recorded.set(key, { request: id, value });
    }
  }
  const result = Object.fromEntries(Object.entries(defaults).map(([key, value]) => [key, recorded.get(key)?.value ?? value]));
  return {
    answers: result["resolve-answers"],
    after_triage: result["resolve-after-triage"] === "true",
    on_unblock: result["resolve-on-unblock"] === "true",
    on_comments: result["resolve-on-comments"] === "true",
    limits: result["resolve-comment-limit"].split(" ").map(Number),
  };
}

export function readResolveWatermark(
  comments: readonly CommentRecord[],
  publishedCommentId?: string,
): ResolveWatermark {
  for (const comment of [...comments].reverse()) {
    if (comment.botAuthor !== true || !/^RESOLVER:/i.test(comment.body.trimStart())) continue;
    const marker = comment.body
      .split(/\r?\n/)
      .find((line) => line.trim().startsWith("[resolve-watermark:"));
    if (!marker) continue;
    const match = /^\[resolve-watermark: (.+?) · last-ids: ([0-9, ]*)\]$/.exec(marker.trim());
    if (!match) throw new Error("Invalid resolver watermark in the latest receipt");
    instant(match[1]);
    const ids = match[2].split(",").map((id) => id.trim()).filter(Boolean);
    if (ids.some((id) => !/^[1-9][0-9]*$/.test(id)) || new Set(ids).size !== ids.length)
      throw new Error("Invalid comment IDs in the resolver watermark");
    return { time: match[1], last_ids: ids };
  }
  if (publishedCommentId) {
    const published = comments.find((comment) => comment.id === publishedCommentId);
    if (!published) throw new Error("Published plan comment is unavailable for resolver intake");
    instant(published.created);
    return { time: String(published.created), last_ids: [] };
  }
  return { time: "1970-01-01T00:00:00Z", last_ids: [] };
}

function instant(value: unknown): number {
  if (typeof value !== "string" || !/(?:Z|[+-]\d\d:?\d\d)$/i.test(value))
    throw new Error("Resolver comment timestamp is missing a timezone");
  const result = Date.parse(value);
  if (!Number.isFinite(result)) throw new Error("Resolver comment timestamp is invalid");
  return result;
}

function boundedBody(body: string): string {
  const bytes = Buffer.from(body, "utf8");
  return bytes.length <= 4096
    ? body
    : `${bytes.subarray(0, 4096).toString("utf8")}\n[Comment truncated]`;
}

/** Select bounded new comments in source-priority order, retaining audit counts. */
export function selectResolveComments(
  sources: ResolveSource[],
  watermark: ResolveWatermark,
  startedAt: string,
  ownAccountId: string,
  accountClasses: Record<string, "triage" | "review" | "other_bot"> = {},
  totalLimit = 100,
) {
  const since = instant(watermark.time);
  const start = instant(startedAt);
  if (since > start || !Number.isInteger(totalLimit) || totalLimit < 1)
    throw new Error("Invalid resolver watermark or total limit");
  const boundary = new Set(watermark.last_ids);
  const seen = new Set<string>();
  const groups = sources.map((source) => {
    if (source.total < source.comments.length || source.limit < 1)
      throw new Error(`Invalid resolver source for ${source.key}`);
    const converted = issueComments(source.comments, ownAccountId);
    const eligible = converted.flatMap((comment, index) => {
      const author = record(source.comments[index]?.author);
      const created = instant(comment.created);
      const id = comment.id;
      if (!/^[1-9][0-9]*$/.test(id) || seen.has(id))
        throw new Error("Resolver comments have a missing or duplicate ID");
      seen.add(id);
      if (created > start || created < since || (created === since && boundary.has(id))) return [];
      if (comment.authorId === ownAccountId) return [];
      const first = (comment.body.trim().split(/\r?\n/)[0] ?? "").replace(
        /^coordinator:[ \t]*/i,
        "",
      );
      if (/^\/coord(?:[ \t]|$)/i.test(first)) return [];
      const name = typeof author?.displayName === "string" ? author.displayName : "";
      const type = typeof author?.accountType === "string" ? author.accountType : "";
      const authorClass =
        (comment.authorId && accountClasses[comment.authorId]) ||
        (type !== "atlassian" || /(?:\[bot\]|\bbot\b)/i.test(name) || !comment.authorId
          ? "other_bot"
          : "human");
      return [{
        ticket: source.key,
        comment_id: id,
        author: name,
        author_id: comment.authorId ?? "",
        author_class: authorClass,
        created: String(comment.created),
        body: boundedBody(comment.body),
        question_ids: [...new Set(comment.body.match(/\bQ-[1-9][0-9]*\b/g) ?? [])],
        jira_keys: [...new Set((comment.body.match(/\b[A-Z][A-Z0-9_]*-[1-9][0-9]*\b/g) ?? [])
          .filter((key) => !/^(?:Q|P)-/.test(key)))],
      }];
    });
    eligible.sort((a, b) => instant(b.created) - instant(a.created) || Number(BigInt(b.comment_id) - BigInt(a.comment_id)));
    const oldest = converted.length ? Math.min(...converted.map((comment) => instant(comment.created))) : start;
    return {
      source,
      eligible,
      selected: eligible.slice(0, source.limit),
      older_unchecked: source.total > source.comments.length && oldest > since,
    };
  });
  groups.sort((a, b) =>
    a.source.priority - b.source.priority ||
    (instant(b.selected[0]?.created ?? watermark.time) - instant(a.selected[0]?.created ?? watermark.time)) ||
    a.source.key.localeCompare(b.source.key),
  );
  let remaining = totalLimit;
  const selected = groups.flatMap((group) => {
    const chosen = group.selected.slice(0, remaining);
    remaining -= chosen.length;
    return chosen;
  });
  const processed = new Set(selected.map((comment) => comment.comment_id));
  const counts = groups.map((group) => ({
    ticket: group.source.key,
    kind: group.source.kind,
    new_in_page: group.eligible.length,
    processed: group.selected.filter((comment) => processed.has(comment.comment_id)).length,
    skipped_in_page: group.eligible.filter((comment) => !processed.has(comment.comment_id)).length,
    older_unchecked: group.older_unchecked,
  }));
  selected.sort((a, b) => instant(a.created) - instant(b.created) || Number(BigInt(a.comment_id) - BigInt(b.comment_id)));
  const capped = groups.some((group) => group.selected.some((comment) => !processed.has(comment.comment_id)));
  const nextTime = capped && selected.length ? selected[selected.length - 1].created : startedAt;
  return {
    comments: selected,
    counts,
    unprocessed_tickets: groups
      .filter((group) => group.selected.length > 0 && group.selected.every((comment) => !processed.has(comment.comment_id)))
      .map((group) => group.source.key),
    next_watermark: {
      time: nextTime,
      last_ids: selected.filter((comment) => instant(comment.created) === instant(nextTime)).map((comment) => comment.comment_id),
    },
  };
}
