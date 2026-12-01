import { z } from "zod";
import type { CriticalFlow } from "../../shared/types/flows.js";
import type { PurposeMap } from "./purposePlanning.js";
import type { SourceRegion } from "./purposeCoverage.js";

const nonblank = z.string().trim().min(1);
const line = z.number().int().positive();
const index = z.number().int().nonnegative();
export const PurposeTraceSchema = z.strictObject({
  id: nonblank,
  status: z.enum(["checked", "unresolved"]),
  evidence: z.array(z.tuple([nonblank, nonblank, line, line]).describe("[node ID, repo-relative path, start line, end line]")),
  outcome: nonblank.describe("One concise statement of the actual outcome, or the unresolved gap."),
  path_receipts: z.array(z.tuple([
    index,
    nonblank,
    z.array(z.tuple([index, nonblank, line, line]).describe("[zero-based edge index, repo-relative path, start line, end line]")),
  ]).describe("[zero-based issued path index, concise observed outcome, edge evidence]")).optional(),
});
export type PurposeTrace = z.infer<typeof PurposeTraceSchema>;

export function purposeObligations(map: PurposeMap, critical: readonly CriticalFlow[]) {
  const nodes = new Map(map.nodes.map(node => [node.id, node]));
  const linked = new Set<string>();
  const known = new Set(critical.map(flow => flow.id));
  const mapped = new Map<string, NonNullable<PurposeMap["critical_traces"]>[number]>();
  for (const trace of map.critical_traces ?? []) {
    if (mapped.has(trace.flow_id)) throw new Error("Duplicate critical flow: " + trace.flow_id);
    if (!known.has(trace.flow_id) && !trace.additional_reason) throw new Error("Additional critical flow needs a reason: " + trace.flow_id);
    for (const path of trace.paths) {
      if (nodes.get(path[0]!)?.kind !== "start" || nodes.get(path.at(-1)!)?.kind !== "outcome"
        || new Set(path).size !== path.length || path.slice(1).some((to, i) => !map.edges.some(edge => edge.from === path[i] && edge.to === to))) {
        throw new Error("Critical trace must follow mapped edges from start to outcome: " + trace.flow_id);
      }
      path.forEach(id => linked.add(id));
    }
    if (!trace.paths.length && !trace.uncertainty) throw new Error("Unmapped critical flow needs explicit uncertainty: " + trace.flow_id);
    mapped.set(trace.flow_id, trace);
  }
  for (const flow of critical) {
    if (!mapped.has(flow.id)) throw new Error("Mapper must account for native critical flow: " + flow.id);
  }
  const packetNodes = (ids: readonly string[]) => [...new Set(ids)].map(id => {
    const node = nodes.get(id)!;
    return { id, purpose: node.purpose, regions: node.regions };
  });
  return [
    ...[...mapped.values()].map(trace => ({
      id: "flow:" + trace.flow_id, kind: "flow" as const,
      title: critical.find(flow => flow.id === trace.flow_id)?.name ?? trace.additional_reason!,
      paths: trace.paths, uncertainty: trace.uncertainty,
      transitions: map.edges.filter(edge => trace.paths.some(path =>
        path.slice(1).some((to, i) => path[i] === edge.from && to === edge.to))),
      nodes: packetNodes(trace.paths.flat()),
    })),
    ...map.nodes.filter(node => !linked.has(node.id)).map(node => ({
      id: "module:" + node.id, kind: "module" as const, title: node.purpose,
      paths: [], transitions: [], uncertainty: node.uncertainty, nodes: packetNodes([node.id]),
    })),
  ];
}
export type PurposeObligation = ReturnType<typeof purposeObligations>[number];

const overlaps = (a: SourceRegion, b: SourceRegion) => a.path === b.path &&
  a.start_line <= b.end_line && b.start_line <= a.end_line;

function isInspected(region: SourceRegion, inspected: readonly SourceRegion[]) {
  return region.end_line >= region.start_line
    && inspected.some(span => span.path === region.path && span.start_line <= region.start_line && span.end_line >= region.end_line);
}

export function validatePurposeTraces(obligations: readonly PurposeObligation[], traces: readonly PurposeTrace[],
  inspected: readonly SourceRegion[]): void {
  const seen = new Set<string>();
  for (const trace of traces) {
    const task = obligations.find(item => item.id === trace.id);
    if (!task || seen.has(trace.id)) throw new Error("Unknown or duplicate purpose trace: " + trace.id);
    seen.add(trace.id);
    if (trace.status === "checked" && task.kind === "flow" && !task.paths.length) {
      throw new Error("Unmapped critical flow cannot be checked: " + trace.id);
    }
    const anchored = new Set<string>();
    for (const [id, path, start_line, end_line] of trace.evidence) {
      const node = task.nodes.find(node => node.id === id);
      const region = { path, start_line, end_line };
      if (!node || !isInspected(region, inspected)) {
        throw new Error("Purpose trace needs an admitted inspected citation for " + trace.id);
      }
      if (!node.regions.length || node.regions.some(span => overlaps(span, region))) anchored.add(id);
    }
    const inspectedPaths = new Set<number>();
    for (const [pathIndex, , citations] of trace.path_receipts ?? []) {
      const pathNodes = task.paths[pathIndex];
      if (!pathNodes || inspectedPaths.has(pathIndex)) {
        throw new Error("Unknown or duplicate issued path receipt for " + trace.id + ": " + pathIndex);
      }
      inspectedPaths.add(pathIndex);
      const inspectedEdges = new Set<number>();
      for (const [edgeIndex, path, start_line, end_line] of citations) {
        const from = pathNodes[edgeIndex];
        const to = pathNodes[edgeIndex + 1];
        const region = { path, start_line, end_line };
        if (from === undefined || to === undefined || !isInspected(region, inspected)) {
          throw new Error("Purpose path edge needs an admitted inspected citation for " + trace.id + ": " + pathIndex + "/" + edgeIndex);
        }
        const endpoints = task.nodes.filter(node => node.id === from || node.id === to).flatMap(node => node.regions);
        if (endpoints.length && !endpoints.some(span => overlaps(span, region))) {
          throw new Error("Purpose path edge citation must anchor to a mapped endpoint for " + trace.id + ": " + pathIndex + "/" + edgeIndex);
        }
        inspectedEdges.add(edgeIndex);
      }
      if (trace.status === "checked" && inspectedEdges.size !== pathNodes.length - 1) {
        throw new Error("Checked purpose path needs evidence for every edge: " + trace.id + "/" + pathIndex);
      }
    }
    if (trace.status === "checked" && task.kind === "flow" && inspectedPaths.size !== task.paths.length) {
      throw new Error("Checked purpose flow needs a receipt for every issued path: " + trace.id);
    }
    if (trace.status === "checked" && (!task.nodes.length || anchored.size !== task.nodes.length)) {
      throw new Error("Checked purpose trace needs evidence for every node: " + trace.id);
    }
  }
}

export function purposeTraceCoverage(obligations: readonly PurposeObligation[], reviews: readonly {
  reviewer: string; traces: readonly PurposeTrace[];
}[]) {
  return obligations.map(task => ({
    id: task.id, kind: task.kind, title: task.title,
    ...(task.kind === "flow" && !task.paths.length ? { mapping_limit: task.uncertainty } : {}),
    checked_by: reviews.filter(review => review.traces.some(trace => trace.id === task.id && trace.status === "checked")).map(review => review.reviewer),
    unresolved: reviews.flatMap(review => review.traces.filter(trace => trace.id === task.id && trace.status === "unresolved")
      .map(trace => ({ reviewer: review.reviewer, reason: trace.outcome }))),
  }));
}

export function nearestPurposeLens(task: PurposeObligation, lenses: readonly { nodes: readonly string[]; primary_regions: readonly SourceRegion[] }[]) {
  const score = (lens: typeof lenses[number]) => task.nodes.reduce((sum, node) => sum + Number(
    lens.nodes.includes(node.id) || node.regions.some(region => lens.primary_regions.some(primary => overlaps(region, primary)))), 0);
  return lenses.reduce((best, lens, i) => score(lens) > score(lenses[best]!) ? i : best, 0);
}
