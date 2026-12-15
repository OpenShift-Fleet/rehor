import { Code, ConnectError } from "@connectrpc/connect";
import { create } from "@bufbuild/protobuf";
import type { SandboxPolicy, SandboxSpec } from "@nvidia/openshell-sdk";
import { NetworkBinarySchema } from "@nvidia/openshell-sdk/raw";
import { isNormalizedAbsolutePath } from "./runtime-layout.js";

/** Lexical validation only; the supervisor matches the kernel-resolved path. */
export function parseSandboxBinaries(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 32) throw new Error("sandbox.binaries must be a list of at most 32 paths");
  const seen = new Set<string>();
  return Array.from(value, (path) => {
    if (typeof path !== "string" || path.length > 4096 || path === "/" || !isNormalizedAbsolutePath(path)) {
      throw new Error("sandbox.binaries must contain canonical absolute literal non-root paths");
    }
    if (seen.has(path)) throw new Error("sandbox.binaries must not contain duplicate paths");
    seen.add(path);
    return path;
  });
}

/** Appends the declared paths to the `binaries` list of every network policy
 * rule; no other policy field changes. An absent or empty request, or a policy
 * without network rules, returns the same policy object, and a rule that gains
 * no new path keeps its object identity. */
export function withProfileBinaries(
  policy: NonNullable<SandboxSpec["policy"]>,
  request: unknown,
): NonNullable<SandboxSpec["policy"]> {
  let paths: string[];
  try {
    paths = parseSandboxBinaries(request);
  } catch {
    throw new ConnectError("Invalid sandbox binaries request", Code.InvalidArgument);
  }
  if (paths.length === 0) return policy;
  const rules = policy.networkPolicies;
  if (!rules || Object.keys(rules).length === 0) return policy;
  const merged: { [name: string]: SandboxPolicy["networkPolicies"][string] } = {};
  for (const [name, rule] of Object.entries(rules) as [string, SandboxPolicy["networkPolicies"][string]][]) {
    const existing = rule.binaries ?? [];
    const present = new Set(existing.map(({ path }) => path));
    const added = paths.filter((path) => !present.has(path));
    // Appended entries are constructed messages: rules built via create()
    // keep their type name through the spread, so a later create() or
    // serialization pass does not normalize their children.
    merged[name] = added.length === 0
      ? rule
      : { ...rule, binaries: [...existing, ...added.map((path) => create(NetworkBinarySchema, { path }))] } as SandboxPolicy["networkPolicies"][string];
  }
  return { ...policy, networkPolicies: merged };
}
