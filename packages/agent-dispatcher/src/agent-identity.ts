import { createHash } from "node:crypto";

/** Stable opaque identity; length-safe encoding avoids repository/profile collisions. */
export function agentId(repositoryUrl: string | undefined, profileName: string): string {
  return createHash("sha256").update(JSON.stringify([repositoryUrl, profileName])).digest("hex");
}
