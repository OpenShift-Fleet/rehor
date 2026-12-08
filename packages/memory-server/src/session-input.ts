export function sessionBody(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw.trimStart().startsWith("{"))
    throw new Error("Expected a JSON object");
  return JSON.parse(raw);
}

export function validText(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max * 2 &&
    [...value].length <= max
  );
}

export function textError(field: string, max: number): { error: string } {
  return { error: `${field} must be a string of 1..${max} characters` };
}

export function isUuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length === 36 &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  );
}

export function lockTokenError(value: unknown): string | null {
  if (typeof value !== "string" || !value) return "lock_token must be a non-empty string";
  return isUuid(value) ? null : "lock_token must be a UUID";
}
