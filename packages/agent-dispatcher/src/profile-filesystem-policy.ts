import { Code, ConnectError } from "@connectrpc/connect";
import type { SandboxSpec } from "@nvidia/openshell-sdk";
import { pathsOverlap } from "./runtime-layout.js";

export type PosixSemaphoresContext = Readonly<{ repository: string; profile: string }>;

/** Reviewed exception for this exact configured repository and profile only. */
export const POSIX_SEMAPHORE_APPROVALS: readonly PosixSemaphoresContext[] = [
  { repository: "https://github.com/RedHatInsights/fabric-access-ai-dev.git", profile: "rbac-config-pr-label" },
];

/** Profile input selects a fixed capability, never a filesystem path. */
export function withPosixSemaphores(
  policy: NonNullable<SandboxSpec["policy"]>,
  context: PosixSemaphoresContext | undefined,
): NonNullable<SandboxSpec["policy"]> {
  if (context === undefined) return policy;
  if (!POSIX_SEMAPHORE_APPROVALS.some((approval) => approval.repository === context.repository && approval.profile === context.profile)) {
    throw new ConnectError("POSIX semaphore capability is not permitted", Code.PermissionDenied);
  }
  const filesystem = policy.filesystem;
  if (!filesystem || filesystem.readOnly?.some((path) => pathsOverlap(path, "/dev/shm"))) {
    throw new ConnectError("POSIX semaphore capability conflicts with filesystem policy", Code.PermissionDenied);
  }
  // The SDK accepts either protobuf messages or their init objects; spreading
  // preserves whichever representation the caller supplied.
  return { ...policy, filesystem: { ...filesystem, readWrite: [...new Set([...(filesystem.readWrite ?? []), "/dev/shm"])] } } as NonNullable<SandboxSpec["policy"]>;
}
