import { Code, ConnectError } from "@connectrpc/connect";
import type { SandboxSpec } from "@nvidia/openshell-sdk";
import { isNormalizedAbsolutePath, pathsOverlap } from "./runtime-layout.js";

// Known gateway baseline; effective read-only paths are checked again at readiness.
const gatewayReadOnlyBaseline = ["/usr", "/lib", "/etc", "/var/log", "/proc", "/dev/urandom"];

/** Lexical validation only; paths are resolved later inside the sandbox. */
export function parseSandboxReadWrite(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 32) throw new Error("sandbox.filesystem.read_write must be a list of at most 32 paths");
  const seen = new Set<string>();
  return Array.from(value, (path) => {
    if (typeof path !== "string" || path.length > 4096 || path === "/" || !isNormalizedAbsolutePath(path)) {
      throw new Error("sandbox.filesystem.read_write must contain canonical absolute literal non-root paths");
    }
    if (seen.has(path)) throw new Error("sandbox.filesystem.read_write must not contain duplicate paths");
    seen.add(path);
    return path;
  });
}

export function withProfileFilesystem(
  policy: NonNullable<SandboxSpec["policy"]>,
  request: unknown,
): { policy: NonNullable<SandboxSpec["policy"]>; readWrite: string[] } {
  let paths: string[];
  try {
    paths = parseSandboxReadWrite(request);
  } catch {
    throw new ConnectError("Invalid sandbox filesystem request", Code.InvalidArgument);
  }
  if (paths.length === 0) return { policy, readWrite: paths };
  const filesystem = policy.filesystem;
  if (!filesystem || paths.some((path) =>
    [...(filesystem.readOnly ?? []), ...gatewayReadOnlyBaseline].some((readOnly) => pathsOverlap(path, readOnly)))) {
    throw new ConnectError("Sandbox filesystem request conflicts with filesystem policy", Code.PermissionDenied);
  }
  const updated = { ...policy, filesystem: { ...filesystem, readWrite: [...new Set([...(filesystem.readWrite ?? []), ...paths])] } } as NonNullable<SandboxSpec["policy"]>;
  return { policy: updated, readWrite: paths };
}
