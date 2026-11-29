// sites-pinned: tests/remediate/remediate-state-invariants.test.ts, tests/remediate/cp-node-1-regressions.test.ts
/**
 * Fold a confirmed checkpoint's structured `InterpretedIntent` into remediation
 * execution-unit ordering (DC-1, remediate half).
 *
 * The user's `free_form_intent` is interpreted ONCE, deterministically, by the
 * single shared interpreter (`interpretFreeFormIntent`) into lens weights,
 * priority signals, and scope emphases. This module consumes that structured
 * signal to reorder execution units. Original source findings remain byte-exact.
 *
 * Hard boundaries (mirroring audit's planning boost):
 * - ORDERING ONLY. Intent never drops, filters, or mutates a finding — dropping
 *   is the review/clarification gate's job (DC-1 tradeoff note). Every input
 *   finding retains its position. Every unit is present in the output.
 * - INV-S04: the verbatim `free_form_intent` string is never read here. Only the
 *   derived `InterpretedIntent` (lens weights / priority / scope) is consumed, so
 *   the raw directive can never leak into a worker prompt via the ordering path.
 * - STABLE. Units tied on weight and verification priority retain their input order.
 *
 * Pure and synchronous — no IO, no LLM.
 */

import type { InterpretedIntent, Finding, ExecutionUnit } from "audit-tools/shared";
import { severityRank } from "audit-tools/shared";

/** Boost added to a finding whose lens the intent emphasised (lensWeights). */
const LENS_EMPHASIS_BOOST = 10;
/** Boost added to a finding whose file path matches a scope-emphasis clause. */
const SCOPE_EMPHASIS_BOOST = 5;
/** Flat boost when the intent carried any priority/urgency signal at all. */
const PRIORITY_SIGNAL_BOOST = 3;

// Leading scope-verb phrases (focus on / prioritise / ignore / …) that prefix a
// scope-emphasis clause; stripped so the needles are the path/identifier targets,
// not the directive verb. Mirrors the shared SCOPE_PATTERNS lead-ins.
const SCOPE_LEADIN_RE =
  /^(?:focus(?:ing)?\s+on|focused\s+on|prioriti[sz]e?d?|prioriti[sz]ing|ignore|ignoring|skip(?:ping)?|exclude?d?|excluding|concentrate\s+on|look\s+at|check(?:\s+only)?(?:\s+the)?|limit(?:ed)?\s+to|restrict(?:ed)?\s+to|only\s+(?:in|within|for|\w+))\s+/i;

/**
 * Lower-cased path/identifier needles extracted from a set of scope-emphasis
 * clauses. A clause like "focus on src/auth" yields the needle "src/auth" (the
 * directive verb is stripped); multi-target clauses split into one needle per
 * token. These are substring-matched against a finding's file paths.
 *
 * Shared tokenizer for BOTH polarities — see {@link scopeIncludeNeedles} and
 * {@link scopeExcludeNeedles}, which call this with the caller's already
 * polarity-separated clause array (`intent.scopeEmphasis` /
 * `intent.scopeExclusions`) so a needle's polarity is never re-derived from
 * clause text here.
 */
function extractScopeNeedles(clauses: string[]): string[] {
  const needles: string[] = [];
  for (const clause of clauses) {
    const target = clause.toLowerCase().replace(SCOPE_LEADIN_RE, "").trim();
    if (target.length === 0) continue;
    for (const token of target.split(/[\s,]+/)) {
      const t = token.replace(/[.;:!?]+$/g, "").trim();
      // Keep path-like or identifier-like tokens; drop bare stop-words.
      if (t.length >= 2 && /[a-z0-9/_.-]/i.test(t)) needles.push(t);
    }
  }
  return needles;
}

/** Needles from INCLUSION-polarity scope clauses (`intent.scopeEmphasis`) — a
 * match BOOSTS a finding's weight. */
function scopeIncludeNeedles(intent: InterpretedIntent): string[] {
  return extractScopeNeedles(intent.scopeEmphasis);
}

/** Needles from EXCLUSION-polarity scope clauses (`intent.scopeExclusions`) —
 * a match must never boost a finding's weight (COR-a0648a7d): the user asked
 * the dispatcher to de-emphasise this scope, not promote it. Tolerates an
 * absent `scopeExclusions` (`?? []`) — every `InterpretedIntent` produced by
 * `interpretFreeFormIntent` carries it, but a hand-constructed intent object
 * that predates this field must degrade to "no exclusions", not throw. */
function scopeExcludeNeedles(intent: InterpretedIntent): string[] {
  return extractScopeNeedles(intent.scopeExclusions ?? []);
}

/** True when any of the finding's affected-file paths contains a scope needle. */
function matchesScope(finding: Finding, needles: string[]): boolean {
  if (needles.length === 0) return false;
  for (const file of finding.affected_files ?? []) {
    const path = (file.path ?? "").toLowerCase().replace(/\\/g, "/");
    if (path.length === 0) continue;
    for (const needle of needles) {
      if (path.includes(needle)) return true;
    }
  }
  return false;
}

/**
 * The intent-derived ordering weight for a single finding: its severity base
 * plus boosts for an emphasised lens and any priority signal, PLUS/MINUS a
 * scope-match adjustment. Higher weight sorts earlier. When the intent is
 * empty (no lens weights, scope, or priority), this collapses to the severity
 * base, so an absent/empty `free_form_intent` leaves ordering driven purely by
 * severity.
 *
 * Scope-match sign convention (COR-a0648a7d / COR-a0648a7d-2): a finding
 * matching an EXCLUSION needle (e.g. "ignore vendor/") is DEBOOSTED — checked
 * first, and takes precedence over an incidental inclusion match — so a scope
 * the user asked to avoid can never rank ahead of an unmatched finding, let
 * alone an included one. A finding matching only an INCLUSION needle is
 * boosted, unchanged from before this fix.
 */
export function findingIntentWeight(
  finding: Finding,
  intent: InterpretedIntent,
  includeNeedles: string[] = scopeIncludeNeedles(intent),
  excludeNeedles: string[] = scopeExcludeNeedles(intent),
): number {
  // Base ordering weight: the canonical severity rank (critical=5 … info=1),
  // derived in audit-tools/shared from SEVERITIES. Never a local rank table —
  // the copies previously drifted (0-based vs 1-based, inverted ordering), and
  // tests/shared/finding-ranks.test.ts refuses one anywhere under src/.
  let weight = severityRank(finding.severity);
  const lens = (finding.lens ?? "").trim();
  if (lens.length > 0 && intent.lensWeights[lens as keyof typeof intent.lensWeights] !== undefined) {
    weight += LENS_EMPHASIS_BOOST;
  }
  if (matchesScope(finding, excludeNeedles)) {
    weight -= SCOPE_EMPHASIS_BOOST;
  } else if (matchesScope(finding, includeNeedles)) {
    weight += SCOPE_EMPHASIS_BOOST;
  }
  if (intent.prioritySignals.length > 0) {
    weight += PRIORITY_SIGNAL_BOOST;
  }
  return weight;
}

/** True when the interpreted intent carries no ordering signal at all. Tolerates
 * an absent `scopeExclusions` (`?? []`) — see {@link scopeExcludeNeedles}. */
function intentIsEmpty(intent: InterpretedIntent): boolean {
  return (
    Object.keys(intent.lensWeights).length === 0 &&
    intent.prioritySignals.length === 0 &&
    intent.scopeEmphasis.length === 0 &&
    (intent.scopeExclusions ?? []).length === 0
  );
}

export interface IntentOrderingResult {
  findings: Finding[];
  units: ExecutionUnit[];
}

/**
 * Reorder `units` by intent-derived weight (descending), stably. `findings` is
 * returned unchanged.
 *
 * - Units sort by the MAX `findingIntentWeight` of their member findings (so a
 *   block carrying an emphasised finding is dispatched first). Within each
 *   weight, keep the original severity slots and put confirmed units first
 *   among the occupants of slots with the same highest member severity.
 *   Both cohorts keep their original order, as do items within each block.
 * - When the intent carries no signal, both arrays are returned UNCHANGED (no
 *   reordering, no severity-shuffle) so behaviour is a strict no-op without a
 *   `free_form_intent`.
 *
 * Never adds, drops, or mutates a finding/block — ordering only.
 */
export function applyIntentOrdering(
  findings: Finding[],
  units: ExecutionUnit[],
  intent: InterpretedIntent,
): IntentOrderingResult {
  if (intentIsEmpty(intent)) {
    return { findings, units };
  }

  const includeNeedles = scopeIncludeNeedles(intent);
  const excludeNeedles = scopeExcludeNeedles(intent);
  const rankByFinding = new Map(findings.map((finding) => [
    finding.id,
    {
      weight: findingIntentWeight(finding, intent, includeNeedles, excludeNeedles),
      severity: severityRank(finding.severity),
      confirmed: finding.verification_status === "judge_confirmed",
    },
  ]));

  interface SeveritySlots {
    indices: number[];
    confirmed: ExecutionUnit[];
    unconfirmed: ExecutionUnit[];
  }
  const groups = new Map<number, {
    slots: ExecutionUnit[];
    bySeverity: Map<number, SeveritySlots>;
  }>();
  for (const unit of units) {
    let weight = -Infinity;
    let severity = 0;
    let confirmed = false;
    for (const id of unit.source_finding_ids) {
      const rank = rankByFinding.get(id);
      if (!rank) continue;
      weight = Math.max(weight, rank.weight);
      severity = Math.max(severity, rank.severity);
      confirmed ||= rank.confirmed;
    }
    if (weight === -Infinity) weight = 0;

    let group = groups.get(weight);
    if (!group) {
      group = { slots: [], bySeverity: new Map() };
      groups.set(weight, group);
    }
    let groupSlots = group.bySeverity.get(severity);
    if (!groupSlots) {
      groupSlots = { indices: [], confirmed: [], unconfirmed: [] };
      group.bySeverity.set(severity, groupSlots);
    }
    groupSlots.indices.push(group.slots.length);
    group.slots.push(unit);
    (confirmed ? groupSlots.confirmed : groupSlots.unconfirmed).push(unit);
  }

  const orderedUnits = [...groups.keys()].sort((a, b) => b - a).flatMap((weight) => {
    const group = groups.get(weight)!;
    for (const { indices, confirmed, unconfirmed } of group.bySeverity.values()) {
      [...confirmed, ...unconfirmed].forEach((unit, index) => {
        group.slots[indices[index]!] = unit;
      });
    }
    return group.slots;
  });

  return { findings, units: orderedUnits };
}
