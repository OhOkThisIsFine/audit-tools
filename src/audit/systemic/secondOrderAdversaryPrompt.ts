// sites-pinned: none - Test-suite reduction removed the bound test.
// Phase E — SECOND-ORDER ADVERSARY prompt (host_delegation).
//
// The adversary is a SEPARATE agent and receives the evidence the earlier
// design-review contributors actually produced. Aggregate metrics remain leads,
// never a substitute for charters, candidate dispositions, prior findings, and
// direct repository/source verification.

import { join } from "node:path";

import {
  FindingConfidenceSchema,
  FindingSeveritySchema,
  LENSES,
  isLens,
  compareCodeUnits,
  uniqueSorted,
} from "audit-tools/shared";

import type { ArtifactBundle } from "../io/artifacts.js";
import { resolveIntentLensSelection } from "../orchestrator/lensSelection.js";
import type { Finding } from "../types.js";
import type { AggregateMetricsDigest } from "./aggregateMetricsDigest.js";
import {
  summarizeCoveredThemes,
  type SystemicCoveredThemes,
} from "./coveredThemes.js";
import {
  buildReviewFileMap,
  reviewFileMapContext,
  unitOwnership,
  type ReviewFileMapContext,
  type ReviewFileMapContextFile,
  type ReviewFileMapScope,
  type ReviewFileMap,
} from "./reviewFileMap.js";

function priorFindings(bundle: ArtifactBundle): Finding[] {
  const candidates = [
    ...(bundle.design_assessment?.contract_findings ?? []),
    ...(bundle.design_assessment?.conceptual_findings ?? []),
    ...(bundle.charter_register?.findings ?? []),
    ...(bundle.systemic_challenge?.findings ?? []),
  ];
  const seen = new Set<string>();
  return candidates.filter((finding) => {
    const key = `${finding.lens}\u0000${finding.category}\u0000${finding.title}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * What this round is pointed at: UNCOVERED ground. The round is told (covered
 * themes, below) to depart from every component a banked finding names, so recon
 * for those components is recon for ground it must leave. The map instead anchors
 * the files the run's deterministic leads (`design_assessment.findings`) name and
 * no banked finding does — each with its leads inline, so the round reads the
 * leads where it reads the call sites — and its index lists EVERY unit with how
 * much of it is covered and how many uncovered leads it holds. The covered files
 * stay a plain list (`renderCoveredThemes`).
 */
function adversaryReviewScope(
  bundle: ArtifactBundle,
  bankedFindings: readonly Finding[],
): ReviewFileMapScope {
  const covered = new Set(summarizeCoveredThemes(bankedFindings).files);
  const notes = new Map<string, Set<string>>();
  for (const lead of bundle.design_assessment?.findings ?? []) {
    for (const entry of lead.affected_files) {
      const path = entry.path?.trim();
      if (!path || covered.has(path)) continue;
      (notes.get(path) ?? notes.set(path, new Set()).get(path)!).add(
        `[${lead.category}/${lead.severity}] ${lead.title}`,
      );
    }
  }
  return {
    files: [...notes.keys()],
    units: (bundle.unit_manifest?.units ?? []).map((unit) => ({ unit_id: unit.unit_id, files: unit.files })),
    notes: new Map([...notes].map(([path, set]) => [path, [...set].sort(compareCodeUnits)])),
    basis:
      "the files the run's deterministic leads name that NO banked finding names — the ground this " +
      "round has not covered; each anchor carries its leads",
  };
}

function adversaryFileMap(bundle: ArtifactBundle, bankedFindings: readonly Finding[]): ReviewFileMap {
  return buildReviewFileMap(bundle, adversaryReviewScope(bundle, bankedFindings));
}

function adversaryFileMapContextFor(
  bundle: ArtifactBundle,
  bankedFindings: readonly Finding[],
  fileMap: ReviewFileMap,
): ReviewFileMapContext {
  const covered = summarizeCoveredThemes(bankedFindings).files;
  // The same owner the map's slices use (the scope's units, first claim wins),
  // so a file two units list is counted as covered once, where it is sliced.
  const owner = unitOwnership(adversaryReviewScope(bundle, bankedFindings).units ?? []);
  const leadCount = new Map(fileMap.anchors.map((anchor) => [anchor.path, anchor.notes.length]));
  return reviewFileMapContext(fileMap, {
    columns: [
      {
        header: "covered files (banked)",
        cell: (unitId) => String(covered.filter((file) => (owner.get(file) ?? null) === unitId).length),
      },
      {
        header: "uncovered leads",
        cell: (unitId) => {
          const slice = fileMap.slices.find((entry) => entry.unit_id === unitId);
          return String((slice?.files ?? []).reduce((sum, file) => sum + (leadCount.get(file) ?? 0), 0));
        },
      },
    ],
  });
}

/**
 * The call-site map a systemic challenge round receives: the index its prompt
 * carries and the read-only slice files its emission site passes to the lane
 * materializer. The same build `renderSecondOrderAdversaryPrompt` summarizes.
 */
export function adversaryFileMapContext(bundle: ArtifactBundle): ReviewFileMapContext {
  const banked = priorFindings(bundle);
  return adversaryFileMapContextFor(bundle, banked, adversaryFileMap(bundle, banked));
}

/**
 * Discovery reference artifacts. Challenge waves instead carry the frozen
 * decisions from the existing systemic register as generated read-only context.
 * `design_assessment.json` is deliberately absent: 445 KB in the 0.55.15 dogfood
 * run, nearly all metric leads, and every part a round needs is already in the
 * prompt (the banked contract/conceptual findings) or in the slices (the leads
 * on uncovered ground).
 */
export function systemicEvidencePaths(bundle: ArtifactBundle, artifactsDir: string): string[] {
  if (bundle.systemic_challenge?.decisions !== undefined) {
    return [];
  }
  return [
    ...(bundle.charter_register ? [join(artifactsDir, "charter_register.json")] : []),
    ...(bundle.conceptual_review_adjudication
      ? [join(artifactsDir, "conceptual_review_adjudication.json")]
      : []),
    ...(bundle.conceptual_review_adjudication?.contributors
      .filter((contributor) => contributor.role === "perspective")
      .map((contributor) => contributor.result_path) ?? []),
  ];
}

/** The same read-only, content-addressed lane context protocol as discovery's map. */
export function systemicLaneContext(bundle: ArtifactBundle): readonly ReviewFileMapContextFile[] {
  const decisions = bundle.systemic_challenge?.decisions;
  if (decisions === undefined) return adversaryFileMapContext(bundle).contextFiles;
  return [{
    filename: "systemic-decisions.json",
    label: "Frozen decision register: look up older evidence by decision id and history check_id.",
    text: JSON.stringify({ decisions }, null, 2) + "\n",
  }];
}

function renderPriorFindings(findings: readonly Finding[]): string[] {
  if (findings.length === 0) return ["No prior findings were banked."];
  return findings.map((finding) => {
    const files = finding.affected_files.map((entry) => entry.path).join(", ");
    return `- **${finding.id} — ${finding.title}** (${finding.lens}/${finding.severity}): ${finding.summary} [${files || "no files"}]`;
  });
}

/**
 * The COVERED-THEMES digest — the variation bar's factual half.
 *
 * The banked set is already rendered in full below, and that alone did not stop
 * the loop from re-treading the same ground: round 3 of the 2026-08-21 lap
 * re-raised round 2's item under a fresh id. A flat list answers "what was
 * said"; this answers "what ground is taken", so a round can name the axis it is
 * departing on instead of inferring it from a wall of prose.
 */
function renderCoveredThemes(themes: SystemicCoveredThemes): string[] {
  if (themes.finding_count === 0) {
    return [
      "Nothing is banked yet — this round SETS the coverage rather than departing from it.",
    ];
  }
  const counts = (entries: SystemicCoveredThemes["by_lens"]): string =>
    entries.map((entry) => `${entry.value} (${entry.count})`).join(", ") || "none";
  return [
    `${themes.finding_count} improvement(s) are banked, covering:`,
    "",
    `- **Lenses already used:** ${counts(themes.by_lens)}`,
    `- **Categories already used:** ${counts(themes.by_category)}`,
    `- **Components already implicated:** ${themes.files.join(", ") || "none"}`,
    "",
    "That is COVERED GROUND. Re-raising any of it — in the same words or in different ones — " +
      "is not a new finding and will not keep this loop open. This round owes a DEPARTURE: a " +
      "different axis, a different component, or a categorically better approach to something " +
      "the list above does not already name.",
  ];
}

function renderCharterProjection(bundle: ArtifactBundle): string[] {
  const register = bundle.charter_register;
  if (!register || register.status === "omitted") {
    return ["No charter register was produced for this run."];
  }
  // The three lane goal DAGs unmerged, the correspondences between them, and the
  // verified differences — the accounts stand side by side (never a unified telos).
  const projection = {
    lanes: register.lanes.map((lane) => ({
      kind: lane.kind,
      nodes: lane.nodes.map((n) => ({
        node_id: n.node_id,
        purpose: n.purpose,
        premise_height: n.premise_height,
        files: n.files,
        confidence: n.confidence,
      })),
      edges: lane.edges.map((e) => ({ from: e.from, to: e.to })),
    })),
    correspondences: register.correspondences.map((c) => ({
      correspondence_id: c.correspondence_id,
      members: c.members,
      basis: c.basis,
    })),
    differences: register.differences.map((d) => ({
      difference_id: d.difference_id,
      correspondence_id: d.correspondence_id,
      dimension: d.dimension,
      relation: d.relation,
      split: d.split,
      accounts: d.accounts.map((a) => ({ kind: a.kind, claim: a.claim })),
      gap: d.gap,
      routed_to: d.routed_to,
      fidelity: d.fidelity?.verdict,
    })),
    validation_issues: register.validation_issues,
  };
  return ["```json", JSON.stringify(projection, null, 2), "```"];
}

function renderAdjudication(bundle: ArtifactBundle): string[] {
  const adjudication = bundle.conceptual_review_adjudication;
  if (!adjudication) {
    return ["No deep conceptual adjudication record was produced."];
  }
  return [
    `Round: \`${adjudication.round_id}\``,
    "",
    "```json",
    JSON.stringify(
      {
        contributors: adjudication.contributors.map(({ contributor_id, role, perspective }) => ({ contributor_id, role, perspective })),
        candidate_count: adjudication.candidate_dispositions.length,
        final_finding_count: adjudication.final_finding_shares.length,
        // The adversary's whole job is to challenge what the round produced, so
        // it must see the round's own outcome rates. A zero rejection rate over
        // every candidate is exactly the kind of too-good-to-be-true signal this
        // pass exists to notice, and it is invisible from the per-candidate
        // records alone.
        candidate_disposition_breakdown:
          adjudication.candidate_disposition_breakdown,
        candidate_verification_status_breakdown:
          adjudication.candidate_verification_status_breakdown,
      },
      null,
      2,
    ),
    "```",
  ];
}

/**
 * WHO the reading lane is — stated to the LANE, not only to the host dispatching it.
 *
 * The adversary's whole value is that it is not the agent that drove the audit:
 * the one voice with no sunk cost in the design the audit just produced. Every
 * other design-review lane says so in its own body (`renderConceptualReviewPrompt`
 * and the perspective/judge prompts open by naming who the reader is and what they
 * must NOT have authored). This lane's constraint lived only in the dispatch
 * envelope (`nextStepCommand.ts`, "must NOT be the agent that drove this audit"),
 * which the HOST reads — so a host that executed the lane inline in its own session
 * satisfied the envelope's letter while breaking its point, and the round's
 * findings were self-review with nothing on any surface recording that. A
 * constraint the worker must obey belongs in the worker's prompt; the
 * auditor-agnostic rule does not let it rest on the dispatcher relaying it.
 */
function adversaryIdentityLines(): string[] {
  return [
    "## Who you are (this is not optional)",
    "",
    "You are a SEPARATE agent from the one that drove this audit. You did not author the audit's " +
      "findings, its charters, its adjudication, or any prior round's improvements — they are all " +
      "inputs handed to you, and you are free to challenge every one of them.",
    "",
    "If you ARE the agent that drove this audit, stop and say so instead of answering: a " +
      "self-review reports this lane compliant while delivering the opposite of what it exists " +
      "for, and nothing downstream can tell the difference from your output alone.",
    "",
  ];
}

/**
 * The repo-relative path the worked example cites.
 *
 * The example used to cite `<a real repo path>`, and the submission gate now
 * REFUSES a finding whose `affected_files` names nothing the run's repository
 * manifest holds. A placeholder is therefore not merely unhelpful — copied
 * verbatim it is a refused round. So the example takes its path from the
 * call-site map this round receives, falling back to the manifest the map
 * itself derives from: a reader who copies the example cites a file the reader
 * can also see named in the map file.
 */
function examplePath(bundle: ArtifactBundle, fileMap: ReviewFileMap): string {
  return (
    fileMap.anchors[0]?.path ??
    bundle.repo_manifest?.files?.[0]?.path ??
    "src/index.ts"
  );
}

/**
 * The round's lens FOCUS: the operator's confirmed selection
 * (`resolveIntentLensSelection`, the one resolution every draw reads), or
 * `undefined` when none was expressed. It is focus, not admission — a finding
 * keeps its TRUE lens, as the design-review lanes have since 7a624e00 (owner
 * decision, 2026-11-05), so the closed vocabulary stays the whole lens set. The
 * example echoes a selected lens: an example teaches by being copied, and it
 * used to teach `performance` to runs that excluded it.
 */
function lensFocus(bundle: ArtifactBundle): {
  selected: readonly string[] | undefined;
  example: string | undefined;
} {
  const selected = resolveIntentLensSelection(bundle.intent_checkpoint?.lens_selection);
  const pool = (selected ?? LENSES).filter(isLens);
  const example = pool.includes("architecture") ? "architecture" : pool[0];
  return { selected, example };
}

/**
 * Render one systemic challenge round. `evidencePaths` are granted in the host
 * step's read set as REFERENCE (`systemicEvidencePaths`); the prompt carries
 * their projections, so the round opens one only to check a specific claim.
 */
export function renderSecondOrderAdversaryPrompt(opts: {
  round: number;
  metrics: AggregateMetricsDigest;
  submissionPath: string;
  bundle: ArtifactBundle;
  evidencePaths: readonly string[];
}): string {
  const lenses = lensFocus(opts.bundle);
  const decisions = opts.bundle.systemic_challenge?.decisions;
  if (decisions !== undefined) {
    const pending = decisions.flatMap((decision) => {
      const check = decision.checks.find((candidate) => candidate.id === decision.active_check_id);
      if (!check) return [];
      const latest = decision.history.at(-1);
      const consumed = new Set([...decision.history.map((answer) => answer.check_id), check.id]);
      return [{
        id: decision.id,
        question: decision.question,
        options: decision.options,
        initial_recommendation: decision.recommendation,
        settled_checks: decision.history.slice(0, -1).map(({ check_id, conclusion }) => ({ check_id, conclusion })),
        latest_answer: latest && { check_id: latest.check_id, conclusion: latest.conclusion, evidence: latest.evidence },
        check,
        focus: latest?.next_focus ?? check.claim,
        remaining_checks: decision.checks.filter((candidate) => !consumed.has(candidate.id)),
      }];
    });
    const exampleResults = pending.map(({ id, check }) => ({
      decision_id: id,
      check_id: check.id,
      outcome: "decided",
      evidence: ["Replace with the actual file, symbol, and observation."],
      conclusion: "Replace with the recommendation and its cost and benefit.",
    }));
    return [
      "# Systemic design challenge: test the current recommendation",
      "Work independently of discovery and prior answers. Challenge the recommendation, not the wording. Do not run another whole-project search.",
      "Earlier evidence is in the bound Frozen decision register listed under Read-only context files. Search by decision id and history check_id; read only the matching entry when its evidence bears on the active check. Do not rerun settled checks.",
      "For each pending decision, run only its selected check. Inspect the exact code or authoritative evidence, test the competing explanation, and say how the result changes the tradeoff.",
      "Use decided to recommend an option (including keeping the design) with concrete cost/benefit. Use narrowed only when new evidence settles something and an unused listed check could still change the decision; name that check and narrow its focus based on what you just learned. Use unresolved when a decision still depends on unavailable evidence or no remaining check would help. Name the missing evidence rather than retrying.",
      "A genuinely different alternative can change the recommendation on this decision, but cannot create new checks. Report useful side findings without extending the agenda. Keep their true lens, cite source symbols and affected paths, and include evidence. Do not file a speculative improvement as a verified finding.",
      "Work on independent decisions in parallel if your host supports it; combine the per-decision answers in the single bound result.",
      "Return exactly one result per pending decision. Briefly record the result of the selected check and the cost or benefit it establishes. Return findings: [] if there are no new grounded improvements.",
      "",
      JSON.stringify(pending, null, 2),
      "",
      "Use the following JSON as the result field of the bound envelope shown below. The decision and check IDs are prefilled; keep them exactly as issued. Replace the example reasoning and choose the actual outcome.",
      'For "narrowed", add both "next_check_id" (exact unused ID from remaining_checks) and "next_focus" (the narrower question supported by your new evidence). For "decided" or "unresolved", omit both fields entirely; do not send null or placeholders.',
      'For side findings, supply id, title, category, severity, confidence, lens, summary, a nonempty evidence array, and affected_files with at least one exact repo-relative path. For example use category "systemic_improvement", severity "low", confidence "high", and the applicable lens.',
      ...(lenses.selected !== undefined
        ? [`The operator selected these lenses for this audit: ${lenses.selected.join(", ")}. Stay on the issued decision checks; report side findings under their true lens.`]
        : []),
      `Allowed lens values: ${LENSES.join(", ")}.`,
      ...(lenses.example !== undefined
        ? [`For example, a side finding that genuinely belongs to that lens would use ${JSON.stringify({ lens: lenses.example })}.`]
        : []),
      "",
      "\`\`\`json",
      JSON.stringify({ phase: "challenge", results: exampleResults, findings: [] }, null, 2),
      "\`\`\`",
      'If the host must stop, include any completed results plus "stop": { "forced": true, "reason": "..." }; unfinished checks will be reported, not called resolved.',
      `Write the bound envelope to \`${opts.submissionPath}\`.`,
    ].join("\n");
  }
  const metricLines = opts.metrics.rollups.map(
    (rollup) => `- ${rollup.label}: ${rollup.count} ${rollup.unit}`,
  );
  metricLines.push(`- Max fan-out (out-degree): ${opts.metrics.max_fan_out}`);
  const bankedFindings = priorFindings(opts.bundle);
  const evidencePaths = uniqueSorted(opts.evidencePaths);
  const fileMap = adversaryFileMap(opts.bundle, bankedFindings);
  const exampleFilePath = examplePath(opts.bundle, fileMap);

  return [
    "# Design review — systemic improvement-seeking challenge (second-order adversary)",
    "",
    `You are a SEPARATE second-order adversary. This is the discovery wave (submission ${opts.round}).`,
    `The audit already banked ${bankedFindings.length} distinct finding(s). Find what those findings and their contributors missed.`,
    "",
    ...adversaryIdentityLines(),
    "## Mandate — optimization / better-way, NOT defect-finding",
    "",
    "Do NOT hunt ordinary bugs (other lenses own that). Press for SUPERIOR ALTERNATIVES to things that currently work:",
    "- What is **redundant** — done more than once or more than needed?",
    "- What is **serial that could be parallel**?",
    "- What is **duplicated** across places that should share one mechanism?",
    "- What is **over-built** — complexity with no payload?",
    "- What **assumption went unquestioned**?",
    "- Is there a **categorically better approach** for a whole subsystem?",
    "",
    "## What this prompt already digests, and the reference artifacts behind it",
    "",
    "This prompt carries the evidence the round needs, pre-digested: the charter register's " +
      "stated-purpose/goal/delta projection, the conceptual contributors and outcome counts, " +
      "every banked finding, and the covered themes — all below — and the " +
      "deterministic leads on uncovered ground, inside the call-site map slices. Do NOT read the raw " +
      "artifacts whole. They are granted as REFERENCE: open one only to check a specific claim a " +
      "projection raises, and read only the part that claim needs." +
      (evidencePaths.length > 0 ? "" : " No reference artifact exists for this run."),
    ...evidencePaths.map((path) => `- \`${path}\``),
    "",
    "## Prior verified recon — look up relevant anchors on uncovered ground",
    "",
    // The index only: the slices reach the lane as read-only context files its
    // emission site binds (`adversaryFileMapContext`).
    ...adversaryFileMapContextFor(opts.bundle, bankedFindings, fileMap).summaryLines,
    "## Stated-purpose / goal / delta projection",
    "",
    "Treat a triangulated purpose as a lead. Preserve disagreement, and inspect the full artifact when the projection raises a question:",
    ...renderCharterProjection(opts.bundle),
    "",
    "## Conceptual contributors and outcomes",
    "",
    ...renderAdjudication(opts.bundle),
    ...(opts.bundle.conceptual_review_adjudication
      ? ["For specific dispositions or attribution, look up the contributor, candidate, or final finding ID in the adjudication reference."]
      : []),
    "",
    "## Actual banked findings",
    "",
    ...renderPriorFindings(bankedFindings),
    "",
    "## Covered themes — what this round must depart from",
    "",
    ...renderCoveredThemes(summarizeCoveredThemes(bankedFindings)),
    "",
    "## Variation bar (required)",
    "",
    "For every finding you submit, you must be able to state — in its `summary` — which axis it " +
      "departs on relative to the covered themes above: a component no banked finding names, a " +
      "mechanism class none of them addresses, or a categorically different approach to something " +
      "they only patch. A finding that cannot name its axis is a restatement, and this loop closes " +
      "on restatements rather than counting them as progress.",
    "",
    "## Repository/source verification (required)",
    "",
    "Use the repository and the strongest structural tools available. The call-site map slices are " +
      "your starting recon for uncovered ground — verify the sites your improvements build on, " +
      "rather than rebuilding the map. For every proposed improvement, inspect exact source sites, trace " +
      "relevant callers and callees in both directions, and verify the affected paths. Before any " +
      "negative or exhaustive claim, check structural-index coverage/freshness and directly read " +
      "every reported gap. If equivalent symbol search, bidirectional tracing, exact snippets, or " +
      "coverage accounting is unavailable, state that limitation and do not present the claim as " +
      "comprehensive. Aggregate counts and prior-review consensus are never proof.",
    "",
    "## Aggregate metrics (supporting evidence — necessary, NOT sufficient)",
    "",
    "Language-neutral counts are leads only, never proof:",
    ...metricLines,
    "",
    "## Lens and evidence (required)",
    "",
    "- Tag each finding with the lens it genuinely belongs to, from the closed `lens` list below. " +
      "Do not default everything to `architecture`.",
    ...(lenses.selected !== undefined
      ? [
          `- The operator selected these lenses for this audit: ${lenses.selected.join(", ")}. ` +
            "Spend this round there. A finding that genuinely belongs to another lens is still " +
            "filed under the lens it belongs to — never relabelled into a selected one.",
        ]
      : []),
    ...(lenses.example === undefined
      ? ["- The selected question focus has no matching finding lens. Use the allowed lens values below for any grounded findings; the example leaves findings empty."]
      : []),
    "- Every finding needs at least one `evidence` entry: write down what your source verification " +
      "actually found. A finding submitted without one is REFUSED.",
    "- Cite SYMBOLS, not line numbers — a function, type, or exported name, with the file that " +
      "holds it. A line number is wrong after the next edit; a symbol name survives. Aggregate " +
      "counts are not evidence on their own; name the thing you read.",
    "",
    "## Grounding — every improvement names a real file (required)",
    "",
    "Each finding's `affected_files` must name at least one file THIS repository holds, written " +
      "repo-relative and spelled as the call-site map slices and the manifest spell it. A submission carrying an " +
      "improvement that names no such file is REFUSED as a whole, and the refusal names the " +
      "finding: correct the path and resubmit. An improvement pointing at nothing cannot be " +
      "verified, dispatched, or remediated.",
    "",
    "## Closed field vocabularies",
    "",
    `- \`severity\`: ${FindingSeveritySchema.options.join(" | ")}`,
    `- \`confidence\`: ${FindingConfidenceSchema.options.join(" | ")}`,
    `- \`lens\`: ${LENSES.join(" | ")}`,
    "",
    "Each list is closed. A value outside it refuses the submission — write one member, never the " +
      "list itself.",
    "",
    "## Build the decision agenda",
    "",
    "Open-ended discovery happens here, not on every follow-up. Use the goals, critical workflows and architectural assumptions as leads. Where available, compare with external tools, established approaches, or deleting a subsystem altogether. Ground comparisons in how this project works; say what external evidence was unavailable.",
    "Turn consequential tradeoffs into concrete questions. Give competitive options (including keeping the design), your current recommendation and why it wins on present evidence, and the specific claims an independent challenger should test.",
    "For each check, name the disputed claim, how to verify it, and which recommendation would change under which result. Order the checks so the most decisive one goes first. Include genuinely different evidence checks, not ways to rephrase the same question. This agenda fixes the available checks for this snapshot; a later wave can choose an unused one or close the question.",
    "File already-grounded improvements in findings even if they are not worth follow-up. An empty agenda means discovery found no consequential open decision worth checking. Explain what you examined in discovery_summary, including gaps; an empty findings array alone is not a convergence signal.",
    "",
    "## IDs",
    "Decision and check IDs use lowercase ASCII letters or digits with single hyphens between words (e.g. trace-resume-ids). Keep decision IDs unique across the agenda and check IDs unique within a decision.",
    "",
    "Supply a short, stable `id` of your own per finding. The tool namespaces it per round, so the " +
      "same id in two rounds can never stand for two different improvements.",
    "",
    "## Output",
    "",
    `This example is the domain object for \`result\`, not a standalone submission. Submit the complete bound review envelope shown at the end of the prompt to \`${opts.submissionPath}\`.`,
    "",
    "```json",
    "{",
    '  "phase": "discover",',
    '  "discovery_summary": "<important assumptions checked and evidence gaps>",',
    '  "agenda": [{ "id": "share-planner", "question": "<decision>", "options": ["keep separate", "share a function"], "recommendation": "<current tradeoff and preferred option>", "checks": [{ "id": "trace-resume-ids", "claim": "<disputed claim>", "how": "<source or evidence to inspect>", "decision_effect": "<how either outcome changes the choice>" }] }],',
    ...(lenses.example === undefined ? ['  "findings": []'] : [
      '  "findings": [{',
      '    "id": "<your short id>",',
      '    "title": "<the improvement>",',
      '    "category": "systemic_improvement",',
      '    "severity": "medium",',
      '    "confidence": "high",',
      `    "lens": ${JSON.stringify(lenses.example)},`,
      '    "summary": "<what to do, why it is better, which axis it departs on, and source verification>",',
      '    "evidence": ["<symbol you read, the file holding it, and what you found there>"],',
      `    "affected_files": [{ "path": ${JSON.stringify(exampleFilePath)} }]`,
      "  }]",
    ]),
    "}",
    "```",
    "",
    'If the host must stop, add "stop": { "forced": true, "reason": "..." } and preserve the agenda and findings you did deliver.',
    "",
  ].join("\n");
}
