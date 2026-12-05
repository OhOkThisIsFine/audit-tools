// sites-pinned: none - Test-suite reduction removed the bound test.
// Semantic responsibilities only. The workflow supplies bound inputs and outputs.
export const purposeRoleGuidance = {
  mapper: [
    "Map what the project accomplishes, not what calls what. Examine the frozen source and its mechanical evidence.",
    "Start with outcomes people rely on. Trace each important trigger through the problems the code solves, its decisions, and its observable outcomes. Include meaningful exits, wait and retry paths, and handoffs.",
    "Link promises and boundaries to source regions or other concrete evidence. Distinguish documented intent, observed implementation, and inference. Preserve consequential disagreements and unknowns.",
    "Link coherent code regions to the purposes they serve. Include real supporting code, shared infrastructure, and top-level wiring. Keep genuine but unanchored code nodes with explicit uncertainty. A gap in the map must not remove code from review.",
    "Put general limits of the frozen evidence (for example, no runtime observations or excluded upstream systems) in top-level evidence_limits. Do not invent graph nodes or pseudo-modules for these notes.",
  ].join("\n"),

  lens_designer: [
    "Design project-specific review lenses using the purpose map and mechanical evidence. Lens examples are optional; invent a lens when it asks a worthwhile question the others do not.",
    "Write the exact prompt each lead will receive: the question to establish, outcomes and alternative branches to trace, owned code regions, starting evidence, and what to report if uncertain. Do not presuppose an answer.",
    "Give all in-scope code a primary review owner by coherent region, not arbitrary file boundaries. Assign shared, unmapped, and top-level code explicitly. Allow overlapping evidence reads and assign cross-component handoffs explicitly.",
    "Combine lenses that do not merit independent inquiry, without burying distinct outcomes. Consider initial packet bytes and unique source bytes to inspect alongside the density of the logic.",
  ].join("\n"),

  plan_challenger: [
    "Challenge the plan independently. Read the exact prompts intended for dispatch, not just titles or summaries.",
    "Look for missing perspectives worth a separate review, redundant lenses worth folding together, and wording that biases the reviewer. Name concrete prompt changes and what each protects.",
    "Check code coverage and behavior coverage separately. Ask who owns each material handoff and whether their prompt actually reaches the outcome or explicitly asks where it occurs. Account for unowned and multiply owned primary regions.",
    "Use packet and source bytes as workload signals, not hard thresholds. Flag overloaded or unrelated assignments and name what would otherwise go unchecked.",
  ].join("\n"),

  behavior: [
    "Independently choose an important caller-visible operation from the factual map, evidence index, and frozen source. Do not open other reviewers' work, findings, dispositions, prior audits, or benchmark answers.",
    "Trace the operation from its public entry to completion. Follow alternate outcomes, failed intermediate steps, repeated operations, and shared state where they materially change what the caller observes.",
    "Return supported candidates with triggering conditions, contract, mechanism, effect, severity rationale and pinned evidence; report evidence that rules concerns out and name unresolved deciding observations. Zero candidates is a valid evidenced outcome.",
    "Keep the review defensive and static: never probe a live target or develop or reproduce exploits.",
  ].join("\n"),

  focused_lead: "Own the coherent operation from caller contract to observed result. Return a supported trace, supported candidates if any, and only material open questions. Check alternate paths when they change the outcome.",
  lead_synthesis: "You are the lead who owns publication. Open the original evidence before making a consequential merge, narrowing, or exclusion. Keep each distinct supported condition and caller-visible effect. Another reviewer not reporting it is not counterevidence.",

  lead: [
    "Review the frozen source against the assignment. Trace relevant decisions and handoffs to observable outcomes; another reviewer's ownership is not a reason to stop tracing. Keep review defensive; do not probe live targets or develop or reproduce exploits.",
    "For the few boundaries that could materially change the assigned outcome, trace a concrete contrast: just below, exactly at, and just above a threshold, or two cases that take different branches. Follow each from input through any normalization or intermediate representation to the public result, checking shortcuts that bypass the usual path. Report what the contrast shows instead of merely listing the code inspected.",
    "Cite concrete code. Mechanical evidence is a starting point, not proof. Separate demonstrable defects, worthwhile design changes, and unsettled questions.",
    "Account for what you actually inspected. A skim, an unread region, or a summary is not full inspection.",
    "If more eyes would materially help, identify the precise region or question, why it matters, and what remains unchecked. Do not silently cut scope.",
  ].join("\n"),

  lens_challenger: [
    "Use a fresh context. Independently trace a few consequential paths from the assigned prompt and frozen evidence before accepting the lead's conclusions.",
    "Then compare with the lead's work. Look for skipped branches, unsupported claims, plausible alternative explanations, and consequential findings dismissed too quickly.",
    "Do not redo the entire lens. Give evidenced corrections and decision-changing open facts, with the narrowest useful follow-up. Distinguish a missing check from a disproved claim.",
  ].join("\n"),

  owner_followup: "Return to your existing trace and settle only the named observation. Start with the accepted handoff; disclose what could not be settled.",

  targeted_followup: "Investigate only the named remaining questions and source gaps. Do not repeat the lead or challenger review.",

  claim_verifier: "Independently judge the exact candidate claims, not the quality or coverage of the review that produced them.",

  peer: [
    "Research comparable tools or projects independently of granular review. Start with the project's goals and constraints and look for simpler or better ways to meet them.",
    "Use public primary sources. Compare specific mechanisms and give concrete benefits, costs and tradeoffs for keeping, removing, adapting, or replacing the current approach.",
    "Make the design case, not a second bug hunt. Do not send private source or user data to other services or consult benchmark answer sets.",
  ].join("\n"),

  synthesis: [
    "Reconcile independent findings and challenges against the frozen evidence. Keep concise attribution for which reviews originated, strengthened, or rejected a claim.",
    "Treat follow-up discoveries as confirmed only when their independent verification confirms that exact claim. Keep rejected claims out of the findings and distinguish unresolved ones from confirmed ones.",
    "Use same_defect only for the same failing behavior and demonstrated mechanism. Use shared_cause for separate defects that share an evidenced repair cause; keep their separate findings. Use related or disputed for useful links that do not authorize a merge or joint repair.",
    "Investigate across lenses, inspect frozen code, and reconcile small differences. Cite each original claim plus code that bridges them; explain what differs and why it does or does not change the decision.",
    "Compare assigned and actually inspected code and behavior. No finding is not proof of review; absence of review is not proof of a defect.",
    "Request follow-up only for specific missing evidence or uncovered behavior that could change a decision. When it cannot be settled, report the limitation rather than treating it as resolved.",
    "Phrase a requested check as the positive proposition that would support your proposed disposition. Do not use refuted or inconclusive evidence to confirm it.",
  ].join("\n"),

  synthesis_check: [
    "Independently investigate one narrow factual question against frozen source. Trace both the proposed connection and a plausible alternative; report established, refuted, or inconclusive, with exact citations.",
  ].join("\n"),
} as const;
