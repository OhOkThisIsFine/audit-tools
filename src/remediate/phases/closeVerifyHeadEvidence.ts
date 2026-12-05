import { contentSha256 } from "../../shared/submission/hostHandoffCore.js";
// sites-pinned: none - Test-suite reduction removed the bound test.
import {
  auditReadOf,
  enumerateTrackedFilePaths,
  fileContentAtRef,
  gitRefExists,
  headCommit,
  isBareBasename,
  normalizeForMatch,
  normalizeRepoPath,
  quoteMatches,
  resolveBasenameToTrackedPath,
  stripEmittedLinePrefix,
  toPosixPath,
} from "audit-tools/shared";
import type { Finding, RemediationItemState, RemediationPlan, SourceVerification, FindingDisposition } from "../state/types.js";

/**
 * Source-specific read-at-HEAD verification. A source is eligible when every
 * linked execution unit claims verified no-change, or the accepted plan
 * explicitly proposes already-fixed/refuted. One shared unit never shares a
 * verdict across its original findings.
 *
 * Two reads are required: B is the audit's recorded commit, never remediation's
 * start or an internal graph baseline. Present at B and absent at HEAD identifies
 * a changed anchor, not a changed behavior. Absent at B rejects the original
 * citation, not the claim; present at both withholds judgment. Missing B,
 * dirty-at-audit files, missing/ambiguous quotes and unreadable
 * sources withhold rather than guessing. The existing exact matching/provenance
 * mechanisms below enforce those distinctions.
 *
 * Every eligible source is rechecked; old determinations are cleared before the
 * read. New evidence records bind the source content and reviewed plan revision
 * and name the actual HEAD. Reporting independently refuses incomplete,
 * contradictory, or stale source evidence. Captured analyzer verdicts remain
 * independent of the source's read-at-HEAD determination.
 */

export interface HeadEvidenceOverrides {
  /**
   * Test-injectable source; production callers pass none. Reads one file's
   * content at a ref — the seam BOTH of the leg's reads go through, so a test
   * can drive the two-read rule without a second commit on disk.
   */
  readAtRef?: (root: string, ref: string, file: string) => Promise<string | undefined>;
}

interface HeadEvidenceRecord {
  finding_id: string;
  reason: string;
}

export interface HeadEvidenceOutcome {
  ran: boolean;
  head: string | null;
  base: string | null;
  withheld: HeadEvidenceRecord[];
}

const NO_OP: HeadEvidenceOutcome = { ran: false, head: null, base: null, withheld: [] };

/**
 * Write one close leg's fields onto a source's verification entry, bound to the
 * current plan revision and source payload.
 *
 * The entry's two hashes bind EVERY field in it: the outcomes writer accepts the
 * whole entry or none of it. So the prior entry's other fields survive only when
 * the same two hashes already bound them. A field an earlier plan revision
 * recorded (carried forward by a replan) is dropped, never re-bound to this one.
 */
export function bindSourceVerification(
  prior: SourceVerification | undefined,
  binding: { review_revision_sha256: string; source_sha256: string },
  fields: SourceVerification,
): SourceVerification {
  const bound = prior?.review_revision_sha256 === binding.review_revision_sha256 &&
    prior.source_sha256 === binding.source_sha256;
  return { ...(bound ? prior : {}), ...fields, ...binding };
}

/**
 * How wide an emitted `NNN| ` line prefix this leg will strip when asking
 * whether a quote is absent. The emitter's own widths are per-delivery, and no
 * delivery manifest reaches close — so rather than guess one width, the leg
 * strips the widest prefix the emitted form can carry. That direction is the
 * safe one: over-stripping can only turn a "present" into a withheld record,
 * never an absent into a false `verified_already_fixed`.
 */
const PREFIX_WIDTH_MAX = 8;

/** Which cited anchor this leg will read, or `undefined` when none carries a quoted span. */
function anchorFor(finding: Finding): { path: string; quoted: string } | undefined {
  for (const location of finding.affected_files ?? []) {
    const quoted = location.quoted_text;
    if (typeof quoted === "string" && quoted.trim().length > 0) {
      return { path: location.path, quoted };
    }
  }
  return undefined;
}

/**
 * Resolve a cited path to the repo-relative path it names, or `undefined` when
 * nothing is there. A bare basename resolves against the tracked corpus exactly
 * as the grounding pass resolves it (INV-B3-3), so a nested `advance.ts` is not
 * false-negatived into looking like a phantom path.
 */
function resolveCitedFile(
  cited: string,
  corpus: ReadonlySet<string>,
): string | undefined {
  const trimmed = cited.trim();
  if (trimmed.length === 0) return undefined;
  if (!isBareBasename(trimmed)) return toPosixPath(trimmed);
  return resolveBasenameToTrackedPath(trimmed, corpus);
}

/** What one read of the cited file at one ref found. */
type SpanPresence =
  | { kind: "present" }
  | { kind: "absent" }
  /** The span is absent unnormalized but present once the emitted prefix is stripped. */
  | { kind: "ambiguous" }
  | { kind: "withheld"; reason: string };

/**
 * Whether a quoted span is present in `content` — the ONE predicate both reads
 * go through, so B and HEAD cannot disagree about what "present" means, and
 * neither can drift from the grounding pass whose identical test admitted the
 * finding (S7 tier-1).
 *
 * The emitted-`NNN| `-prefix branch strips the QUOTE, not the content, exactly
 * as `checkCitations` does (`quoteMatches(content, stripEmittedLinePrefix(quote,
 * width))`) — the prefix is attached to the span the worker was shown, so it
 * rides the quote. Stripping the CONTENT instead is not the same operation and
 * is silently wrong: it de-prefixes the file's other lines rather than the
 * quote's, so a quote that was genuinely recoverable reads as absent.
 *
 * The ambiguity is applied to BOTH reads, not only to HEAD: a quote the emitted
 * prefix was not stripped from reads as ABSENT under the raw test even when the
 * code is right there, so admitting that shape on one side and not the other
 * would let the prefix alone manufacture a verdict.
 */
function spanPresence(content: string, quoted: string): SpanPresence {
  if (normalizeForMatch(quoted).length === 0) {
    return { kind: "withheld", reason: "the cited quoted_text span is empty after normalization" };
  }
  if (quoteMatches(content, quoted)) return { kind: "present" };
  if (quoteMatches(content, stripEmittedLinePrefix(quoted, PREFIX_WIDTH_MAX))) {
    return { kind: "ambiguous" };
  }
  return { kind: "absent" };
}

/**
 * Determine one item from its finding's own cited anchor, read at BOTH B and
 * HEAD. The comparison can locate a stale anchor but cannot establish the
 * caller-visible behavior.
 */
async function determine(
  params: {
    root: string;
    head: string;
    base: string;
    /** Normalized `audit_read.dirty_paths` — files the audit read uncommitted. */
    dirtyAtBase: ReadonlySet<string>;
    corpus: ReadonlySet<string>;
    finding: Finding;
    readAtRef: NonNullable<HeadEvidenceOverrides["readAtRef"]>;
  },
): Promise<{ withheld: string; behaviorRecheck?: true }> {
  const { root, head, base, dirtyAtBase, corpus, finding, readAtRef } = params;
  const shortBase = base.slice(0, 12);
  const shortHead = head.slice(0, 12);
  const anchor = anchorFor(finding);
  if (!anchor) {
    // Too little evidence to decide. Stated, never guessed at: this is the
    // per-file lane's normal shape (it carries an `evidence` array, not
    // `quoted_text` spans), so the leg must decline rather than infer a defect
    // claim out of prose the finding never bound to a location.
    return { withheld: "the finding carries no verbatim quoted_text span on any cited location" };
  }
  const file = resolveCitedFile(anchor.path, corpus);
  if (!file) {
    return { withheld: `cited path '${anchor.path}' does not resolve to a tracked file; relocate and verify the behavior`, behaviorRecheck: true };
  }
  // A MEMBERSHIP test between two spellings of one file, so both sides go through
  // the one membership normalizer (`normalizeRepoPath`: posix, a leading `./`
  // stripped, case-folded). Folding case can only over-match, and an over-match
  // is a withhold — the safe direction for a check that exists to stop a verdict.
  if (dirtyAtBase.has(normalizeRepoPath(file))) {
    // Checked BEFORE any read: the blob at B is not what the audit read for
    // this file, so neither "present at B" nor "absent at B" says anything
    // about the span the finding quoted.
    return {
      withheld:
        `the audit read an uncommitted version of '${file}' (it is listed in audit_read.dirty_paths), ` +
        `so the blob at the audit-read commit ${shortBase} is not what the audit read`,
    };
  }
  const baseContent = await readAtRef(root, base, file);
  if (baseContent === undefined) {
    return { withheld: `'${file}' is not a readable file at the audit-read commit ${shortBase}` };
  }
  const basePresence = spanPresence(baseContent, anchor.quoted);
  if (basePresence.kind === "withheld") return { withheld: basePresence.reason };
  if (basePresence.kind === "ambiguous") {
    return {
      withheld:
        "the cited span matches at the audit-read commit only after stripping an emitted line prefix, so its presence there cannot be established",
    };
  }
  if (basePresence.kind === "present") {
    const headContent = await readAtRef(root, head, file);
    if (headContent === undefined) {
      return { withheld: `'${file}' is not readable at HEAD; relocate and verify the behavior`, behaviorRecheck: true };
    }
    const headPresence = spanPresence(headContent, anchor.quoted);
    if (headPresence.kind === "withheld") return { withheld: headPresence.reason };
    if (headPresence.kind === "ambiguous") {
      return {
        withheld:
          "the cited span matches at HEAD only after stripping an emitted line prefix, so its absence there cannot be established",
      };
    }
    if (headPresence.kind === "present") {
      // The code the finding quoted still stands at both reads. That is not a
      // refutation: a span still present proves only that the code is still
      // there — if the defect was real at B, it is still real at HEAD. This leg
      // makes no claim about the English of the finding, so it declines.
      return {
        withheld:
          `the cited span is present both at the audit-read commit ${shortBase} and at HEAD ${shortHead}, ` +
          "so this leg cannot tell a still-standing defect from a finding the code never showed",
      };
    }
    return {
      withheld:
        `the cited span in '${file}' changed between audit commit ${shortBase} and HEAD ${shortHead}; ` +
        "relocate the behavior and verify its observable outcome before closing the finding",
      behaviorRecheck: true,
    };
  }
  return {
    withheld: `the cited span was not found in '${file}' at the audited commit ${shortBase}; ` +
      "this refutes the citation, not the defect. Relocate and verify the behavior.",
    behaviorRecheck: true,
  };
}

export async function verifyHeadEvidenceAgainstFindings(params: {
  state: {
    plan?: Pick<RemediationPlan, "findings" | "units" | "source_dispositions" | "review_revision_sha256"> & { audit_read?: unknown };
    source_verifications?: Record<string, SourceVerification>;
    finding_dispositions?: Record<string, FindingDisposition>;
    items?: Record<string, RemediationItemState> | undefined;
  };
  root: string;
  overrides?: HeadEvidenceOverrides;
}): Promise<HeadEvidenceOutcome> {
  const { state, root, overrides } = params;
  // Verification is source-scoped: one unit can serve several sources and
  // one source can require several units. Never copy one source's verdict to
  // its siblings merely because they share an implementation assignment.
  const candidates = (state.plan?.findings ?? []).filter(finding => {
    if (state.finding_dispositions?.[finding.id]) return false;
    const disposition = state.plan?.source_dispositions.find(entry => entry.finding_id === finding.id);
    if (disposition?.status === "already_fixed" || disposition?.status === "refuted") return true;
    const units = (state.plan?.units ?? []).filter(unit => unit.source_finding_ids.includes(finding.id));
    return units.length > 0 && units.every(unit => state.items?.[unit.id]?.status === "resolved_no_change");
  });
  // A previous read is not authority for this HEAD — for ANY finding, not only
  // a current candidate. A finding whose unit was reworked to a real change is
  // no longer a candidate, and its old `refuted` would otherwise override that
  // change in the outcome. This leg is the only writer of the four determination
  // fields, and it re-derives them below for the candidates. The analyzer
  // verdict belongs to another leg, so it stays with the hashes that bind it.
  for (const finding of state.plan?.findings ?? []) {
    const old = state.source_verifications?.[finding.id];
    if (!old) continue;
    const { disposition_override: _override, evidence: _evidence, recorded_by_module: _module, head_commit: _head,
      behavior_recheck_reason: _behaviorRecheck, ...kept } = old;
    if (kept.mechanical_verification) state.source_verifications![finding.id] = kept;
    else delete state.source_verifications![finding.id];
  }
  if (candidates.length === 0) return NO_OP;

  const withholdAll = (head: string | null, reason: string): HeadEvidenceOutcome => ({
    ran: true,
    head,
    base: null,
    withheld: candidates.map((finding) => ({
      finding_id: finding.id,
      reason,
    })),
  });

  // No resolvable HEAD means no read-at-HEAD determination exists to record, so
  // the leg refuses to run rather than record a triple it cannot stand behind.
  const head = await headCommit(root);
  if (head === null) {
    return withholdAll(null, "no resolvable HEAD — a read-at-HEAD determination cannot be made");
  }

  // B is RECORDED STATE, never a guess, and it is validated before it is used:
  // the value was read back from persisted state, so its shape is checked HERE,
  // at the read, rather than trusted because a type says so. A malformed record
  // is answered exactly like an absent one — no commit is known.
  const auditRead = auditReadOf(state.plan);
  if (auditRead === null) {
    return withholdAll(
      head,
      "no audit-read commit is recorded for these findings, so neither a verification nor a refutation can be determined",
    );
  }
  // A recorded commit that does not resolve in THIS repo (a shallow clone, a
  // report produced in another clone) is not a read the leg can honestly
  // attribute a triple to, so it is refused as unknown rather than handed to
  // `git show`.
  const base = auditRead.commit;
  if (!(await gitRefExists(root, base))) {
    return withholdAll(
      head,
      `the recorded audit-read commit '${base}' does not resolve to a commit in this repository`,
    );
  }
  const dirtyAtBase = new Set(auditRead.dirty_paths.map((path) => normalizeRepoPath(path)));

  const corpus = await enumerateTrackedFilePaths(root);
  const readBlob = overrides?.readAtRef ?? fileContentAtRef;
  // Both refs are object ids. Keep the literal resolved path and only reuse
  // successful reads during this verification, not verdicts or failed reads.
  const blobs = new Map<string, string>();
  const readAtRef: typeof readBlob = async (readRoot, commit, file) => {
    const key = JSON.stringify([commit, file]);
    const cached = blobs.get(key);
    if (cached !== undefined) return cached;
    const content = await readBlob(readRoot, commit, file);
    if (content !== undefined) blobs.set(key, content);
    return content;
  };

  const withheld: HeadEvidenceRecord[] = [];
  for (const finding of candidates) {
    const verdict = await determine({
      root,
      head,
      base,
      dirtyAtBase,
      corpus,
      finding,
      readAtRef,
    });
    if (verdict.behaviorRecheck) {
      state.source_verifications ??= {};
      state.source_verifications[finding.id] = bindSourceVerification(
        state.source_verifications[finding.id],
        { review_revision_sha256: state.plan!.review_revision_sha256, source_sha256: contentSha256(finding) },
        { behavior_recheck_reason: verdict.withheld, head_commit: head },
      );
    }
    withheld.push({ finding_id: finding.id, reason: verdict.withheld });
  }

  return { ran: true, head, base, withheld };
}
