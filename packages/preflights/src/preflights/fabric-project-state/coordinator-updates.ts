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
  // Rewrite only when the flattened node text carries an actual managed
  // marker: a whitespace-only difference must never flatten user content,
  // because the digest then stops observing edits to marks and nodes.
  const hasMarker = (text: string): boolean =>
    pythonSplitlines(text).some((line) => {
      const stripped = pythonStrip(line);
      return stripped === START || stripped === TITLE || stripped === END;
    });
  // Remove [start, end) from the ADF subtree, where the offsets are relative
  // to the subtree's flattened text (nodeText). Splits the boundary text
  // nodes so marks and nodes outside the span survive verbatim. Returns
  // undefined when the whole subtree is inside the span.
  const excise = (node: unknown, start: number, end: number): unknown => {
    const value =
      node !== null && typeof node === "object" && !Array.isArray(node)
        ? (node as Record<string, unknown>)
        : undefined;
    if (!value) return node;
    if (value.type === "text" && typeof value.text === "string") {
      const text = value.text;
      const from = Math.max(0, start);
      const to = Math.min(text.length, end);
      if (to <= from) return node;
      if (from <= 0 && to >= text.length) return undefined;
      return { ...value, text: text.slice(0, from) + text.slice(to) };
    }
    if (value.type === "hardBreak") return start <= 0 && end >= 1 ? undefined : node;
    if (!Array.isArray(value.content)) return node;
    let offset = 0;
    let removedAll = true;
    const content: unknown[] = [];
    for (const child of value.content as unknown[]) {
      const length = nodeText(child).length;
      const childStart = offset;
      const childEnd = offset + length;
      offset = childEnd;
      if (childEnd <= start || childStart >= end) {
        content.push(child);
        removedAll = false;
        continue;
      }
      const updated = excise(
        child,
        Math.max(start, childStart) - childStart,
        Math.min(end, childEnd) - childStart,
      );
      if (updated !== undefined) {
        content.push(updated);
        removedAll = false;
      }
    }
    if (removedAll) return undefined;
    return { ...value, content };
  };
  // Character span of the first managed block in the flattened node text.
  // Mirrors stripCoordinatorUpdates's line removal for the embedded form:
  // START/TITLE..END blocks first, then a stray trailing END marker.
  const footerTextSpan = (text: string): { start: number; end: number } | undefined => {
    const lines = pythonSplitlines(text);
    const offsets: number[] = [];
    let offset = 0;
    for (const line of lines) {
      offsets.push(offset);
      offset += line.length + 1;
    }
    const isStart = (line: string): boolean =>
      pythonStrip(line) === START || pythonStrip(line) === TITLE;
    const first = lines.findIndex(isStart);
    let span: { start: number; end: number } | undefined;
    if (first !== -1) {
      const end = lines.findIndex((line, index) => pythonStrip(line) === END && index > first);
      const last = end === -1 ? lines.length - 1 : end;
      span = { start: offsets[first], end: offsets[last] + lines[last].length + 1 };
    } else {
      let stray = -1;
      for (let index = 0; index < lines.length; index++)
        if (pythonStrip(lines[index]) === END) stray = index;
      if (stray === -1) return undefined;
      span = { start: offsets[stray], end: offsets[stray] + lines[stray].length + 1 };
    }
    // When the block runs to the end of the node text, also consume the
    // whitespace that separated it from the preceding user line, matching
    // the text form's post-removal strip. With content after the block the
    // separating newline stays, matching the text form's line join.
    if (span.end >= text.length && span.start > 0) {
      let start = span.start;
      while (start > 0 && isPythonWhitespace(text[start - 1])) start -= 1;
      if (start < span.start) span = { ...span, start };
    }
    return span;
  };
  const content = [...document.content];
  for (let index = 0; index < content.length; index++) {
    let node = content[index];
    if (!hasMarker(nodeText(node))) continue;
    let guard = 0;
    while (guard++ < 8) {
      const span = footerTextSpan(nodeText(node));
      if (!span) break;
      const updated = excise(node, span.start, span.end);
      if (updated === undefined) {
        node = undefined;
        break;
      }
      node = updated;
    }
    return {
      ...document,
      content: [
        ...content.slice(0, index),
        ...(node === undefined ? [] : [node]),
        ...content.slice(index + 1),
      ],
    };
  }
  return description;
}
