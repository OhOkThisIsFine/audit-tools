// sites-pinned: none - Test-suite reduction removed the bound test.
/**
 * Provider-neutral content-coherence decomposition.
 *
 * This module owns membership. Consumers may aggregate presentation metadata
 * over the returned components, but they must not split, merge, or reorder
 * those components.
 */

import { z } from "zod";

import { compareCodeUnits, uniqueSorted } from "../compareCodeUnits.js";
import { toPosixPath } from "../paths.js";
import { isRecord } from "../validation/basic.js";
import {
  buildAdjacency,
  louvain,
  modularityOfBase,
  type Partition,
} from "./modularity.js";

export const CONTENT_COHERENCE_SCORES = Object.freeze({
  call_import_reference_adjacency: 70,
  same_directory: 10,
  shared_critical_flow: 60,
  shared_file: 100,
  shared_semantic_tag_or_same_lens: 30,
  shared_unit: 80,
} as const);

export const CONTENT_COHERENCE_THRESHOLD = 60;

/**
 * Which pairs may join at all — the ONE policy axis of the shared core, never a
 * fork. Both draws share scoring, union-find, and canonical ordering;
 * this predicate permits a narrower candidate scan for findings; see also {@link ContentCoherencePolicy.refineAtModularityPeak}.
 *
 * - `weighted_score_threshold` — a pair joins when its summed evidence weight
 *   reaches {@link CONTENT_COHERENCE_THRESHOLD}. Disjunctive: four of the six
 *   classes clear 60 alone.
 * - `shared_file_and_same_lens` — a pair joins only when it shares a FILE **and**
 *   a lens. Measured on the promoted 2026-08-18 run (3,230 findings): the
 *   threshold rule left 99.97% of findings in a single component, and no
 *   class-COUNT variant fixed it, because `shared_unit`/`same_lens`/`same_directory`
 *   are near-vacuous partitions at audit scale. The conjunction bounds by
 *   STRUCTURE, not density — `same_lens` is a hard partition no edge may cross.
 */
export type ContentCoherenceEligibility =
  | "weighted_score_threshold"
  | "shared_file_and_same_lens";

/** The per-draw policy. Every difference between the draws lands here. */
export interface ContentCoherencePolicy {
  readonly eligibility: ContentCoherenceEligibility;
  /**
   * Refine each eligible-edge component at its modularity peak (below), so a
   * loose component splits at its own data-derived thin seam while a true clique
   * survives whole. No budget, ceiling, or size target participates.
   */
  readonly refineAtModularityPeak: boolean;
}

/**
 * The audit TASK draw. MEASURED 2026-09-10 and kept disjunctive — the collapse
 * that forced the findings draw onto the conjunction does not reproduce here,
 * and the reason is structural rather than lucky.
 *
 * The two draws read different item populations. A findings item is a FINDING,
 * so its `file_paths` are the files it implicates and `tags` are its lens: at
 * 3,230 findings the eligible graph is dense enough to union-find into one
 * component, and no class-COUNT variant fixed it. A task item is an audit TASK,
 * whose `unit_ids` are populated by construction — so `shared_unit`'s weight of
 * 80 clears the 60 threshold on its own and the UNIT PARTITION is a floor on
 * granularity: every task of a unit is in one component, and a component can only
 * grow past one unit through an explicit cross-unit relation. That is the whole
 * difference, and it is pinned as an invariant in
 * legacy tests/audit/partition-task-graph.test.ts.
 *
 * Measurement (a lap-local harness: the live repo's own tracked
 * files through the archived task planner → the historical task-affinity builder →
 * `buildContentCoherenceTrace`, then three further real repos):
 *
 * | repo                  | tasks | units | components | largest |
 * |-----------------------|-------|-------|------------|---------|
 * | audit-tools           |   197 |    47 |         47 |   10 (5.1%) |
 * | llm-relay             |   889 |   298 |        298 |    7 (0.8%) |
 * | codebase-memory-mcp   |   643 |   231 |        231 |    9 (1.4%) |
 * | Polar-CV-KAN          |    60 |    23 |         23 |    7 (11.7%) |
 * | friction-loop         |    26 |    12 |         10 |    6 (23.1%) |
 *
 * Components track units exactly, and the largest component is a single unit's
 * task count (or two small units joined by a cross-unit edge) — never a
 * repo-spanning blob. The worst case is the SMALLEST repo, where one shared file
 * between two 3-task units is 23% of the population by arithmetic alone; the
 * bound therefore is not "small in absolute terms" but "bounded by the unit
 * partition", which is what the test asserts. The findings draw's conjunction
 * would be wrong HERE for the same reason it is right THERE: `same_lens` is a
 * hard partition, so applying it to tasks would shatter every unit into
 * per-lens slivers and destroy the coupling the draw exists to preserve.
 */
export const TASK_DRAW_COHERENCE_POLICY: ContentCoherencePolicy = Object.freeze({
  eligibility: "weighted_score_threshold",
  refineAtModularityPeak: false,
});

/** The FINDINGS draw (work blocks + the findings deliverable). Owner cut, 2026-08-19. */
export const FINDINGS_DRAW_COHERENCE_POLICY: ContentCoherencePolicy = Object.freeze({
  eligibility: "shared_file_and_same_lens",
  refineAtModularityPeak: true,
});

/**
 * The canonical modularity resolution (γ). NOT a tuned knob and never to become
 * one: γ = 1 is the literature default, at which the trivial whole-component
 * partition scores exactly 0, so "did the split beat keeping the component
 * whole" is answered by the data alone.
 */
const MODULARITY_RESOLUTION = 1;

/**
 * Components at or below this size are handed back unrefined. A triviality
 * guard, not a size budget: modularity over one, two, or three nodes describes
 * noise rather than structure, and nothing downstream reads the number.
 */
const TRIVIAL_COMPONENT_SIZE = 3;

export type ContentCoherenceEvidence = {
  -readonly [Kind in keyof typeof CONTENT_COHERENCE_SCORES]: boolean;
};

export interface ContentCoherenceItem {
  id: string;
  file_paths: readonly string[];
  unit_ids: readonly string[];
  tags: readonly string[];
  critical_flow_ids?: readonly string[];
  annotations?: Readonly<Record<string, unknown>>;
}

export type ContentCoherenceRelationshipKind =
  | "shared_file"
  | "cross_lens_same_file"
  | "same_unit"
  | "call_adjacent"
  | "same_flow"
  | "same_lens"
  | "same_dir";

export interface ContentCoherenceRelationship {
  left: string;
  right: string;
  kind: ContentCoherenceRelationshipKind | string;
}

export interface ContentCoherenceInput {
  items: readonly ContentCoherenceItem[];
  relationships?: readonly ContentCoherenceRelationship[];
}

export interface NormalizedContentCoherenceItem {
  id: string;
  file_paths: string[];
  unit_ids: string[];
  tags: string[];
  critical_flow_ids?: string[];
}

/**
 * One eligible pair on the way to a component. MODULE-PRIVATE and deliberately
 * so: the pairwise layer is O(N²) intermediate scratch, never a payload.
 *
 * The trace used to return the whole pairwise layer (`pair_scores`,
 * `eligible_candidates`, `merge_trace`, `merge_decisions`). Nothing read them —
 * the only non-test reference copied them through a filter — and at 3,194
 * findings `pair_scores` alone reached 1.33 GB, exceeding V8's 512 MB string cap
 * inside `stableStringify` and wedging artifact hashing before any persist.
 * Keep this layer local; see the trace-shape contract test in
 * legacy tests/shared/content-coherence.test.ts.
 */
interface CoherenceCandidate {
  left: string;
  right: string;
  score: number;
}

export interface ContentCoherenceTrace {
  normalized_items: NormalizedContentCoherenceItem[];
  components: string[][];
}

export const NormalizedContentCoherenceItemSchema = z
  .object({
    id: z.string().min(1),
    file_paths: z.array(z.string()),
    unit_ids: z.array(z.string()),
    tags: z.array(z.string()),
    critical_flow_ids: z.array(z.string()).optional(),
  })
  .strict();

export const ContentCoherenceTraceSchema = z
  .object({
    normalized_items: z.array(NormalizedContentCoherenceItemSchema),
    components: z.array(z.array(z.string())),
  })
  .strict();

const RELATION_EVIDENCE: Readonly<
  Record<ContentCoherenceRelationshipKind, keyof ContentCoherenceEvidence>
> = Object.freeze({
  call_adjacent: "call_import_reference_adjacency",
  cross_lens_same_file: "shared_file",
  same_dir: "same_directory",
  same_flow: "shared_critical_flow",
  same_lens: "shared_semantic_tag_or_same_lens",
  same_unit: "shared_unit",
  shared_file: "shared_file",
});

function stableStrings(
  value: unknown,
  field: string,
  itemId: string,
  normalize: (entry: string) => string = (entry) => entry,
): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`Content-coherence item '${itemId}' ${field} must be an array.`);
  }
  const entries = value.map((entry, index) => {
    if (typeof entry !== "string") {
      throw new Error(
        `Content-coherence item '${itemId}' ${field}[${index}] must be a string.`,
      );
    }
    return normalize(entry);
  });
  return uniqueSorted(entries);
}

function validateAnnotations(value: unknown, itemId: string): void {
  if (value === undefined) return;
  if (!isRecord(value)) {
    throw new Error(
      `Content-coherence item '${itemId}' annotations must be an object.`,
    );
  }
  for (const [name, annotation] of Object.entries(value)) {
    if (typeof annotation === "number" && !Number.isFinite(annotation)) {
      throw new Error(
        `Content-coherence item '${itemId}' annotation '${name}' must be finite.`,
      );
    }
  }
}

function normalizeItems(value: unknown): NormalizedContentCoherenceItem[] {
  if (!Array.isArray(value)) {
    throw new Error("Content-coherence items must be an array.");
  }
  const ids = new Set<string>();
  const items = value.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new Error(`Content-coherence item at index ${index} must be an object.`);
    }
    if (typeof entry.id !== "string" || entry.id.length === 0) {
      throw new Error(`Content-coherence item at index ${index} has an empty id.`);
    }
    if (ids.has(entry.id)) {
      throw new Error(`Duplicate content-coherence item id '${entry.id}'.`);
    }
    ids.add(entry.id);
    validateAnnotations(entry.annotations, entry.id);
    const normalized: NormalizedContentCoherenceItem = {
      id: entry.id,
      file_paths: stableStrings(
        entry.file_paths,
        "file_paths",
        entry.id,
        toPosixPath,
      ),
      unit_ids: stableStrings(entry.unit_ids, "unit_ids", entry.id),
      tags: stableStrings(entry.tags, "tags", entry.id),
    };
    if (entry.critical_flow_ids !== undefined) {
      normalized.critical_flow_ids = stableStrings(
        entry.critical_flow_ids,
        "critical_flow_ids",
        entry.id,
      );
    }
    return normalized;
  });
  return items.sort((left, right) => compareCodeUnits(left.id, right.id));
}

// sites-pinned: none - Test-suite reduction removed the bound test.
function pairKey(left: string, right: string): string {
  return compareCodeUnits(left, right) <= 0 ? `${left}\u0000${right}` : `${right}\u0000${left}`;
}

function normalizeRelationshipEvidence(
  value: unknown,
  itemIds: ReadonlySet<string>,
): Map<string, Set<keyof ContentCoherenceEvidence>> {
  if (value === undefined) return new Map();
  if (!Array.isArray(value)) {
    throw new Error("Content-coherence relationships must be an array.");
  }
  const evidenceByPair = new Map<
    string,
    Set<keyof ContentCoherenceEvidence>
  >();
  for (const [index, entry] of value.entries()) {
    if (!isRecord(entry)) {
      throw new Error(
        `Content-coherence relationship at index ${index} must be an object.`,
      );
    }
    if (typeof entry.left !== "string" || typeof entry.right !== "string") {
      throw new Error(
        `Content-coherence relationship at index ${index} needs string endpoints.`,
      );
    }
    if (!itemIds.has(entry.left) || !itemIds.has(entry.right)) {
      throw new Error(
        `Content-coherence relationship has invalid endpoint '${entry.left}'/'${entry.right}'.`,
      );
    }
    if (entry.left === entry.right) {
      throw new Error(
        `Content-coherence relationship cannot self-reference '${entry.left}'.`,
      );
    }
    if (typeof entry.kind !== "string" || !(entry.kind in RELATION_EVIDENCE)) {
      throw new Error(
        `Unknown content-coherence relationship kind '${String(entry.kind)}'.`,
      );
    }
    const key = pairKey(entry.left, entry.right);
    const evidence = evidenceByPair.get(key) ?? new Set();
    evidence.add(
      RELATION_EVIDENCE[entry.kind as ContentCoherenceRelationshipKind],
    );
    evidenceByPair.set(key, evidence);
  }
  return evidenceByPair;
}

// sites-pinned: none - Test-suite reduction removed the bound test.
/** Invocation-local lookup scratch; normalized arrays remain the public trace. */
interface CoherenceEvidenceIndex {
  filePaths: ReadonlySet<string>;
  directories: ReadonlySet<string>;
  unitIds: ReadonlySet<string>;
  tags: ReadonlySet<string>;
  criticalFlowIds: ReadonlySet<string>;
}

function intersects(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  const smaller = left.size <= right.size ? left : right;
  const larger = smaller === left ? right : left;
  for (const entry of smaller) {
    if (larger.has(entry)) return true;
  }
  return false;
}

function parentDirectory(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

function indexEvidence(item: NormalizedContentCoherenceItem): CoherenceEvidenceIndex {
  return {
    filePaths: new Set(item.file_paths),
    directories: new Set(item.file_paths.map(parentDirectory)),
    unitIds: new Set(item.unit_ids),
    tags: new Set(item.tags),
    criticalFlowIds: new Set(item.critical_flow_ids ?? []),
  };
}

function directEvidence(
  left: CoherenceEvidenceIndex,
  right: CoherenceEvidenceIndex,
): ContentCoherenceEvidence {
  return {
    call_import_reference_adjacency: false,
    same_directory: intersects(left.directories, right.directories),
    shared_critical_flow: intersects(left.criticalFlowIds, right.criticalFlowIds),
    shared_file: intersects(left.filePaths, right.filePaths),
    shared_semantic_tag_or_same_lens: intersects(left.tags, right.tags),
    shared_unit: intersects(left.unitIds, right.unitIds),
  };
}

function scoreEvidence(evidence: ContentCoherenceEvidence): number {
  let score = 0;
  for (const [kind, weight] of Object.entries(CONTENT_COHERENCE_SCORES) as Array<
    [keyof ContentCoherenceEvidence, number]
  >) {
    if (evidence[kind]) score += weight;
  }
  return score;
}

/**
 * The two conjuncts of `shared_file_and_same_lens`, read from DIRECT evidence
 * only. `RELATION_EVIDENCE` maps `shared_file`/`cross_lens_same_file` onto the
 * file bit and `same_lens` onto the tag bit, so an unmasked predicate would let
 * a caller manufacture eligibility by passing those relationship kinds — the
 * lens partition would then hold only by call-site habit rather than by the
 * core. Relationship bits still raise the pair's SCORE, which is what
 * modularity refinement reads.
 */
interface DirectConjuncts {
  sharedFile: boolean;
  sameLens: boolean;
}

function isEligible(
  direct: DirectConjuncts,
  score: number,
  policy: ContentCoherencePolicy,
): boolean {
  return policy.eligibility === "shared_file_and_same_lens"
    ? direct.sharedFile && direct.sameLens
    : score >= CONTENT_COHERENCE_THRESHOLD;
}

/**
 * Split one eligible-edge component at its modularity PEAK, or hand it back
 * whole. The component's own eligible pairs are the weighted graph (edge weight =
 * the pair's evidence score), Louvain proposes a partition at the canonical γ,
 * and the proposal is accepted only when it scores strictly above keeping the
 * component whole. A component held together by one weak bridge splits there.
 * Nothing in the decision is a constant of any denomination.
 *
 * What survives whole is a UNIFORM-weight clique: with every edge equal, any cut
 * scores below the trivial partition, so it cannot be split. A clique whose
 * weights DIFFER can still split — six findings on one file and one lens but two
 * units weigh 220 within a unit and 140 across it, and that contrast alone beats
 * the whole. That is intended (the halves are genuinely less coupled), and the
 * shared file then surfaces as a seam between them rather than disappearing into
 * one block. "A clique stays whole" without the uniform qualifier is an
 * overclaim; the two cases are pinned separately in
 * legacy tests/shared/content-coherence.test.ts.
 */
function refineAtModularityPeak(
  members: readonly string[],
  candidates: readonly CoherenceCandidate[],
): string[][] {
  if (members.length <= TRIVIAL_COMPONENT_SIZE) return [[...members]];
  const graph = {
    nodes: [...members],
    edges: candidates.map((candidate) => ({
      a: candidate.left,
      b: candidate.right,
      weight: candidate.score,
    })),
  };
  const proposed = louvain(graph, MODULARITY_RESOLUTION);
  const whole: Partition = new Map(
    members.map((id) => [id, members[0] ?? id] as const),
  );
  // ONE adjacency built here, two partitions scored against it (`louvain` builds
  // its own internally). The comparison is byte-identical to `modularityOf`,
  // which is exactly this function behind one `buildAdjacency` call.
  const base = buildAdjacency(graph);
  if (
    modularityOfBase(base, proposed, MODULARITY_RESOLUTION) <=
    modularityOfBase(base, whole, MODULARITY_RESOLUTION)
  ) {
    return [[...members]];
  }
  const communities = new Map<string, string[]>();
  for (const member of members) {
    const community = proposed.get(member) ?? member;
    const group = communities.get(community) ?? [];
    group.push(member);
    communities.set(community, group);
  }
  return [...communities.values()];
}

function findRoot(parent: Map<string, string>, id: string): string {
  const lineage: string[] = [];
  let root = id;
  while (parent.get(root) !== root) {
    lineage.push(root);
    root = parent.get(root) ?? root;
  }
  for (const member of lineage) parent.set(member, root);
  return root;
}

/**
 * Enumerate direct shared-file AND shared-tag pairs without scoring unrelated
 * items. The posting list holds only earlier items; the per-item set prevents
 * scoring the same pair twice when it shares several files or tags.
 */
function visitFindingsCandidatePairs(
  items: readonly NormalizedContentCoherenceItem[],
  visit: (left: number, right: number) => void,
): void {
  const byFile = new Map<string, Map<string, number[]>>();
  for (const [right, item] of items.entries()) {
    const matched = item.file_paths.length > 1 || item.tags.length > 1 ? new Set<number>() : undefined;
    for (const file of item.file_paths) {
      let byTag = byFile.get(file);
      if (!byTag) byFile.set(file, byTag = new Map());
      for (const tag of item.tags) {
        let previous = byTag.get(tag);
        if (!previous) byTag.set(tag, previous = []);
        for (const left of previous) {
          if (matched) matched.add(left);
          else visit(left, right);
        }
        previous.push(right);
      }
    }
    if (matched) for (const left of matched) visit(left, right);
  }
}

/**
 * Build the complete canonical trace used by both audit and findings draws.
 *
 * `policy` is REQUIRED and has no default: a draw that forgot to declare its
 * eligibility would otherwise silently inherit the other draw's, which is
 * exactly the class of latent failure this project refuses to leave to a
 * caller's memory. Pass {@link TASK_DRAW_COHERENCE_POLICY} or
 * {@link FINDINGS_DRAW_COHERENCE_POLICY}.
 */
export function buildContentCoherenceTrace(
  input: ContentCoherenceInput | Record<string, unknown>,
  policy: ContentCoherencePolicy,
): ContentCoherenceTrace {
  if (!isRecord(input)) {
    throw new Error("Content-coherence input must be an object.");
  }
  const normalizedItems = normalizeItems(input.items);
  const itemIds = new Set(normalizedItems.map((item) => item.id));
  const relationshipEvidence = normalizeRelationshipEvidence(
    input.relationships,
    itemIds,
  );
  // sites-pinned: none - Test-suite reduction removed the bound test.
  // Index only after item and relationship validation, preserving first errors.
  // Each item's five sets and parent directories are built once per invocation.
  const evidenceIndexes = normalizedItems.map(indexEvidence);
  const eligibleCandidates: CoherenceCandidate[] = [];
  const scorePair = (leftIndex: number, rightIndex: number) => {
    const left = normalizedItems[leftIndex]!;
    const right = normalizedItems[rightIndex]!;
    const evidence = directEvidence(
      evidenceIndexes[leftIndex]!,
      evidenceIndexes[rightIndex]!,
    );
    // Captured BEFORE relationship evidence is folded in: the conjunctive
    // policy must read only what the items themselves assert.
    const direct: DirectConjuncts = {
      sharedFile: evidence.shared_file,
      sameLens: evidence.shared_semantic_tag_or_same_lens,
    };
    for (const kind of relationshipEvidence.get(pairKey(left.id, right.id)) ?? []) {
      evidence[kind] = true;
    }
    const score = scoreEvidence(evidence);
    if (!isEligible(direct, score, policy)) return;
    eligibleCandidates.push({ left: left.id, right: right.id, score });
  };
  if (policy.eligibility === "shared_file_and_same_lens") {
    visitFindingsCandidatePairs(normalizedItems, scorePair);
  } else {
    for (let left = 0; left < normalizedItems.length; left++) {
      for (let right = left + 1; right < normalizedItems.length; right++) scorePair(left, right);
    }
  }

  eligibleCandidates.sort((left, right) => {
    if (left.score !== right.score) return right.score - left.score;
    const leftDelta = compareCodeUnits(left.left, right.left);
    return leftDelta !== 0
      ? leftDelta
      : compareCodeUnits(left.right, right.right);
  });

  const parent = new Map(normalizedItems.map((item) => [item.id, item.id]));
  for (const candidate of eligibleCandidates) {
    const leftRoot = findRoot(parent, candidate.left);
    const rightRoot = findRoot(parent, candidate.right);
    if (leftRoot === rightRoot) continue;
    const root =
      compareCodeUnits(leftRoot, rightRoot) <= 0 ? leftRoot : rightRoot;
    const other = root === leftRoot ? rightRoot : leftRoot;
    parent.set(other, root);
  }

  const groups = new Map<string, string[]>();
  for (const item of normalizedItems) {
    const root = findRoot(parent, item.id);
    const members = groups.get(root) ?? [];
    members.push(item.id);
    groups.set(root, members);
  }
  // Bucket the eligible pairs by the component they ended up inside, so
  // refinement reads each component's own weighted evidence graph once.
  const candidatesByRoot = new Map<string, CoherenceCandidate[]>();
  if (policy.refineAtModularityPeak) {
    for (const candidate of eligibleCandidates) {
      const root = findRoot(parent, candidate.left);
      const bucket = candidatesByRoot.get(root) ?? [];
      bucket.push(candidate);
      candidatesByRoot.set(root, bucket);
    }
  }
  // Members arrive in id order (normalizeItems sorts), and refinement keeps that
  // order; the per-component sort below is the one stated order guarantee.
  const components = (
    policy.refineAtModularityPeak
      ? [...groups].flatMap(([root, members]) =>
          refineAtModularityPeak(members, candidatesByRoot.get(root) ?? []),
        )
      : [...groups.values()]
  )
    .map((members) => [...members].sort(compareCodeUnits))
    .sort((left, right) =>
      compareCodeUnits(left[0] ?? "", right[0] ?? ""),
    );

  return {
    normalized_items: normalizedItems,
    components,
  };
}
