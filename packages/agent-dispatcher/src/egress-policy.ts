import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import type { SandboxSpec } from "@nvidia/openshell-sdk";
import { NetworkEnforcementMode, NetworkPolicyRuleSchema, NetworkTlsMode } from "@nvidia/openshell-sdk/raw";
import { parseSandboxEgress } from "./profile-egress.js";

/** Centrally compiled public-egress policy (REHOR-253).
 *
 * Ordinary (non-credential-bearing) sandbox egress is migrated from the
 * legacy Squid `allowed_domains` allowlist (`proxy/squid.conf`, 2026-11-10
 * revision) into this static, dispatcher-owned classification. Squid itself
 * stays byte-for-byte unchanged for legacy deployments; this module is the
 * forward-looking supervisor policy, merged into the sandbox bootstrap
 * policy only when the global deployment flag enables it.
 *
 * Ownership is closed: the rule set is a compile-time constant. Teams,
 * agent instance configs, profiles, and `preflightEnv` contribute nothing —
 * profile requests are handled separately and never modify this rule.
 *
 * Auth-bearing hub destinations are intentionally EXCLUDED: they stay on
 * the HTTP OAuth gateway (vendor credentials are injected there, never via
 * OpenShell supervisor policy). Each exclusion below is a deliberate
 * classification decision, and the parity test in
 * `test/egress-policy.test.mjs` fails when the Squid allowlist and this
 * classification drift apart.
 *
 * Host semantics (verified against the OpenShell supervisor policy engine):
 * exact hosts match case-insensitively; `**.<domain>` matches the domain's
 * subdomains across label boundaries, mirroring Squid's leading-dot
 * `dstdomain` form. Squid's `<domain>` (no leading dot) is exact-only and
 * maps to a single exact endpoint. Anything the SDK cannot express without
 * broadening is denied instead.
 *
 * SECURITY INVARIANT (enforced in code and tests): every public egress
 * endpoint MUST use L4-only protocol "" with NetworkTlsMode.SKIP and no
 * credentialBinding. SKIP disables supervisor TLS interception, NOT the
 * client's own TLS verification. The hub memory and model-gateway rules
 * keep their existing shape and are unchanged. The enabling flag stays
 * at its default false. */

type SandboxPolicy = NonNullable<SandboxSpec["policy"]>;

export type EgressMatch = "exact" | "domain-and-subdomains";

export type EgressDestination = {
  /** Base domain as it appears (minus any leading dot) in the Squid allowlist. */
  host: string;
  match: EgressMatch;
  /** What the destination is used for; grounds the classification review. */
  service: string;
};

/** Direct public destinations (HTTPS 443 only) granted to the reviewed
 * system toolset. Derived one-to-one from the Squid allowlist entries that
 * are not auth-bearing. */
export const PUBLIC_EGRESS_DESTINATIONS: readonly EgressDestination[] = [
  // GitHub: git-over-HTTPS transport, raw/archive downloads. Authenticated
  // gh/glab API calls go through the executor gateway, not sandbox egress.
  { host: "github.com", match: "domain-and-subdomains", service: "git-over-HTTPS and raw content" },
  { host: "githubusercontent.com", match: "domain-and-subdomains", service: "GitHub raw/archive content" },
  // Package registries.
  { host: "npmjs.org", match: "domain-and-subdomains", service: "npm registry" },
  { host: "nodejs.org", match: "domain-and-subdomains", service: "Node.js distribution tarballs" },
  { host: "pypi.org", match: "exact", service: "Python package index" },
  { host: "files.pythonhosted.org", match: "exact", service: "Python package downloads" },
  { host: "pypi.python.org", match: "exact", service: "legacy Python package index" },
  { host: "download.pytorch.org", match: "exact", service: "PyTorch package index" },
  // Playwright browser downloads (the download itself; see binaries note).
  { host: "cdn.playwright.dev", match: "exact", service: "Playwright browser downloads" },
  { host: "playwright.download.prss.microsoft.com", match: "exact", service: "Playwright browser downloads" },
  // Go toolchain and modules.
  { host: "go.dev", match: "exact", service: "Go toolchain downloads" },
  { host: "dl.google.com", match: "exact", service: "Go toolchain downloads" },
  { host: "proxy.golang.org", match: "exact", service: "Go module proxy" },
  { host: "sum.golang.org", match: "exact", service: "Go checksum database" },
  // Carved out of the gateway-only googleapis.com domain: public object
  // storage used for Go toolchain and other ordinary downloads.
  { host: "storage.googleapis.com", match: "exact", service: "public object storage downloads" },
  // Container tooling: public Quay registry reads and layer CDN.
  { host: "quay.io", match: "exact", service: "public Quay registry API" },
  { host: "cdn.quay.io", match: "exact", service: "Quay layer CDN" },
  { host: "cdn01.quay.io", match: "exact", service: "Quay layer CDN" },
  { host: "cdn02.quay.io", match: "exact", service: "Quay layer CDN" },
  { host: "cdn03.quay.io", match: "exact", service: "Quay layer CDN" },
  // Quay blob redirects can bypass the CDN and hand out presigned S3 URLs
  // on the storage host directly (observed from AWS-origin egress).
  // Presigned requests carry no credentials.
  { host: "s3.us-east-1.amazonaws.com", match: "exact", service: "Quay direct S3 layer storage (presigned redirects)" },
  { host: "anchore.io", match: "domain-and-subdomains", service: "Grype vulnerability database" },
  // Distro package mirrors.
  { host: "fedoraproject.org", match: "domain-and-subdomains", service: "Fedora package mirrors" },
];

/** Auth-bearing hub destinations that stay on the HTTP OAuth gateway and are
 * intentionally absent from the sandbox egress rule. */
export const GATEWAY_ONLY_DESTINATIONS: readonly EgressDestination[] = [
  { host: "atlassian.net", match: "domain-and-subdomains", service: "Jira (authenticated hub API)" },
  // Vertex AI and other authenticated Google APIs. storage.googleapis.com is
  // carved out above as a direct download destination.
  { host: "googleapis.com", match: "domain-and-subdomains", service: "Vertex AI (authenticated hub API)" },
  { host: "redhat.com", match: "domain-and-subdomains", service: "Red Hat SSO and authenticated registry access" },
  { host: "registry.redhat.io", match: "exact", service: "authenticated Red Hat registry" },
  { host: "glitchtip.devshift.net", match: "exact", service: "GlitchTip error tracking (DSN-embedded credentials)" },
];

/** Squid allowed ports intentionally not granted: SSH 22 (use git over
 * HTTPS) and plain HTTP 80 (HTTPS-only egress). Squid also listed 443,
 * which this policy grants exclusively. */
export const EXCLUDED_SQUID_PORTS: readonly { port: number; reason: string }[] = [
  { port: 22, reason: "SSH tunneled via CONNECT is not granted; use git over HTTPS" },
  { port: 80, reason: "plain HTTP is not granted; ordinary downloads are HTTPS-only" },
];

/** Reviewed system toolset allowed to open ordinary public egress, matched
 * by the supervisor against the exact executable path (symlinks resolved)
 * or an ancestor process. Grounded in Dockerfile.runner and the env presets:
 *
 * - /usr/bin/git, /usr/bin/curl, /usr/bin/python3.12 — base image dnf install
 * - /usr/local/bin/uv — base image pip3.12 install
 * - /usr/local/bin/node — coordinator-builder COPY (real file when the node
 *   preset is not installed)
 * - /usr/local/bin/grype — container-scan preset tarball install
 * - /usr/local/nvm/versions/node/<version>/bin/node — node preset (NVM_DIR)
 * - /usr/local/goenv/versions/<version>/bin/go — go preset (GOENV_ROOT)
 * - /usr/local/pyenv/versions/<version>/bin/python — python preset (PYENV_ROOT)
 *
 * The version-label globs are single path segments under fixed root-owned
 * image-build roots; no writable executable location is ever globbed.
 *
 * Known limitation (flagged, not wildcarded): the Playwright browser
 * executable lives at a version-dynamic path under /opt/pw-browsers and is
 * NOT granted network egress; the browser download itself is performed by
 * node/npx, which is covered. E2E tests must use local servers. */
const REVIEWED_EGRESS_BINARIES: readonly string[] = [
  "/usr/bin/git",
  "/usr/bin/curl",
  "/usr/bin/python3.12",
  "/usr/local/bin/uv",
  "/usr/local/bin/node",
  "/usr/local/bin/grype",
  "/usr/local/nvm/versions/node/*/bin/node",
  "/usr/local/goenv/versions/*/bin/go",
  "/usr/local/pyenv/versions/*/bin/python",
];

const PUBLIC_EGRESS_RULE_KEY = "public_egress";
const PROFILE_EGRESS_RULE_KEY = "profile_egress";
const PUBLIC_EGRESS_HTTPS_PORT = 443;

export function publicEgressRuleKey(): string {
  return PUBLIC_EGRESS_RULE_KEY;
}

/** Deterministic static rule; takes no input by construction so no team,
 * instance, profile, or environment value can alter it. Built as a real
 * protocol-buffer message (like the session-side verification policy) so
 * the merged map stays type-compatible with the SDK's policy shape. */
export function createPublicEgressRule() {
  const endpoints = [];
  for (const destination of PUBLIC_EGRESS_DESTINATIONS) {
    // A leading-dot dstdomain means the domain itself plus subdomains; only
    // the exact host plus a recursive subdomain pattern reproduces that
    // without broadening. Single-label "*" would miss deeper subdomains.
    const hosts = destination.match === "domain-and-subdomains"
      ? [destination.host, `**.${destination.host}`]
      : [destination.host];
    for (const host of hosts) {
      endpoints.push(publicEndpoint(host));
    }
  }
  return create(NetworkPolicyRuleSchema, {
    name: "public-egress",
    endpoints,
    binaries: REVIEWED_EGRESS_BINARIES.map((path) => ({ path })),
  });
}

function publicEndpoint(host: string) {
  return {
    host,
    port: PUBLIC_EGRESS_HTTPS_PORT,
    // L4-only passthrough: never resolve provider credentials or turn off
    // client TLS verification. Hostname-only for the central list and
    // profile grants alike.
    protocol: "",
    tls: NetworkTlsMode.SKIP,
    enforcement: NetworkEnforcementMode.ENFORCE,
  };
}

/** Merge the static public-egress rule into a sandbox policy at
 * construction time (REHOR-253). Disabled by default: the flag is false
 * until an approved rollout, leaving current behavior byte-identical. */
export function withPublicEgress(policy: SandboxPolicy, enabled: boolean): SandboxPolicy {
  if (!enabled) return policy;
  const existing = policy.networkPolicies ?? {};
  if (existing[PUBLIC_EGRESS_RULE_KEY] !== undefined) {
    throw new Error("Public egress rule key is reserved");
  }
  return { ...policy, networkPolicies: { ...existing, [PUBLIC_EGRESS_RULE_KEY]: createPublicEgressRule() } };
}

function conflictsWithBaseHost(host: string, baseHost: string | undefined): boolean {
  const pattern = baseHost?.toLowerCase().replace(/\.$/, "") ?? "";
  if (pattern.startsWith("**.") && /^[a-z0-9.-]+$/.test(pattern.slice(3))) {
    return host.endsWith(pattern.slice(2));
  }
  // Do not assume unknown or hostless matchers are disjoint.
  return !/^[a-z0-9.-]+$/.test(pattern) || pattern === host;
}

/** Profile input can neither replace a rule nor add an alternate L4 path to
 * an existing policy destination (even when its existing port differs).
 *
 * Profile-declared destinations are team-owned by design: the requesting
 * team owns the choice of destination, and the dispatcher deliberately
 * keeps no central approval registry — a compile-time per-repository list
 * is curation the profile mechanism was built to eliminate. The dispatcher
 * enforces only the core boundary: the closed request shape (revalidated
 * here in depth; discovery already parsed it), 443-only, the gateway-only
 * exclusion, no overlap with existing policy destinations, the reviewed
 * system toolset, and the deployment flag. */
export function withProfileEgress(
  policy: SandboxPolicy,
  enabled: boolean,
  requests: unknown,
): SandboxPolicy {
  if (requests === undefined) return policy;
  let parsed: ReturnType<typeof parseSandboxEgress>;
  try {
    parsed = parseSandboxEgress(requests);
  } catch {
    throw new ConnectError("Invalid sandbox.egress", Code.InvalidArgument);
  }
  if (!parsed.length) return policy;
  if (!enabled) throw new ConnectError("Profile egress is disabled", Code.PermissionDenied);
  const existing = policy.networkPolicies ?? {};
  if (Object.hasOwn(existing, PROFILE_EGRESS_RULE_KEY)) {
    throw new ConnectError("Profile egress rule key is reserved", Code.PermissionDenied);
  }
  const existingHosts = Object.values(existing).flatMap((rule) => rule.endpoints?.map(({ host }) => host) ?? []);
  const endpoints = parsed.sort((a, b) => a.host < b.host ? -1 : a.host > b.host ? 1 : 0).map(({ host }) => {
    if (GATEWAY_ONLY_DESTINATIONS.some((entry) => entry.host === host
      || (entry.match === "domain-and-subdomains" && host.endsWith(`.${entry.host}`)))
      || existingHosts.some((pattern) => conflictsWithBaseHost(host, pattern))) {
      throw new ConnectError("Profile egress destination is not permitted", Code.PermissionDenied);
    }
    // Team-owned destination, hostname-only: the exact endpoint shape of
    // the central public list. The sandbox's own client TLS verification
    // stays the trust boundary — the legacy Squid dstdomain model.
    return publicEndpoint(host);
  });
  const rule = create(NetworkPolicyRuleSchema, {
    name: "profile-egress",
    endpoints,
    binaries: REVIEWED_EGRESS_BINARIES.map((path) => ({ path })),
  });
  return { ...policy, networkPolicies: { ...existing, [PROFILE_EGRESS_RULE_KEY]: rule } };
}
