import { GraphqlResponseError, graphql } from "@octokit/graphql";
import { Octokit } from "@octokit/rest";
import type { z } from "zod";
import type { Preflight } from "../core/registry.js";
import { definePreflight } from "../core/registry.js";
import type { PreflightExecutionResult } from "../core/results.js";
import { FetchFailureError } from "./failure-policy.js";
import type { CommentRecord } from "./format.js";
import type { FetchLike, FetchRequestInit } from "./http.js";
import { composeRoute, isPreflightHttpError, PreflightHttpError } from "./http.js";
import type { MemoryServerClient } from "./memory-server.js";
import type { ProjectReposMap } from "./repos.js";
import type { PreflightRunContext, PreflightRunState } from "./run-context.js";
import { parseIso } from "./time.js";

/**
 * GitHub client — replaces the Python `gh` CLI calls of `gh_pr_status.py`
 * (REHOR-239 decision: Octokit from TypeScript). All traffic routes through
 * the auth proxy: the REST client's base URL and the GraphQL endpoint both
 * compose as the proxy base URL plus the `/github` path prefix, and no
 * Authorization header is sent — the proxy injects credentials on the
 * upstream leg.
 *
 * Every outgoing SDK URL is constrained to that route (origin AND route
 * path boundary) by a fetch wrapper that sits under Octokit:
 *
 * - The gateway rewrites pagination `Link` headers and redirect `Location`
 *   headers into gateway-relative `/github/...` paths (it cannot infer its
 *   public origin behind the OAuth proxy). Octokit's endpoint merger
 *   prepends its base URL to such paths, which would double the prefix —
 *   the wrapper normalizes them back onto the route, resolving against the
 *   configured proxy base so an external path prefix (e.g. `/devbot-proxy`)
 *   is never dropped or duplicated.
 * - Absolute URLs that leave the route — another origin, another prefix on
 *   the same origin, or a path outside the `/github` subtree — are rejected
 *   with an execution error before the underlying fetch runs. The wrapper
 *   never rebases an unknown host or guesses an enterprise API host.
 * - Redirects are handled manually (never by the native fetch auto-follow,
 *   which would bypass the wrapper): same-route redirects are followed,
 *   off-route ones are rejected before the target is requested.
 *
 * PR details come from one GraphQL query — `statusCheckRollup` and
 * `reviewDecision` are GraphQL-only fields today (`gh pr view --json` is
 * GraphQL-backed), and the GraphQL field names (`submittedAt`,
 * `author.login`, `state`) match what the Python code read, so no field
 * reshaping is needed. Rollup nodes are preserved exactly as `gh pr view
 * --json` exported them: CheckRun nodes carry {name, conclusion,
 * detailsUrl}, StatusContext nodes carry {context, state, targetUrl}. The
 * Python classifier read `conclusion`/`name`/`detailsUrl`, so legacy
 * commit-status failures stayed invisible to it — preserving the
 * CLI-exported shape (instead of normalizing StatusContext into the
 * check-run shape) keeps that parity and creates no new actionable CI
 * states.
 *
 * Comments come from the two REST endpoints the Python code paginated with
 * `gh api --paginate` — inline review comments and issue comments — using
 * Octokit's built-in pagination. Every walk carries the Python subprocess
 * timeout (15 s) as an operation-scoped AbortController: Octokit's iterator
 * does not forward per-call request options, so the deadline signal is bound
 * into the endpoint's fetch, aborting in-flight page requests and refusing
 * any page requested after the deadline. The GraphQL call keeps its native
 * fetch deadline (an AbortSignal.timeout passed with the request).
 *
 * The hcc quality-monitor ports add two listing calls: merged PRs and
 * repository file paths (`gh api repos/.../git/trees/{branch}?recursive=1`,
 * one direct proxy fetch with a native deadline) — both reusing the same
 * route boundary, headerless transport, and timeout discipline. Merged-PR
 * listing has two modes. The legacy mode REST-paginates the pulls
 * endpoint (`state=closed`, `sort=updated`, Octokit under one
 * operation-scoped deadline). The window mode — `mergedSince` given —
 * runs a GraphQL `search` over `repo:... is:pr is:merged merged:>=<ISO>`
 * instead: the pulls endpoint cannot sort or filter by merge date, so its
 * updated-desc ordering misses window merges whenever old merged PRs
 * were updated more recently than the window's merges; the search
 * qualifier bounds the window server-side, so the walk stays bounded and
 * still stops at the caller's limit.
 *
 * The Fabric Access ports add three more calls, all on the same route,
 * transport, and timeout discipline: open-PR listing (`gh pr list --state
 * open` with optional `--author`/`--label`/`--search`, the same GraphQL
 * `search` shape gh uses), the repository default branch (`gh repo view
 * --json defaultBranchRef`, the REST repo object's `default_branch`), and
 * one PR's diff (`gh pr diff`, the `.diff` media type).
 */

/** Route prefix this package requires on the auth proxy for GitHub. */
export const GITHUB_PATH_PREFIX = "/github";

/** Per-request timeout; the Python `gh` subprocess calls used 15 s. */
export const GITHUB_TIMEOUT_MS = 15_000;

/** Upper bound on manually followed same-route redirects per request. */
const MAX_REDIRECT_HOPS = 10;

/** A PR review, as returned by the GraphQL `reviews` connection. */
export interface GhPrReview {
  readonly state?: string | null;
  readonly body?: string | null;
  readonly submittedAt?: string | null;
  readonly author?: { readonly login?: string | null } | null;
}

/**
 * One rollup entry, preserved in the shape `gh pr view --json` exported:
 * CheckRun nodes carry name/conclusion/detailsUrl, StatusContext nodes
 * carry context/state/targetUrl. All fields are optional because the two
 * node types never share them.
 */
export interface GhStatusCheckEntry {
  readonly __typename?: string | null;
  /** CheckRun fields. */
  readonly name?: string | null;
  readonly conclusion?: string | null;
  readonly completedAt?: string | null;
  readonly detailsUrl?: string | null;
  /** StatusContext fields. */
  readonly context?: string | null;
  readonly state?: string | null;
  readonly targetUrl?: string | null;
}

/** PR details — the fields `gh pr view --json` returned that the port reads. */
export interface GhPrData {
  /** Undefined if the upstream label set is missing or incomplete. */
  readonly labels?: readonly string[];
  readonly state?: string | null;
  readonly mergeable?: string | null;
  readonly reviewDecision?: string | null;
  readonly url?: string | null;
  readonly title?: string | null;
  readonly isDraft?: boolean | null;
  readonly headRefOid?: string | null;
  readonly baseRefOid?: string | null;
  /** Login of the head repository's owner (the fork owner for cross-repo PRs). */
  readonly headRepositoryOwner?: { readonly login?: string | null } | null;
  /** Name of the head repository (the fork name for cross-repo PRs). */
  readonly headRepository?: { readonly name?: string | null } | null;
  readonly reviews?: readonly GhPrReview[] | null;
  readonly statusCheckRollup?: readonly GhStatusCheckEntry[] | null;
}

/**
 * A merged pull request — the fields `gh pr list --state merged --json
 * number,title,url,author,mergedAt` returned (the REST `html_url` is the
 * `url`; `author` is the login string, null for a deleted user).
 */
export interface GhMergedPr {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly author: string | null;
  readonly mergedAt: string | null;
}

/**
 * An open pull request — the union of the fields the Fabric Access ports
 * read from `gh pr list --state open --json …`: the pr-label workflow's
 * `number,title,url,headRefName,author,isCrossRepository,
 * maintainerCanModify` and the Konflux squash workflow's `number,title,
 * headRefName,baseRefName,url,labels,body,statusCheckRollup`. One shape
 * serves both callers; unread fields are simply ignored. The rollup nodes
 * keep the raw CheckRun/StatusContext shapes, like {@link GhPrData}.
 */
export interface GhOpenPr {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly headRefName: string;
  readonly baseRefName: string;
  readonly author: string | null;
  readonly isCrossRepository: boolean;
  readonly maintainerCanModify: boolean;
  readonly labels: readonly string[];
  readonly body: string;
  readonly statusCheckRollup: readonly GhStatusCheckEntry[];
}

/**
 * Filters of {@link GitHubClient.listOpenPrs} — the `gh pr list` flags the
 * Fabric Access Python scripts passed: `--author`, `--label`, and the free
 * `--search` qualifier string. All optional; the bare call lists open PRs.
 */
export interface OpenPrListOptions {
  /** `--author`: PRs authored by this login (quoted search qualifier). */
  readonly author?: string;
  /** `--label`: PRs carrying this label (quoted search qualifier). */
  readonly label?: string;
  /**
   * `--search`: extra search qualifiers appended verbatim, e.g.
   * `chore(deps): consolidate in:title`.
   */
  readonly search?: string;
  /**
   * Maximum PRs returned (the `gh pr list --limit` default of 30; the
   * Python scripts never raised it).
   */
  readonly limit?: number;
}

export interface GitHubClientConfig {
  /** Proxy base URL, e.g. `https://proxy.example/devbot-proxy`. */
  readonly baseUrl: string;
  /** Path prefix; defaults to {@link GITHUB_PATH_PREFIX}. */
  readonly pathPrefix?: string;
  /** Request timeout in milliseconds; defaults to {@link GITHUB_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** Injectable fetch for fixture-based tests. */
  readonly fetch?: FetchLike;
}

export interface GitHubClient {
  /** Composed proxy base URL + path prefix — the route this client requires. */
  readonly route: string;
  /**
   * Fetch one PR's details (state, mergeability, check rollup, review
   * decision, reviews) via GraphQL. Returns null when the pull request does
   * not exist.
   */
  getPr(ownerRepo: string, number: number): Promise<GhPrData | null>;
  /**
   * Fetch every PR comment — inline review comments first, then general
   * issue comments — mapped to `{a, t, b}` records, the shape the Python
   * `gh api --jq` projection produced. The two endpoints fail
   * independently: when only one fails, the other endpoint's comments are
   * still returned; when both fail, the call throws an HTTP execution
   * error naming both failures.
   */
  getPrComments(ownerRepo: string, number: number): Promise<readonly CommentRecord[]>;
  /**
   * List merged pull requests — `gh pr list --state merged --json
   * number,title,url,author,mergedAt`, bounded and safe. Without
   * `mergedSince`, REST-paginates `GET /repos/{owner}/{repo}/pulls`
   * (`state=closed`, `sort=updated`, `direction=desc`), keeps only entries
   * with a non-null `merged_at` (closed-but-unmerged PRs ride along in
   * those pages and are dropped), and stops as soon as `limit` merged PRs
   * are collected. With `mergedSince` (a Date or ISO-8601 timestamp), a
   * GraphQL `search` over `repo:... is:pr is:merged merged:>=<ISO>`
   * replaces the REST walk — the pulls endpoint cannot sort or filter by
   * merge date, so its updated-desc ordering can return old
   * recently-updated merges and stop at `limit` before the window's
   * merges; the search qualifier restricts the window server-side, and
   * pagination still stops at `limit` collected PRs.
   */
  listMergedPrs(
    ownerRepo: string,
    limit: number,
    mergedSince?: Date | string,
  ): Promise<readonly GhMergedPr[]>;
  /**
   * List a repository's file paths — `gh api repos/{owner}/{repo}/git/trees/
   * {branch}?recursive=1` projected to its `type === "blob"` nodes. The
   * default branch is "main"; an HTTP 404 for "main" retries once with
   * "master" (the Python fallback). Every other failure throws the normal
   * {@link PreflightHttpError}.
   */
  listRepoFiles(ownerRepo: string, branch?: string): Promise<readonly string[]>;
  getFileContents(ownerRepo: string, path: string, ref?: string): Promise<string | null>;
  /**
   * List open pull requests — `gh pr list --state open` with the optional
   * `--author`/`--label`/`--search` filters, through the same GraphQL
   * `search` endpoint gh itself uses (`repo:… is:pr is:open` plus the
   * requested qualifiers). Cursor-paginated under one operation-scoped
   * deadline, stopped at `options.limit` (the gh default 30). Every
   * failure throws the normal {@link PreflightHttpError}; the caller
   * applies its failure policy.
   */
  listOpenPrs(ownerRepo: string, options?: OpenPrListOptions): Promise<readonly GhOpenPr[]>;
  /**
   * The repository's default branch — `gh repo view --json
   * defaultBranchRef --jq .defaultBranchRef.name`. Resolves `""` when the
   * API answers without a usable `default_branch`; every transport or
   * HTTP failure throws the normal {@link PreflightHttpError}.
   */
  getDefaultBranch(ownerRepo: string): Promise<string>;
  /**
   * One pull request's diff — `gh pr diff <number> --repo <ownerRepo>`,
   * fetched as the `.diff` media type. An empty diff resolves `""`; every
   * transport or HTTP failure throws the normal {@link PreflightHttpError}.
   */
  getPrDiff(ownerRepo: string, number: number): Promise<string>;
}

// The fields mirror `gh pr view --json state,mergeable,statusCheckRollup,
// reviewDecision,reviews,url,title,isDraft` plus the head repository identity
// the Renovate workflow records in task metadata. The page sizes match gh: one
// page of reviews and one page of rollup contexts (100 each).
const PR_STATUS_QUERY = `query PrStatus($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      state
      mergeable
      reviewDecision
      url
      title
      isDraft
      headRefOid
      baseRefOid
      headRepositoryOwner {
        login
      }
      headRepository {
        name
      }
      labels(first: 100) {
        totalCount
        nodes { name }
      }
      reviews(first: 100) {
        nodes {
          state
          body
          submittedAt
          author {
            login
          }
        }
      }
      statusCheckRollup {
        contexts(first: 100) {
          nodes {
            __typename
            ... on CheckRun {
              name
              conclusion
              completedAt
              detailsUrl
            }
            ... on StatusContext {
              context
              state
              targetUrl
            }
          }
        }
      }
    }
  }
}`;

interface RollupNode {
  readonly __typename?: string | null;
  readonly name?: string | null;
  readonly conclusion?: string | null;
  readonly completedAt?: string | null;
  readonly detailsUrl?: string | null;
  readonly context?: string | null;
  readonly state?: string | null;
  readonly targetUrl?: string | null;
}

interface PrStatusResponse {
  readonly repository?: {
    readonly pullRequest?: {
      readonly state?: string | null;
      readonly mergeable?: string | null;
      readonly reviewDecision?: string | null;
      readonly url?: string | null;
      readonly title?: string | null;
      readonly isDraft?: boolean | null;
      readonly headRefOid?: string | null;
      readonly baseRefOid?: string | null;
      readonly headRepositoryOwner?: { readonly login?: string | null } | null;
      readonly headRepository?: { readonly name?: string | null } | null;
      readonly labels?: {
        readonly totalCount?: number;
        readonly nodes?: readonly ({ readonly name?: string | null } | null)[] | null;
      } | null;
      readonly reviews?: { readonly nodes?: readonly GhPrReview[] | null } | null;
      readonly statusCheckRollup?: {
        readonly contexts?: { readonly nodes?: readonly RollupNode[] | null } | null;
      } | null;
    } | null;
  } | null;
}

/**
 * Merged-PR search — the date-bounded window listing. The pulls REST
 * endpoint only sorts (`created`, `updated`, `popularity`,
 * `long-running`), never by merge date, so a lookback window cannot be
 * expressed there; the search qualifier `merged:>=<ISO timestamp>` can,
 * and `type: ISSUE` with `is:pr` restricts the result union to pull
 * requests. One page of 100 results per request, cursor-paginated.
 */
const MERGED_PR_SEARCH_QUERY = `query MergedPrSearch($search: String!, $cursor: String) {
  search(query: $search, type: ISSUE, first: 100, after: $cursor) {
    nodes {
      ... on PullRequest {
        number
        title
        url
        mergedAt
        author {
          login
        }
      }
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}`;

/** A `search` node — only the PullRequest fragments of the ISSUE union. */
interface MergedPrSearchNode {
  readonly number?: number | null;
  readonly title?: string | null;
  readonly url?: string | null;
  readonly mergedAt?: string | null;
  readonly author?: { readonly login?: string | null } | null;
}

/** The cursor page envelope every GraphQL `search` connection returns. */
interface SearchResponse<TNode> {
  readonly search?: {
    readonly nodes?: readonly (TNode | null)[] | null;
    readonly pageInfo?: {
      readonly hasNextPage?: boolean | null;
      readonly endCursor?: string | null;
    } | null;
  } | null;
}

/**
 * Open-PR search — the GraphQL shape `gh pr list` itself uses: the query
 * composes `repo:"org/repo" is:pr is:open` plus the caller's `author:`/
 * `label:`/free-text qualifiers, and one page of 100 results is fetched per
 * request, cursor-paginated, stopping at the gh default limit of 30.
 */
const OPEN_PR_SEARCH_QUERY = `query OpenPrSearch($search: String!, $cursor: String) {
  search(query: $search, type: ISSUE, first: 100, after: $cursor) {
    nodes {
      ... on PullRequest {
        number
        title
        url
        headRefName
        baseRefName
        isCrossRepository
        maintainerCanModify
        body
        author {
          login
        }
        labels(first: 100) {
          nodes {
            name
          }
        }
        statusCheckRollup {
          contexts(first: 100) {
            nodes {
              __typename
              ... on CheckRun {
                name
                conclusion
                detailsUrl
              }
              ... on StatusContext {
                context
                state
                targetUrl
              }
            }
          }
        }
      }
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}`;

/** An open-PR `search` node, before normalization to {@link GhOpenPr}. */
interface OpenPrSearchNode {
  readonly number?: number | null;
  readonly title?: string | null;
  readonly url?: string | null;
  readonly headRefName?: string | null;
  readonly baseRefName?: string | null;
  readonly isCrossRepository?: boolean | null;
  readonly maintainerCanModify?: boolean | null;
  readonly body?: string | null;
  readonly author?: { readonly login?: string | null } | null;
  readonly labels?: { readonly nodes?: readonly { readonly name?: string | null }[] | null } | null;
  readonly statusCheckRollup?: {
    readonly contexts?: { readonly nodes?: readonly RollupNode[] | null } | null;
  } | null;
}

interface RestComment {
  readonly user?: { readonly login?: string | null } | null;
  readonly created_at?: string | null;
  readonly body?: string | null;
}

/** A closed pull request from the REST pulls list — the fields the port reads. */
interface RestPullRequest {
  readonly number?: number | null;
  readonly title?: string | null;
  readonly html_url?: string | null;
  readonly user?: { readonly login?: string | null } | null;
  readonly merged_at?: string | null;
}

/** One git-tree node — the fields the `--jq` projection read (`type`, `path`). */
interface GitTreeNode {
  readonly path?: string | null;
  readonly type?: string | null;
}

/** Response of `GET /repos/{owner}/{repo}/git/trees/{ref}?recursive=1`. */
interface GitTreeResponse {
  readonly tree?: readonly GitTreeNode[] | null;
}

/** The configured proxy route, split for URL boundary enforcement. */
interface ProxyRouteGeometry {
  /** Full required route (proxy base URL + GitHub path prefix). */
  readonly route: string;
  /**
   * Proxy base URL (the route minus the GitHub prefix). Gateway-relative
   * `/github/...` paths resolve against this, so an external path prefix of
   * the proxy base is preserved instead of dropped.
   */
  readonly gatewayBase: string;
  /** Origin the route must stay on. */
  readonly origin: string;
  /** Route path without a trailing slash ("" when the route is the origin). */
  readonly path: string;
  /** Normalized GitHub path prefix ("" when the prefix is empty). */
  readonly prefix: string;
}

function proxyRouteGeometry(route: string, pathPrefix: string): ProxyRouteGeometry {
  // Mirrors the normalization composeRoute applies to the prefix, so the
  // gateway base is exactly the base URL composeRoute stripped it from.
  let prefix = pathPrefix;
  if (prefix !== "" && !prefix.startsWith("/")) prefix = `/${prefix}`;
  prefix = prefix.replace(/\/+$/, "");
  const parsed = new URL(route);
  const path = parsed.pathname.replace(/\/+$/, "");
  return {
    route,
    gatewayBase: route.slice(0, route.length - prefix.length),
    origin: parsed.origin,
    path,
    prefix,
  };
}

function isAbsoluteUrl(url: string): boolean {
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

/** True when the URL is on the route origin and inside the route path. */
function isWithinRoute(geometry: ProxyRouteGeometry, url: URL): boolean {
  return (
    url.origin === geometry.origin &&
    (url.pathname === geometry.path || url.pathname.startsWith(`${geometry.path}/`))
  );
}

/**
 * Normalize one outgoing SDK URL to an absolute URL on the route, or reject
 * it before any transport call. Handles the two shapes the SDKs hand to
 * fetch: absolute URLs (validated as-is) and gateway-relative paths
 * (resolved against the gateway base). Octokit's endpoint merger may have
 * already prepended the route to a gateway-relative Link path — the
 * duplicated prefix is stripped, because the GitHub REST API has no
 * top-level `/github/...` paths of its own.
 */
function resolveRouteTarget(geometry: ProxyRouteGeometry, rawUrl: string): URL {
  let candidate: URL;
  if (isAbsoluteUrl(rawUrl)) {
    candidate = stripDoubledPrefix(geometry, new URL(rawUrl));
  } else if (rawUrl.startsWith("/")) {
    candidate = stripDoubledPrefix(geometry, new URL(`${geometry.gatewayBase}${rawUrl}`));
  } else {
    throw offRouteError(geometry, rawUrl, "GET", "not an absolute URL or gateway-relative path");
  }
  if (!isWithinRoute(geometry, candidate)) {
    throw offRouteError(
      geometry,
      rawUrl,
      "GET",
      `request escapes the route (resolved to ${candidate.toString()})`,
    );
  }
  return candidate;
}

function stripDoubledPrefix(geometry: ProxyRouteGeometry, url: URL): URL {
  if (geometry.prefix === "") return url;
  const doubled = `${geometry.path}${geometry.prefix}`;
  if (url.pathname === doubled || url.pathname.startsWith(`${doubled}/`)) {
    const rest = url.pathname.slice(doubled.length);
    return new URL(`${url.origin}${geometry.path}${rest}${url.search}${url.hash}`);
  }
  return url;
}

/**
 * Resolve a redirect `Location` value to a URL string for
 * {@link resolveRouteTarget}. Root-relative values are gateway-relative
 * (the gateway does not know the external prefix), so they anchor on the
 * gateway base — not on the bare origin, which would drop the prefix.
 */
function resolveLocation(geometry: ProxyRouteGeometry, location: string, currentUrl: URL): string {
  if (isAbsoluteUrl(location)) return location;
  if (location.startsWith("/")) return `${geometry.gatewayBase}${location}`;
  return new URL(location, currentUrl).toString();
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/**
 * Build the follow-up request for a redirect, following the WHATWG fetch
 * semantics the native auto-follow would have applied: 307/308 preserve
 * method and body, 301/302/303 drop the body and turn POST into GET.
 */
function redirectRequestInit(init: FetchRequestInit, status: number): FetchRequestInit {
  if (status === 307 || status === 308) return init;
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(init.headers ?? {})) {
    const lower = name.toLowerCase();
    if (lower === "content-type" || lower === "content-length") continue;
    headers[name] = value;
  }
  const method = status === 303 || init.method === "POST" ? "GET" : (init.method ?? "GET");
  return { method, headers, signal: init.signal };
}

function offRouteError(
  geometry: ProxyRouteGeometry,
  rawUrl: string,
  method: string,
  detail: string,
): PreflightHttpError {
  return new PreflightHttpError({
    status: null,
    method,
    url: rawUrl,
    route: geometry.route,
    message: `${method} ${rawUrl} was rejected before sending: ${detail} — GitHub requests must stay on the proxy route ${geometry.route}`,
  });
}

/** A per-operation deadline bound into the guarded fetch. */
interface FetchDeadline {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

/**
 * Wrap the injectable (or native) fetch with the proxy-route boundary:
 * every URL is normalized and validated before the underlying fetch runs,
 * and redirects are followed manually so the boundary also holds for every
 * hop. The underlying fetch keeps its `(url, init) => Promise<Response>`
 * shape and stays headerless — the wrapper adds no headers of its own.
 *
 * When a deadline is given, its signal is merged into every request (so the
 * transport can abort in flight) and checked before every request — a page
 * requested after the deadline is refused without touching the transport,
 * even when the transport itself ignores abort signals.
 */
function createProxyFetch(
  rawFetch: FetchLike,
  geometry: ProxyRouteGeometry,
  deadline?: FetchDeadline,
): FetchLike {
  return async (rawUrl: string, init: FetchRequestInit): Promise<Response> => {
    let url = resolveRouteTarget(geometry, rawUrl);
    let currentInit: FetchRequestInit = init;
    for (let hop = 0; ; hop++) {
      const method = currentInit.method ?? "GET";
      if (deadline?.signal.aborted) {
        throw new PreflightHttpError({
          status: null,
          method,
          url: url.toString(),
          route: geometry.route,
          message: `${method} ${url.toString()} timed out after ${deadline.timeoutMs}ms`,
        });
      }
      const signal = mergeAbortSignals(currentInit.signal, deadline?.signal);
      const response = await rawFetch(url.toString(), {
        ...currentInit,
        redirect: "manual",
        signal,
      });
      if (!isRedirectStatus(response.status)) return response;
      const location = response.headers.get("location");
      // Without a Location there is nothing to follow; surface the redirect
      // response to the SDK like a manual-redirect fetch would.
      if (location === null || location === "") return response;
      if (hop >= MAX_REDIRECT_HOPS) {
        throw new PreflightHttpError({
          status: null,
          method,
          url: url.toString(),
          route: geometry.route,
          message: `${method} ${url.toString()} exceeded ${MAX_REDIRECT_HOPS} redirects on the proxy route`,
        });
      }
      url = resolveRouteTarget(geometry, resolveLocation(geometry, location, url));
      currentInit = redirectRequestInit(currentInit, response.status);
    }
  };
}

function mergeAbortSignals(
  first: AbortSignal | undefined,
  second: AbortSignal | undefined,
): AbortSignal | undefined {
  const signals = [first, second].filter((signal) => signal !== undefined);
  if (signals.length === 0) return undefined;
  const aborted = signals.find((signal) => signal.aborted);
  if (aborted !== undefined) return aborted;
  if (signals.length === 1) return signals[0];
  return AbortSignal.any(signals);
}

export function createGitHubClient(config: GitHubClientConfig): GitHubClient {
  const route = composeRoute(config.baseUrl, config.pathPrefix ?? GITHUB_PATH_PREFIX);
  const timeoutMs = config.timeoutMs ?? GITHUB_TIMEOUT_MS;
  const geometry = proxyRouteGeometry(route, config.pathPrefix ?? GITHUB_PATH_PREFIX);
  const rawFetch: FetchLike = config.fetch ?? fetch;
  const proxyFetch = createProxyFetch(rawFetch, geometry);

  function splitOwnerRepo(ownerRepo: string): { owner: string; repo: string } {
    const separator = ownerRepo.indexOf("/");
    if (separator <= 0 || separator === ownerRepo.length - 1) {
      throw new Error(`GitHub owner/repo must look like "org/repo": "${ownerRepo}"`);
    }
    return { owner: ownerRepo.slice(0, separator), repo: ownerRepo.slice(separator + 1) };
  }

  async function getPr(ownerRepo: string, number: number): Promise<GhPrData | null> {
    const { owner, repo } = splitOwnerRepo(ownerRepo);
    const url = `${route}/graphql`;
    const response = await mapHttpError(
      route,
      url,
      "POST",
      () =>
        withTimeout(
          () =>
            graphql<PrStatusResponse>(PR_STATUS_QUERY, {
              baseUrl: route,
              owner,
              repo,
              number,
              request: { fetch: proxyFetch, signal: AbortSignal.timeout(timeoutMs) },
            }),
          timeoutMs,
          route,
          url,
          "POST",
        ),
      timeoutMs,
    );
    const pr = response?.repository?.pullRequest;
    if (!pr) return null;
    const nodes = pr.labels?.nodes;
    const names = Array.isArray(nodes) ? nodes.map((node) => node?.name) : undefined;
    const labels =
      names?.length === pr.labels?.totalCount &&
      names?.every((name): name is string => typeof name === "string")
        ? names
        : undefined;
    return {
      ...(labels !== undefined ? { labels } : {}),
      state: pr.state ?? null,
      mergeable: pr.mergeable ?? null,
      reviewDecision: pr.reviewDecision ?? null,
      url: pr.url ?? null,
      title: pr.title ?? null,
      isDraft: pr.isDraft ?? null,
      ...(pr.headRefOid !== undefined ? { headRefOid: pr.headRefOid } : {}),
      ...(pr.baseRefOid !== undefined ? { baseRefOid: pr.baseRefOid } : {}),
      headRepositoryOwner: pr.headRepositoryOwner ?? null,
      headRepository: pr.headRepository ?? null,
      reviews: pr.reviews?.nodes ?? [],
      statusCheckRollup: pr.statusCheckRollup?.contexts?.nodes?.map(normalizeRollupEntry) ?? [],
    };
  }

  /**
   * Walk one comments endpoint under its own deadline, the budget a single
   * `gh api --paginate` subprocess had in the Python code. Octokit's
   * pagination iterator does not forward per-call request options, so the
   * deadline signal is bound into a per-operation Octokit's fetch: page
   * requests abort in flight when the deadline fires, and pages requested
   * after it are refused before the transport runs.
   */
  async function paginateCommentsEndpoint(
    endpoint: {
      readonly route: string;
      readonly params: Record<string, number>;
      readonly path: string;
    },
    owner: string,
    repo: string,
  ): Promise<readonly RestComment[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const deadlineFetch = createProxyFetch(rawFetch, geometry, {
        signal: controller.signal,
        timeoutMs,
      });
      // No auth option anywhere: the proxy injects credentials upstream, so
      // Octokit runs headerless.
      const endpointOctokit = new Octokit({
        baseUrl: route,
        request: { fetch: deadlineFetch },
      });
      return (await endpointOctokit.paginate(endpoint.route, {
        owner,
        repo,
        ...endpoint.params,
      })) as readonly RestComment[];
    } catch (error) {
      if (controller.signal.aborted && !isPreflightHttpError(error)) {
        throw new PreflightHttpError({
          status: null,
          method: "GET",
          url: `${route}${endpoint.path}`,
          route,
          message: `GET ${route}${endpoint.path} timed out after ${timeoutMs}ms`,
        });
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async function getPrComments(ownerRepo: string, number: number): Promise<CommentRecord[]> {
    const { owner, repo } = splitOwnerRepo(ownerRepo);
    const comments: CommentRecord[] = [];
    const endpoints: readonly {
      route: string;
      params: Record<string, number>;
      path: string;
    }[] = [
      {
        route: "GET /repos/{owner}/{repo}/pulls/{pull_number}/comments",
        params: { pull_number: number },
        path: `/repos/${ownerRepo}/pulls/${number}/comments`,
      },
      {
        route: "GET /repos/{owner}/{repo}/issues/{issue_number}/comments",
        params: { issue_number: number },
        path: `/repos/${ownerRepo}/issues/${number}/comments`,
      },
    ];
    // Each endpoint fails independently, like the Python gh_pr_comments
    // wrapper did — one failing `gh api` subprocess never discarded the
    // other endpoint's comments or stopped it from running. Only when every
    // endpoint failed is the whole call an HTTP failure; a silent empty
    // list would look healthy.
    const failures: PreflightHttpError[] = [];
    for (const endpoint of endpoints) {
      try {
        const page = await paginateCommentsEndpoint(endpoint, owner, repo);
        for (const comment of page) {
          comments.push({
            a: comment?.user?.login ?? null,
            t: comment?.created_at ?? null,
            b: comment?.body ?? null,
          });
        }
      } catch (error) {
        failures.push(
          toPreflightHttpError(error, route, `${route}${endpoint.path}`, "GET", timeoutMs),
        );
      }
    }
    if (failures.length === endpoints.length) {
      const first = failures[0];
      throw new PreflightHttpError({
        status: first.status,
        method: first.method,
        url: first.url,
        route,
        message: `all GitHub comment endpoints failed: ${failures
          .map((failure) => failure.message)
          .join("; ")}`,
      });
    }
    return comments;
  }

  /**
   * List merged PRs, bounded and safe. The window mode (`mergedSince`
   * given) is a GraphQL `search` restricted to `repo:... is:pr is:merged
   * merged:>=<ISO>` — see {@link searchMergedPrs}: the pulls endpoint
   * cannot filter by merge date, and its updated-desc ordering can return
   * old recently-updated merges and stop at `limit` before the window's
   * merges, missing them entirely. The legacy mode (no `mergedSince`) is
   * the Python `gh pr list --state merged --limit N` call of the hcc
   * quality-monitor preflights — see {@link listMergedPrsByUpdates}.
   */
  async function listMergedPrs(
    ownerRepo: string,
    limit: number,
    mergedSince?: Date | string,
  ): Promise<GhMergedPr[]> {
    splitOwnerRepo(ownerRepo);
    if (!Number.isInteger(limit) || limit <= 0) {
      return [];
    }
    if (mergedSince !== undefined) {
      return searchMergedPrs(ownerRepo, limit, normalizeMergedSince(mergedSince));
    }
    return listMergedPrsByUpdates(ownerRepo, limit);
  }

  /**
   * The legacy merged-PR listing — the Python `gh pr list --state merged
   * --limit N` call. Paginates the REST pulls endpoint with Octokit under
   * one operation-scoped deadline (the budget a single `gh pr list`
   * subprocess had) and stops as soon as `limit` merged PRs are
   * collected. Only entries with a non-null `merged_at` count: the
   * endpoint is queried with `state=closed`, so closed-but-unmerged PRs
   * ride along in the pages and are dropped here, exactly like
   * `gh pr list --state merged` filtered them upstream.
   */
  async function listMergedPrsByUpdates(ownerRepo: string, limit: number): Promise<GhMergedPr[]> {
    const { owner, repo } = splitOwnerRepo(ownerRepo);
    const path = `/repos/${ownerRepo}/pulls`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const deadlineFetch = createProxyFetch(rawFetch, geometry, {
        signal: controller.signal,
        timeoutMs,
      });
      // No auth option anywhere: the proxy injects credentials upstream, so
      // Octokit runs headerless.
      const listOctokit = new Octokit({ baseUrl: route, request: { fetch: deadlineFetch } });
      const merged: GhMergedPr[] = [];
      const pages = listOctokit.paginate.iterator("GET /repos/{owner}/{repo}/pulls", {
        owner,
        repo,
        state: "closed",
        sort: "updated",
        direction: "desc",
        per_page: Math.min(limit, 100),
      });
      for await (const page of pages) {
        for (const pr of page.data as unknown as readonly RestPullRequest[]) {
          if (pr?.merged_at == null) continue;
          merged.push({
            number: typeof pr.number === "number" ? pr.number : 0,
            title: pr.title ?? "",
            url: pr.html_url ?? "",
            author: pr.user?.login ?? null,
            mergedAt: pr.merged_at,
          });
          if (merged.length >= limit) {
            return merged;
          }
        }
      }
      return merged;
    } catch (error) {
      if (controller.signal.aborted && !isPreflightHttpError(error)) {
        throw new PreflightHttpError({
          status: null,
          method: "GET",
          url: `${route}${path}`,
          route,
          message: `GET ${route}${path} timed out after ${timeoutMs}ms`,
        });
      }
      throw toPreflightHttpError(error, route, `${route}${path}`, "GET", timeoutMs);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Walk one cursor-paginated GraphQL `search` connection under a single
   * operation-scoped deadline, stopping at `limit` selected nodes. The
   * open-PR and merged-PR listings share exactly this paging loop; only
   * their query, qualifiers and node shape differ.
   */
  async function collectSearchNodes<TNode, TItem>(options: {
    readonly query: string;
    readonly search: string;
    readonly limit: number;
    readonly select: (node: TNode) => TItem | null;
  }): Promise<TItem[]> {
    const path = "/graphql";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const deadlineFetch = createProxyFetch(rawFetch, geometry, {
        signal: controller.signal,
        timeoutMs,
      });
      const collected: TItem[] = [];
      let cursor: string | null = null;
      while (collected.length < options.limit) {
        const response: SearchResponse<TNode> = await graphql<SearchResponse<TNode>>(
          options.query,
          {
            baseUrl: route,
            search: options.search,
            cursor,
            request: { fetch: deadlineFetch },
          },
        );
        const connection: SearchResponse<TNode>["search"] = response?.search;
        for (const node of connection?.nodes ?? []) {
          if (node === null || node === undefined) continue;
          const item = options.select(node);
          if (item === null) continue;
          collected.push(item);
          if (collected.length >= options.limit) {
            return collected;
          }
        }
        const nextCursor: string | null = connection?.pageInfo?.endCursor ?? null;
        if (
          connection?.pageInfo?.hasNextPage !== true ||
          nextCursor === null ||
          nextCursor === "" ||
          nextCursor === cursor
        ) {
          break;
        }
        cursor = nextCursor;
      }
      return collected;
    } catch (error) {
      if (controller.signal.aborted && !isPreflightHttpError(error)) {
        throw new PreflightHttpError({
          status: null,
          method: "POST",
          url: `${route}${path}`,
          route,
          message: `POST ${route}${path} timed out after ${timeoutMs}ms`,
        });
      }
      throw toPreflightHttpError(error, route, `${route}${path}`, "POST", timeoutMs);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The window mode of merged-PR listing: a GraphQL `search` restricted
   * to `repo:"org/repo" is:pr is:merged merged:>=<ISO>` — the only
   * GitHub API shape that filters by merge date server-side, so merges
   * inside the lookback window are found even when older merged PRs were
   * updated (and thus sorted by the pulls endpoint) more recently than
   * the window's merges.
   */
  async function searchMergedPrs(
    ownerRepo: string,
    limit: number,
    sinceIso: string,
  ): Promise<GhMergedPr[]> {
    return collectSearchNodes<MergedPrSearchNode, GhMergedPr>({
      query: MERGED_PR_SEARCH_QUERY,
      search: `repo:"${ownerRepo}" is:pr is:merged merged:>=${sinceIso}`,
      limit,
      select: (node) =>
        node.mergedAt == null
          ? null
          : {
              number: typeof node.number === "number" ? node.number : 0,
              title: node.title ?? "",
              url: node.url ?? "",
              author: node.author?.login ?? null,
              mergedAt: node.mergedAt,
            },
    });
  }

  /**
   * List open PRs — the GraphQL `search` gh's `pr list` runs, with the
   * caller's `--author`/`--label`/`--search` qualifiers composed onto
   * `repo:"org/repo" is:pr is:open`. Cursor-paginated under one
   * operation-scoped deadline, stopped at `limit` (the gh default 30 —
   * the Python scripts never raised it). Nodes are normalized to the
   * {@link GhOpenPr} union of both Fabric Access callers' field sets;
   * rollup nodes keep the raw CheckRun/StatusContext shapes.
   */
  async function listOpenPrs(ownerRepo: string, options?: OpenPrListOptions): Promise<GhOpenPr[]> {
    splitOwnerRepo(ownerRepo);
    const limit = options?.limit ?? 30;
    if (!Number.isInteger(limit) || limit <= 0) {
      return [];
    }
    let searchQuery = `repo:"${ownerRepo}" is:pr is:open`;
    if (options?.author !== undefined && options.author !== "") {
      searchQuery += ` author:"${options.author}"`;
    }
    if (options?.label !== undefined && options.label !== "") {
      searchQuery += ` label:"${options.label}"`;
    }
    if (options?.search !== undefined && options.search !== "") {
      searchQuery += ` ${options.search}`;
    }
    return collectSearchNodes<OpenPrSearchNode, GhOpenPr>({
      query: OPEN_PR_SEARCH_QUERY,
      search: searchQuery,
      limit,
      select: (node) => ({
        number: typeof node.number === "number" ? node.number : 0,
        title: node.title ?? "",
        url: node.url ?? "",
        headRefName: node.headRefName ?? "",
        baseRefName: node.baseRefName ?? "",
        author: node.author?.login ?? null,
        isCrossRepository: node.isCrossRepository === true,
        maintainerCanModify: node.maintainerCanModify === true,
        labels: (node.labels?.nodes ?? [])
          .map((label) => label?.name)
          .filter((name): name is string => typeof name === "string"),
        body: node.body ?? "",
        statusCheckRollup: node.statusCheckRollup?.contexts?.nodes?.map(normalizeRollupEntry) ?? [],
      }),
    });
  }

  /**
   * The repository's default branch — the REST repository object's
   * `default_branch`, the field `gh repo view --json defaultBranchRef`
   * reads. A successful answer without a usable string resolves `""` (the
   * caller's "unable to determine" skip); transport/HTTP failures throw.
   */
  async function getDefaultBranch(ownerRepo: string): Promise<string> {
    splitOwnerRepo(ownerRepo);
    const url = `${route}/repos/${ownerRepo}`;
    const response = await withTimeout(
      () => proxyFetch(url, { method: "GET", signal: AbortSignal.timeout(timeoutMs) }),
      timeoutMs,
      route,
      url,
      "GET",
    );
    if (!response.ok) {
      throw new PreflightHttpError({
        status: response.status,
        method: "GET",
        url,
        route,
        message: await describeGitHubHttpStatus("GET", url, response, route),
      });
    }
    let data: { readonly default_branch?: unknown };
    try {
      data = (await response.json()) as { readonly default_branch?: unknown };
    } catch {
      throw new PreflightHttpError({
        status: response.status,
        method: "GET",
        url,
        route,
        message: `GET ${url} returned a non-JSON body (HTTP ${response.status})`,
      });
    }
    return typeof data?.default_branch === "string" ? data.default_branch : "";
  }

  /**
   * One pull request's diff — `gh pr diff`, fetched as the `.diff` media
   * type. The body is plain diff text (possibly empty); every non-2xx
   * answer throws the normal execution error so the caller's failure
   * policy decides how a failed diff degrades.
   */
  async function getPrDiff(ownerRepo: string, number: number): Promise<string> {
    splitOwnerRepo(ownerRepo);
    const url = `${route}/repos/${ownerRepo}/pulls/${number}`;
    const response = await withTimeout(
      () =>
        proxyFetch(url, {
          method: "GET",
          headers: { Accept: "application/vnd.github.v3.diff" },
          signal: AbortSignal.timeout(timeoutMs),
        }),
      timeoutMs,
      route,
      url,
      "GET",
    );
    if (!response.ok) {
      throw new PreflightHttpError({
        status: response.status,
        method: "GET",
        url,
        route,
        message: await describeGitHubHttpStatus("GET", url, response, route),
      });
    }
    return await response.text();
  }

  /**
   * List a repository's file paths from its recursive git tree — the Python
   * `gh api repos/{org_repo}/git/trees/{branch}?recursive=1 --jq '.tree[]
   * | select(.type == "blob") | .path'` call. The Python retried "main" with
   * "master" on any listing failure; here only an HTTP 404 for "main"
   * retries (other failures are real errors, not a missing default branch),
   * and the failure surfaces as the normal execution error either way.
   */
  async function listRepoFiles(ownerRepo: string, branch = "main"): Promise<string[]> {
    if (branch === "main") {
      try {
        return await gitTreeBlobPaths(ownerRepo, "main");
      } catch (error) {
        if (isPreflightHttpError(error) && error.status === 404) {
          return await gitTreeBlobPaths(ownerRepo, "master");
        }
        throw error;
      }
    }
    return gitTreeBlobPaths(ownerRepo, branch);
  }

  /** Fetch one branch's recursive git tree and project its blob paths. */
  async function gitTreeBlobPaths(ownerRepo: string, branch: string): Promise<string[]> {
    const url = `${route}/repos/${ownerRepo}/git/trees/${branch}?recursive=1`;
    const response = await withTimeout(
      () => proxyFetch(url, { method: "GET", signal: AbortSignal.timeout(timeoutMs) }),
      timeoutMs,
      route,
      url,
      "GET",
    );
    if (!response.ok) {
      throw new PreflightHttpError({
        status: response.status,
        method: "GET",
        url,
        route,
        message: await describeGitHubHttpStatus("GET", url, response, route),
      });
    }
    let data: GitTreeResponse;
    try {
      data = (await response.json()) as GitTreeResponse;
    } catch {
      throw new PreflightHttpError({
        status: response.status,
        method: "GET",
        url,
        route,
        message: `GET ${url} returned a non-JSON body (HTTP ${response.status})`,
      });
    }
    const files: string[] = [];
    for (const node of data?.tree ?? []) {
      if (node?.type === "blob" && typeof node.path === "string" && node.path !== "") {
        files.push(node.path);
      }
    }
    return files;
  }

  return {
    route,
    getPr,
    getPrComments,
    listMergedPrs,
    listOpenPrs,
    getDefaultBranch,
    getPrDiff,
    listRepoFiles,
    async getFileContents(ownerRepo, path, ref) {
      splitOwnerRepo(ownerRepo);
      const segments = path.split("/");
      if (segments.some((part) => !part || part === "." || part === "..")) {
        throw new Error("Invalid GitHub contents path");
      }
      const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
      const url = `${route}/repos/${ownerRepo}/contents/${segments.map(encodeURIComponent).join("/")}${query}`;
      return await withTimeout(
        async () => {
          const response = await proxyFetch(url, {
            method: "GET",
            headers: { Accept: "application/vnd.github.raw+json" },
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (response.status === 404) return null;
          if (!response.ok) {
            throw new PreflightHttpError({
              status: response.status,
              method: "GET",
              url,
              route,
              message: `GitHub contents request failed (HTTP ${response.status})`,
            });
          }
          return await response.text();
        },
        timeoutMs,
        route,
        url,
        "GET",
      );
    },
  };
}

/**
 * `gh pr view --json statusCheckRollup` preserves each rollup node as the
 * GraphQL query returned it — commit statuses keep {context, state,
 * targetUrl} and are NOT flattened into the check-run shape — so the
 * ported Python classifier (which reads `conclusion`, `name`,
 * `detailsUrl`) treats them exactly like it did: invisible as CI failures.
 */
function normalizeRollupEntry(node: RollupNode): GhStatusCheckEntry {
  return { ...node };
}

/**
 * Normalize the merge-window bound to the ISO-8601 UTC timestamp the
 * search qualifier takes (`merged:>=YYYY-MM-DDTHH:MM:SSZ`, second
 * precision — the granularity GitHub documents for date qualifiers and
 * stamps on merge times). Strings parse with the shared `parseIso`
 * (naive values are UTC, like the Python helper); an unparseable bound
 * is a caller programming error, not an HTTP failure, so it throws
 * before any fetch runs.
 */
function normalizeMergedSince(mergedSince: Date | string): string {
  const date = mergedSince instanceof Date ? mergedSince : parseIso(mergedSince);
  if (date === null || Number.isNaN(date.getTime())) {
    throw new Error(
      `mergedSince must be a Date or an ISO-8601 timestamp: ${JSON.stringify(mergedSince)}`,
    );
  }
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * Race an operation against a timeout, reporting it like the shared HTTP
 * client does. Used for the GraphQL call, where the native fetch deadline
 * (an AbortSignal.timeout passed with the request) cancels the transport
 * and this race guarantees the failure surfaces as a timeout error.
 */
async function withTimeout<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
  route: string,
  url: string,
  method: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(
            new PreflightHttpError({
              status: null,
              method,
              url,
              route,
              message: `${method} ${url} timed out after ${timeoutMs}ms`,
            }),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Map an Octokit/GraphQL failure onto the package's execution-error type so
 * an unavailable proxy route (404), an upstream failure, or a GraphQL error
 * is reported like every other preflight HTTP failure. When `timeoutMs` is
 * given, abort failures (the native deadline firing) are reported as
 * timeouts instead of the misleading HTTP 500 Octokit's fetch wrapper
 * stamps on them.
 */
async function mapHttpError<T>(
  route: string,
  fallbackUrl: string,
  fallbackMethod: string,
  operation: () => Promise<T>,
  timeoutMs?: number,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw toPreflightHttpError(error, route, fallbackUrl, fallbackMethod, timeoutMs);
  }
}

function toPreflightHttpError(
  error: unknown,
  route: string,
  fallbackUrl: string,
  fallbackMethod: string,
  timeoutMs?: number,
): PreflightHttpError {
  if (error instanceof PreflightHttpError) return error;
  // Octokit's fetch wrapper rewraps errors thrown by a custom fetch into a
  // RequestError that carries the original as `cause` — recover the
  // execution error the wrapper rejected with.
  const cause = (error as { cause?: unknown } | null | undefined)?.cause;
  if (cause instanceof PreflightHttpError) return cause;
  const name = error instanceof Error ? error.name : "";
  if (timeoutMs !== undefined && (name === "AbortError" || name === "TimeoutError")) {
    return new PreflightHttpError({
      status: null,
      method: fallbackMethod,
      url: fallbackUrl,
      route,
      message: `${fallbackMethod} ${fallbackUrl} timed out after ${timeoutMs}ms`,
    });
  }
  if (error instanceof GraphqlResponseError) {
    return new PreflightHttpError({
      status: null,
      method: fallbackMethod,
      url: fallbackUrl,
      route,
      message: `${fallbackMethod} ${fallbackUrl} failed: ${error.message}`,
    });
  }
  const candidate = error as { status?: unknown; request?: { url?: unknown; method?: unknown } };
  const status = typeof candidate?.status === "number" ? candidate.status : null;
  const url = typeof candidate?.request?.url === "string" ? candidate.request.url : fallbackUrl;
  const method =
    typeof candidate?.request?.method === "string" ? candidate.request.method : fallbackMethod;
  const detail = error instanceof Error ? error.message : String(error);
  let message = `${method} ${url} failed: ${detail}`;
  if (status !== null) {
    message = `${method} ${url} failed with HTTP ${status}`;
    if (status === 404) {
      message += ` (required route "${route}" is not available on the proxy)`;
    }
    message += `: ${detail}`;
  }
  return new PreflightHttpError({ status, method, url, route, message });
}

/**
 * Describe a non-2xx response of a direct proxy fetch the way the shared
 * HTTP client does: the status, the 404 route-unavailable note, and a
 * bounded body excerpt.
 */
async function describeGitHubHttpStatus(
  method: string,
  url: string,
  response: Response,
  route: string,
): Promise<string> {
  let message = `${method} ${url} failed with HTTP ${response.status}`;
  if (response.status === 404) {
    message += ` (required route "${route}" is not available on the proxy)`;
  }
  const bodyText = await response.text().catch(() => "");
  if (bodyText !== "") {
    message += `: ${bodyText.slice(0, 200)}`;
  }
  return message;
}

/** What `defineGitHubPreflight` wires into a preflight's run flow. */
export interface GitHubPreflightDeps {
  readonly writePullRequestSnapshot?: PreflightRunContext["writePullRequestSnapshot"];
  readonly memory: MemoryServerClient;
  readonly github: GitHubClient;
  readonly repos: ProjectReposMap;
  readonly state: PreflightRunState;
}

/**
 * Define a GitHub-backed preflight for registration — the shared wrapper of
 * the run-context wiring every GitHub preflight repeats: the GitHub client
 * is built from the run's auth-proxy route (string or config form), the
 * repo map defaults to empty, and the memory-server client and run state
 * are shared per run. An unwired proxy route or a thrown failure surfaces
 * as an id-prefixed `error` result, never a silent skip.
 */
export function defineGitHubPreflight<S extends z.ZodObject>(options: {
  readonly id: string;
  readonly input: S;
  readonly run: (
    deps: GitHubPreflightDeps,
    params: z.infer<S>,
  ) => Promise<PreflightExecutionResult>;
}): Preflight {
  const { id, input, run } = options;
  return definePreflight({
    id,
    input,
    run: async (
      ctx: PreflightRunContext,
      params: z.infer<S>,
    ): Promise<PreflightExecutionResult> => {
      if (ctx.proxy === undefined) {
        return {
          status: "error",
          content: `${id}: auth proxy route is not wired for this run (missing proxy base URL)`,
        };
      }
      try {
        return await run(
          {
            memory: ctx.memory,
            github: createGitHubClient(
              typeof ctx.proxy === "string" ? { baseUrl: ctx.proxy } : ctx.proxy,
            ),
            repos: ctx.repos ?? {},
            state: ctx.state,
            ...(ctx.writePullRequestSnapshot
              ? { writePullRequestSnapshot: ctx.writePullRequestSnapshot }
              : {}),
          },
          params,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          status: "error",
          content: `${id}: ${message}`,
          ...(error instanceof FetchFailureError ? { errorDetails: error.errorDetails } : {}),
        };
      }
    },
  });
}
