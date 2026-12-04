// sites-pinned: tests/purpose-coverage.test.mjs, tests/purpose-workflow.test.mjs
import { z } from "zod";
import { hashContent } from "../../shared/hash.js";
import { stableStringify } from "../../shared/stableStringify.js";
import { isCustomLensConfirmationCurrent, type IntentCheckpoint } from "../../shared/types/intentCheckpoint.js";
import { ReviewLensSchema, type ReviewLens } from "../../shared/types/reviewQuestion.js";
import { measurePurposeCoverage, type SourceInventory, type SourceRegion } from "./purposeCoverage.js";
import { questionLensSelectionIssue } from "./lensSelection.js";

const id = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const purposeLensId = z.union([id, z.string().regex(/^custom:[a-z0-9]+(?:-[a-z0-9]+)*$/)]);
const prose = z.string().trim().min(1);
const region = z.strictObject({
  path: z.string().min(1),
  start_line: z.number().int().positive(),
  end_line: z.number().int().positive(),
});

export const PurposeMapSchema = z.strictObject({
  goal: prose,
  evidence_limits: z.array(prose).optional().describe("Limits of the frozen evidence, not code nodes or review tasks."),
  nodes: z.array(z.strictObject({
    id,
    kind: z.enum(["start", "step", "decision", "outcome"]),
    purpose: prose,
    regions: z.array(region),
    uncertainty: prose.optional(),
  })).min(2),
  edges: z.array(z.strictObject({ from: id, to: id, when: prose })).min(1),
  critical_traces: z.array(z.strictObject({
    flow_id: prose,
    paths: z.array(z.array(id).min(2)),
    additional_reason: prose.optional(),
    uncertainty: prose.optional(),
  })).optional(),
});
export type PurposeMap = z.infer<typeof PurposeMapSchema>;

export const PurposePlanSchema = z.strictObject({
  blocking_boundary: prose.optional().describe("A disputed boundary that could prevent confirming an observable outcome."),
  lenses: z.array(z.strictObject({
    id: purposeLensId,
    purpose: prose,
    distinct_contribution: prose,
    nodes: z.array(id),
    primary_regions: z.array(region),
    inspect_regions: z.array(region),
    // The exact semantic text reviewed by the plan challenger.
    prompt: z.string().min(1).refine(value => value.trim().length > 0, "Prompt must not be blank"),
  })).min(1),
});
export type PurposePlan = z.infer<typeof PurposePlanSchema>;

/** Generated short IDs and explicit canonical IDs share the report namespace. */
export function canonicalPurposeLensId(id: string): ReviewLens {
  const canonical = ReviewLensSchema.safeParse(id);
  if (canonical.success) return canonical.data;
  const slug = id.replace(/[-_]+/g, "-").replace(/-$/u, "");
  return ReviewLensSchema.parse(`custom:${slug}${slug !== id ? "-" + hashContent(id, { length: 8 }) : ""}`);
}

type LensSelection = NonNullable<IntentCheckpoint["lens_selection"]>;
type CustomLensDefinition = NonNullable<LensSelection["custom"]>["definitions"][number];
export interface PurposeLensPolicy {
  include?: readonly string[];
  exclude: readonly string[];
  custom: readonly CustomLensDefinition[];
}

function customSourceRegion(ref: CustomLensDefinition["questions"][number]["source_refs"][number],
  sources: SourceInventory): SourceRegion {
  const source = Object.hasOwn(sources, ref.path) ? sources[ref.path] : undefined;
  if (source === undefined) throw new Error("Confirmed purpose lens refers to source outside the admitted snapshot: " + ref.path);
  const lines = source.length ? source.split("\n").length - Number(source.endsWith("\n")) : 0;
  const start_line = ref.start_line ?? 1;
  const end_line = ref.end_line ?? ref.start_line ?? lines;
  if (end_line > lines || end_line < start_line) throw new Error("Confirmed purpose lens has an invalid source range: " + ref.path);
  return { path: ref.path, start_line, end_line };
}

export function purposeLensPolicy(intent: IntentCheckpoint | undefined, sources: SourceInventory): PurposeLensPolicy {
  const selection = intent?.lens_selection;
  const issue = questionLensSelectionIssue(selection);
  if (issue) throw new Error(issue);
  const include = selection?.include;
  if (include?.length === 0) throw new Error("The confirmed lens list is empty. Stop at mechanical evidence or reconfirm lenses before purpose review.");
  const custom = (include ?? []).flatMap(lens => {
    if (!lens.startsWith("custom:")) return [];
    const definition = selection?.custom?.definitions.find(entry => entry.lens === lens);
    if (!definition || !isCustomLensConfirmationCurrent(selection?.custom?.answered_at, intent?.confirmed_at)) {
      throw new Error("Reconfirm the exact questions and source anchors for " + lens + " before purpose review.");
    }
    for (const question of definition.questions) for (const ref of question.source_refs) customSourceRegion(ref, sources);
    return [definition];
  });
  return { ...(include === undefined ? {} : { include: [...new Set(include)] }), exclude: selection?.exclude ?? [], custom };
}

function coversRange(regions: readonly SourceRegion[], ref: SourceRegion): boolean {
  let cursor = ref.start_line;
  for (const span of regions.filter(region => region.path === ref.path).sort((a, b) => a.start_line - b.start_line)) {
    if (span.start_line > cursor) break;
    cursor = Math.max(cursor, span.end_line + 1);
    if (cursor > ref.end_line) return true;
  }
  return false;
}

const customPartKey = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const PurposeCustomQuestionResultsSchema = z.array(z.strictObject({
  question_key: customPartKey,
  part_id: customPartKey,
  status: z.enum(["answered", "unresolved"]),
  outcome: prose,
  source_refs: z.array(region),
}));

/** Every explicitly approved part has its own bounded outcome; narrative is not a coverage receipt. */
export function validatePurposeCustomQuestionResults(
  definitions: readonly CustomLensDefinition[],
  results: z.infer<typeof PurposeCustomQuestionResultsSchema>,
  inspected: readonly SourceRegion[],
  sources: SourceInventory,
): void {
  const key = (question: string, part: string) => JSON.stringify([question, part]);
  const remaining = new Map(definitions.flatMap(({ questions }) => questions.flatMap(question => {
    const anchors = question.source_refs.map(ref => customSourceRegion(ref, sources));
    return question.parts.map(part => [key(question.key, part.part_id), anchors] as const);
  })));
  for (const result of results) {
    const id = key(result.question_key, result.part_id);
    const anchors = remaining.get(id);
    if (!anchors) throw new Error("Unknown or duplicate confirmed custom question part: " + id);
    remaining.delete(id);
    const cites = result.source_refs;
    if (cites.some(ref => ref.end_line < ref.start_line || !coversRange(inspected, ref))) {
      throw new Error("Confirmed custom question part must cite exactly inspected source: " + id);
    }
    if (result.status === "answered" && !cites.some(ref => anchors.some(anchor =>
      ref.path === anchor.path && ref.start_line <= anchor.end_line && anchor.start_line <= ref.end_line
    ))) {
      throw new Error("Answered custom question part must cite an issued source anchor: " + id);
    }
  }
  if (remaining.size) throw new Error("Missing confirmed custom question parts: " + [...remaining.keys()].join(", "));
}

export const PurposePlanChallengeSchema = z.strictObject({
  plan_digest: z.string().regex(/^[0-9a-f]{64}$/),
  verdict: z.enum(["accept", "revise"]),
  issues: z.array(prose),
}).refine(value => (value.verdict === "accept") === (value.issues.length === 0),
  "Acceptance must have no unresolved objections; revision must name them.");

export function purposeDigest(value: unknown): string {
  return hashContent(stableStringify(value));
}

function distinct(ids: readonly string[], subject: string): Set<string> {
  const set = new Set(ids);
  if (set.size !== ids.length) throw new Error("Duplicate " + subject);
  return set;
}

export function inspectPurposeMap(map: PurposeMap, sources: SourceInventory) {
  const ids = distinct(map.nodes.map(node => node.id), "purpose node ID");
  const starts = map.nodes.filter(node => node.kind === "start");
  const outcomes = map.nodes.filter(node => node.kind === "outcome");
  if (!starts.length || !outcomes.length) throw new Error("A purpose map needs a start and an outcome.");
  for (const edge of map.edges) {
    if (!ids.has(edge.from) || !ids.has(edge.to)) throw new Error("Purpose edge refers to an unknown node.");
  }
  const flood = (seeds: string[], reverse: boolean) => {
    const seen = new Set(seeds);
    const queue = [...seeds];
    const edges = new Map<string, string[]>();
    for (const edge of map.edges) {
      const [from, to] = reverse ? [edge.to, edge.from] : [edge.from, edge.to];
      const next = edges.get(from) ?? [];
      next.push(to);
      edges.set(from, next);
    }
    for (const current of queue) for (const next of edges.get(current) ?? []) {
      if (!seen.has(next)) { seen.add(next); queue.push(next); }
    }
    return seen;
  };
  const reachable = flood(starts.map(node => node.id), false);
  const leadsToOutcome = flood(outcomes.map(node => node.id), true);
  if (!outcomes.some(node => reachable.has(node.id))) throw new Error("No modeled start reaches an outcome.");
  for (const node of map.nodes) {
    if (!(reachable.has(node.id) && leadsToOutcome.has(node.id)) && !node.uncertainty) {
      throw new Error("Purpose node " + node.id + " needs a path from a start to an outcome, or explicit uncertainty.");
    }
  }
  // Overlap is fine in the semantic map; a different invariant applies to primary review ownership.
  return measurePurposeCoverage(sources, [{ owner: "map", regions: map.nodes.flatMap(node => node.regions) }]);
}

export function purposeMermaid(map: PurposeMap): string {
  // Escapes for Mermaid quoted labels, not HTML. Use generated IDs so a
  // semantic id cannot become a Mermaid keyword or inject diagram directives.
  const label = (value: string) => value.replace(/[&#"<>|\x00-\x1f]/gu, char => "#" + char.charCodeAt(0) + ";");
  const ids = new Map(map.nodes.map((node, index) => [node.id, "n" + index]));
  return ["flowchart LR",
    ...map.nodes.map(node => {
      const name = ids.get(node.id);
      const description = '"' + label(node.purpose) + '"';
      if (node.kind === "decision") return "  " + name + "{" + description + "}";
      if (node.kind === "start" || node.kind === "outcome") return "  " + name + "([" + description + "])";
      return "  " + name + "[" + description + "]";
    }),
    ...map.edges.map(edge => "  " + ids.get(edge.from) + ' -->|"' + label(edge.when) + '"| ' + ids.get(edge.to)),
    "",
  ].join("\n");
}

export function inspectPurposePlan(plan: PurposePlan, map: PurposeMap, sources: SourceInventory,
  policy: PurposeLensPolicy = { exclude: [], custom: [] }) {
  const effective = distinct(plan.lenses.map(lens => canonicalPurposeLensId(lens.id)), "canonical lens ID");
  const nodes = new Set(map.nodes.map(node => node.id));
  for (const lens of plan.lenses) {
    for (const node of lens.nodes) if (!nodes.has(node)) throw new Error("Lens " + lens.id + " references unknown node " + node);
  }
  const ownership = measurePurposeCoverage(sources, plan.lenses.map(lens => ({
    owner: lens.id, regions: lens.primary_regions,
  })));
  const expected = measurePurposeCoverage(sources, plan.lenses.map(lens => ({
    owner: lens.id, regions: [...lens.primary_regions, ...lens.inspect_regions],
  })));
  const lens_selection_issues: string[] = [];
  if (policy.include !== undefined) {
    for (const id of policy.include) {
      if (!effective.has(id)) lens_selection_issues.push("Include the confirmed lens " + id + ".");
    }
    for (const id of effective) {
      if (!policy.include.includes(id)) lens_selection_issues.push("Remove " + id + " (not in the confirmed exact list).");
    }
  }
  for (const id of effective) {
    if (policy.exclude.includes(id)) lens_selection_issues.push("Remove the explicitly excluded lens " + id + ".");
  }
  for (const definition of policy.custom) {
    const planned = plan.lenses.find(lens => canonicalPurposeLensId(lens.id) === definition.lens);
    if (!planned) continue;
    const scope = [...planned.primary_regions, ...planned.inspect_regions];
    for (const question of definition.questions) for (const ref of question.source_refs) {
      const required = customSourceRegion(ref, sources);
      if (!coversRange(scope, required)) lens_selection_issues.push(
        `${definition.lens} question ${question.key} requires assigned inspection of ${required.path}:${required.start_line}-${required.end_line}.`,
      );
    }
  }
  return {
    plan_digest: purposeDigest(plan),
    ownership,
    lens_selection_issues,
    leads: plan.lenses.map(lens => ({
      id: lens.id, authored_prompt_bytes: Buffer.byteLength(lens.prompt),
      expected_source_bytes: expected.owner_bytes[lens.id] ?? 0,
    })),
  };
}
