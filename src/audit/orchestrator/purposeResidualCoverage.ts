// sites-pinned: tests/purpose-handoff-entry.test.mjs
import { z } from "zod";
import { measurePurposeCoverage, type PurposeCoverageClaim, type SourceInventory, type SourceRegion } from "./purposeCoverage.js";
import { purposeTraceCoverage, splitPurposePaths, type PurposeObligation, type PurposeTrace } from "./purposeFlowCoverage.js";

export const PurposeCoverageBlockerSchema = z.strictObject({
  missing_observation: z.string().trim().min(1),
  prevented_by: z.string().trim().min(1),
  alternative_unavailable_because: z.string().trim().min(1),
});

export type PurposeCoverageBlocker = z.infer<typeof PurposeCoverageBlockerSchema>;
export type ResidualAssignment =
  | { kind: "ranges"; regions: SourceRegion[] }
  | { kind: "behavior"; task: PurposeObligation; regions: SourceRegion[] };

export interface ScopeCoverageBlock {
  assignment: ResidualAssignment;
  reason: PurposeCoverageBlocker;
  stalled?: true;
}

const overlaps = (left: SourceRegion, right: SourceRegion) => left.path === right.path &&
  left.start_line <= right.end_line && right.start_line <= left.end_line;

/** Count new inspection of the assigned obligation, not repeated or unrelated evidence. */
export function addsResidualInspection(
  assignment: ResidualAssignment, uncovered: readonly SourceRegion[], inspected: readonly SourceRegion[],
): boolean {
  return assignment.regions.some(region => uncovered.some(gap => overlaps(region, gap) &&
    inspected.some(read => read.path === region.path &&
      Math.max(read.start_line, gap.start_line, region.start_line) <=
      Math.min(read.end_line, gap.end_line, region.end_line))));
}

export function residualPurposeCoverage(input: {
  sources: SourceInventory;
  inspections: readonly PurposeCoverageClaim[];
  traces: ReadonlyArray<{ reviewer: string; traces: readonly PurposeTrace[] }>;
  obligations: readonly PurposeObligation[];
  requireRanges: boolean;
  requiredPaths?: readonly string[];
  blockers: readonly ScopeCoverageBlock[];
}) {
  const { sources, inspections, traces, obligations, requireRanges, requiredPaths, blockers } = input;
  const inspection = measurePurposeCoverage(sources, inspections);
  const paths = requiredPaths && new Set(requiredPaths);
  const requiredRanges = requireRanges ? inspection.uncovered.filter(region => !paths || paths.has(region.path)) : [];
  const unresolved = purposeTraceCoverage(obligations, traces).filter(row => !row.checked_by.length);
  const ranges = requiredRanges.flatMap(region => {
    let rest = [region];
    for (const { assignment } of blockers) {
      if (assignment.kind !== "ranges") continue;
      for (const blocked of assignment.regions) rest = rest.flatMap(span =>
        !overlaps(span, blocked) ? [span] : [
          ...(span.start_line < blocked.start_line ? [{ ...span, end_line: blocked.start_line - 1 }] : []),
          ...(span.end_line > blocked.end_line ? [{ ...span, start_line: blocked.end_line + 1 }] : []),
        ]);
    }
    return rest;
  });
  const unblockedBehaviors = new Set(unresolved.filter(row => !row.mapping_limit && !blockers.some(
    item => item.assignment.kind === "behavior" && item.assignment.task.id === row.id,
  )).map(row => row.id));
  return {
    inspection, requiredRanges, unresolved, ranges,
    behaviors: obligations.filter(task => unblockedBehaviors.has(task.id)).flatMap(task => splitPurposePaths(task))
      .filter(task => task.nodes.length > 0 && task.nodes.every(node => node.regions.length > 0) &&
        !blockers.some(item => item.assignment.kind === "behavior" && item.assignment.task.id === task.id) &&
        !purposeTraceCoverage([task], traces)[0]!.checked_by.length),
  };
}

/** Bound the size of each handoff, not the audit. Repeated partials shrink source packets. */
export function assignResidualPurposeCoverage(
  residual: ReturnType<typeof residualPurposeCoverage>,
  prior: readonly ResidualAssignment[],
): ResidualAssignment[] {
  const tasks: ResidualAssignment[] = residual.behaviors.map(task => ({
    kind: "behavior", task, regions: task.nodes.flatMap(node => node.regions),
  }));
  for (const range of residual.ranges) {
    const attempts = prior.filter(item => item.kind === "ranges" &&
      item.regions.some(region => overlaps(region, range))).length;
    const size = Math.max(1, 256 >> Math.min(8, attempts));
    const start_line = range.start_line;
    tasks.push({ kind: "ranges", regions: [{ ...range, start_line, end_line: Math.min(range.end_line, start_line + size - 1) }] });
  }
  function visits(task: ResidualAssignment): number {
    return prior.filter(item => item.kind === "behavior" && task.kind === "behavior"
      ? item.task.id === task.task.id
      : item.kind === "ranges" && task.kind === "ranges" && item.regions.some(a => task.regions.some(b => overlaps(a, b)))).length;
  }
  // Consider untouched obligations before spending a further assignment on one.
  return tasks.map(task => ({ task, visits: visits(task) })).sort((a, b) => a.visits - b.visits)
    .slice(0, 8).map(item => item.task);
}

export const coverageBlockerText = ({ assignment, reason, stalled }: ScopeCoverageBlock): string =>
  (assignment.kind === "behavior" ? assignment.task.id : assignment.regions.map(sourceRegionLabel).join(", ")) +
  ": need " + reason.missing_observation + "; " + reason.prevented_by +
  (stalled ? "; retry when ready: " : "; no permitted alternative: ") + reason.alternative_unavailable_because;

export const sourceRegionLabel = (region: SourceRegion): string =>
  region.path + ":" + region.start_line + "-" + region.end_line;
