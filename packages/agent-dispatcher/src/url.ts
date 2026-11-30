// Shared URL acceptance checks for configured endpoints: parseable,
// HTTPS-only, and no userinfo, query, or fragment. This stops credentials
// or extra request context from being smuggled through a configured URL.
// Callers with stricter needs (for example an origin-only gateway endpoint)
// layer their own checks on the returned URL.
export function parseHttpsUrl(value: string, label: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(`${label} is not a valid URL`); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error(`${label} must be HTTPS without userinfo, query, or fragment`);
  }
  return url;
}

// Reject syntax that URL normalization would otherwise erase, including empty
// userinfo, query/fragment delimiters and dot-segment paths. Shared by the
// deployment route readers (config.ts) and the per-profile gateway origin
// reader (profile-gateway.ts) so both accept exactly the same route shapes.
export function strictRoute(value: string, label: string, path: "origin" | "memory" | "health"): URL {
  const shape = path === "origin"
    ? /^https:\/\/[^/?#@\\\s]+\/?$/i
    : path === "memory" ? /^https:\/\/[^/?#@\\\s]+\/mcp$/i : /^https:\/\/[^/?#@\\\s]+\/health$/i;
  if (!shape.test(value)) throw new Error(`${label} has an invalid HTTPS route`);
  if (value.slice(value.indexOf("://") + 3).split("/")[0].endsWith(":")) {
    throw new Error(`${label} has an invalid host or port`);
  }
  const url = parseHttpsUrl(value, label);
  if (!/^[a-z0-9.-]+$/.test(url.hostname) || (url.port !== "" && Number(url.port) === 0)) {
    throw new Error(`${label} has an invalid host or port`);
  }
  // The path spelling itself is exact, not case-insensitive.
  if (path === "memory" && url.pathname !== "/mcp") throw new Error(`${label} must use the exact /mcp path`);
  if (path === "health" && url.pathname !== "/health") throw new Error(`${label} must use the exact /health path`);
  return url;
}
