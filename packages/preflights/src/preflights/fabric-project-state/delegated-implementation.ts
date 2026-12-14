import type { ProjectReposMap } from "../../shared/repos.js";
import { isPlanRepoLabel, labels, type RecordData, record, teamId } from "./snapshot.js";

export function delegatedImplementation(repos: ProjectReposMap, repository: string) {
  const route = Object.hasOwn(repos, repository)
    ? record(repos[repository]?.delegated_implementation)
    : undefined;
  if (!route) return undefined;
  const { agent, team_id, label } = route;
  if (
    typeof agent !== "string" ||
    !agent ||
    typeof team_id !== "string" ||
    !team_id ||
    typeof label !== "string" ||
    !label
  )
    throw new Error(`Invalid delegated implementation route for ${repository}`);
  return { agent, team_id, label };
}

export function issueDelegation(issue: RecordData, teamFieldId: string, repos: ProjectReposMap) {
  const repositories = new Set(
    labels(issue)
      .filter(isPlanRepoLabel)
      .map((label) => label.slice(5)),
  );
  if (repositories.size !== 1) return undefined;
  const repository = [...repositories][0];
  const route = delegatedImplementation(repos, repository);
  return route?.team_id === teamId(issue, teamFieldId) ? route : undefined;
}

export type IssueDelegations = ReadonlyMap<string, ReturnType<typeof issueDelegation>>;

export function implementationReleased(
  issueLabels: readonly string[],
  implementationLabel: string,
  delegatedLabel?: string,
): boolean {
  return (
    issueLabels.includes(implementationLabel) ||
    (delegatedLabel !== undefined && issueLabels.includes(delegatedLabel))
  );
}
