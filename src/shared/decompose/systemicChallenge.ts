// sites-pinned: tests/audit-workflow-pins.test.mjs, tests/audit-smoke.test.mjs
// Phase E — the systemic improvement-seeking challenge submission (shared schema).
//
// The second-order adversary runs as a SEPARATE agent (host_delegation); each
// discovery or challenge wave it writes its decision work and improvements to
// the `systemic_challenge` lane. This is the schema the audit-side executor
// validates that submission against (mirrors the Phase-D
// `ClarificationAnswersSubmission`). The findings carry their TRUE lens — the
// adversary tags a test-parallelization finding `tests`/`performance`, an ops finding
// `operability` — NEVER a hardcoded `architecture` label, and never refused because
// that lens is outside the operator's selection: the selection is the round's
// focus, stated in its prompt, not an admission filter (the design-review lanes'
// rule since 7a624e00; owner decision 2026-11-05). The loop enforcement
// (grounding, dedupe against prior rounds, convergence) is deterministic and lives
// audit-side (src/audit/systemic/systemicChallengeLoop.ts).
//
// PURE schema module: no IO, no LLM. Kept in shared so both orchestrators (and the
// audit executor + its tests) validate against one source and cannot drift.

import { z } from "zod";
import { FindingSchema } from "../types/finding.js";
import { groundDesignFinding } from "../validation/designFindingGrounding.js";
import { normalizeRepoPath } from "../validation/findingGrounding.js";

// <!-- comment-citation-exempt: names deliberately-retired symbols; this block records that history -->
/**
 * A systemic finding must carry evidence, and the refusal is the point.
 *
 * `FindingSchema` makes `evidence` optional, but that optionality is not a
 * freedom this producer gets to use: `schemas/audit_result.schema.json` already
 * declares `minItems: 1` on evidence for every finding a host submits, so every
 * OTHER producer in the pipeline meets this rule. This lane was the one escape,
 * and the remediate intake's first filter pass (`runFindingFilterPass`) drops a
 * finding with no evidence — recording only its id, never surfacing it. So an
 * unevidenced systemic finding was unremediatable BY CONSTRUCTION, and nothing
 * on any surface said so. The whole lane could converge, bank improvements, and
 * have every one of them silently discarded downstream.
 *
 * Refusing here is strictly better than that: a refusal is reported back through
 * the lane validator and the adversary can resubmit, whereas a silent downstream
 * drop loses the round's work with no signal. The prompt asks for the field
 * (`buildSecondOrderAdversaryPrompt`), and this schema is what makes the ask
 * binding rather than advisory — the auditor-agnostic rule: never rely on the
 * host having read carefully when the property can be enforced.
 *
 * ⚠ This is a REFINEMENT, not an `.extend()`, and the difference is load-bearing.
 * `.extend({ evidence: ... })` mints a fresh anonymous object type, which gives
 * every consumer a SECOND `Finding` identity — the typechecker then reports
 * "Two different types with this name exist, but they are unrelated" at call
 * sites that were correct before. A refinement adds the runtime rule and leaves
 * the inferred type exactly `Finding`, so there is one identity as there was.
 */
const SystemicFindingSchema = FindingSchema.refine(
  (finding) => Array.isArray(finding.evidence) && finding.evidence.length > 0,
  {
    path: ["evidence"],
    message:
      "a systemic finding must carry at least one evidence entry; without one the remediation intake discards it silently",
  },
);

const Prose = z.string().trim().min(1);
const Id = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const CheckSchema = z.object({
  id: Id,
  claim: Prose,
  how: Prose,
  decision_effect: Prose,
}).strict();

const DecisionSchema = z.object({
  id: Id,
  question: Prose,
  options: z.array(Prose).min(2),
  recommendation: Prose,
  checks: z.array(CheckSchema).min(1),
}).strict();

const CheckResultSchema = z.object({
  decision_id: Id,
  check_id: Id,
  outcome: z.enum(["decided", "narrowed", "unresolved"]),
  evidence: z.array(Prose).min(1),
  conclusion: Prose,
  next_check_id: Id.optional(),
  next_focus: Prose.optional(),
}).strict();

const Common = {
  findings: z.array(SystemicFindingSchema),
  stop: z.object({ forced: z.literal(true), reason: Prose }).strict().optional(),
};

export const SystemicChallengeSubmissionSchema = z.discriminatedUnion("phase", [
  z.object({
    ...Common,
    phase: z.literal("discover"),
    agenda: z.array(DecisionSchema),
    discovery_summary: Prose,
  }).strict(),
  z.object({
    ...Common,
    phase: z.literal("challenge"),
    results: z.array(CheckResultSchema),
  }).strict(),
]);

export type SystemicChallengeSubmission = z.infer<typeof SystemicChallengeSubmissionSchema>;
export type SystemicDecision = z.infer<typeof DecisionSchema>;
export type SystemicCheckResult = z.infer<typeof CheckResultSchema>;

export function systemicTextKey(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** Apply the same shape, uniqueness and grounding rules at every submission entry. */
export function systemicChallengeSchema(
  repoFiles: ReadonlySet<string>,
) {
  const known = new Set([...repoFiles].map(normalizeRepoPath));
  return SystemicChallengeSubmissionSchema.superRefine((submission, ctx) => {
    const requireDistinct = (keys: string[], path: (string | number)[]) => {
      if (new Set(keys).size !== keys.length) {
        ctx.addIssue({ code: "custom", path, message: "Duplicate entries do not advance the systemic challenge." });
      }
    };
    if (submission.phase === "discover") {
      requireDistinct(submission.agenda.map((d) => d.id), ["agenda"]);
      requireDistinct(submission.agenda.map((d) => systemicTextKey(d.question)), ["agenda"]);
      submission.agenda.forEach((d, i) => {
        requireDistinct(d.options.map(systemicTextKey), ["agenda", i, "options"]);
        requireDistinct(d.checks.map((c) => c.id), ["agenda", i, "checks"]);
        requireDistinct(d.checks.map((c) => systemicTextKey(c.claim)), ["agenda", i, "checks"]);
      });
    } else {
      requireDistinct(submission.results.map((r) => r.decision_id), ["results"]);
      submission.results.forEach((r, i) => {
        if ((r.outcome === "narrowed") !== (r.next_check_id !== undefined) ||
            (r.outcome === "narrowed") !== (r.next_focus !== undefined)) {
          ctx.addIssue({ code: "custom", path: ["results", i, "next_check_id"],
            message: "A narrowed outcome needs an unused next check and a specific next focus; other outcomes cannot set them." });
        }
      });
    }
    if (known.size === 0) return;
    submission.findings.forEach((finding, index) => {
      const grounding = groundDesignFinding(finding, known);
      if (grounding.status !== "ungrounded") return;
      ctx.addIssue({
        code: "custom",
        path: ["findings", index, "affected_files"],
        message:
          `improvement "${finding.title}" ${grounding.reason} — every improvement must name at ` +
          "least one file this run's repository manifest holds, written as a repo-relative path " +
          "exactly as the manifest spells it; add the grounding and resubmit",
      });
    });
  });
}
