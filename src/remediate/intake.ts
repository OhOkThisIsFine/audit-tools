import { FindingSelectionSchema } from "./intakeSelection.js";
// sites-pinned: none - Test-suite reduction removed the bound test.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  writeJsonFile,
  writeTextFile,
  type ProjectFacts,
  IntentFiltersSchema,
  readOptionalJsonFile,
  readOptionalTextFile,
  isRecord,
} from "audit-tools/shared";
import { errorMessage } from "../shared/io/json.js";

export const INTAKE_SOURCE_MANIFEST_SCHEMA_VERSION =
  "remediate-code-intake-source-manifest/v1alpha1" as const;

// v1alpha2: the summary is the ONE intake file the host writes. It gained the
// brief's facts (`source_summary`, `acceptance_criteria`) and the confirmation
// proposal's (`scope_summary`, `intent_summary`, `filters`,
// `intent_interpretation`); the tool renders `remediation-brief.md` from it and
// the confirm step builds its proposal from it. A v1alpha1 file is refused by
// name, and synthesize_intake comes back to rewrite it.
export const INTAKE_SUMMARY_SCHEMA_VERSION =
  "remediate-code-intake-summary/v1alpha2" as const;

export const INTAKE_CLARIFICATION_SCHEMA_VERSION =
  "remediate-code-intake-clarifications/v1alpha1" as const;

// The source manifest is TOOL-ONLY: the resolver writes it from `--input` and
// `--guidance-file`, and no prompt asks the host to write it. So the schema is
// `.strict()` — an extra or wrong-shaped field is a hand edit, and a hand edit
// is refused on read with a named reason rather than trusted.
const IntakeSourceSchema = z
  .object({
    type: z.enum(["document", "conversation", "structured_audit"]),
    path: z.string().min(1),
    label: z.string().optional(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  })
  .strict();
export type IntakeSource = z.infer<typeof IntakeSourceSchema>;

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
export const DiscoveredInputBindingSchema = z.object({
  path: z.string().min(1),
  sha256: digestSchema,
  publication_sha256: digestSchema.optional(),
}).strict();
export type DiscoveredInputBinding = z.infer<typeof DiscoveredInputBindingSchema>;
export type VerifiedDiscoveredInput = DiscoveredInputBinding & { bytes: Buffer };

const IntakeSourceManifestSchema = z
  .object({
    schema_version: z.literal(INTAKE_SOURCE_MANIFEST_SCHEMA_VERSION),
    created_from: z.enum(["input", "default_candidates", "conversation", "mixed"]),
    sources: z.array(IntakeSourceSchema).min(1),
    discovered_input: DiscoveredInputBindingSchema.optional(),
    finding_selection: z.object({
      criteria: FindingSelectionSchema,
      source_path: z.string().min(1),
      source_hash: z.string().min(1),
      projected_path: z.string().min(1),
      selected_count: z.number().int().nonnegative(),
    }).strict().optional(),
  })
  .strict();
export type IntakeSourceManifest = z.infer<typeof IntakeSourceManifestSchema>;

/** The dotted path of a zod issue, or `(root)` for the whole value. */
function zodIssuePath(issue: z.ZodIssue): string {
  return issue.path.length > 0 ? issue.path.join(".") : "(root)";
}

/**
 * Read `intake/source-manifest.json`: undefined when absent, the manifest when
 * it matches {@link IntakeSourceManifestSchema}, and a THROW naming each bad
 * field otherwise. The throw becomes a blocked step through
 * `runWithBlockedStepBackstop`, exactly as {@link validateIntakeSummary} does,
 * and it tells the host how to recover: delete the file and re-run with the
 * flags, which rewrite it.
 */
export async function readSourceManifest(
  path: string,
): Promise<IntakeSourceManifest | undefined> {
  const raw = await readOptionalJsonFile<unknown>(path);
  if (raw === undefined) return undefined;
  const parsed = IntakeSourceManifestSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${zodIssuePath(issue)}: ${issue.message}`)
      .join("; ");
    throw new Error(
      `Malformed intake source manifest at ${path}: ${issues}. The tool writes this ` +
        "file; do not write it by hand. Delete it and re-run next-step with " +
        "`--input <path>` (repeat it for each document) and/or `--guidance-file <path>`.",
    );
  }
  return parsed.data;
}

// Zod is the single source for shape + type here (matching the repo-wide
// zod-single-source convention, e.g. RemediationBlockSchema in
// src/remediate/state/types.ts) rather than a hand-written interface kept in
// lockstep with a second, independent runtime check. Deliberately NOT
// `.strict()`: intake-summary.json is HOST-AUTHORED (the LLM-produced artifact
// synthesizeIntakePrompt's template asks for), the same trust tier as the
// auditor's `Finding` contract (FindingSchema, also non-strict) — an unknown
// extra field is not the defect class this validates; a wrong-shaped KNOWN
// field is (CP-NODE-2 invariants[11]).
export const IntakeOpenQuestionSchema = z.object({
  id: z.string(),
  question: z.string(),
  category: z.string().optional(),
  blocking: z.boolean().optional(),
});
export type IntakeOpenQuestion = z.infer<typeof IntakeOpenQuestionSchema>;

export const IntakeSummarySchema = z.object({
  schema_version: z.literal(INTAKE_SUMMARY_SCHEMA_VERSION),
  ready: z.boolean(),
  source_type: z.enum(["structured_audit", "documents", "conversation", "mixed"]),
  goals: z.array(z.string()),
  non_goals: z.array(z.string()),
  constraints: z.array(z.string()),
  affected_files: z.array(
    z.object({ path: z.string(), reason: z.string().optional() }),
  ),
  open_questions: z.array(IntakeOpenQuestionSchema),
  /** What the sources ask for, in two or three sentences. */
  source_summary: z.string(),
  /** Observable results that show the goals are met. */
  acceptance_criteria: z.array(z.string()),
  /** The confirmation proposal: the files and areas in scope. */
  scope_summary: z.string(),
  /** The confirmation proposal: the purpose of this run. */
  intent_summary: z.string(),
  /** The confirmation proposal: the finding filters (the checkpoint's shape). */
  filters: IntentFiltersSchema,
  /** How the host read an intent a conversation source states in free words. */
  intent_interpretation: z.string().optional(),
});
export type IntakeSummary = z.infer<typeof IntakeSummarySchema>;

/**
 * Validate a raw parsed `intake-summary.json` payload against
 * {@link IntakeSummarySchema}: the summary, or the refusal naming each bad
 * field — the read-time refusal for CP-NODE-2 invariants[11]'s 'unvalidated
 * intake artifacts' defect class. Before it, a structurally malformed summary —
 * e.g. `ready: "yes"` (a truthy STRING, so `Boolean(summary.ready)` accepted
 * it) or a non-array `goals` — was trusted verbatim. A refused summary is never
 * read as a summary: `resolveIntakeStep` re-issues synthesize_intake with the
 * refusal named, so the host rewrites the file the step asked for.
 */
export function validateIntakeSummary(
  raw: unknown,
): { summary: IntakeSummary } | { refusal: string } {
  const parsed = IntakeSummarySchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `\`${zodIssuePath(issue)}\`: ${issue.message}`)
      .join("; ");
    return { refusal: `The previous intake summary was refused: ${issues}.` };
  }
  return { summary: parsed.data };
}

/**
 * Render `remediation-brief.md` from the summary — the human render of the one
 * intake file the host writes (JSON is the source of truth). The brief used to
 * be a second host-authored file restating the summary, so the two could
 * disagree, and each consumer read only one of them.
 */
export function renderRemediationBrief(summary: IntakeSummary): string {
  const list = (items: readonly string[]): string =>
    items.length > 0 ? items.map((item) => `- ${item}`).join("\n") : "- None";
  const files = summary.affected_files.map((file) =>
    file.reason ? `\`${file.path}\` — ${file.reason}` : `\`${file.path}\``,
  );
  const questions = summary.open_questions.map(
    (q) => `**${q.id}**${q.blocking === true ? " (blocking)" : ""}: ${q.question}`,
  );
  return [
    "# Remediation Brief",
    "",
    "## Source Summary",
    "",
    summary.source_summary,
    "",
    "## Scope",
    "",
    summary.scope_summary,
    "",
    "## Intent",
    "",
    summary.intent_summary,
    "",
    "## Goals",
    "",
    list(summary.goals),
    "",
    "## Non-Goals",
    "",
    list(summary.non_goals),
    "",
    "## Constraints",
    "",
    list(summary.constraints),
    "",
    "## Affected Files",
    "",
    list(files),
    "",
    "## Acceptance Criteria",
    "",
    list(summary.acceptance_criteria),
    "",
    "## Open Questions",
    "",
    list(questions),
    "",
  ].join("\n");
}

/** Write the rendered brief, only when its content changed. */
export async function writeRemediationBrief(
  artifactsDir: string,
  summary: IntakeSummary,
): Promise<void> {
  const path = intakePaths(artifactsDir).brief;
  const content = renderRemediationBrief(summary);
  if ((await readOptionalTextFile(path)) === content) return;
  await writeTextFile(path, content);
}

export interface IntakePaths {
  dir: string;
  sourceManifest: string;
  discoveredInputOffer: string;
  discoveredInputAck: string;
  discoveredInputSnapshots: string;
  conversationStart: string;
  summary: string;
  clarificationResolution: string;
  brief: string;
  extractedPlan: string;
  intentCheckpoint: string;
  findingsDigest: string;
  findingEnumeration: string;
  riskSignal: string;
  projectFacts: string;
}

export function intakePaths(artifactsDir: string): IntakePaths {
  const dir = join(artifactsDir, "intake");
  return {
    dir,
    sourceManifest: join(dir, "source-manifest.json"),
    discoveredInputOffer: join(dir, "discovered-input-offer.json"),
    discoveredInputAck: join(artifactsDir, "confirm_auto_discovered_input_ack.json"),
    discoveredInputSnapshots: join(dir, "discovered-input"),
    conversationStart: join(dir, "conversation-start.md"),
    summary: join(dir, "intake-summary.json"),
    clarificationResolution: join(dir, "intake-clarifications.json"),
    brief: join(dir, "remediation-brief.md"),
    extractedPlan: join(artifactsDir, "extracted-plan.json"),
    intentCheckpoint: join(artifactsDir, "intent_checkpoint.json"),
    findingsDigest: join(dir, "findings-digest.json"),
    findingEnumeration: join(dir, "finding-enumeration.json"),
    riskSignal: join(dir, "risk-signal.json"),
    projectFacts: join(dir, "project-facts.json"),
  };
}

/**
 * The project facts the confirm step detected — project type, candidate
 * closing actions and the signals behind them (owner decision
 * 92b0e2dd7cfdc06d). Detection spawns git, and planning is
 * backend-independent by contract (it spawns nothing), so the confirm step
 * persists what it detected and planning READS it; a run whose facts were
 * never persisted plans on `neutralProjectFacts()`.
 */
export const PROJECT_FACTS_SCHEMA_VERSION = "remediate-code-project-facts/v1alpha1";

export interface PersistedProjectFacts extends ProjectFacts {
  schema_version: typeof PROJECT_FACTS_SCHEMA_VERSION;
}

export async function writeProjectFacts(artifactsDir: string, facts: ProjectFacts): Promise<void> {
  const persisted: PersistedProjectFacts = { schema_version: PROJECT_FACTS_SCHEMA_VERSION, ...facts };
  await writeJsonFile(intakePaths(artifactsDir).projectFacts, persisted);
}

/** The persisted facts, or null when absent or written under another schema version. */
export async function readProjectFacts(artifactsDir: string): Promise<ProjectFacts | null> {
  const raw = await readOptionalJsonFile<PersistedProjectFacts>(intakePaths(artifactsDir).projectFacts);
  if (!raw || raw.schema_version !== PROJECT_FACTS_SCHEMA_VERSION) return null;
  const { schema_version: _version, ...facts } = raw;
  return facts;
}

/**
 * Build a document source manifest from an ordered list of input paths.
 *
 * The paths are the first-wins-deduped UNION of every supplied `--input` (the
 * CLI accumulates repeats into a string[]): duplicates that resolve to the same
 * absolute path collapse to their first occurrence, preserving input order, and
 * the surviving sources get order-stable `input-NN` labels (01, 02, …). Dedup is
 * keyed on the resolved absolute path so `./a.md` and `a.md` (same file) are one
 * source, while distinct files stay distinct.
 */
export function buildDocumentSourceManifest(
  paths: string[],
  createdFrom: IntakeSourceManifest["created_from"],
): IntakeSourceManifest {
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const path of paths) {
    const key = resolve(path);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(path);
  }
  return {
    schema_version: INTAKE_SOURCE_MANIFEST_SCHEMA_VERSION,
    created_from: createdFrom,
    sources: deduped.map((path, index) => ({
      type: "document",
      path,
      label: `input-${String(index + 1).padStart(2, "0")}`,
    })),
  };
}

export function buildStructuredAuditSourceManifest(
  path: string,
  createdFrom: IntakeSourceManifest["created_from"],
): IntakeSourceManifest {
  return {
    schema_version: INTAKE_SOURCE_MANIFEST_SCHEMA_VERSION,
    created_from: createdFrom,
    sources: [
      {
        type: "structured_audit",
        path,
        label: "audit-findings",
      },
    ],
  };
}

export function buildConversationSourceManifest(
  conversationPath: string,
): IntakeSourceManifest {
  return {
    schema_version: INTAKE_SOURCE_MANIFEST_SCHEMA_VERSION,
    created_from: "conversation",
    sources: [
      {
        type: "conversation",
        path: conversationPath,
        label: "conversation-start",
      },
    ],
  };
}

/**
 * Build the manifest for a run supplied with BOTH `--input` and `--guidance-file`:
 * the input manifest's sources plus the conversation-start guidance doc. Precedence
 * may order sources, never evict one — the guidance file must be listed or the
 * synthesize_intake worker ("read only the listed source files") never sees it.
 */
export function buildMixedSourceManifest(
  inputSourceManifest: IntakeSourceManifest,
  conversationPath: string,
): IntakeSourceManifest {
  return {
    schema_version: INTAKE_SOURCE_MANIFEST_SCHEMA_VERSION,
    created_from: "mixed",
    ...(inputSourceManifest.finding_selection ? { finding_selection: inputSourceManifest.finding_selection } : {}),
    sources: [
      ...inputSourceManifest.sources,
      {
        type: "conversation",
        path: conversationPath,
        label: "conversation-start",
      },
    ],
  };
}

/**
 * True when a manifest's source set was fixed by an explicit `--input` — alone
 * (`"input"`) or alongside a guidance file (`"mixed"`). Input-bound manifests are
 * user-chosen: a bare next-step must never re-derive them from default candidates,
 * and re-passing the same `--input` must resume rather than conflict.
 */
export function manifestIsInputBound(manifest: IntakeSourceManifest): boolean {
  return manifest.created_from === "input" || manifest.created_from === "mixed";
}

export function sourceManifestsEquivalent(
  a: IntakeSourceManifest | undefined,
  b: IntakeSourceManifest | undefined,
): boolean {
  if (!a || !b) return false;
  if (a.sources.length !== b.sources.length) return false;
  if (a.discovered_input?.path !== b.discovered_input?.path ||
      a.discovered_input?.sha256 !== b.discovered_input?.sha256 ||
      a.discovered_input?.publication_sha256 !== b.discovered_input?.publication_sha256) return false;
  if (JSON.stringify(a.finding_selection) !== JSON.stringify(b.finding_selection)) return false;
  return a.sources.every((source, index) => {
    const other = b.sources[index];
    return source.type === other.type && source.path === other.path && source.sha256 === other.sha256;
  });
}

export function resolveManifestSources(
  root: string,
  manifest: IntakeSourceManifest,
  sourceReads?: ReadonlyMap<string, Buffer>,
): {
  resolved: IntakeSource[];
  missing: IntakeSource[];
} {
  const resolved: IntakeSource[] = [];
  const missing: IntakeSource[] = [];

  for (const source of manifest.sources) {
    const selectedPath = source.type === "structured_audit" &&
      source.path === manifest.finding_selection?.source_path
      ? manifest.finding_selection.projected_path : source.path;
    const absolutePath = resolve(root, selectedPath);
    const normalized = { ...source, path: absolutePath };
    if (sourceReads?.has(absolutePath) || existsSync(absolutePath)) {
      resolved.push(normalized);
    } else {
      missing.push(normalized);
    }
  }

  return { resolved, missing };
}

export function blockingIntakeQuestions(
  summary: IntakeSummary | undefined,
): IntakeOpenQuestion[] {
  // INV-remediate-state-06: a question is blocking only when blocking===true.
  // The old `!== false` treated undefined as blocking; this pins the intended
  // semantics so a question with no explicit blocking field is NON-blocking.
  return (summary?.open_questions ?? []).filter(
    (question) => question.blocking === true,
  );
}

/**
 * Reconcile an intake summary against the clarification file that answers its
 * open questions — the mechanical form of "resolved at the checkpoint is
 * resolved everywhere" (open-bugs: answering an intake question did not clear
 * `open_questions`).
 *
 * The defect was a split authority, not a missing check: the host answered in
 * `intake-clarifications.json` (the file the tool's own step names), while
 * `decideNextStep` gated on `intake-summary.json`'s `open_questions[]`. The two
 * could only agree if the host ALSO hand-edited the summary — a workflow that
 * depended on the host remembering, which is exactly the latent failure mode the
 * tool must not have. So the answer file is applied HERE, at the single read
 * every consumer already goes through (`readIntakeArtifacts`), rather than at
 * each gate: the reconcile cannot be skipped by a consumer that forgot to ask.
 *
 * `answered` is the resolution's ids that actually carry a decision. A blank
 * answer is not one: `validateClarificationResolution` refuses the file that
 * holds it, and this read must not clear a blocking question on a
 * whitespace-only string before that refusal runs.
 *
 * Pure and idempotent, and it never invents a `ready`: it removes resolved
 * questions and leaves `ready` exactly as authored. A run whose only blocking
 * question is now answered still becomes unusable if the host left `ready:
 * false` — that stays the author's claim about completeness, and the
 * `ready:false` path already re-issues synthesize_intake.
 *
 * The RESOLVED questions are returned rather than merely dropped, because a
 * second read of the same tree (the loader re-passes the same files every
 * next-step) must still recognize an answer naming a question this pass removed
 * — see the resolver's id-join.
 */
export function reconcileIntakeQuestions(
  summary: IntakeSummary | undefined,
  resolution: unknown,
): { summary: IntakeSummary | undefined; resolvedQuestions: IntakeOpenQuestion[] } {
  if (!summary) return { summary, resolvedQuestions: [] };
  const answered = new Set<string>();
  if (isRecord(resolution) && Array.isArray(resolution.answers)) {
    for (const answer of resolution.answers as unknown[]) {
      if (!isRecord(answer)) continue;
      const id = answer.question_id;
      const text = answer.answer;
      if (
        typeof id === "string" &&
        id.length > 0 &&
        typeof text === "string" &&
        text.trim().length > 0
      ) {
        answered.add(id);
      }
    }
  }
  if (answered.size === 0) return { summary, resolvedQuestions: [] };
  const resolvedQuestions = summary.open_questions.filter((question) =>
    answered.has(question.id),
  );
  if (resolvedQuestions.length === 0) return { summary, resolvedQuestions: [] };
  return {
    summary: {
      ...summary,
      open_questions: summary.open_questions.filter(
        (question) => !answered.has(question.id),
      ),
    },
    resolvedQuestions,
  };
}

export function intakeSummaryContentErrors(summary: IntakeSummary): string[] {
  if (!summary.ready) return [];
  const errors: string[] = [];
  if (summary.goals.length === 0) errors.push("goals must be non-empty");
  // structured_audit sources carry affected_files per finding, so an empty top-level
  // affected_files list is valid for that source type. Only require it for document-based intake.
  if (summary.source_type !== "structured_audit" && summary.affected_files.length === 0) {
    errors.push("affected_files must be non-empty");
  }
  return errors;
}

export function isIntakeReady(summary: IntakeSummary | undefined): boolean {
  return (
    Boolean(summary?.ready) &&
    blockingIntakeQuestions(summary).length === 0 &&
    (summary ? intakeSummaryContentErrors(summary).length === 0 : true)
  );
}

export interface ClarificationValidationResult {
  valid: boolean;
  errors: string[];
}

/**
 * Validate the `intake-clarifications.json` file against the IntakeClarifications
 * schema. Returns valid=true when the file is well-formed and addresses at least
 * one blocking question (if blocking questions exist). Returns valid=false with
 * error details when the resolution is malformed or fails to address blocking
 * questions.
 */
export function validateClarificationResolution(
  resolution: unknown,
  blockingQuestions: IntakeOpenQuestion[],
  allQuestions?: IntakeOpenQuestion[],
): ClarificationValidationResult {
  const errors: string[] = [];

  if (!isRecord(resolution)) {
    errors.push("clarification resolution must be a JSON object");
    return { valid: false, errors };
  }

  if (!Array.isArray(resolution.answers)) {
    errors.push("clarification resolution must have an 'answers' array");
    return { valid: false, errors };
  }

  const answers = resolution.answers as unknown[];
  for (let i = 0; i < answers.length; i++) {
    const answer = answers[i];
    if (!isRecord(answer)) {
      errors.push(`answers[${i}] must be an object`);
      continue;
    }
    if (typeof answer.question_id !== "string" || !answer.question_id) {
      errors.push(`answers[${i}] is missing required field 'question_id'`);
    } else if (allQuestions) {
      // Uniform id-join contract: an answer naming an unknown question_id is an
      // ERROR, never silently ignored — a typo'd id would otherwise drop the
      // user's answer while the blocking question it meant stays unanswered.
      const knownIds = new Set(allQuestions.map((q) => q.id));
      if (!knownIds.has(answer.question_id)) {
        errors.push(
          `answers[${i}].question_id "${answer.question_id}" matches no open question. ` +
            `Valid ids: ${[...knownIds].join(", ")}.`,
        );
      }
    }
    if (typeof answer.answer !== "string") {
      errors.push(`answers[${i}] is missing required field 'answer'`);
    } else if (answer.answer.trim().length === 0) {
      // A blank answer decides nothing (reconcileIntakeQuestions does not count
      // it), so accepting the file would re-ask the same question with no reason
      // given. Refuse it by name instead.
      errors.push(`answers[${i}].answer is blank — write the user's answer`);
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  // Check that at least one blocking question is addressed
  if (blockingQuestions.length > 0) {
    const answeredIds = new Set(
      answers
        .filter(isRecord)
        .map((a) => a.question_id)
        .filter((id): id is string => typeof id === "string"),
    );
    const blockingIds = blockingQuestions.map((q) => q.id);
    const addressedBlocking = blockingIds.filter((id) => answeredIds.has(id));
    if (addressedBlocking.length === 0) {
      errors.push(
        `answers address none of the blocking question ids: ${blockingIds.join(", ")}`,
      );
      return { valid: false, errors };
    }
  }

  return { valid: true, errors: [] };
}

export async function readIntakeArtifacts(
  artifactsDir: string,
): Promise<{
  manifest?: IntakeSourceManifest;
  conversationStart?: string;
  summary?: IntakeSummary;
  /**
   * The `open_questions` entries this read REMOVED from `summary` because the
   * clarification resolution answered them, so a caller validating that file can
   * still recognize an id the reconciliation just cleared — otherwise a re-run
   * carrying an already-applied answer would be refused for naming an "unknown"
   * id, and the run would be stuck on a question it had already answered.
   */
  resolvedQuestions: IntakeOpenQuestion[];
  clarificationResolution?: unknown;
  /**
   * Set when `intake-summary.json` is present but refused (not JSON, or not
   * the {@link IntakeSummarySchema} shape): `summary` is then absent, and the
   * reason names each problem.
   */
  summaryRefusal?: string;
}> {
  const paths = intakePaths(artifactsDir);
  let rawSummary: unknown;
  let summaryRefusal: string | undefined;
  try {
    rawSummary = await readOptionalJsonFile<unknown>(paths.summary);
  } catch (error) {
    summaryRefusal =
      `The previous intake summary is not valid JSON (${errorMessage(error)}).`;
  }
  const validated = rawSummary === undefined ? undefined : validateIntakeSummary(rawSummary);
  if (validated && "refusal" in validated) summaryRefusal = validated.refusal;
  const clarificationResolution = await (async (): Promise<unknown> => {
    try {
      return await readOptionalJsonFile<unknown>(paths.clarificationResolution);
    } catch {
      // Malformed JSON in the clarification file is treated as absent;
      // validation in resolveIntakeStep will re-emit collect_intake_clarifications.
      return undefined;
    }
  })();
  const reconciliation = reconcileIntakeQuestions(
    validated && "summary" in validated ? validated.summary : undefined,
    clarificationResolution,
  );
  return {
    manifest: await readSourceManifest(paths.sourceManifest),
    conversationStart: await readOptionalTextFile(paths.conversationStart),
    // File absent → undefined (no summary yet, not a defect). File present →
    // validated at read time (see validateIntakeSummary); malformed content is
    // never trusted as an IntakeSummary — it is absent, with `summaryRefusal`.
    //
    // Applied through `reconcileIntakeQuestions` so the answered questions are
    // gone for EVERY consumer of this read — the decide loop's `isIntakeReady`
    // gate, the resolver, and the clarification prompt alike.
    summary: reconciliation.summary,
    resolvedQuestions: reconciliation.resolvedQuestions,
    clarificationResolution,
    ...(summaryRefusal !== undefined ? { summaryRefusal } : {}),
  };
}
