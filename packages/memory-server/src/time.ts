export function mcpTimestamp(timestamp: string): string {
  return timestamp.replace(/\+00:00$/, "Z");
}

// Python isoformat omits a zero fraction and otherwise writes six digits.
export function isoFraction(digits: string): string {
  return /[1-9]/.test(digits) ? `.${digits.padEnd(6, "0")}` : "";
}

function invalidIsoformat(value: string): Error {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  const escaped = value.replace(/[\\'"\p{C}\p{Z}]/gu, (char) => {
    if (char === quote || char === "\\") return `\\${char}`;
    if (char === "\n" || char === "\r" || char === "\t") return JSON.stringify(char).slice(1, -1);
    if (char === " " || char === "'" || char === '"') return char;
    const code = Number(char.codePointAt(0));
    const [prefix, width] = code < 0x100 ? ["x", 2] : code < 0x10000 ? ["u", 4] : ["U", 8];
    return `\\${prefix}${code.toString(16).padStart(width, "0")}`;
  });
  return new Error(`Invalid isoformat string: ${quote}${escaped}${quote}`);
}

// Parse before passing to pg: Date alone accepts invalid dates and loses microseconds.
export function parseTaskTimestamp(value: string, naiveZone: "local" | "utc" = "local"): string {
  const date = /^(\d{4})(-?)(\d{2})\2(\d{2})/.exec(value);
  if (!date) throw invalidIsoformat(value);
  const rest = value.slice(date[0].length);
  const time =
    /^[T ](\d{2})(?:(:?)(\d{2})(?:\2(\d{2})(?:\.(\d{1,6}))?)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(rest);
  if (rest && !time) throw invalidIsoformat(value);
  const [, y, , m, d] = date;
  const [, h = "0", , min = "0", s = "0", digits = "", zone] = time ?? [];
  const [year, month, day, hour, minute, second] = [y, m, d, h, min, s].map(Number);
  if (!year) throw new Error("year 0 is out of range");
  if (month < 1 || month > 12) throw new Error("month must be in 1..12");
  const instant = new Date(0);
  instant.setUTCFullYear(year, month - 1, day);
  if (instant.getUTCDate() !== day) throw new Error("day is out of range for month");
  if (hour > 23) throw new Error("hour must be in 0..23");
  if (minute > 59) throw new Error("minute must be in 0..59");
  if (second > 59) throw new Error("second must be in 0..59");
  if (!zone && naiveZone === "local") {
    // asyncpg interprets a naive datetime in the Python server's local timezone.
    instant.setTime(0);
    instant.setFullYear(year, month - 1, day);
    instant.setHours(hour, minute, second, 0);
  } else {
    const offset =
      !zone || zone === "Z" ? 0 : Number(zone.slice(1, 3)) * 60 + Number(zone.slice(-2));
    if (offset >= 1440) throw invalidIsoformat(value);
    instant.setUTCHours(hour, minute + (zone?.startsWith("-") ? offset : -offset), second);
  }
  return instant.toISOString().replace(".000Z", `${isoFraction(digits)}Z`);
}
