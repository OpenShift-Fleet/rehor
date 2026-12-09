import type { z } from "zod";

export function isDecimalInteger(value: string): boolean {
  return /^[+-]?\d+$/.test(value);
}

// Keep the scalar spellings agents use with the Python server.
export function coerceArgs(input: unknown, schema: z.core.JSONSchema.BaseSchema): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const args = { ...input } as Record<string, unknown>;
  for (const [key, property] of Object.entries(schema.properties ?? {})) {
    if (typeof property !== "object") continue;
    const value = args[key];
    if (property.type === "boolean") {
      const token = typeof value === "string" ? value.toLowerCase() : value;
      if ([1, "1", "t", "true", "on", "y", "yes"].includes(token as string | number))
        args[key] = true;
      if ([0, "0", "f", "false", "off", "n", "no"].includes(token as string | number))
        args[key] = false;
    }
    // Zod emits nullable integers as an integer/null anyOf.
    if (typeof value === "string" && isDecimalInteger(value)) {
      const types = property.anyOf?.map((branch) => typeof branch === "object" && branch.type);
      if (
        property.type === "integer" ||
        (types?.length === 2 && types.includes("integer") && types.includes("null"))
      ) {
        args[key] = Number(value);
      }
    }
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
