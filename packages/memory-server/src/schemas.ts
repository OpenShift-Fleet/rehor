import { z } from "zod";

export const nullableString = z.string().nullable().default(null);
export const taskIdentityFields = {
  external_key: z.string(),
  source_type: z.string().default("jira"),
};
