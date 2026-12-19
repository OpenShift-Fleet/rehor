const START = "---- coordinator-updates:start ----";
const END = "---- coordinator-updates:end ----";
const TITLE = "Coordinator updates (managed by the bot, do not edit)";
const DETAIL = /^\[[^\n]+\] Plan v[1-9]\d* · /;
const SUMMARY = /^\[Summary through .+, plans .+\] \[refs: /;
const PYTHON_WHITESPACE = /^[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;

function pythonStrip(value: string): string {
  return value.replace(PYTHON_WHITESPACE, "");
}

function pythonSplitlines(value: string): string[] {
  return value.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/);
}

function footerSpan(lines: readonly string[]): { start: number; end: number } | undefined {
  let start = lines.findIndex((line) => pythonStrip(line) === START || pythonStrip(line) === TITLE);
  const end = lines.findIndex((line, index) => pythonStrip(line) === END && index > start);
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
  if (typeof text !== "string") return "";
  let lines = pythonSplitlines(text);
  while (true) {
    const starts = lines.flatMap((line, index) => (pythonStrip(line) === START ? [index] : []));
    const ends = lines.flatMap((line, index) => (pythonStrip(line) === END ? [index] : []));
    const titles = lines.flatMap((line, index) => (pythonStrip(line) === TITLE ? [index] : []));
    if (starts.length || titles.length) {
      const first = starts[0] ?? titles[0];
      const end = ends.find((index) => index > first);
      lines = [...lines.slice(0, first), ...(end === undefined ? [] : lines.slice(end + 1))];
      continue;
    }
    if (ends.length) {
      lines = lines.filter((_line, index) => index !== ends.at(-1));
      continue;
    }
    break;
  }
  return pythonStrip(lines.join("\n"));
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
  if (span)
    return {
      ...document,
      content: [...document.content.slice(0, span.start), ...document.content.slice(span.end)],
    };

  // Jira can return the whole description as one paragraph, with the managed
  // footer embedded as newlines inside a single text node. Strip that form
  // while retaining the surrounding ADF shape used by the Python digest.
  const state = { replaced: false };
  const replaceText = (node: unknown, replacement: string): unknown => {
    const value =
      node !== null && typeof node === "object" && !Array.isArray(node)
        ? (node as Record<string, unknown>)
        : undefined;
    if (!value) return node;
    if (value.type === "text" && typeof value.text === "string") {
      if (state.replaced) return undefined;
      state.replaced = true;
      return { ...value, text: replacement };
    }
    if (!Array.isArray(value.content)) return node;
    const content = (value.content as unknown[])
      .map((child: unknown) => replaceText(child, replacement))
      .filter((child: unknown) => child !== undefined);
    return { ...value, content };
  };
  const content = [...document.content];
  for (let index = 0; index < content.length; index++) {
    const original = nodeText(content[index]);
    const stripped = stripCoordinatorUpdates(original);
    if (stripped === original) continue;
    const updated = replaceText(content[index], stripped);
    return {
      ...document,
      content: [...content.slice(0, index), ...(updated === undefined ? [] : [updated])],
    };
  }
  return description;
}
