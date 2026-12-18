import { parse } from "yaml";
import { createHttpClient } from "../../shared/http.js";
import type { ProjectRepoEntry, ProjectReposMap } from "../../shared/repos.js";
import type { ProxyWiring } from "../../shared/run-context.js";
import { record } from "./snapshot.js";

const pathSegment = /^[\w.-]+$/;
const MAX_CATALOG_BYTES = 1024 * 1024;
const DEFAULT_IMPLEMENTATION_AGENT = "rbac-config";
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
type Route = { agent: string; team_id: string; label: string };

function parseHttpsUrl(value: string): URL | null {
  const url = URL.parse(value);
  // Keep the original path strict: URL parsing normalizes dot segments and backslashes.
  if (
    !url ||
    url.href !== value ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    value.includes("?") ||
    value.includes("#")
  )
    return null;
  return url;
}

export function catalogLocation(value: string) {
  const url = parseHttpsUrl(value);
  if (!url) return null;
  const path = url.pathname.slice(1).split("/");
  const separator = path.indexOf("-");
  const mode = path[separator + 1];
  const ref = path[separator + 2];
  const file = path.slice(separator + 3);
  if (
    separator < 2 ||
    (mode !== "blob" && mode !== "raw") ||
    !ref ||
    !file.length ||
    !path.every((segment) => pathSegment.test(segment))
  )
    return null;
  return {
    hostname: url.hostname,
    project: path.slice(0, separator).join("/"),
    ref,
    file: file.join("/"),
  };
}

function repositoryMap(catalog: unknown, catalogHostname: string): ProjectReposMap {
  const configuration = record(catalog);
  const definitions = record(configuration?.repositories);
  if (!definitions || !Object.keys(definitions).length)
    throw new Error("Shared agent catalog must define its repository URLs");
  const repos = new Map<string, ProjectRepoEntry>();
  for (const [name, value] of Object.entries(definitions)) {
    const entry = record(value);
    const upstream = typeof entry?.upstream === "string" ? parseHttpsUrl(entry.upstream) : null;
    const gitlab =
      upstream &&
      (entry?.host === "gitlab" ||
        upstream.hostname === "gitlab.com" ||
        upstream.hostname === catalogHostname);
    if (
      !/^[a-z0-9][a-z0-9-]*$/.test(name) ||
      !upstream ||
      (!gitlab && upstream.hostname !== "github.com") ||
      !/^\/(?:[A-Za-z0-9_][\w.-]*\/)+[A-Za-z0-9_][\w.-]*$/.test(upstream.pathname)
    )
      throw new Error("Shared agent catalog contains an invalid repository name or upstream");
    repos.set(name, {
      url: upstream.href,
      upstream: upstream.href,
      host: gitlab ? "gitlab" : "github",
    });
  }
  const teams = record(configuration?.teams) ?? {};
  const candidates = new Map<string, Route[]>();
  for (const [name, value] of Object.entries(record(configuration?.agents) ?? {})) {
    const agent = record(value);
    if (name === DEFAULT_IMPLEMENTATION_AGENT || agent?.role !== "implementation") continue;
    const trigger = record(agent.trigger);
    const jira = record(trigger?.jira);
    const labels = list(jira?.labels);
    const [label] = labels;
    if (
      trigger?.use_repository_label !== true ||
      !jira ||
      Object.hasOwn(jira, "comment") ||
      labels.length !== 1 ||
      typeof label !== "string" ||
      !/^[A-Za-z0-9:_-]+$/.test(label)
    )
      continue;
    for (const ref of list(agent.teams)) {
      const team =
        typeof ref === "string" && Object.hasOwn(teams, ref) ? record(teams[ref]) : undefined;
      const owner = team?.jira_team_id;
      if (typeof owner !== "string" || !/^[A-Za-z0-9:_-]+$/.test(owner)) continue;
      const teamRepos = new Set(list(team?.repositories).map((row) => record(row)?.name));
      for (const row of list(agent.repositories)) {
        const target = record(row);
        const repo = target?.name;
        if (
          typeof repo !== "string" ||
          !repos.has(repo) ||
          !teamRepos.has(repo) ||
          !list(target?.jira).some((match) => list(record(match)?.labels).includes(`repo:${repo}`))
        )
          continue;
        const routes = candidates.get(repo) ?? [];
        if (
          !routes.some(
            (route) => route.agent === name && route.team_id === owner && route.label === label,
          )
        )
          routes.push({ agent: name, team_id: owner, label });
        candidates.set(repo, routes);
      }
    }
  }
  for (const [repo, routes] of candidates) {
    if (routes.length === 1)
      repos.set(repo, { ...repos.get(repo), delegated_implementation: routes[0] });
  }
  return Object.fromEntries(repos);
}

export type TriageCatalogSettings = { completionLabel: string; outputLabels: string[]; timeoutHours: number; accountId?: string };
export type JiraAuthorClass = "triage" | "review" | "other_bot";

export function catalogAuthorClasses(catalog: unknown): Record<string, JiraAuthorClass> {
  const classes: Record<string, JiraAuthorClass> = {};
  for (const entry of Object.values(record(record(catalog)?.agents) ?? {})) {
    const agent = record(entry);
    if (!agent) continue;
    const accountId = agent.jira_account_id;
    const accountIds = agent.jira_account_ids;
    if (accountId == null && accountIds == null) continue;
    const ids = [...(accountId == null ? [] : [accountId]), ...(Array.isArray(accountIds) ? accountIds : [])];
    if ((accountIds != null && !Array.isArray(accountIds)) ||
        ids.some((id) => typeof id !== "string" || !/^[A-Za-z0-9:_-]{1,128}$/.test(id)))
      throw new Error("Shared catalog contains invalid Jira bot account IDs");
    const kind: JiraAuthorClass = agent.role === "triage" ? "triage" : agent.role === "reviewer" ? "review" : "other_bot";
    for (const id of ids as string[]) {
      if (classes[id] && classes[id] !== kind) throw new Error("A Jira bot account has conflicting catalog roles");
      classes[id] = kind;
    }
  }
  return classes;
}

export function triageCatalogSettings(catalog: unknown): TriageCatalogSettings {
  const rawAgents = record(catalog)?.agents;
  const agents = record(rawAgents);
  const rawAgent = agents?.["fullsend-triage"];
  const agent = record(rawAgent);
  const completionLabel = agent && Object.hasOwn(agent, "completion_label") ? agent.completion_label : "triaged";
  const outputLabels = agent && Object.hasOwn(agent, "output_labels") ? agent.output_labels : [];
  const timeoutHours = agent && Object.hasOwn(agent, "timeout_hours") ? agent.timeout_hours : 24;
  const accountId = agent?.jira_account_id;
  const accountIds = agent?.jira_account_ids;
  if ((rawAgents != null && !agents) || (rawAgent != null && !agent) || typeof completionLabel !== "string" || !/^[A-Za-z0-9:_-]+$/.test(completionLabel) ||
      !Array.isArray(outputLabels) || outputLabels.some((label) => typeof label !== "string" || !/^[A-Za-z0-9:_-]+$/.test(label)) ||
      completionLabel === "dev-bot-unclarified" || outputLabels.includes("dev-bot-unclarified") ||
      (accountId != null && (typeof accountId !== "string" || !/^[A-Za-z0-9:_-]{1,128}$/.test(accountId))) ||
      (accountIds != null && (!Array.isArray(accountIds) || accountIds.some((id) => typeof id !== "string" || !/^[A-Za-z0-9:_-]{1,128}$/.test(id)))) ||
      typeof timeoutHours !== "number" || !Number.isFinite(timeoutHours) || timeoutHours <= 0)
    throw new Error("Shared catalog contains invalid Fullsend completion settings");
  const account = typeof accountId === "string" ? accountId : Array.isArray(accountIds) ? accountIds[0] : undefined;
  return { completionLabel, outputLabels: [...new Set(["triaged", "dev-bot-triaged", completionLabel, ...outputLabels])],
           timeoutHours, ...(typeof account === "string" ? { accountId: account } : {}) };
}

export async function readCatalog(
  proxy: ProxyWiring,
  url: string,
): Promise<{ repositories: ProjectReposMap; triage: TriageCatalogSettings; authorClasses: Record<string, JiraAuthorClass> }> {
  const location = catalogLocation(url);
  if (!location) throw new Error("Expected a GitLab shared agent catalog file URL");
  const { hostname, project, ref, file } = location;
  const config = typeof proxy === "string" ? { baseUrl: proxy } : proxy;
  // The configured GitLab proxy supplies the destination. The catalog URL selects its file.
  const gitlab = createHttpClient({ ...config, pathPrefix: "/gitlab" });
  const payload = record(
    await gitlab.getJson(
      `/api/v4/projects/${encodeURIComponent(project)}/repository/files/${encodeURIComponent(file)}`,
      { query: { ref } },
    ),
  );
  // GitLab file responses may wrap the base64 at line boundaries.
  const content = payload?.content;
  if (payload?.encoding !== "base64" || typeof content !== "string")
    throw new Error("GitLab did not return a valid shared agent catalog file");
  const encoded = content.replace(/\r?\n/g, "");
  if (encoded.length > Math.ceil(MAX_CATALOG_BYTES / 3) * 4)
    throw new Error("Shared agent catalog file exceeds the size limit");
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length > MAX_CATALOG_BYTES || bytes.toString("base64") !== encoded)
    throw new Error("GitLab did not return a valid shared agent catalog file");
  let catalog: unknown;
  try {
    catalog = parse(bytes.toString("utf8"), { uniqueKeys: true, maxAliasCount: 100 });
  } catch {
    throw new Error("Shared agent catalog contains invalid YAML");
  }
  return { repositories: repositoryMap(catalog, hostname), triage: triageCatalogSettings(catalog),
           authorClasses: catalogAuthorClasses(catalog) };
}

export async function readCatalogRepositories(proxy: ProxyWiring, url: string): Promise<ProjectReposMap> {
  return (await readCatalog(proxy, url)).repositories;
}
