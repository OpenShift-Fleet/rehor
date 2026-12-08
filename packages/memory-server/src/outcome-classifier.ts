import { pythonTruthy } from "./artifacts.js";
import type { OutcomeEvidence } from "./outcome-models.js";
import { strip } from "./text.js";

type Artifact = Record<string, unknown>;

function supersededReferences(artifacts: Artifact[]) {
  const aliases = new Map<unknown, Set<unknown>>();
  const pending: unknown[] = [];
  for (const artifact of artifacts) {
    const refs = [artifact.id, artifact.url].filter(pythonTruthy);
    for (const ref of refs) {
      const related = aliases.get(ref) ?? new Set();
      for (const other of refs) related.add(other);
      aliases.set(ref, related);
    }
    if (Array.isArray(artifact.supersedes)) {
      for (const ref of artifact.supersedes) pending.push(ref);
    }
  }
  const superseded = new Set<unknown>();
  while (pending.length) {
    const ref = pending.pop();
    if (superseded.has(ref)) continue;
    superseded.add(ref);
    for (const alias of aliases.get(ref) ?? []) pending.push(alias);
  }
  return superseded;
}

function marksTaskObsolete(item: OutcomeEvidence, taskReference: string) {
  if (!item.reference || !/^obsolete$/iu.test(strip(item.disposition))) return false;
  const reference = item.reference.replace(/\/+$/, "");
  return reference === taskReference.replace(/\/+$/, "") || reference.endsWith(`/${taskReference}`);
}

export function classifyTaskOutcome(
  artifacts: Artifact[],
  evidence: OutcomeEvidence[],
  taskReference: string,
) {
  const superseded = supersededReferences(artifacts);
  const relevant = evidence.filter(
    ({ reference, kind, authorType }) =>
      !superseded.has(reference) &&
      !(kind === "comment" && (authorType === "agent" || authorType === "automation")),
  );
  const obsolete = relevant.filter((item) => marksTaskObsolete(item, taskReference));
  const rejected = relevant.filter((item) => item.resolution === "rejected");
  const unknown = relevant.filter((item) => item.resolution === "unknown");
  const [decision, reason] = obsolete.length
    ? ([
        "obsolete",
        obsolete.find((item) => item.reason)?.reason ?? "task source marks obsolete",
      ] as const)
    : rejected.length
      ? (["rejected", rejected.find((item) => item.reason)?.reason ?? "rejected evidence"] as const)
      : unknown.length
        ? ([
            "inconclusive",
            unknown.find((item) => item.reason)?.reason ?? "unclear evidence",
          ] as const)
        : relevant.length
          ? ([
              "accepted",
              relevant.find((item) => item.reason)?.reason ?? "accepted evidence",
            ] as const)
          : (["inconclusive", "insufficient_evidence"] as const);
  return {
    decision,
    confidence: decision === "inconclusive" ? "inconclusive" : "conclusive",
    reason,
    artifacts: artifacts.map((item) => {
      const ref = pythonTruthy(item.url) ? item.url : pythonTruthy(item.id) ? item.id : "";
      return superseded.has(ref) ? { ...item, artifactState: "obsolete" } : item;
    }),
  };
}
