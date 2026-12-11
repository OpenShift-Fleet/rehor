// Python's \s and str.strip() include the four ASCII separators but not the BOM.
export const whitespace = String.raw`\p{White_Space}\u001c-\u001f`;
const trimWhitespace = new RegExp(`^[${whitespace}]+|[${whitespace}]+$`, "gu");

export function strip(value: string): string {
  return value.replace(trimWhitespace, "");
}

export function isDecimalInteger(value: string): boolean {
  return /^[+-]?\d+$/.test(value);
}

export function parseDecimalInteger(value: string, error: string): bigint {
  if (!isDecimalInteger(value)) throw new Error(error);
  return BigInt(value);
}
