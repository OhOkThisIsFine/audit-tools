// sites-pinned: none - Test-suite reduction removed the bound test.
import { join, resolve } from "node:path";
import { rm } from "node:fs/promises";
import { callerWorkingDirectory, discoverRepoRoot, resolveRepoRoot } from "../../shared/io/repoRoot.js";
import { remediationArtifactsDir, headCommit, SKIP_WRITE, invalidateStepContracts, currentStepPath, readOptionalJsonFile, readOptionalTextFile, hashContent, writeJsonFile } from "audit-tools/shared";
import { StateStore } from "../state/store.js";
import { currentHostBoundaryState } from "../state/runIdentity.js";
import { workloadBindingIdentity, precomputeRecoveryTestVerdicts, ingestRemediationHostResults } from "./dispatch/hostHandoff.js";
import { RETIRED_DISPATCH_SHAPE_MESSAGE, type RemediationHostIngestSummary } from "./dispatch/hostContracts.js";

const noStateError = (artifactsDir: string): Error =>
  new Error(`No remediation state at ${artifactsDir} — there is nothing to ingest.`);

/**
 * The `recover-ingest` verb's whole body: ingest the host's landed results in
 * RECOVERY mode and persist through the same file-locked, atomically-writing
 * store, with the same `contract_version` strip.
 *
 * It is a separate verb rather than a flag on `next-step` because the
 * relaxation it enables must be an operator's explicit act — see
 * `ingestRemediationHostResults`, which states what is waived and the residual
 * risk. Nothing else here differs from the normal ingestion: the same workload,
 * the same contract gates, the same eligibility frontier.
 *
 * ## Why this runs in two phases
 *
 * Required tests run asynchronously outside the lock so other processes can
 * access the state while repository commands execute. The second phase binds
 * their results to the original HEAD and workload before applying them.
 *
 * - **Phase 1, UNLOCKED.** Snapshot the state, capture HEAD and the workload
 *   binding, and run every distinct required-test command exactly once
 *   (`precomputeRecoveryTestVerdicts`). Both identities are captured BEFORE the
 *   spawns, not after, because a host-authored command that MOVES HEAD would
 *   otherwise produce verdicts of mixed provenance and go undetected. (The HEAD
 *   guard compares commit shas: it sees HEAD movement, not worktree dirt — a
 *   command that only dirties files is invisible to it, which is acceptable
 *   because phase 2's corroboration is commit-based.)
 * - **Phase 2, LOCKED.** Re-read both identities and abort the whole recovery if
 *   either moved — `tree_moved_between_phases` for HEAD,
 *   `state_moved_between_phases` for the binding — because the phase-1 verdicts
 *   would describe a tree or a frontier that no longer exists, and nothing is
 *   accepted or appended. Otherwise ingest with the pre-computed verdicts, which
 *   the ingest only READS: in recovery mode it never spawns, and a command
 *   missing from the table fails closed.
 *
 * What remains inside the lock is git plumbing (ancestry, ref scan, diff-tree),
 * the ledger append, and the state write. The tracked git probes yield to the
 * lock heartbeat.
 *
 * A recovery that changes nothing writes nothing: phase 2 returns the locked
 * store's `SKIP_WRITE` sentinel, which `StateStore.mutate` now honors, so the
 * retry loop of a genuinely-empty recovery no longer replaces `state.json` with
 * byte-identical content on every pass.
 */
export async function recoverIngestHostResults(options: {
  readonly root: string;
  readonly artifactsDir: string;
  readonly runId: string;
}): Promise<RemediationHostIngestSummary> {
  const root = options.root === undefined ? discoverRepoRoot(callerWorkingDirectory()) : resolveRepoRoot(options.root);
  const artifactsDir = options.artifactsDir ? resolve(options.artifactsDir) : remediationArtifactsDir(root);
  const store = new StateStore(artifactsDir);
  await store.assertOperatorActive();

  // ── Phase 1: unlocked ────────────────────────────────────────────────────
  const snapshot = await store.loadState();
  if (!snapshot) throw noStateError(artifactsDir);
  const headBeforeTests = await headCommit(root);
  const snapshotBoundary = currentHostBoundaryState(snapshot);
  const bindingBeforeTests = workloadBindingIdentity(snapshotBoundary);
  const requiredTestVerdicts = await precomputeRecoveryTestVerdicts({
    root,
    artifactsDir,
    runId: options.runId,
    state: snapshotBoundary,
  });
  if (requiredTestVerdicts === "unsupported_retired_state") {
    throw new Error(RETIRED_DISPATCH_SHAPE_MESSAGE);
  }

  // ── Phase 2: locked; children are async + deadline-bounded only ──────────
  // The long-running required tests were precomputed in Phase 1, outside the
  // lock. What still spawns under the hold is the corroboration git probes —
  // async on the tracked twin with the shared deadline (INV-SSF), so the
  // hold's heartbeat keeps beating through every probe.
  let ingested!: RemediationHostIngestSummary;
  const retirementPath = join(artifactsDir, "recovery-step-retirement.json");
  const stepPath = currentStepPath(artifactsDir);
  const stepDigest = async () => {
    const source = await readOptionalTextFile(stepPath);
    return source === undefined ? null : hashContent(source);
  };
  await store.withActiveOperator(async assertOwnership => {
  await store.mutate(async (state) => {
    if (!state) throw noStateError(artifactsDir);
    const headNow = await headCommit(root);
    const boundary = currentHostBoundaryState(state);
    const bindingNow = workloadBindingIdentity(boundary);
    // TWO identities, because they catch different writers. HEAD moves when the
    // tree does; the workload binding moves when a concurrent state writer
    // settles items or re-mints the workload without committing anything. The
    // verdict table describes the frontier as it was at phase 1, so either
    // change invalidates it — and a stale table is not merely imprecise: the
    // commands it no longer covers read as `required_test_failed`, which
    // attributes a bookkeeping race to the host's work.
    const moved =
      headNow !== headBeforeTests
        ? "tree"
        : bindingNow !== bindingBeforeTests
          ? "state"
          : null;
    if (moved !== null) {
      ingested = {
        accepted_count: 0,
        completed_work_item_ids: [],
        pending_work_item_ids: state.host_handoff?.work_item_ids ?? [],
        // This verdict aborts the whole recovery BEFORE any item is read, so
        // there is no per-item observation to report — an empty map is the
        // honest statement of that, not a missing field.
        work_item_outcomes: new Map(),
        issues: [
          moved === "tree"
            ? {
                code: "tree_moved_between_phases",
                message:
                  `HEAD moved from ${headBeforeTests ?? "(none)"} to ${headNow ?? "(none)"} ` +
                  "while the required tests were running, so their verdicts no longer describe " +
                  "this tree. Nothing was accepted; re-run recover-ingest on a settled tree.",
              }
            : {
                code: "state_moved_between_phases",
                message:
                  "the run's workload binding changed while the required tests were running, " +
                  "so their verdicts no longer describe the pending frontier. Nothing was " +
                  "accepted; re-run recover-ingest once no other writer is advancing this run.",
              },
        ],
        state_changed: false,
        state: boundary,
      };
      // The lock was taken to WRITE. Nothing changed, so write nothing: the
      // no-op sentinel is what keeps a settled recovery from replacing
      // state.json with byte-identical content on every retry.
      return SKIP_WRITE;
    }
    const outcome = await ingestRemediationHostResults({
      root,
      artifactsDir,
      runId: options.runId,
      state: boundary,
      recovery: { requiredTestVerdicts },
    });
    if (outcome === "unsupported_retired_state") {
      throw new Error(RETIRED_DISPATCH_SHAPE_MESSAGE);
    }
    ingested = outcome;
    if (!outcome.state_changed) return SKIP_WRITE;
    // Save the retirement intent before the state moves. A crash after the
    // state write leaves a durable intent that an empty recovery can finish.
    await assertOwnership();
    await writeJsonFile(retirementPath, { run_id: options.runId, step_sha256: await stepDigest() });
    return outcome.state;
  });
  const pending = await readOptionalJsonFile<{ run_id: string; step_sha256: string | null }>(retirementPath);
  const currentDigest = await stepDigest();
  const currentStep = await readOptionalJsonFile<{ run_id?: string; step_kind?: string }>(stepPath)
    .catch(() => undefined);
  // Legacy recovery could settle the whole wave without writing the intent.
  const legacyStale = !ingested.state.host_handoff && currentStep?.run_id === options.runId &&
    currentStep.step_kind === "dispatch_implement";
  // Do not remove a newer projection issued by an intervening next-step.
  const sameProjection = pending?.run_id === options.runId &&
    (currentDigest === null || currentDigest === pending.step_sha256);
  if (sameProjection || legacyStale) {
    await assertOwnership();
    await invalidateStepContracts(artifactsDir);
  }
  if (pending?.run_id === options.runId &&
      (!sameProjection || await stepDigest() === null)) {
    await rm(retirementPath, { force: true });
  }
  });
  return ingested;
}
