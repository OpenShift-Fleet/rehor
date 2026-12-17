const START = "---- coordinator-updates:start ----";
const END = "---- coordinator-updates:end ----";
const TITLE = "Coordinator updates (managed by the bot, do not edit)";
const DETAIL = /^\[[^\n]+\] Plan v[1-9]\d* · /;
const SUMMARY = /^\[Summary through .+, plans .+\] \[refs: /;

function footerSpan(lines: readonly string[]): { start: number; end: number } | undefined {
  let start = lines.findIndex((line) => line === START || line === TITLE);
  const end = lines.findIndex((line, index) => line === END && index > start);
  if (start === -1 && end === -1) return undefined;
  if (start === -1) {
    start = lines.findIndex(
      (line, index) => index < end && (DETAIL.test(line) || SUMMARY.test(line)),
    );
    if (start === -1) start = end;
  }
  return { start, end: end === -1 ? lines.length : end + 1 };
}

/** Match Fabric's text cleanup without changing descriptions that have no footer. */
export function stripCoordinatorUpdates(text: string): string {
  const lines = text.split("\n");
  const span = footerSpan(lines.map((line) => line.trim()));
  if (!span) return text;
  return [
    lines.slice(0, span.start).join("\n").trimEnd(),
    lines.slice(span.end).join("\n").trimStart(),
  ]
    .filter(Boolean)
    .join("\n\n");
}

function nodeText(node: unknown): string {
  if (node === null || typeof node !== "object") return "";
  const value = node as { type?: string; text?: string; content?: unknown[] };
  if (value.type === "text") return value.text ?? "";
  if (value.type === "hardBreak") return "\n";
  return Array.isArray(value.content) ? value.content.map(nodeText).join("") : "";
}

/** Keep the original ADF nodes and their formatting outside the managed footer. */
export function stripCoordinatorUpdatesFromDescription(description: unknown): unknown {
  if (typeof description === "string") return stripCoordinatorUpdates(description);
  if (description === null || typeof description !== "object") return description;
  const document = description as { type?: string; content?: unknown[] };
  if (document.type !== "doc" || !Array.isArray(document.content)) return description;
  const span = footerSpan(document.content.map((node) => nodeText(node).trim()));
  if (!span) return description;
  return {
    ...document,
    content: [...document.content.slice(0, span.start), ...document.content.slice(span.end)],
  };
}
