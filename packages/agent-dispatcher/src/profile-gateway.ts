import { Code, ConnectError } from "@connectrpc/connect";
import { strictRoute } from "./url.js";

/** Reserved `sandbox.env` name selecting the per-profile services gateway.
 * The value is a plain string literal or a `${{ secret('name','key') }}`
 * reference rendered through the ordinary sandbox.env machinery before this
 * module sees it — there is no separate rendering path. */
export const PROXY_URL_VARIABLE = "PROXY_URL";

// A DNS label: 1-63 characters of lowercase letters, digits, or hyphens,
// where the first and last character must be alphanumeric. Mirrors the
// deployment gateway validation in config.ts.
const dnsLabel = /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/;

/** Canonical hostname for host comparison: URL.hostname is already
 * lowercase; terminal DNS dots — the fully-qualified spelling of the same
 * name — are stripped so equivalent names cannot evade comparison. */
const canonicalHostname = (url: URL): string => url.hostname.replace(/\.+$/, "");

/** Parse a rendered PROXY_URL value as a bare HTTPS origin: https scheme,
 * hostname, optional explicit port — no path, query, userinfo, or fragment.
 * Mirrors the shape rules of readServiceGatewayUrl (config.ts), including
 * its rejection of syntax that URL normalization would silently erase. One
 * deliberate difference: a terminal DNS dot is normalized away here, so the
 * dotted and undotted spellings of one name are a single origin for host
 * disjointness. An empty or whitespace-only value fails closed here: it is
 * a configuration error, never a fallback to the deployment gateway. */
export function parseProfileGatewayUrl(value: string): URL {
  if (!value.trim()) {
    throw new Error("PROXY_URL, when rendered, must be a non-empty bare HTTPS origin");
  }
  const url = strictRoute(value, "PROXY_URL", "origin");
  const hostname = canonicalHostname(url);
  if (hostname.length > 253 || hostname.split(".").some((label) => !dnsLabel.test(label) || label.length > 63)) {
    throw new Error("PROXY_URL is not compatible with the sandbox policy");
  }
  if (url.hostname !== hostname) url.hostname = hostname;
  return url;
}

/** Extract the per-profile gateway request from one dispatch's rendered
 * `sandbox.env` map. Returns the raw rendered value (the untrusted string
 * that rides the run options and is revalidated at the session boundary)
 * plus the parsed URL the launch path needs for derived sandbox
 * environment coordinates. A profile without PROXY_URL returns undefined —
 * the deployment gateway applies. Repository and profile identity stay in
 * lifecycle logging only; there is no approval registry. */
export function profileGatewayRequest(
  sandboxEnv: Record<string, string> | undefined,
): { origin: string; url: URL } | undefined {
  if (sandboxEnv === undefined || !Object.hasOwn(sandboxEnv, PROXY_URL_VARIABLE)) return undefined;
  const origin = sandboxEnv[PROXY_URL_VARIABLE];
  return { origin, url: parseProfileGatewayUrl(origin) };
}

/** Session-admission gate for the per-profile services gateway, evaluated at
 * sandbox policy construction — before any OpenShell workspace, sandbox, or
 * provider profile is allocated and before the sandbox-provider credential
 * is minted (the session lock and registry requests do mint short-lived
 * memory-server tokens before admission; this gate is not a claim of zero
 * launch-related mints). An absent request keeps the deployment-global
 * serviceGatewayUrl. A present request must parse as a bare HTTPS origin
 * whose canonical hostname is disjoint from the memory and model-gateway
 * hostnames, and the deployment flag must be enabled — anything else fails
 * closed. The sandbox presents the dispatcher-minted short-lived
 * service-account bearer to the gateway host (credentialBinding on the
 * service_gateway rules; the gateway validates via oauth-proxy
 * TokenReview/SAR); the gateway choice is team-owned under the same
 * ownership model as profile-declared egress, and that residual risk is
 * documented rather than centrally curated. */
export function resolveProfileGatewayUrl(
  origin: string | undefined,
  enabled: boolean,
  memoryUrl: URL,
  modelProxyUrl: URL | undefined,
): URL | undefined {
  if (origin === undefined) return undefined;
  let url: URL;
  try {
    url = parseProfileGatewayUrl(origin);
  } catch {
    throw new ConnectError("Invalid PROXY_URL", Code.InvalidArgument);
  }
  // Host disjointness compares canonical hostnames: ports do not
  // participate, so a different port on a deployment host still collides,
  // and terminal DNS dots are stripped on both sides of the comparison.
  const hostname = canonicalHostname(url);
  if (hostname === canonicalHostname(memoryUrl) || (modelProxyUrl && hostname === canonicalHostname(modelProxyUrl))) {
    throw new ConnectError("PROXY_URL is not compatible with the sandbox policy", Code.InvalidArgument);
  }
  if (!enabled) throw new ConnectError("Profile gateway is disabled", Code.PermissionDenied);
  return url;
}
