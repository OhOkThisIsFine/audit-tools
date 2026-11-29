import { join } from "node:path";
import { hashContent } from "../hash.js";
import { cp, lstat, readdir } from "node:fs/promises";
import { errorMessage, isFileMissingError, JsonParseError, readOptionalJsonFile } from "./json.js";

/**
 * Tool-emitted end-of-run friction capture, single-sourced for BOTH orchestrators
 * (audit-code + remediate-code) so the artifact shape, filename, path derivation,
 * and "already captured?" check cannot drift between the two halves of the
 * pipeline. The host (the active LLM agent) owns ONLY the friction CONTENT; the
 * tool owns the structure, the filename, the per-run `run_id` key, and the
 * `schema_version`.
 *
 * Properties this module guarantees (the obligation that drives the close-out
 * lives in each orchestrator's nextStep; this is the shared substrate):
 *  - DETERMINISTIC: the path derivation and the "captured?" probe are pure file
 *    ops keyed only off `(artifactsDir, run_id)`, never host discretion.
 *  - PARITY: one shape, one helper — both orchestrators import the same code, so
 *    a divergent spelling is impossible.
 *  - DEGRADE-CLEANLY: a run with ZERO frictions still writes a valid artifact
 *    (`frictions: []`) and counts as captured, so the close-out never blocks
 *    completion.
 *  - NEVER RE-LOOP: once an artifact exists for a `run_id`, `frictionCaptured`
 *    is true and the obligation short-circuits — the close-out fires at most once
 *    per run.
 *  - OS/PATH-AGNOSTIC: every path derives from `node:path` joins off the supplied
 *    artifacts dir, never a platform-baked literal.
 *
 * This module NEVER references a specific project's docs/backlog.md: the friction
 * artifact is a per-project, per-run record under the run's own artifacts dir; it
 * is not coupled to any one repository's tracking doc.
 */

export const FRICTION_CAPTURE_SCHEMA_VERSION = "friction-capture/v1alpha1";

/** Subdirectory under the artifacts dir holding per-run friction records. */
export const FRICTION_CAPTURE_DIRNAME = "friction";

/** One friction item the host recorded. Only `note` is required. */
export interface FrictionItem {
  /** Free-form description of the friction hit this run. */
  note: string;
  /** Optional severity hint, host-supplied. */
  severity?: "info" | "low" | "medium" | "high";
  /** Optional category: a bug/defect vs. a standing environment/tooling trap. */
  category?: "bug" | "trap" | "suggestion";
  /** Optional path/area the friction relates to. */
  area?: string;
}

/**
 * The runs a friction record RELATES to, named by reference. THE contract statement for
 * the linkage — every other site (the merge, the writer seam, the by-reference reader,
 * the call sites) points here rather than restating it.
 *
 * Three run notions coexist and their lifecycles genuinely differ — the step-envelope
 * run on the step contract, the host-handoff (dispatch) run, and the record's own
 * `run_id` key — so they are NOT collapsed into one identity. What the record owes is
 * VISIBILITY of the relation: a reader holding a dispatch run id must be able to tell
 * which friction record it belongs to instead of guessing at the key.
 *
 * Both fields are ALWAYS PRESENT reference ARRAYS, empty when nothing is recorded — so
 * "no relation recorded" is a stated answer rather than an absent key.
 *
 * They are arrays because the relation is genuinely ONE-TO-MANY: one record can span
 * many rounds (audit keys its friction record by the fixed `AUDIT_FRICTION_RUN_ID`
 * for the whole session, while the review draw opens a NEW wave — and so a new run
 * id — every time the previous wave's pending set is fully accepted). A scalar would
 * be first-writer-wins and hide rounds 2..N — the very invisibility this linkage exists
 * to close. So the merge ACCUMULATES: a supplied id is appended if new, never replaces
 * one already present, and no writer can drop one. Entries are deduped and held in
 * code-unit order of the id itself, never write order, so the array stays content-ordered.
 *
 * The two arrays are independent SETS, NOT positionally paired: content order discards
 * write order, so which step run accompanied which dispatch run in a given round is not
 * recoverable from the record. Never zip them.
 *
 * The rule for what may be written is PROVENANCE, not distinctness: a writer may record a
 * reference only from the envelope that owns it, and records nothing for one it does not
 * hold — it may never synthesize a reference out of `run_id` or out of the other
 * reference. Value COINCIDENCE is permitted and is in fact today's state on both draws:
 * on remediate all three ids resolve to the same value at the dispatch seam, and on audit
 * both references are the active review run. The reference is written anyway so the
 * relation survives if the lifecycles diverge, which they may — an early-lifecycle step
 * mints its own envelope run. Never assume the values differ; only that each was sourced,
 * not invented.
 */
export interface FrictionRunLinks {
  /**
   * Every step-envelope `run_id` (the step contract's own run key, see
   * `stepContractWriter.ts`) this record relates to. Lifecycle: one step contract,
   * rewritten every next-step call. Empty when no envelope run was recorded.
   */
  step_run_ids: readonly string[];
  /**
   * Every host-handoff run id this record relates to — the run keys the dispatch
   * workload, task bindings, and result map are filed under. Lifecycle: one dispatch
   * round, outliving the step contract that published it. Empty when no dispatch round
   * was ever in scope for this record.
   */
  dispatch_run_ids: readonly string[];
}

/**
 * ONE write against {@link FrictionRunLinks}: the single step run and/or dispatch run the
 * writing seam holds this round. An omitted key or an explicit `null` records nothing on
 * that axis; a supplied id accumulates into the corresponding array. Also the query shape
 * for the by-reference reader, which matches on MEMBERSHIP of the supplied id.
 */
export interface FrictionRunLinkUpdate {
  readonly step_run_id?: string | null;
  readonly dispatch_run_id?: string | null;
}

/** The per-run friction artifact. The tool owns every field except `frictions`. */
export interface FrictionCaptureArtifact extends FrictionRunLinks {
  schema_version: typeof FRICTION_CAPTURE_SCHEMA_VERSION;
  /** Which orchestrator emitted this record. */
  tool: "audit-code" | "remediate-code";
  /** Per-project run id this close-out belongs to — this record's OWN key. */
  run_id: string;
  /** ISO timestamp the record was persisted. */
  captured_at: string;
  /** Host-supplied friction content; an empty array is the clean-degrade case. */
  frictions: FrictionItem[];
}

/** `<artifactsDir>/friction` — where per-run friction records live (absolute). */
export function frictionCaptureDir(artifactsDir: string): string {
  return join(artifactsDir, FRICTION_CAPTURE_DIRNAME);
}

/**
 * `<artifactsDir>/friction/<run_id>.json` — the per-run, run_id-keyed friction
 * record path. The run_id is sanitized to a filename-safe token so an arbitrary
 * run id (plan ids, ledger run ids) never escapes the friction dir or collides
 * with path separators across OSes.
 */
export function frictionCapturePath(artifactsDir: string, runId: string): string {
  return join(frictionCaptureDir(artifactsDir), `${sanitizeRunId(runId)}.json`);
}

/** Longest encoded run-id token emitted; `<token>.json` stays well under 255. */
const MAX_RUN_ID_TOKEN_LENGTH = 180;
/** Truncated SHA-256 width (128 bits). */
const TRUNCATION_DIGEST_HEX_CHARS = 32;
const WINDOWS_RESERVED_STEM = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i;

function escapeCharBytes(ch: string): string {
  let out = "";
  for (const byte of Buffer.from(ch, "utf8")) {
    out += "_" + byte.toString(16).padStart(2, "0");
  }
  return out;
}

function legacyRunIdToken(runId: string): string {
  if (runId.length === 0) {
    return "_";
  }
  let out = "";
  for (const ch of runId) {
    if (ch !== "_" && /^[A-Za-z0-9.\-]$/.test(ch)) {
      out += ch;
      continue;
    }
    out += escapeCharBytes(ch);
  }
  // Reserved-device-stem escape: the token becomes `<token>.json`, and Windows
  // keys the reservation off the stem before the first dot, so test the token's
  // own leading stem. Escaping the first character removes the reserved spelling
  // while keeping the mapping one-to-one (see the doc comment).
  if (WINDOWS_RESERVED_STEM.test(out)) {
    out = escapeCharBytes(out[0]!) + out.slice(1);
  }
  // Length bound: truncate + digest-disambiguate (uppercase hex marker — a form
  // no normal encoding can emit, so bounded and unbounded tokens never collide).
  if (out.length > MAX_RUN_ID_TOKEN_LENGTH) {
    const digest = hashContent(runId, {
      length: TRUNCATION_DIGEST_HEX_CHARS,
    }).toUpperCase();
    out = out.slice(0, MAX_RUN_ID_TOKEN_LENGTH - 1 - TRUNCATION_DIGEST_HEX_CHARS) + "_" + digest;
  }
  return out;
}

const RUN_ID_NAMESPACE = "~2-";

/** Encode UTF-16 code units without case-fold or surrogate replacement collisions. */
export function sanitizeRunId(runId: string): string {
  let token = RUN_ID_NAMESPACE;
  for (let i = 0; i < runId.length; i++) {
    const ch = runId[i]!;
    token += /^[a-z0-9.\-]$/.test(ch) ? ch : "_" + runId.charCodeAt(i).toString(16).padStart(4, "0");
    if (token.length > MAX_RUN_ID_TOKEN_LENGTH) {
      // Neither the legacy encoding nor the canonical body can emit this marker.
      return token.slice(0, MAX_RUN_ID_TOKEN_LENGTH - 1 - TRUNCATION_DIGEST_HEX_CHARS) + "~" +
        hashContent(Buffer.from(runId, "utf16le"), { length: TRUNCATION_DIGEST_HEX_CHARS });
    }
  }
  return token;
}

function legacyRecordName(runId: string): string {
  return legacyRunIdToken(runId) + ".json";
}

function isSafeRecordName(name: string): boolean {
  return /^[A-Za-z0-9_.~-]{1,180}\.json(?![\s\S])/.test(name) &&
    !WINDOWS_RESERVED_STEM.test(name);
}

/** Read a directory-listed filename; callers must not substitute an aliased spelling. */
export async function readListedFrictionRecord<T extends FrictionCaptureArtifact = FrictionCaptureArtifact>(
  artifactsDir: string,
  name: string,
): Promise<{ path: string; record: T; canonical: boolean } | undefined> {
  if (!isSafeRecordName(name)) return undefined;
  const path = join(frictionCaptureDir(artifactsDir), name);
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1) return undefined;
    const record = await readOptionalJsonFile<T & {
      dispositions?: unknown;
      open_observations?: unknown;
      category_attestations?: unknown;
    }>(path);
    if (!record || record.schema_version !== FRICTION_CAPTURE_SCHEMA_VERSION ||
        typeof record.run_id !== "string" || typeof record.captured_at !== "string" ||
        (record.tool !== "audit-code" && record.tool !== "remediate-code") ||
        !Array.isArray(record.frictions) ||
        !record.frictions.every(item => item && typeof item.note === "string")) return undefined;
    // The triage overlay is optional, but corrupt entries must not reach a merger.
    if ([record.dispositions, record.open_observations, record.category_attestations].some(
      items => items !== undefined && (!Array.isArray(items) ||
        !items.every(item => item !== null && typeof item === "object" && !Array.isArray(item))),
    )) return undefined;
    const canonical = name === sanitizeRunId(record.run_id) + ".json";
    if (!canonical && name !== legacyRecordName(record.run_id)) return undefined;
    return { path, record, canonical };
  } catch (error) {
    if (isFileMissingError(error) || error instanceof JsonParseError) return undefined;
    throw error;
  }
}

/** Read-only lookup. Require exact directory spelling before opening either candidate. */
export async function readFrictionRecord<T extends FrictionCaptureArtifact = FrictionCaptureArtifact>(
  artifactsDir: string,
  runId: string,
): Promise<{ path: string; record: T } | undefined> {
  let names: string[];
  try {
    names = await listFrictionRecordFilenames(artifactsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOTDIR") return undefined;
    throw error;
  }
  for (const name of [sanitizeRunId(runId) + ".json", legacyRecordName(runId)]) {
    if (!names.includes(name)) continue;
    const result = await readListedFrictionRecord<T>(artifactsDir, name);
    if (result?.record.run_id === runId) return result;
  }
  return undefined;
}

/** Check whether this exact run has a captured record, without materializing one. */
export async function frictionCaptured(artifactsDir: string, runId: string): Promise<boolean> {
  return (await readFrictionRecord(artifactsDir, runId)) !== undefined;
}

/**
 * Every per-run friction record filename under `<artifactsDir>/friction/`, sorted by
 * name — a stable, content-derived order, never `readdir` order. Single-sourced here,
 * where the dir itself is owned, so every reader of the dir applies the same `.json`
 * filter.
 *
 * ERRNO-SPLIT: an ABSENT friction dir yields `[]` (nothing captured yet is not an
 * error — the ordinary clean run); any OTHER readdir failure PROPAGATES. The two
 * used to collapse into one `catch { return [] }`, which made a directory that
 * exists but cannot be READ (ENOTDIR when the path is a file, EACCES, EPERM)
 * indistinguishable from an empty one — and the audit promote walk compares this
 * listing against what {@link archiveFrictionRecords} archived, so BOTH sides
 * returned zero and the rm that follows destroyed the records with nothing gating
 * it. Errno-blind, the CP-NODE-5 class at lower stakes. The throw is the refusal:
 * a caller whose next act is a delete must treat it as "records may exist and were
 * NOT archived", never as "there was nothing to archive".
 */
export async function listFrictionRecordFilenames(artifactsDir: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(frictionCaptureDir(artifactsDir));
  } catch (error) {
    if (isFileMissingError(error)) return [];
    throw error;
  }
  return entries.filter((name) => name.endsWith(".json")).sort();
}

/**
 * Archive every per-run friction record out of `<artifactsDir>/friction/` into
 * `destDir` as `<prefix>-<basename>` (e.g. `audit-friction-run.json`), returning
 * the archived destination paths. The friction record must outlive terminal
 * cleanup: both orchestrators' completion paths rm the whole artifacts dir, and
 * before this helper existed that destroyed the close-out walk the tool itself
 * had just enforced, with no consumer having read it (2026-08-05 + 2026-08-06
 * dogfoods). Callers invoke it immediately BEFORE the terminal rm so the record
 * rides along with the promoted deliverables. Best-effort per file: a failed
 * copy is reported through `warn` and never blocks completion (parity with the
 * promoted-findings copy).
 *
 * NOT best-effort about the LISTING: the walk starts from
 * {@link listFrictionRecordFilenames}, so an UNLISTABLE dir throws out of here
 * rather than degrading to "no records". That is the half a caller cannot
 * recover from — `[]` reads as "nothing to archive" and licenses the delete that
 * follows — so the refusal is raised where the errno is still visible. A caller
 * that must complete at any cost catches it and reads it as a shortfall (see the
 * audit promote walk's `friction Listing failed` leg).
 */
// sites-pinned: tests/audit/seam-atomic-promote-findings.test.ts, tests/remediate/phase-close.test.ts
export async function archiveFrictionRecords(params: {
  artifactsDir: string;
  destDir: string;
  prefix: string;
  copyFile?: typeof cp;
  warn?: (message: string) => void;
}): Promise<string[]> {
  const copyFile = params.copyFile ?? cp;
  const warn = params.warn ?? ((message) => process.stderr.write(`${message}\n`));
  const dir = frictionCaptureDir(params.artifactsDir);
  const names = await listFrictionRecordFilenames(params.artifactsDir);
  const archived: string[] = [];
  for (const name of names) {
    const destination = join(params.destDir, `${params.prefix}-${name}`);
    try {
      if (!isSafeRecordName(name)) throw new Error("unsafe friction filename");
      await copyFile(join(dir, name), destination, { force: true });
      archived.push(destination);
    } catch (error) {
      warn(
        `could not archive friction record ${name} to ${destination}: ` +
          errorMessage(error),
      );
    }
  }
  return archived;
}
