import { z } from "zod";
import { nullableString } from "./schemas.js";

const evidenceKind = z.enum(["state", "comment"]).meta({
  description:
    "Evidence category: state for provider/workflow facts, comment for authored commentary. Omitted kind defaults to state for compatibility; callers must set comment for comments.",
});
const evidenceAuthor = z.enum(["human", "workflow", "agent", "automation"]).nullable();

export const outcomeEvidence = z
  .strictObject({
    source: z.string(),
    reference: z.string(),
    resolution: z.enum(["accepted", "rejected", "unknown"]),
    disposition: z.string(),
    reason: z.string(),
    kind: evidenceKind.default("state"),
    authorType: evidenceAuthor.optional().meta({
      default: null,
      description:
        "Author category, used only for comment evidence: agent/automation comments are ignored; human/workflow comments are authoritative. Missing authorType remains authoritative for compatibility. State evidence is valid regardless of authorType.",
    }),
    author_type: evidenceAuthor.optional(),
  })
  .transform(({ author_type, authorType, ...item }, ctx) => {
    // Python rejects the alternate key as an extra if the alias is also supplied.
    if (author_type !== undefined && authorType !== undefined) {
      ctx.issues.push({ code: "unrecognized_keys", keys: ["author_type"], input: item });
      return z.NEVER;
    }
    const author = author_type ?? authorType;
    return { ...item, ...(author != null && { authorType: author }) };
  });

const artifactFields = z.looseObject({
  type: z.string(),
  url: nullableString,
  id: nullableString,
  supersedes: z.array(z.string()).optional(),
});
const { $schema: _dialect, ...artifactJsonSchema } = z.toJSONSchema(artifactFields, {
  io: "input",
});

export const outcomeArtifact = z
  .unknown()
  .refine((raw) => artifactFields.safeParse(raw).success)
  .meta(artifactJsonSchema)
  .transform((raw) => {
    // Keep raw provider extras, including an own __proto__ key that Zod's object parser drops.
    const fields = Object.fromEntries(
      Object.entries(raw as object).filter(([, value]) => value !== null),
    );
    return { ...fields, supersedes: fields.supersedes ?? [] };
  });

export type OutcomeEvidence = z.output<typeof outcomeEvidence>;
