// sites-pinned: none - Test-suite reduction removed the bound test.
// One-item-per-call lane dispatch driver (P28 wrapper half, nightly sol-3).
//
// Extracted from scripts/shared/triage-backlog.mjs, which grew the correct
// shape once: bounded items, ONE lane call per item (never "the whole file in
// one prompt"), per-item log redirect, finish reason + output size recorded on
// every row the lane produced, and a coverage stamp beside the output so "did
// the sweep cover the input" is a number a routine reads, never a wc -l.
//
// LANE-AGNOSTIC BY CONSTRUCTION. A lane is any `async (item) => ({ raw,
// finishReason?, ...meta })` — the sole live caller dispatches through the
// agent-dispatch bridge's stdio MCP client (scripts/shared/mcp-dispatch-lane.mjs),
// and a shell lane (peer-CLI dispatch: `codex exec` / `agy -p` one item at a
// time) is the intended SECOND adapter, deliberately not shipped until its
// first caller migrates (an unconsumed adapter is the tested-but-unwired
// dead-code class this repo prunes). The driver imposes no transport policy:
// no failover (which RUNG answers is the lane's/router's job), no finish-reason
// semantics (`finish_reason !== 'stop'` is OpenAI chat policy and belongs in the
// caller's buildRecord), no model choice.
//
// ── THE ONE RETRY, and the line it is drawn on ───────────────────────────────
// The driver retries at most once per item. Lanes throw for retryable
// transport failures and return `executionUnknown` if a job may already be
// running. Completed malformed replies may opt into the SAME budget via retryRecordError
// (triage parse/shape errors, owner decision 2026-09-24). Terminal lane failures,
// timeouts and valid negative answers do not opt in. The driver owns the bound;
// the caller identifies only its domain's malformed reply errors.
//
// The bound is stated rather than tuned: ONE retry per item, within one
// invocation. More would multiply the 20-minute ceiling by the attempt count and
// turn one dead entry into an hour of a nightly leg.
//
// COVERAGE STAMP IS A PERSISTED CONTRACT. `<out>-coverage.json` carries these
// exact field names: model, started_at,
// finished_at, aborted, total_entries, prior_classified, attempted,
// classified, classified_total, errored, retried, unresolved_execution (+ caller counters via
// `stampInit`). `classified` is triage-flavored but renaming a persisted field
// is not a rename — keep the names.
// [[renaming-a-persisted-field-is-not-a-rename]]
//
// IMPORT-SAFE AND EXIT-FREE: this module never calls process.exit — an abort
// is a write (stamp) plus a typed throw (LanePreflightError); the exit lives
// in whichever CLI shell owns the process.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { hashContent } from './primitives.mjs';
import { join } from 'node:path';

/** `<out minus .jsonl>-coverage.json` — the coverage stamp sidecar. */
export function coverageStampPath(outPath) {
  return outPath.replace(/\.jsonl$/, '') + '-coverage.json';
}

export function writeCoverageStamp(path, stamp) {
  fs.writeFileSync(path, JSON.stringify(stamp, null, 2) + '\n');
}

/** Preflight failed: the lane is DEAD, not slow — nothing was attempted. */
export class LanePreflightError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'LanePreflightError';
  }
}

/** The text a row or stamp records for a caught failure. */
const errText = (err) => String(/** @type {any} */ (err).message || err);

const hasUnknownExecution = (rec) => rec?.execution_unknown === true && Boolean(rec.error);

/** A lane result's raw reply as text, whatever the lane put there. */
const rawText = (laneResult) =>
  typeof laneResult?.raw === 'string' ? laneResult.raw : String(laneResult?.raw ?? '');

/**
 * Drive a bounded sweep: one lane call per item, resumable, stamped.
 *
 * @param {object} opts
 * @param {Array<Record<string, any>>} opts.items bounded units, each with a
 *   stable content-derived `id` (resume identity). An item's `file` (when
 *   present) is echoed onto its error rows so a reader can still tell what the
 *   row was about when the lane never produced a record.
 * @param {string} opts.outPath JSONL output; exactly one record appended per
 *   item. The coverage stamp lands beside it (`coverageStampPath`).
 * @param {(item: any) => Promise<{raw: string, finishReason?: string, executionUnknown?: { error: string, jobId?: string, checkout?: string }}>} opts.callLane
 *   ONE call for ONE item. May throw (transport death → one driver retry, then
 *   an error row); must never retry internally — which rung answers belongs to
 *   the lane.
 * @param {(item: any, laneResult: any) => any} opts.buildRecord
 *   parse/validate/enrich the lane result into the persisted record; a throw
 *   lands the item as an error row (and, since the lane DID answer, that row
 *   still carries finish_reason/output_bytes — the P28 diagnostic axis:
 *   near-zero output is dialect death, large-but-truncated is a cap to raise).
 * @param {(error: unknown) => boolean} [opts.retryRecordError] opt-in domain
 *   classifier for malformed replies; shares the single transport retry budget.
 * @param {(rec: any) => any} [opts.reviveRecord] applied to every kept
 *   row on resume load; the rewritten file carries the revived shape (running
 *   the sweep IS the presentation event for its records).
 * @param {() => Promise<void>} [opts.preflight] one cheap call before the
 *   pending sweep, SINGLE attempt: a dead lane must fail loudly at item 0 — aborted
 *   stamp written, LanePreflightError thrown, callLane never invoked.
 * @param {number} [opts.concurrency]
 * @param {(item: any) => string} [opts.itemLogPath] per-item log redirect:
 *   the raw lane output is written there BEFORE buildRecord runs, so a
 *   parse-dead item still leaves its evidence on disk.
 * @param {Record<string, any>} [opts.stampSeed] caller facts leading the stamp
 *   (e.g. `{ model }` — resolution stays caller-side; the driver never picks one).
 * @param {Record<string, any>} [opts.stampInit] caller counters appended to
 *   the stamp (e.g. `{ probes_unusable: 0 }`), maintained via `stampExtra`.
 * @param {(stamp: any, rec: any) => void} [opts.stampExtra] per-record
 *   hook mutating the caller's own stamp counters, once per retained revived
 *   record matching current input IDs and once per newly produced record
 *   (including errors).
 * @param {(item: any, rec: any) => void} [opts.onProgress] fires after
 *   the record is appended and the stamp rewritten.
 * @returns {Promise<{stamp: Record<string, any>, records: Array<Record<string, any>>}>}
 *   records = this run's appended rows, in completion order.
 */
export async function dispatchBoundedItems({
  items,
  outPath,
  callLane,
  buildRecord,
  retryRecordError,
  reviveRecord,
  preflight,
  concurrency = 3,
  itemLogPath,
  stampSeed = {},
  stampInit = {},
  stampExtra,
  onProgress,
}) {
  const stampPath = coverageStampPath(outPath);
  // Best-effort telemetry: a failed stamp write (missing dir, locked file) must
  // never mask the real abort message or kill a healthy sweep.
  let stampWarned = false;
  const stampSafe = (data) => {
    try {
      writeCoverageStamp(stampPath, data);
    } catch (err) {
      if (!stampWarned) {
        stampWarned = true;
        process.stderr.write(`coverage stamp not writable (${/** @type {any} */ (err)?.message ?? err}) — continuing without it\n`);
      }
    }
  };

  // Resume skips classified and unknown-execution IDs. Only the former
  // count as prior classifications. Ordinary errors are dropped and retried;
  // unknown executions require reconciliation, not another dispatch.
  // Queue each resume identity once even if identical input occurs twice.
  const currentItems = new Map(items.map((item) => [item.id, item]));
  const done = new Set();
  const kept = [];
  if (fs.existsSync(outPath)) {
    for (const l of fs.readFileSync(outPath, 'utf8').split('\n')) {
      if (!l.trim()) continue;
      let rec;
      try { rec = JSON.parse(l); } catch { continue; }
      if (!rec || typeof rec !== 'object' || typeof rec.id !== 'string' || done.has(rec.id)) continue;
      if (hasUnknownExecution(rec)) {
        kept.push(rec);
        done.add(rec.id);
        continue;
      }
      if (rec.error) continue;
      // A failed normalization must not erase the accepted durable source or
      // mark its id complete. Finish every revival before rewriting anything.
      const revived = reviveRecord ? reviveRecord(rec) : rec;
      if (!revived || typeof revived !== 'object' || revived.error || revived.id !== rec.id) {
        throw new Error(`reviveRecord rejected retained record ${rec.id}`);
      }
      kept.push(revived);
      done.add(rec.id);
    }
    const temporary = `${outPath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, kept.map((r) => JSON.stringify(r)).join('\n') + (kept.length ? '\n' : ''));
      fs.renameSync(temporary, outPath);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  // An append can fail after the lane has accepted the work. Keep a separate
  // reservation created BEFORE that call, so an unrecorded outcome cannot become
  // undispatched work after restart. Only a durable output row releases it.
  const holdDir = outPath + '.in-flight';
  const holdPath = (id) => join(holdDir, hashContent(id));
  for (const item of currentItems.values()) {
    if (done.has(item.id)) continue;
    const path = holdPath(item.id);
    try { fs.lstatSync(path); }
    catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') continue;
      throw error;
    }
    kept.push({ id: item.id, error: `Dispatch outcome needs reconciliation: ${path}`, execution_unknown: true });
    done.add(item.id);
  }
  const currentKept = kept.filter((rec) => currentItems.has(rec.id));
  const priorUnknown = currentKept.filter(hasUnknownExecution).length;
  const priorClassified = currentKept.length - priorUnknown;
  const queue = [...currentItems.values()].filter((e) => !done.has(e.id));
  const stamp = {
    ...stampSeed,
    started_at: new Date().toISOString(),
    finished_at: null,
    aborted: null,
    total_entries: currentItems.size,
    prior_classified: priorClassified,
    attempted: 0,
    classified: 0,
    classified_total: priorClassified,
    unresolved_execution: priorUnknown,
    errored: 0,
    // Driver-owned, like `attempted`/`errored`, and declared in the literal so
    // the read-verbatim contract names it from the first write: the sweep
    // retrying its own transport failures is the 2026-08-22 entry's property, so
    // the stamp must show how much coverage came from a second attempt rather
    // than hiding it behind an unchanged classified count.
    retried: 0,
    ...stampInit,
  };
  if (stampExtra) for (const rec of currentKept) if (!rec.error) stampExtra(stamp, rec);
  stampSafe(stamp);

  // Revival and stamps still run on a no-op; only pending work needs a lane.
  // Preflight is a SINGLE health-check attempt, outside the item retry budget.
  // Failover remains the lane's job. A dead lane must
  // fail loudly at item 0, with the lane's own message, not silently at
  // item 154.
  if (queue.length > 0 && preflight) {
    try {
      await preflight();
    } catch (err) {
      stamp.aborted = /** @type {any} */ (`preflight failed: ${errText(err)}`);
      stampSafe(stamp);
      throw new LanePreflightError(stamp.aborted, { cause: err });
    }
  }

  const records = [];
  let cursor = 0;
  const persistence = { error: /** @type {Error | undefined} */ (undefined) };
  if (queue.length) fs.mkdirSync(holdDir, { recursive: true });

  /**
   * The ERROR ROW shape for one item — same identity echo on every path.
   * @returns {{id: any, file?: any, error: string, retry?: {attempts: number, errors: string[]}}}
   */
  const errorRow = (e, err) => ({
    id: e.id,
    ...(typeof e.file === 'string' ? { file: e.file } : {}),
    error: errText(err),
  });

  /**
   * ONE call, and on a retryable transport/payload failure exactly ONE more — see the header's "THE
   * ONE RETRY". Returns the row plus whether the lane answered, so the caller
   * still stamps the driver-owned diagnostic on a row the lane produced.
   *
   * The first attempt's message is preserved on the row (`retry.errors`) rather
   * than discarded: if the retry succeeds, the fact that the first call died is
   * the only evidence of a flaky transport, and it is exactly what a reader
   * diagnosing a partial sweep needs. Discarding it would make a recovered
   * transport death indistinguishable from a clean pass.
   */
  async function attempt(e) {
    const failures = [];
    for (let round = 1; round <= 2; round++) {
      let laneResult;
      try {
        laneResult = await callLane(e);
      } catch (err) {
        failures.push(errText(err));
        if (round === 2) return { laneResult: null, failures, record: errorRow(e, new Error(failures.join(' | retry: '))) };
        continue;
      }
      // Don't let logging, parsing, or the record-retry callback turn an
      // accepted but unacknowledged fire into a second lane call.
      const unknown = laneResult?.executionUnknown;
      if (unknown) {
        return {
          laneResult,
          failures,
          record: {
            ...errorRow(e, new Error(unknown.error)),
            execution_unknown: true,
            job_id: unknown.jobId,
            checkout: unknown.checkout,
          },
        };
      }
      try {
        const raw = rawText(laneResult);
        // Log before parsing; preserve both malformed and replacement replies.
        if (itemLogPath) {
          if (round === 1) fs.writeFileSync(itemLogPath(e), raw);
          else fs.appendFileSync(itemLogPath(e), '\n--- retry ---\n' + raw);
        }
        return { laneResult, failures, record: buildRecord(e, laneResult) };
      } catch (err) {
        if (round === 1 && retryRecordError?.(err)) {
          failures.push(errText(err));
          continue;
        }
        return { laneResult, failures, record: errorRow(e, err) };
      }
    }
    throw new Error('unreachable retry state');
  }

  async function worker() {
    while (!persistence.error && cursor < queue.length) {
      const e = queue[cursor++];
      const hold = holdPath(e.id);
      try {
        fs.writeFileSync(hold, JSON.stringify({ id: e.id }) + '\n', { flag: 'wx', flush: true });
        await dispatch(e, hold);
      } catch (error) {
        persistence.error ??= new Error(`Dispatch stopped; reconcile ${e.id} at ${hold}: ${errText(error)}`, { cause: error });
      }
    }
  }

  async function dispatch(e, hold) {
    const { laneResult, failures, record: rec } = await attempt(e);
    if (laneResult && failures.length > 0) rec.retry = { attempts: 2, errors: failures };
    if (laneResult) {
      // Driver-owned diagnostics refer to the final lane response.
      const raw = rawText(laneResult);
      rec.finish_reason = laneResult.finishReason;
      rec.output_bytes = Buffer.byteLength(raw, 'utf8');
    }
    fs.appendFileSync(outPath, JSON.stringify(rec) + '\n', { flush: true });
    fs.unlinkSync(hold);
    stamp.attempted += 1;
    if (failures.length > 0) stamp.retried += 1;
    if (hasUnknownExecution(rec)) stamp.unresolved_execution += 1;
    if (rec.error) stamp.errored += 1;
    else stamp.classified += 1;
    // Cumulative, because the per-pass `classified` reads as near-total
    // failure after a retry pass (a 2-entry retry stamped "classified: 2"
    // while true coverage was 120) and the routine's contract reads the
    // stamp verbatim.
    stamp.classified_total = stamp.prior_classified + stamp.classified;
    if (stampExtra) stampExtra(stamp, rec);
    // Rewritten per completion (cheap, atomic-enough for a progress sidecar):
    // a killed run leaves an honest partial stamp, not silence.
    stampSafe(stamp);
    records.push(rec);
    if (onProgress) onProgress(e, rec);
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  if (persistence.error) {
    stamp.aborted = /** @type {any} */ (persistence.error.message);
    stampSafe(stamp);
    throw persistence.error;
  }
  stamp.finished_at = /** @type {any} */ (new Date().toISOString());
  stampSafe(stamp);
  return { stamp, records };
}
