import { z } from "zod";
import { createLogger } from "./log.js";
import { strip } from "./text.js";

const logger = createLogger("bot_memory_server.instance_navigation");
const nonBlank = z.string().refine((value) => strip(value).length > 0);
const entries = z.array(
  z.strictObject({
    instance_id: nonBlank,
    handle: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    jira_label: nonBlank.optional(),
  }),
);

type Navigation = Omit<z.infer<typeof entries>[number], "instance_id">;

export function loadInstanceNavigation(raw: string): ReadonlyMap<string, Navigation> {
  if (!raw) return new Map();
  try {
    const result = new Map<string, Navigation>();
    const handles = new Set<string>();
    for (const { instance_id, ...metadata } of entries.parse(JSON.parse(raw))) {
      if (result.has(instance_id) || handles.has(metadata.handle)) throw new Error();
      result.set(instance_id, metadata);
      handles.add(metadata.handle);
    }
    return result;
  } catch {
    logger.error(
      "Invalid INSTANCE_NAVIGATION configuration; handle and Jira label lookup disabled",
    );
    return new Map();
  }
}
