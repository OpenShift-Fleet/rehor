import type { z } from "zod";

// Agents send these spellings for boolean arguments, and the Python server accepted them.
export function coerceBooleanArgs(input: unknown, schema: z.core.JSONSchema.BaseSchema): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const args = { ...input } as Record<string, unknown>;
  for (const [key, property] of Object.entries(schema.properties ?? {})) {
    if (typeof property !== "object" || property.type !== "boolean") continue;
    const value = args[key];
    const token = typeof value === "string" ? value.toLowerCase() : value;
    if ([1, "1", "t", "true", "on", "y", "yes"].includes(token as string | number))
      args[key] = true;
    if ([0, "0", "f", "false", "off", "n", "no"].includes(token as string | number))
      args[key] = false;
  }
  return args;
}

export function formatArgIssues(issues: readonly z.core.$ZodIssue[]): string {
  return issues
    .flatMap((issue) => {
      if (issue.code === "unrecognized_keys") {
        return issue.keys.map(() => "<extra-key>: unexpected argument");
      }
      const field = String(issue.path[0] ?? "arguments");
      if (issue.input === undefined) return `${field}: required`;
      if (issue.code === "invalid_type") {
        return `${field}: expected ${issue.expected === "record" ? "object" : issue.expected}`;
      }
      if (issue.code === "invalid_value") {
        const values = issue.values.map((value) => `'${String(value)}'`);
        return `${field}: expected one of ${values.join(", ")}`;
      }
      return `${field}: invalid value`;
    })
    .join("; ");
}
