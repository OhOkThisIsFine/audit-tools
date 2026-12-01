// sites-pinned: tests/purpose-challenge-policy.test.mjs
import type { ReviewSubmission } from "../../shared/types/reviewQuestion.js";
import type { SourceRegion } from "./purposeCoverage.js";
import type { PurposeObligation, PurposeTrace } from "./purposeFlowCoverage.js";
import type { PurposePlan } from "./purposePlanning.js";

export type PurposeChallengeMode = "selective" | "full" | "none";
type Lens = PurposePlan["lenses"][number];
type Decision = { selected: boolean; reasons: string[] };
const intersects = (a: SourceRegion, b: SourceRegion) => a.path === b.path &&
  a.start_line <= b.end_line && b.start_line <= a.end_line;
const anyIntersection = (first: readonly SourceRegion[], second: readonly SourceRegion[]) =>
  first.some(a => second.some(b => intersects(a, b)));
const choose = (mode: PurposeChallengeMode, reasons: string[]): Decision => {
  if (mode !== "selective") return { selected: mode === "full", reasons: ["mode:" + mode] };
  return { selected: reasons.length > 0, reasons: reasons.length ? reasons : ["no-material-challenge-trigger"] };
};

/** Challenge the review allocation only where a mapped cross-owner path lacks a lead permitted to follow it. */
export function decidePurposePlanChallenge(mode: PurposeChallengeMode, lenses: readonly Lens[],
  obligations: readonly PurposeObligation[]): Decision {
  if (mode !== "selective") return choose(mode, []);
  const reasons = obligations.flatMap(task => {
    if (task.kind !== "flow") return [];
    const regionsById = new Map(task.nodes.map(node => [node.id, node.regions] as const));
    const unassignedHandoff = task.paths.some(path => {
      const anchored = path.map(id => regionsById.get(id) ?? []).filter(regions => regions.length > 0);
      const owners = lenses.filter(lens => anchored.some(regions => anyIntersection(regions, lens.primary_regions)));
      return owners.length > 1 && !lenses.some(lens => {
        const scope = [...lens.primary_regions, ...lens.inspect_regions];
        return anchored.every(regions => anyIntersection(regions, scope));
      });
    });
    return unassignedHandoff ? ["unassigned-critical-handoff:" + task.id] : [];
  });
  return choose(mode, reasons);
}

/** Challenge high stakes or actual cross-owner claims/gaps; ordinary gaps still receive targeted follow-up. */
export function decidePurposeLensChallenge(mode: PurposeChallengeMode, lenses: readonly Lens[], lens: Lens,
  obligations: readonly PurposeObligation[], result: {
    submission: ReviewSubmission; support: readonly { regions: readonly SourceRegion[] }[]; traces: readonly PurposeTrace[];
  }): Decision {
  if (mode !== "selective") return choose(mode, []);
  const foreign = lenses.filter(owner => owner.id !== lens.id).flatMap(owner => owner.primary_regions);
  const spansOwners = (regions: readonly SourceRegion[]) =>
    anyIntersection(regions, lens.primary_regions) && anyIntersection(regions, foreign);
  const reasons = new Set<string>();
  for (const finding of result.submission.answer.findings) {
    if (finding.kind !== "confirmed_defect") continue;
    if (finding.severity === "high" || finding.severity === "critical") {
      reasons.add("high-stakes-claim:" + finding.finding_id);
    } else if (finding.severity === "medium" && spansOwners(finding.source_refs.flatMap(ref =>
      ref.start_line !== undefined && ref.end_line !== undefined
        ? [{ path: ref.path, start_line: ref.start_line, end_line: ref.end_line }] : []))) {
      reasons.add("cross-owner-claim:" + finding.finding_id);
    }
  }
  if (result.support.some(request => spansOwners(request.regions))) reasons.add("cross-owner-support-request");
  for (const trace of result.traces) {
    const task = trace.status === "unresolved"
      ? obligations.find(item => item.id === trace.id && item.kind === "flow") : undefined;
    if (!task) continue;
    const regionsById = new Map(task.nodes.map(node => [node.id, node.regions] as const));
    const toRegion = ([, path, start_line, end_line]: [string | number, string, number, number]) =>
      ({ path, start_line, end_line });
    const partialHandoff = task.paths.some((path, pathIndex) => {
      const receipts = trace.path_receipts?.find(([index]) => index === pathIndex)?.[2] ?? [];
      const checkedEdges = new Set(receipts.map(([edge]) => edge));
      if (checkedEdges.size === path.length - 1) return false;
      if (spansOwners([
        ...trace.evidence.filter(([node]) => path.includes(node)).map(toRegion),
        ...receipts.map(toRegion),
      ])) return true;
      return receipts.length > 0 && path.slice(1).some((to, edgeIndex) =>
        spansOwners([...(regionsById.get(path[edgeIndex]!) ?? []), ...(regionsById.get(to) ?? [])]));
    });
    if (partialHandoff) {
      reasons.add("partially-traced-critical-handoff:" + task.id);
    }
  }
  return choose(mode, [...reasons].sort());
}
