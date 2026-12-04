// sites-pinned: tests/audit-smoke.test.mjs
import { IntentCheckpointSchema, FileDispositionStatusSchema } from "audit-tools/shared";
import { BUILT_IN_REVIEW_LENSES } from "../../shared/types/reviewQuestion.js";
import { REVIEW_LENS_PLAYBOOKS } from "../orchestrator/reviewLensPlaybooks.js";
import {
  CONCEPTUAL_PERSPECTIVES,
  DEFAULT_CONCEPTUAL_PERSPECTIVES,
} from "../orchestrator/designReviewPrompt.js";
import type { ScopePreDigest, AggregatedExcludedRow } from "../orchestrator/intentCheckpointExecutor.js";

function isAggregatedRow(row: { prefix?: string; path?: string }): row is AggregatedExcludedRow {
  return "prefix" in row && row.prefix !== undefined;
}

// Render caps for the docs-digest section (change 3): the digest artifact
// carries up to 12 docs × 1,000 chars; the prompt shows a tighter cut so the
// scope picture stays the lead. Remaining digested docs are named by path.
const RENDERED_DOCS_MAX = 6;
const RENDERED_EXCERPT_CHARS = 500;

/** Choose the proposed conceptual-review depth from the user's intent wording.
 * Broad, unqualified repository reviews warrant the deeper pass; explicit
 * bounded/cheap requests stay shallow. This is a proposal only: confirmation
 * remains the authority and may choose either option on every run.
 */
export function proposeConceptualDepth(
  intentSummary?: string,
  freeFormIntent?: string,
  scopeMode: ScopePreDigest["mode"] = "full",
): "shallow" | "deep" {
  const text = `${intentSummary ?? ""} ${freeFormIntent ?? ""}`.toLowerCase();
  if (/\b(?:src|lib|test|tests|app|packages?)\/[\w./-]+\b|\bnamed files?\b|\btightly scoped\b|\b(?:the )?(?:api layer|authentication module|subsystem|module)\b/.test(text)) return "shallow";
  if (/\b(quick|brief|low[- ]?cost|cheap|named[- ]file|specific file|tightly scoped|single file|targeted)\b/.test(text)) {
    return "shallow";
  }
  if (scopeMode === "full" && text.trim().length === 0) return "deep";
  return /\b(?:full|complete)[- ](?:audit|review|repository|codebase|repo|project)\b|\bcomprehensive\b|\b(?:repository|codebase)[- ]wide audit\b|\bwhole[- ](?:repository|codebase|repo)\b|\bentire (?:repository|codebase|project)\b/.test(text)
    ? "deep"
    : "shallow";
}

/** Trim an excerpt to the render cap on a line boundary (never mid-word). */
function trimExcerptForPrompt(excerpt: string): string {
  if (excerpt.length <= RENDERED_EXCERPT_CHARS) return excerpt;
  const cut = excerpt.slice(0, RENDERED_EXCERPT_CHARS);
  const lastBreak = cut.lastIndexOf("\n");
  return `${(lastBreak > 0 ? cut.slice(0, lastBreak) : cut).trimEnd()}\n…`;
}

/**
 * Operator-facing gloss per scope-rule guard branch. The disposition's own
 * reason strings say WHICH branch fired; these say what it MEANS for the scope
 * the operator is about to confirm, which is the only thing they can act on.
 */
const SCOPE_GUARD_GLOSS: Record<string, string> = {
  root_ignored:
    "every candidate file matched .gitignore, so applying it would empty the audit",
  root_untracked:
    "every included candidate is untracked — the repository has no tracked files in scope",
  share_exceeded:
    "the rule would have excluded more than the safety share of candidates",
};

/**
 * Render the host-facing prompt for the `confirm_intent` step. Shows the
 * deterministically-computed scope picture and asks the host to write (or
 * refine) `intent_checkpoint.json` — confirming scope/intent and optionally
 * adding exclusions the disposition pass missed (the scope-pollution case),
 * must-not-touch globs, free-form audit intent, disposition overrides for
 * suspicious inclusions, and lens selection.
 */
export function renderConfirmIntentPrompt(
  preDigest: ScopePreDigest,
  opts: {
    intentCheckpointPath: string;
    continueCommand: string;
    evidenceGraphCommand?: string | null;
    evidenceGraphStatus?: string;
    analyzerCoverageGaps?: readonly string[];
    /**
     * Blocking checkpoint questions raised by unencodable `free_form_intent`
     * clauses that the host has not yet answered. When non-empty, the audit
     * cannot proceed past planning until each is answered via
     * `constraint_clauses` — so the prompt leads with them. Computed
     * deterministically from the single shared intent interpreter.
     */
    unresolvedConstraintClauses?: Array<{ clause_id: string; text: string; checkpoint_question: string }>;
    intentSummary?: string;
    freeFormIntent?: string;
    degradedLimitation?: string;
  },
): string {
  const dirLines =
    preDigest.scope_dirs
      .map((d) => `- \`${d.dir}\` — ${d.files} file(s)`)
      .join("\n") || "_(none)_";

  // Render collapsed excluded-scope summary
  const excludedLines =
    preDigest.excluded_summary.length > 0
      ? preDigest.excluded_summary
          .map((row) =>
            isAggregatedRow(row)
              ? `- \`${row.prefix}/\` — ${row.file_count} file(s) (${row.status}${row.reason ? `: ${row.reason}` : ""})`
              : `- \`${row.path}\` (${row.status}${row.reason ? `: ${row.reason}` : ""})`,
          )
          .join("\n")
      : "_(none)_";

  // Render the scope-rule outcomes. A SKIPPED rule is the load-bearing row: the
  // files it would have excluded are sitting in scope above, and without this
  // line nothing in the prompt says why. The guard branches get their own
  // operator-facing gloss because the disposition's reason strings are written
  // for a log, not for someone deciding whether to confirm the scope.
  const scopeRules = preDigest.scope_rules ?? [];
  const ruleLines = scopeRules
    .map((rule) => {
      const label = rule.rule === "vcs_ignore" ? "gitignore" : "untracked";
      if (rule.applied) {
        return `- **${label}** — applied; ${rule.excluded_count} file(s) excluded.`;
      }
      const guardGloss = SCOPE_GUARD_GLOSS[rule.guard_branch ?? ""] ?? "";
      return (
        `- ⚠ **${label}** — SKIPPED (${guardGloss || "no guard branch"}); ` +
        `${rule.excluded_count} file(s) excluded. ${rule.skipped_reason ?? ""}`.trimEnd()
      );
    })
    .join("\n");

  // Render disposition override proposals
  const overrideProposalLines = preDigest.disposition_override_proposals
    .map((p) => `- \`${p.path}\` → \`${p.proposed_status}\` (${p.reason})`)
    .join("\n");

  // Render one recommendation per built-in question lens, in registry order.
  const dispositionCell: Record<string, string> = {
    recommend_include: "✓ recommend include",
    recommend_exclude: "✗ recommend exclude",
  };
  const lensTableRows = preDigest.lens_propositions
    .map(
      (p) =>
        `| ${p.lens.padEnd(18)} | ${(dispositionCell[p.disposition] ?? p.disposition).padEnd(21)} | ${p.reason} |`,
    )
    .join("\n");

  const hasOverrideProposals = preDigest.disposition_override_proposals.length > 0;
  const unresolvedClauses = opts.unresolvedConstraintClauses ?? [];
  const hasBlockingClauses = unresolvedClauses.length > 0;
  const degraded = opts.degradedLimitation !== undefined;
  const proposedDepth = degraded ? "shallow" : proposeConceptualDepth(opts.intentSummary, opts.freeFormIntent, preDigest.mode);
  const proposedLenses = preDigest.lens_propositions
    .filter((p) => p.disposition === "recommend_include")
    .map((p) => p.lens);

  return [
    "# Prepared evidence: stop or continue?",
    "",
    "Ask once: stop with the prepared analyzer and graph evidence, or continue with the proposal below? A reply choosing to continue without changes confirms that proposal. Honor any choices already made and include any requested changes in the same confirmation.",
    "",
    `- **Scope:** ${preDigest.mode}${preDigest.since ? ` (since ${preDigest.since})` : ""}, ${preDigest.files_in_scope} file(s). See [included directories](#in-scope-top-level-directories) and [exclusions](#already-excluded-deterministic-disposition).`,
    `- **Lenses:** let the planner choose applicable lenses, unless the operator selects an exact set. See [lens recommendations](#lens-proposition)${proposedLenses.length ? `: ${proposedLenses.join(", ")} recommended` : ""}.`,
    degraded
      ? "- **Design-review depth:** **shallow only**, as approved in functional preflight."
      : `- **Design-review depth:** **${proposedDepth}** proposed; record the approved depth, including any change. See [depth options](#conceptual-design-review-depth).`,
    "",
    "If stopping, present the evidence and its limitations. Do not write a checkpoint or run the continuation. This is not a completed audit.",
    "",
    "## Prepared evidence and scope details",
    ...(degraded ? ["", `Functional preflight limitation: ${opts.degradedLimitation}`] : []),
    ...(opts.analyzerCoverageGaps?.length ? ["", "Unresolved analyzer coverage:", ...opts.analyzerCoverageGaps.map(gap => "- " + gap)] : []),
    ...(opts.evidenceGraphStatus ? [opts.evidenceGraphStatus] : []),
    ...(opts.evidenceGraphCommand ? ["Query admitted files using: " + opts.evidenceGraphCommand] : []),
    "",
    ...(hasBlockingClauses
      ? [
          "## ⚠ Blocking: unencodable intent clauses",
          "",
          "Your `free_form_intent` contains directive(s) that could NOT be encoded",
          "as a lens weight, priority signal, or scope emphasis. They will be",
          "**silently lost** unless you resolve them here — the audit will not",
          "proceed past planning until each is answered. For every clause below,",
          "add a `constraint_clauses` entry (with the exact `clause_id` shown, the",
          "`checkpoint_question` text, and a concrete `host_answer`) to",
          "`intent_checkpoint.json`, or remove the clause from `free_form_intent`.",
          "Each clause is keyed by its `clause_id`, so answer **every** one — two",
          "clauses that read alike still need separate entries:",
          "",
          ...unresolvedClauses.map(
            (c, i) =>
              `${i + 1}. Clause: \`${c.text}\`\n   clause_id: \`${c.clause_id}\`\n   Question: ${c.checkpoint_question}`,
          ),
          "",
        ]
      : []),
    "Before planning, confirm what this audit should cover. The scope below was",
    "discovered deterministically from intake. Your job is to **confirm it** and,",
    "if needed, **prune scope pollution** the automatic disposition missed (build",
    "output, vendored code, fixtures, generated files, scratch directories).",
    "",
    ...(preDigest.mis_scope_smells.length > 0
      ? [
          "## ⚠ Possible mis-scope",
          "",
          "Intake detected signals that the resolved root may be the wrong target.",
          "Confirm the audit target with the user before writing `intent_checkpoint.json`:",
          "",
          ...preDigest.mis_scope_smells.map((smell) => `- ${smell}`),
          "",
        ]
      : []),
    ...(preDigest.docs_digest.length > 0
      ? [
          "## Repository purpose (from its docs)",
          "",
          "Extracted deterministically from the repo's own documentation. Weigh this",
          "stated purpose when confirming scope, reviewing the lens table, and",
          "phrasing the intent summary:",
          "",
          ...preDigest.docs_digest.slice(0, RENDERED_DOCS_MAX).flatMap((doc) => [
            `### \`${doc.path}\` — ${doc.title}`,
            "",
            trimExcerptForPrompt(doc.excerpt),
            "",
          ]),
          ...(preDigest.docs_digest.length > RENDERED_DOCS_MAX
            ? [
                `_Also digested (full excerpts in \`docs_digest.json\`): ${preDigest.docs_digest
                  .slice(RENDERED_DOCS_MAX)
                  .map((doc) => `\`${doc.path}\``)
                  .join(", ")}_`,
                "",
              ]
            : []),
        ]
      : []),
    "## In-scope top-level directories",
    "",
    dirLines,
    "",
    ...(scopeRules.length > 0
      ? [
          "## Scope rules (gitignore / untracked)",
          "",
          "Intake runs two scope rules. A **SKIPPED** rule excluded nothing — the",
          "files it would have removed are in scope above, so review them as part",
          "of the disposition and add `disposition_overrides` if they do not belong:",
          "",
          ruleLines,
          "",
        ]
      : []),
    "## Already excluded (deterministic disposition)",
    "",
    excludedLines,
    "",
    ...(hasOverrideProposals
      ? [
          "## Suspicious inclusions (proposed overrides)",
          "",
          "The following files match build-output, vendor, or generated patterns but",
          "are currently included. Accept proposals by adding them to `disposition_overrides`.",
          "",
          overrideProposalLines,
          "",
        ]
      : []),
    "## Lens proposition",
    "",
    "Intake evidence suggests which questions may be useful. Recommendations are not coverage and no lens is mandatory.",
    "",
    "| Lens               | Disposition           | Why |",
    "|--------------------|-----------------------|-----|",
    lensTableRows,
    "",
    "Use this table to explain the proposal; recommendations do not create explicit inclusions or exclusions.",
    "The operator can narrow the selection or request a materially different custom question; do not start separate code research during confirmation.",
    "",
    "Canonical lens meanings (for your review; you need not show these to the user):",
    "",
    ...BUILT_IN_REVIEW_LENSES.map((lens) => `- **${lens}**: ${REVIEW_LENS_PLAYBOOKS[lens]}`),
    "",
    "## Conceptual design-review depth",
    "",
    "The audit runs a conceptual design-review pass (philosophy / alternatives /",
    degraded
      ? "better directions, distinct from the contract pass). Only shallow is available under the current degraded approval."
      : "better directions, distinct from the contract pass). Choose its depth:",
    "",
    "- **shallow** — a single conceptual reviewer. Faster, cheaper.",
    ...(degraded ? [] : [
    `- **deep** - fan out ${DEFAULT_CONCEPTUAL_PERSPECTIVES} independent reviewers, each with a maximally`,
    "  dissimilar value system, then compile via an independent judge. Surfaces more,",
    "  costs more. The default perspectives are:",
    ...CONCEPTUAL_PERSPECTIVES.slice(0, DEFAULT_CONCEPTUAL_PERSPECTIVES).map(
      (p) => `    - **${p.name}** — ${p.lens}`,
    ),
    "  Set `design_review.perspectives` to a count, an exact list of built-in names,",
    '  or a list mixing names and custom {"name":"...","lens":"..."} perspectives.',
    "  Explicit lists select only those perspectives; use unique names and deep review.",
    ]),
    "",
    "This records *how much* conceptual review to do. Execution details remain",
    "entirely with the host that receives the review workload.",
    "For the purpose-mapped workflow, also offer independent challenges: full (every lens and plan), selective (only when the evidence warrants it; default), or none (skip challenges, keep targeted follow-up and claim verification). This is separate from conceptual review depth.",
    "",
    "## What to do",
    "",
    "After the user confirms, write `intent_checkpoint.json` to:",
    "",
    `  ${opts.intentCheckpointPath}`,
    "",
    `Required fields: ${Object.entries(IntentCheckpointSchema.shape)
      .filter(([, field]) => !field.isOptional())
      .map(([key]) => `\`${key}\``).join(", ")}.`,
    degraded
      ? "Replace the placeholders with confirmed values. Write `shallow` explicitly and omit `perspectives`."
      : "Replace the placeholders with confirmed values. In particular, write the approved `shallow` or `deep` explicitly; do not omit depth or copy the proposal over an explicit change.",
    "",
    "```json",
    "{",
    '  "schema_version": "intent-checkpoint/v1",',
    '  "confirmed_at": "<ISO-8601 timestamp>",',
    '  "confirmed_by": "host",',
    '  "scope_summary": "<what is in scope>",',
    '  "intent_summary": "<the confirmed goal>",',
    `  "design_review": { "answered_at": "<the same ISO-8601 timestamp as confirmed_at>", "conceptual_depth": "${degraded ? "shallow" : "<approved shallow or deep>"}" }`,
    "}",
    "```",
    "",
    ...(hasBlockingClauses
      ? [
          "- `constraint_clauses` resolves the blocking clauses above: each unencodable",
          "  `free_form_intent` clause needs one entry carrying its `clause_id` and a",
          "  concrete `host_answer`. Resolution is keyed on `clause_id`, so each distinct",
          "  clause must be answered individually. Until every blocking clause is answered",
          "  (or its clause removed from `free_form_intent`), this confirm-intent step",
          "  re-fires and planning is held.",
        ]
      : []),
    "- Add `free_form_intent` for confirmed focus or constraints; planning interprets it rather than passing it verbatim into review prompts.",
    "- Add `must_not_touch` as a list of confirmed globs.",
    "- Add `excluded_scope` entries with a path or prefix and a reason. They are pruned from planning so excluded files never",
    "  become audit tasks, and they are listed in the final report under",
    '  "Excluded / Out-of-Scope".',
    `- Add \`disposition_overrides\` entries with a path, status (${FileDispositionStatusSchema.options.join(", ")}), and reason. This patches file disposition before coverage`,
    "  initialization — overridden files never enter coverage at all.",
    "- Record a deliberate `lens_selection.include` as an exact list, not an addition to defaults. Use `exclude` for named exclusions and `omission_reasons` only for reasons the operator supplied.",
    "  Leave out `lens_selection` when the operator wants the planner to choose applicable lenses.",
    "- Lens IDs are the seven above or `custom:<slug>`. Reconfirm archived or invalid IDs instead of silently translating them.",
    "  A custom name alone does not establish a reviewable question or grant access to files.",
    "- For an operator-approved custom ordinary lens, include its ID in the exact `lens_selection.include` list and add `lens_selection.custom`:",
    '  `{"answered_at":"<same as confirmed_at>","definitions":[{"lens":"custom:example","questions":[{"key":"stable-question","title":"What to review","expectation":"What outcome to establish","source_refs":[{"path":"src/example.ts","start_line":1}],"parts":[{"part_id":"outcome","expectation":"Trace the expected outcome."}]}]}]}`',
    "  Use unique lowercase hyphenated question keys and part IDs. Each question needs at least one admitted source path;",
    "  positive line spans are optional and must fit the frozen source. Do not invent files or bindings.",
    "  This defines ordinary review questions, not conceptual design-review perspectives.",
    "- `design_review.answered_at` MUST repeat this run's `confirmed_at` verbatim.",
    "- Set `purpose_audit_scope` to `focused` only if the operator requested one coherent operation; otherwise omit it or set `broad`.",
    "- Record the operator's explicit purpose challenge choice in `design_review.purpose_challenge_mode` as `full`, `selective`, or `none`. Omit it when the operator accepts the default.",
    "  These dials are answered **per run** — the tool honors them only for the",
    "  confirmation that supplied them, so the next audit asks again rather than",
    "  silently re-applying this run's choice. A block without a matching",
    "  `answered_at` requires confirmation again before review can proceed.",
    ...(degraded ? [] : ["- On `deep`, leave `perspectives` unset for the default reviewers, or record the operator's explicit choice. Omit perspectives for shallow."]),
    "",
    `Then run: ${opts.continueCommand}`,
    "",
  ].join("\n");
}
