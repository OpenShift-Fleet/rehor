/** Deployment owns the memory route; profile variables cannot redirect it. */
export function mergeProfileEnvironment(base: NodeJS.ProcessEnv, profile: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const merged = { ...base, ...profile };
  if (base.BOT_MEMORY_URL === undefined) delete merged.BOT_MEMORY_URL;
  else merged.BOT_MEMORY_URL = base.BOT_MEMORY_URL;
  return merged;
}

/** Gateway endpoints apply only to sandbox execution, never host preflights.
 * Rendered `sandbox.env` values merge after profile settings and before
 * deployment-owned gateway coordinates, which always win. A per-profile
 * services gateway (reserved `sandbox.env` PROXY_URL, already validated by
 * the launch path) replaces the deployment origin for the service
 * coordinates; the model proxy stays deployment-global. */
export function sandboxEnvironment(base: NodeJS.ProcessEnv, profile: NodeJS.ProcessEnv | undefined, serviceGatewayUrl?: URL, modelProxyUrl?: URL, sandboxEnv?: Record<string, string>, profileGatewayUrl?: URL): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(mergeProfileEnvironment(base, profile))) {
    if (name !== "PATH" && value !== undefined) environment[name] = value;
  }
  if (sandboxEnv) {
    for (const [name, value] of Object.entries(sandboxEnv)) environment[name] = value;
  }
  if (modelProxyUrl) environment.REHOR_MODEL_PROXY_URL = modelProxyUrl.href;
  const gateway = profileGatewayUrl ?? serviceGatewayUrl;
  if (gateway) {
    environment.JIRA_MCP_URL = `${gateway.origin}/jira/mcp`;
    environment.EXECUTOR_HTTP_URL = `${gateway.origin}/executor/execute`;
    // Screenshot uploads go through the authenticated gateway too (REHOR-278).
    // The legacy proxy host is not reachable from a sandbox; the helper pairs
    // this URL with the supervisor-issued credential placeholder.
    environment.GH_RELEASE_UPLOAD_URL = `${gateway.origin}/screenshots/upload`;
  }
  return environment;
}
