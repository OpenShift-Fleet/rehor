const START = "---- coordinator-updates:start ----";
const END = "---- coordinator-updates:end ----";
const TITLE = "Coordinator updates (managed by the bot, do not edit)";
const DETAIL = /^\[[^\n]+\] Plan v[1-9]\d* · /;
const SUMMARY = /^\[Summary through .+, plans .+\] \[refs: /;

function isPythonWhitespace(character: string): boolean {
  const code = character.codePointAt(0);
  return (
    code !== undefined &&
    ((code >= 0x09 && code <= 0x0d) ||
      (code >= 0x1c && code <= 0x20) ||
      [0x85, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000].includes(code) ||
      (code >= 0x2000 && code <= 0x200a))
  );
}

function pythonStrip(value: string): string {
  const characters = Array.from(value);
  let start = 0;
  let end = characters.length;
  while (start < end && isPythonWhitespace(characters[start])) start += 1;
  while (end > start && isPythonWhitespace(characters[end - 1])) end -= 1;
  return characters.slice(start, end).join("");
}

function pythonSplitlines(value: string): string[] {
  const lines: string[] = [];
  let line = "";
  let index = 0;
  let endedWithBreak = false;
  while (index < value.length) {
    const character = String.fromCodePoint(value.codePointAt(index) ?? 0);
    const width = character.length;
    if (
      character === "\n" ||
      character === "\r" ||
      character === "\v" ||
      character === "\f" ||
      [0x1c, 0x1d, 0x1e, 0x85, 0x2028, 0x2029].includes(character.codePointAt(0) ?? 0)
    ) {
      lines.push(line);
      line = "";
      index += width;
      if (character === "\r" && value[index] === "\n") index += 1;
      endedWithBreak = true;
    } else {
      line += character;
      index += width;
      endedWithBreak = false;
    }
  }
  if (!endedWithBreak && value.length > 0) lines.push(line);
  return lines;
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
