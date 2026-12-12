// sites-pinned: tests/review-replay.test.mjs, tests/purpose-handoff-entry.test.mjs
// Offline experiment. Never consumes submissions or changes dispatch state.
import { resolve } from "node:path";
import { z } from "zod";
import { compareCodeUnits, contentSha256, readJsonFile, ReviewPlanSchema, stableStringify } from "audit-tools/shared";
import { RepoManifestSchema } from "../dist/audit/types.js";
import { repeatedOwnerBytes } from "../dist/audit/orchestrator/purposeCoverage.js";

export function uniqueIndex(rows, field) {
  const index = new Map();
  for (const row of rows) {
    const key = row[field];
    if (index.has(key)) throw new Error(`Duplicate ${field}: ${key}`);
    index.set(key, row);
  }
  return index;
}

// Mirror the frozen manifest pin in buildQuestionPlanArtifacts. The integration
// fixture runs that planner, so a change to the pin breaks replay visibly.
function frozenFiles(manifest, snapshot) {
  const files = uniqueIndex(manifest.files, "path");
  const source = [...files.keys()].sort(compareCodeUnits).map(path => {
    const { hash, size_bytes } = files.get(path);
    if (!Number.isSafeInteger(size_bytes) || size_bytes < 0) throw new Error(`Invalid size: ${path}`);
    return [path, hash ?? null, size_bytes];
  });
  if (contentSha256({ source, index: manifest.scope_index_key ?? null }) !== snapshot) {
    throw new Error("Review plan and repository manifest have different snapshots");
  }
  return files;
}

function sourcePaths(question, files, inventory) {
  const paths = new Set();
  for (const dep of question.source_dependencies) {
    if (dep.kind !== "source") continue;
    if (files.get(dep.key)?.hash !== dep.fingerprint) throw new Error(`Stale source: ${dep.key}`);
    paths.add(dep.key);
  }
  for (const id of question.inventory_item_ids) {
    const item = inventory.get(id);
    if (!item) throw new Error(`Unknown inventory item: ${id}`);
    for (const ref of [...item.source_refs, ...item.contract_refs]) {
      if (!paths.has(ref.path)) throw new Error(`Unbound inventory source: ${ref.path}`);
    }
  }
  return paths;
}

function pairedGroups(rows, inventory, signals) {
  const buckets = new Map();
  const groups = [];
  for (const row of rows) {
    const q = row.question;
    const item = inventory.get(q.inventory_item_ids[0]);
    if (q.inventory_item_ids.length !== 1 || item.kind !== "operation" || item.scope !== "in_scope" ||
        !["behavior", "tests"].includes(q.lens) || !row.paths.size || signals.has(q.question_id) ||
        q.evidence_dependencies.length || q.source_dependencies.some(dep => dep.kind === "evidence")) {
      groups.push([row]);
      continue;
    }
    const key = stableStringify([item.inventory_item_id, q.source_dependencies]);
    const bucket = buckets.get(key) ?? [];
    bucket.push(row);
    buckets.set(key, bucket);
  }
  for (const bucket of buckets.values()) {
    if (bucket.length === 2 && bucket[0].question.lens !== bucket[1].question.lens) groups.push(bucket);
    else for (const row of bucket) groups.push([row]);
  }
  return groups;
}

export function questionSummary(question) {
  return {
    question_id: question.question_id, revision_id: question.revision_id, lens: question.lens,
    part_ids: question.requested_parts.map(part => part.part_id),
  };
}

function measure(batches, files) {
  const seen = new Set();
  let total = 0;
  let repeated = 0;
  const groups = batches.map(batch => {
    // Each batch is a singleton or a pair with identical source dependencies.
    const paths = batch[0].paths;
    let bytes = 0;
    for (const path of paths) {
      const size = files.get(path).size_bytes;
      bytes += size;
      if (seen.has(path)) repeated += size;
      seen.add(path);
    }
    total += bytes;
    if (!Number.isSafeInteger(total)) throw new Error("Source byte total exceeds safe integer range");
    const questions = batch.map(row => questionSummary(row.question));
    return { questions, source_bytes: bytes };
  });
  return { groups, source_bytes: total, repeated_source_bytes: repeated };
}

export function replayReviewPlan(input, repo) {
  const plan = ReviewPlanSchema.parse(input);
  const files = frozenFiles(RepoManifestSchema.parse(repo), plan.snapshot_id);
  const inventory = uniqueIndex(plan.inventory, "inventory_item_id");
  const questions = uniqueIndex(plan.questions, "question_id");
  const signals = new Set(plan.signal_dispositions?.map(row => row.question_id));
  const pending = [];
  const skipped = [];
  for (const question_id of [...questions.keys()].sort(compareCodeUnits)) {
    const question = questions.get(question_id);
    if (question.snapshot_id !== plan.snapshot_id) throw new Error(`Stale question: ${question_id}`);
    const paths = sourcePaths(question, files, inventory);
    if (question.plan_status === "pending") pending.push({ question, paths });
    else skipped.push({ question_id, status: question.plan_status, reason: question.plan_reason });
  }
  const baseline = measure(pending.map(row => [row]), files);
  const shared = measure(pairedGroups(pending, inventory, signals), files);
  return {
    snapshot_id: plan.snapshot_id, basis: "full-file source dependencies per investigation",
    baseline, shared, avoided_source_bytes: baseline.source_bytes - shared.source_bytes,
    skipped, omissions: plan.omissions,
  };
}

const bytes = z.number().int().nonnegative();
const archiveSchema = z.object({
  snapshot: z.string().min(1),
  final_inspection: z.object({
    total_bytes: bytes, covered_bytes: bytes, owner_bytes: z.record(z.string(), bytes),
  }),
  purpose_trace_coverage: z.array(z.object({
    id: z.string().min(1), checked_by: z.array(z.string()),
    unresolved: z.array(z.object({ reviewer: z.string(), reason: z.string() })),
    remaining_paths: z.array(z.number().int().positive()).optional(),
    mapping_limit: z.string().optional(),
  })),
});

// Older archives gave all synthesis checks a single label that could also be a lens ID.
const legacySynthesis = z.object({
  inspection: z.object({ owner_bytes: z.object({ "synthesis-checks": bytes.optional() }) }).optional(),
  synthesis: z.object({ receipts: z.array(z.object({
    answer: z.object({ inspected: z.array(z.unknown()) }),
  })) }),
});

function distinguishableSynthesis(input) {
  const parsed = legacySynthesis.safeParse(input);
  if (!parsed.success) return false;
  const { inspection, synthesis } = parsed.data;
  const checks = synthesis.receipts.filter(({ answer }) => answer.inspected.length).length;
  return checks === 0 || (checks === 1 && inspection !== undefined && !inspection.owner_bytes["synthesis-checks"]);
}

// Repeated reads within a single assignment are invisible here.
export function summarizePurposeArchive(input) {
  const { snapshot, final_inspection: inspection, purpose_trace_coverage: traces } = archiveSchema.parse(input);
  uniqueIndex(traces, "id");
  const repeated = repeatedOwnerBytes(inspection);
  // Earlier writers replayed challengers as numbered support owners alongside
  // genuine follow-ups. Without a trustworthy mapping, do not guess a total.
  const owners = Object.keys(inspection.owner_bytes);
  const warnings = [];
  if (owners.some(owner => owner.startsWith("challenge:")) && owners.some(owner => /^support:\d+$/.test(owner))) {
    warnings.push("Legacy support owners may duplicate challenger inspections.");
  }
  if (inspection.owner_bytes["synthesis-checks"] && !owners.some(owner => owner.startsWith("synthesis:")) &&
      !distinguishableSynthesis(input)) {
    warnings.push("Legacy synthesis counts may combine independent inspections.");
  }
  const covered = inspection.covered_bytes;
  return {
    snapshot_id: snapshot, basis: "declared normalized UTF-8 inspection across review assignments",
    covered_bytes: covered, uncovered_bytes: inspection.total_bytes - covered,
    owner_bytes: inspection.owner_bytes, repeated_owner_bytes: warnings.length ? null : repeated,
    ...(warnings.length ? { accounting_warning: warnings.join(" ") } : {}),
    total_traces: traces.length,
    unchecked: traces.filter(row => !row.checked_by.length).map(row => row.id),
    open_questions: traces.filter(row => row.unresolved.length || row.remaining_paths?.length || row.mapping_limit),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const args = process.argv.slice(2);
  if (args.length !== 2) throw new Error("Usage: node scripts/review-replay.mjs review_plan.json repo_manifest.json | --purpose archive.json");
  const summary = args[0] === "--purpose" ? summarizePurposeArchive(await readJsonFile(args[1]))
    : replayReviewPlan(...await Promise.all([readJsonFile(args[0]), readJsonFile(args[1])]));
  console.log(JSON.stringify(summary, null, 2));
}
