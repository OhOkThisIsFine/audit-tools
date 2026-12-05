// sites-pinned: none - Test-suite reduction removed the bound test.
//
// The narrative prompt is a LANE file: a reader opens this one file and writes
// the narrative JSON back. Everything it needs to obey the prompt must either be
// in the file or at a path the lane is granted, which is why the findings-report
// path is a parameter here rather than a bare filename in the prose.

import type { AuditFindingsReport } from "audit-tools/shared";
import { compareCodeUnits, countBy, severityRank } from "audit-tools/shared";
import type { QuestionReviewReport } from "../../shared/types/questionReviewReport.js";
import { supportedDesignOpportunities } from "./synthesis.js";

const MAX_RENDERED_FINDINGS = 120;
const MAX_COVERAGE_DETAILS = 6;
const MAX_RENDERED_OPTIONS = 8;

function brief(value: string): string {
  const text = value.replace(/\s+/gu, " ").trim();
  return text.length > 450 ? `${text.slice(0, 450)}… [abridged]` : text;
}

function renderLimitedRows<T>(
  label: string, rows: readonly T[], limit: number, render: (row: T) => string,
): string[] {
  if (!rows.length) return [];
  return [
    `- ${label} (${rows.length}):`,
    ...rows.slice(0, limit).map(row => `  - ${render(row)}`),
    ...(rows.length > limit ? [`  - ${rows.length - limit} more; see full report if relevant.`] : []),
  ];
}

function renderQuestionBrief(review: QuestionReviewReport): string[] {
  const { file_coverage: files, questions } = review;
  const counts = Object.entries(countBy(questions, question => question.state))
    .sort(([left], [right]) => compareCodeUnits(left, right))
    .map(([state, count]) => `${count} ${state}`);
  const unresolved = questions.filter(question => question.state !== "clean" && question.state !== "findings");
  const assignedInventory = new Set(questions.flatMap(question => question.inventory_item_ids));
  const unmapped = review.inventory.filter(row => row.scope === "in_scope" && !assignedInventory.has(row.inventory_item_id));
  const currentAnswers = new Set(questions.flatMap(question => question.accepted_answer_ids));
  const limitations = [...new Set(review.accepted.flatMap(({ submission }) =>
    currentAnswers.has(submission.submission_id) ? submission.limitations : []))];
  const options = supportedDesignOpportunities(review);
  return [
    `- Question coverage: ${review.completion}; ${questions.length} planned${counts.length ? ` (${counts.join(", ")})` : ""}.`,
    ...(files ? [
      `- Current accepted source inspection: ${files.inspected_count}/${files.admitted_count} admitted files.`,
      ...renderLimitedRows("Missing source inspections", files.gaps, MAX_COVERAGE_DETAILS, path => path),
    ] : ["- Per-file accepted inspection counts were not recorded."]),
    ...renderLimitedRows("Omitted scope", review.omissions, MAX_COVERAGE_DETAILS, row =>
      `${row.surface_id}: ${brief(row.reason)}`),
    ...renderLimitedRows("In-scope inventory without a review question", unmapped, MAX_COVERAGE_DETAILS,
      row => row.inventory_item_id),
    ...renderLimitedRows("Non-selected lenses", review.lens_decisions.filter(row => row.decision !== "selected"),
      MAX_COVERAGE_DETAILS, row => `${row.lens} (${row.decision}): ${brief(row.reason)}`),
    ...renderLimitedRows("Analyzer coverage gaps (separate from reviewer coverage)",
      review.analyzer_coverage_gaps ?? [], MAX_COVERAGE_DETAILS, brief),
    ...renderLimitedRows("Outstanding questions", unresolved, MAX_COVERAGE_DETAILS, row => {
      const reason = row.plan_reason ?? row.parts.find(part => part.state !== "findings" && part.state !== "clean" &&
        part.reasons.length)?.reasons[0];
      return `${row.question_id} (${row.state}): ${brief(row.expected_outcome)}${reason ? ` Reason: ${brief(reason)}` : ""}`;
    }),
    ...renderLimitedRows("Limits noted by current answers (not independent runtime verification)", limitations, 3, brief),
    ...renderLimitedRows("Supported design options (not confirmed defects)", options, MAX_RENDERED_OPTIONS, row => {
      const source = row.sources[0]!;
      return `${row.canonical_finding_id} (${source.source_refs[0]!.path}): ${brief(source.claim)} Effect/tradeoff: ${brief(source.consequence)} Next check: ${brief(source.next_step)}`;
    }),
  ];
}

function summarizeFinding(finding: AuditFindingsReport["findings"][number]): string {
  const files = finding.affected_files
    .map((file) => file.path)
    .slice(0, 4)
    .join(", ");
  return `- ${finding.id} [${finding.severity}/${finding.lens}/${finding.category}] ${finding.title} — ${finding.summary}${
    files ? ` (files: ${files})` : ""
  }`;
}

/**
 * Prompt for the optional synthesis-narrative pass. The host groups the
 * already-finalized deterministic findings into root-cause themes and writes a
 * `SynthesisNarrative` JSON document — it does not re-audit or invent findings.
 *
 * Owner review 2026-09-17 (docs/reviews/prompt-refinement-2026-09-13.md, prompt
 * 14) settled three things this renderer now states:
 *
 *  1. The findings are ordered MOST-SEVERE-FIRST before the cap applies. They
 *     arrive in merge order (see `buildAuditFindingsDeliverable`, which copies
 *     the array untouched), and a dogfood audit produces two to three THOUSAND
 *     findings — so a merge-order cut at 120 could, and on a real run would,
 *     drop every `critical` finding off the end of a prompt that then asks the
 *     reader for the top risks. The sort is stable, so merge order survives as
 *     the tie-break within one severity.
 *  2. The overflow line names the REAL findings-report path. It previously said
 *     "see audit-findings.json" — a bare filename, outside the one path the
 *     lane is granted (`fanoutLanes.ts` declares the lane's own prompt file),
 *     so the note pointed the reader at something it could neither locate nor
 *     open. The emitter now grants that path alongside it.
 *  3. Two themes that claim one finding refuse the whole narrative. The prompt
 *     states the rule the consumer enforces, never a rule the consumer quietly
 *     repairs — `applyNarrative` is the enforcer.
 */
export function renderSynthesisNarrativePrompt(
  report: AuditFindingsReport & { question_review?: QuestionReviewReport },
  /**
   * Host-facing path of the complete findings report. The overflow line points
   * the reader here, and the emitting step grants it read access — so this is
   * an ACCESS-BEARING argument, not a cosmetic one.
   */
  findingsPath: string,
): string {
  // Stable sort, most-severe-first: `severityRank` is 5 for `critical` down to
  // 1 for `info`, and V8's sort is stable, so findings of equal severity keep
  // the merge order the report was built in.
  const ordered = [...report.findings].sort(
    (left, right) => severityRank(right.severity) - severityRank(left.severity),
  );
  const rendered = ordered.slice(0, MAX_RENDERED_FINDINGS).map(summarizeFinding);
  const omitted = ordered.slice(MAX_RENDERED_FINDINGS);
  const overflowNote =
    omitted.length > 0
      ? [
          `  ... and ${omitted.length} more findings, every one at \`${omitted[0]!.severity}\` severity or below. Check the full report if any omitted finding could change a theme or top risk.`,
        ]
      : [];

  if (omitted.length > 0) {
    process.stderr.write(
      `[audit-code] synthesisNarrative: truncated findings list to ${MAX_RENDERED_FINDINGS} of ${ordered.length} total — remaining findings omitted from narrative prompt (see ${findingsPath})\n`
    );
  }

  return [
    "# Synthesis narrative",
    "",
    "Group only recorded findings into root-cause themes, write a short executive summary, and list the top risks. Use the exact `id` for each finding you cite. Do not restate unreviewed, stale, disputed, or inconclusive parts as clean.",
    "",
    "Give consequential supported design opportunities below, or legacy `Design option:` entries, a distinct mention in the executive summary when they matter. Preserve the choice, tradeoff, and next check. Do not count options as confirmed defects, promote them into top risks solely because they were proposed, or imply that implementation was approved.",
    `Start with this brief. Open ${findingsPath} only if an omitted or abridged detail, a citation, or a dependency could change the narrative. Look up the relevant section or item by ID rather than loading the entire report. Report material limits; never assume omitted information is clean.`,
    "",
    "## Summary",
    "",
    `- Findings: ${report.summary.finding_count}`,
    `- Work blocks: ${report.summary.work_block_count}`,
    `- Files reported audited: ${report.summary.audited_file_count}; excluded: ${report.summary.excluded_file_count}.`,
    ...renderLimitedRows("Excluded paths", report.excluded_scope ?? [], MAX_COVERAGE_DETAILS,
      row => `${row.path}: ${brief(row.reason)}`),
    ...(report.question_review ? renderQuestionBrief(report.question_review) : []),
    "",
    "## Findings",
    "",
    "Ordered most-severe first.",
    "",
    ...(rendered.length > 0 ? rendered : ["- (no findings were recorded)"]),
    ...overflowNote,
    "",
    "## Output format",
    "",
    "Write a single JSON object conforming to:",
    "",
    "```json",
    "{",
    '  "themes": [',
    "    {",
    '      "theme_id": "T-001",',
    '      "title": "short root-cause title",',
    '      "root_cause": "what underlying cause ties these findings together",',
    '      "finding_ids": ["<finding id>", "..."],',
    '      "suggested_fix_pattern": "the shared remediation approach for this theme"',
    "    }",
    "  ],",
    '  "executive_summary": "2-4 sentence overview of the audit outcome",',
    '  "top_risks": ["highest-impact risk", "..."]',
    "}",
    "```",
    "",
    "Rules:",
    "",
    "- Every `finding_ids` entry is a finding id of this audit, copied exactly. One unknown id refuses the whole narrative.",
    "- A finding belongs to at most one theme. Two themes that claim the same finding refuse the whole narrative.",
    "- Prefer a few substantive themes over many thin ones.",
    "- For consequential findings that span stages, group by the same evidenced invariant failure, not by similar symptoms. In `root_cause`, name the rule, trace it from producer through persistence and validation to the consuming outcome, and identify the shared enforcement gap or path that avoids it. Trace normal paths plus partial completion, retry, resume, or close only where they matter; label missing evidence rather than inventing links.",
    "- In `suggested_fix_pattern` for such a theme, target the underlying rule at its shared boundary where practical; use multiple coordinated fixes if needed. Name one end-to-end regression check that distinguishes the root fix from a symptom patch, or explicitly name the boundary that remains untested.",
    "",
  ].join("\n");
}
