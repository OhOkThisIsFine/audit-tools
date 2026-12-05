// sites-pinned: none - Test-suite reduction removed the bound test.
import { access, writeFile, unlink, stat, readFile, mkdir, utimes } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname } from "node:path";
// The shared atomic JSON writer (temp + rename) for `lockedJsonMutate`'s persist.
// json.ts imports no sibling module here, so this edge stays acyclic.
import { writeJsonFile } from "./json.js";
import type { RunLogger } from "../observability/runLog.js";

export const STALE_LOCK_MS = 30_000;

/**
 * Injectable monotonic-ish clock for the lock. Defaults to {@link Date.now}; tests
 * pass a controllable stub so staleness / timeout windows are exercised
 * deterministically without sleeping real wall-clock time. Every time read inside
 * the lock — owner-token minting, staleness comparison, deadline, backoff clamp —
 * routes through the `now` carried on the active options, so a single injected clock
 * governs the whole acquisition. `STALE_LOCK_MS` is unchanged (a duration, not a
 * clock) and stays exported.
 */
export type Clock = () => number;
const defaultClock: Clock = Date.now;
// Lock-acquire retry uses exponential backoff (initial → doubling → max) rather
// than a fixed poll, so a long contention window costs far fewer wakeups. The
// sleep is always clamped to the time left so backoff never overshoots timeoutMs.
const RETRY_INTERVAL_INITIAL_MS = 50;
const RETRY_INTERVAL_MAX_MS = 500;
const DEFAULT_TIMEOUT_MS = 10_000;
const STALE_CHECK_INTERVAL_MS = 1_000;

/**
 * Windows can report EPERM/EACCES for a real create/delete race, but those
 * errors are also what a sandbox or ACL uses when the parent directory cannot
 * be written. Only the former is contention. Keep the decision pure so the
 * boundary is testable; the caller supplies the parent-directory probe.
 */
export function isTransientPermissionContention(
  code: string | undefined,
  parentDirectoryWritable: boolean,
): boolean {
  return (
    code === "EEXIST" ||
    ((code === "EPERM" || code === "EACCES") && parentDirectoryWritable)
  );
}

/**
 * Distinguish a Windows create race from an unwritable lock directory. A
 * missing lock plus a non-writable parent is a configuration/permission
 * failure, not a held lock, so callers must see the original error immediately
 * instead of waiting ten seconds for a misleading FileLockTimeoutError.
 */
async function lockParentIsWritable(lockPath: string): Promise<boolean> {
  try {
    await access(dirname(lockPath), constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export class FileLockTimeoutError extends Error {
  constructor(lockPath: string) {
    super(`Timed out acquiring lock: ${lockPath}`);
    this.name = "FileLockTimeoutError";
  }
}

export class FileLockOwnershipLostError extends Error {
  constructor(lockPath: string, cause?: unknown) {
    super(`File lock ownership lost: ${lockPath}`, { cause });
    this.name = "FileLockOwnershipLostError";
  }
}

/** Cooperative checkpoint before a guarded mutation; not an atomic write fence. */
export type AssertLockOwnership = () => Promise<void>;

function generateOwnerToken(now: Clock = defaultClock): string {
  return `${process.pid}-${now()}-${Math.random().toString(36).slice(2)}`;
}

// Returns the owner token of a stale lock (older than STALE_LOCK_MS), or null
// when the lock is fresh or already gone. Returning the token lets stale removal
// reuse a token-checked delete, so a lock concurrently re-created with a
// different token is never clobbered.
async function readStaleLockToken(lockPath: string, now: Clock): Promise<string | null> {
  try {
    const info = await stat(lockPath);
    if (now() - info.mtimeMs <= STALE_LOCK_MS) return null;
    return await readFile(lockPath, "utf8");
  } catch {
    return null;
  }
}

// Suffix for the per-lock exclusive "steal claim" sidecar. Acquiring this via an
// atomic `wx` create is what serializes stale-lock removal (see stealStaleLock).
const STEAL_CLAIM_SUFFIX = ".steal";

// Best-effort unlink that swallows ENOENT and transient Windows contention
// (EPERM/EACCES). Used for cleanup paths where a failure to delete is harmless
// because the acquire loop will retry regardless.
async function bestEffortUnlink(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    // best-effort: already gone or briefly contended on Windows
  }
}

// Atomically (lease-style) steal a lock we observed as stale.
//
// The previous implementation did read-token-then-unlink as two non-atomic steps
// directly on the lock file. That admitted a double-hold: stealer X reads the
// stale token, stealer Y reads the same stale token, X unlinks and re-creates a
// FRESH lock via `wx`, then Y — still acting on its earlier observation — unlinks
// X's fresh lock and re-creates its own, so both X and Y believe they hold it.
//
// Fix: serialize the *removal right* through an exclusive sidecar claim. Only one
// acquirer can `wx`-create `${lockPath}.steal`; that winner is the sole party that
// may unlink the stale lock. Everyone else (EEXIST on the claim) backs off and
// retries the normal acquire path. After the single winner removes the stale file,
// the lock is gained by whoever wins the ordinary atomic `wx` create on lockPath —
// and no acquirer ever unlinks a *fresh* lock, because (a) only the claim winner
// unlinks at all and (b) it unlinks only while the content still equals the exact
// stale token it set out to remove. Mutual exclusion therefore holds even under
// concurrent steal.
//
// The claim sidecar is itself crash-tolerant: a winner that dies mid-steal would
// orphan it, so a claim older than STALE_LOCK_MS is treated as abandoned and
// reclaimed, mirroring the main lock's staleness recovery. The claim is always
// removed in a finally on the happy path so it lives only for the brief
// token-check + unlink window.
async function stealStaleLock(lockPath: string, staleToken: string, now: Clock): Promise<boolean> {
  const claimPath = `${lockPath}${STEAL_CLAIM_SUFFIX}`;
  try {
    await writeFile(claimPath, generateOwnerToken(now), { flag: "wx" });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      // Another acquirer holds the steal claim. If that claim is itself stale, a
      // stealer crashed mid-steal — reclaim it so the lock can never wedge
      // permanently. Otherwise leave the in-progress steal alone and let the main
      // loop retry the ordinary acquire path.
      try {
        const claimInfo = await stat(claimPath);
        if (now() - claimInfo.mtimeMs > STALE_LOCK_MS) {
          await bestEffortUnlink(claimPath);
        }
      } catch {
        // claim vanished between EEXIST and stat — nothing to reclaim
      }
      return false;
    }
    if (code === "EPERM" || code === "EACCES") return false; // transient Windows contention
    throw err;
  }

  // We exclusively hold the steal claim: we are the only party permitted to remove
  // the stale lock. Delete it only if it STILL carries the exact stale token we
  // observed; if a prior steal already replaced it with a fresh lock (different
  // token), leave that lock intact.
  //
  // The token check alone is NOT enough, because `staleToken` was read by
  // readStaleLockToken AFTER the staleness stat — a successor could have stolen
  // and re-created the lock in that gap, so what we read is a FRESH token whose
  // content we then faithfully match and unlink (the live holder's lock clobbered
  // mid-flight). Re-stamp the freshness decision at this point too: a lock whose
  // mtime has come back inside the staleness window since our first observation
  // is somebody's live lock, whatever its content says, and is left untouched.
  try {
    const [info, content] = await Promise.all([stat(lockPath), readFile(lockPath, "utf8")]);
    const stillStale = now() - info.mtimeMs > STALE_LOCK_MS;
    if (stillStale && content === staleToken) {
      await unlink(lockPath);
      return true;
    }
  } catch {
    // best-effort: lock already gone or briefly contended on Windows
  } finally {
    await bestEffortUnlink(claimPath);
  }
  return false;
}

/** Optional seams for the lock: the injectable {@link Clock} + heartbeat cadence. */
export interface LockOptions {
  /** Clock used for all time reads in this acquisition. Defaults to {@link Date.now}. */
  now?: Clock;
  /**
   * Cadence at which {@link withFileLock} refreshes the HELD lock's mtime (see
   * the heartbeat rationale on {@link withFileLock}). Defaults to a third of
   * {@link STALE_LOCK_MS}; tests inject a short interval to exercise the
   * refresh without waiting tens of seconds.
   */
  heartbeatIntervalMs?: number;
}

// Refresh the held lock's mtime at a third of the staleness window, so even two
// consecutive missed beats (event-loop stall, slow FS) leave the lock fresh.
const HEARTBEAT_INTERVAL_MS = STALE_LOCK_MS / 3;

/**
 * INV-SCC-08 (REL-d3d6f01b-3): staleness is judged purely off the lock file's
 * mtime, so a LIVE holder whose critical section legitimately outlives
 * STALE_LOCK_MS (a network token refresh persisted under the lock, slow or
 * contended Windows FS, a GC pause) would otherwise be classified stale and
 * stolen mid-flight — two holders then mutate the guarded file concurrently.
 * While the lock is held, this heartbeat re-stamps the mtime from the SAME
 * injected clock the staleness comparison reads. Each beat is token-checked
 * (touch only while the file still carries OUR token) and best-effort — a
 * failed beat merely leaves the previous mtime, and the read→touch race is
 * benign (worst case it refreshes a successor's already-fresh lock once).
 * The timer is unref'd so a held lock never keeps the process alive.
 */
function startLockHeartbeat(
  lockPath: string,
  ownerToken: string,
  now: Clock,
  intervalMs: number,
  onOwnershipLost: (cause?: unknown) => void,
  logger?: RunLogger,
): () => void {
  const timer = setInterval(() => {
    void (async () => {
      try {
        const current = await readFile(lockPath, "utf8");
        if (current !== ownerToken) {
          // Someone else now owns this lock path (stolen after staleness).
          // Distinct from an IO failure: the heartbeat is correctly stopping
          // itself rather than refreshing a lock it no longer holds.
          onOwnershipLost();
          clearInterval(timer);
          logger?.event({ kind: "error", note: "lock_heartbeat_stolen", lock_path: lockPath } as never);
          return;
        }
        const stamp = new Date(now());
        await utimes(lockPath, stamp, stamp);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          onOwnershipLost(err);
          clearInterval(timer);
        }
        // IO failure (contention, transient FS error, lock removed underneath
        // us): classified and recorded rather than silently swallowed, so a
        // loss of freshness is visible instead of invisible.
        logger?.event({
          kind: "error",
          note: "lock_heartbeat_failed",
          lock_path: lockPath,
          error: err instanceof Error ? err.message : String(err),
        } as never);
      }
    })();
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

export async function acquireLock(
  lockPath: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  logger?: RunLogger,
  options: LockOptions = {},
): Promise<string> {
  const now = options.now ?? defaultClock;
  const token = generateOwnerToken(now);
  const deadline = now() + timeoutMs;
  let lastStaleCheckAt = 0;
  let retryInterval = RETRY_INTERVAL_INITIAL_MS;

  // A lock cannot be created in a directory that does not exist — the `wx` create
  // would ENOENT (not EEXIST), failing the whole acquisition. Ensure the parent dir
  // exists so callers that lock a path before its run dir is materialized (e.g. the
  // A-8 audit hybrid claiming before the review run is set up) just work. Idempotent.
  await mkdir(dirname(lockPath), { recursive: true });

  while (true) {
    try {
      await writeFile(lockPath, token, { flag: "wx" });
      return token;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // EEXIST means the lock is already held → wait and retry. On Windows a
      // concurrent create/delete race on the same lock file can surface as
      // EPERM/EACCES instead of EEXIST. Retry those only when the parent is
      // writable; an unwritable parent is a real permission failure and must
      // surface immediately instead of becoming a misleading timeout.
      if (
        !isTransientPermissionContention(
          code,
          code === "EEXIST" || (await lockParentIsWritable(lockPath)),
        )
      ) {
        throw err;
      }
    }

    // The stale scan runs BEFORE the deadline check, deliberately. The scan is
    // the ONLY recovery path a non-blocking acquirer has: a zero-timeout caller
    // (remediate's phase mutex) arrives here on its first and only iteration, so
    // a deadline check placed first would return FileLockTimeoutError without
    // ever looking — and a lock whose holder died (a `next-step` killed by a
    // shell timeout) would then wedge EVERY later call, with a hand deletion as
    // the only exit. Ordering it first costs one stat on the timeout path and
    // makes dead-holder recovery independent of the timeout budget: after a
    // successful steal the loop retries the exclusive create immediately and the
    // same call can win the lock. (Read the freshness gate inside
    // `readStaleLockToken` for why this cannot steal a live holder's lock.)
    const checkAt = now();
    if (checkAt - lastStaleCheckAt >= STALE_CHECK_INTERVAL_MS) {
      lastStaleCheckAt = checkAt;
      const staleToken = await readStaleLockToken(lockPath, now);
      if (staleToken !== null) {
        // Steal the exact stale lock we observed via a lease-style, mutually
        // exclusive claim (see stealStaleLock). Only the single claim winner ever
        // unlinks, and only while the lock still carries this stale token — so a
        // fresh lock another holder created in the gap is never clobbered, and two
        // concurrent stealers can never both end up holding the lock.
        const removed = await stealStaleLock(lockPath, staleToken, now);
        if (removed) logger?.event({ kind: "step", note: "stale_lock_removed", lock_path: lockPath } as never);
        // Progress was made (a slot may have opened); retry promptly and reset
        // the backoff window.
        retryInterval = RETRY_INTERVAL_INITIAL_MS;
        continue;
      }
    }

    // Check the deadline BEFORE any sleep, so a slow filesystem cannot push the
    // actual return time past timeoutMs. Reached only after the scan above, so an
    // expired deadline still owes the caller that one recovery attempt.
    if (now() >= deadline) {
      logger?.event({ kind: "error", note: "lock_timeout", lock_path: lockPath, timeout_ms: timeoutMs } as never);
      throw new FileLockTimeoutError(lockPath);
    }

    // Exponential backoff, clamped to the time left so we never sleep past the
    // deadline. Doubles each idle cycle up to RETRY_INTERVAL_MAX_MS.
    const sleepMs = Math.min(retryInterval, Math.max(0, deadline - now()));
    await new Promise<void>((r) => setTimeout(r, sleepMs));
    retryInterval = Math.min(retryInterval * 2, RETRY_INTERVAL_MAX_MS);
  }
}

export async function releaseLock(lockPath: string, ownerToken: string): Promise<void> {
  try {
    const content = await readFile(lockPath, "utf8");
    if (content !== ownerToken) {
      // Lock was stolen by another holder; do not delete their lock.
      return;
    }
    await unlink(lockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    // ENOENT: lock already gone — swallow silently
  }
}

/**
 * The callback must check ownership at its mutation boundary after long work.
 * A lease can be stolen while it is suspended: rejecting a competing promise
 * cannot cancel that callback or undo a write already in flight. Checkpoints
 * refuse observed loss; they do not make check + write atomic with stale steal.
 */
export async function withFileLock<T>(
  lockPath: string,
  fn: (assertOwnership: AssertLockOwnership) => Promise<T>,
  timeoutMs?: number,
  logger?: RunLogger,
  options: LockOptions = {},
): Promise<T> {
  const token = await acquireLock(lockPath, timeoutMs, logger, options);
  let ownershipError: FileLockOwnershipLostError | undefined;
  const loseOwnership = (cause?: unknown): FileLockOwnershipLostError =>
    ownershipError ??= new FileLockOwnershipLostError(lockPath, cause);
  const assertOwnership: AssertLockOwnership = async () => {
    if (ownershipError) throw ownershipError;
    let current: string;
    try {
      current = await readFile(lockPath, "utf8");
    } catch (error) {
      // Missing or unreadable authority cannot authorize another mutation.
      throw loseOwnership(error);
    }
    if (current !== token) throw loseOwnership();
    // A concurrent heartbeat may have observed loss during the read above.
    if (ownershipError) throw ownershipError;
  };
  // Keep a LIVE holder's lock fresh for the whole critical section (INV-SCC-08):
  // without the heartbeat, any fn() outliving STALE_LOCK_MS has its lock stolen
  // while still executing. Stopped (synchronously) before release.
  const stopHeartbeat = startLockHeartbeat(
    lockPath,
    token,
    options.now ?? defaultClock,
    options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS,
    loseOwnership,
    logger,
  );
  let hasFnError = false;
  try {
    await assertOwnership();
    // The callback owns its commit checkpoint and may legitimately remove its
    // lock during cleanup. A post-return check cannot protect prior mutations.
    return await fn(assertOwnership);
  } catch (err) {
    hasFnError = true;
    throw err;
  } finally {
    stopHeartbeat();
    try {
      await releaseLock(lockPath, token);
    } catch (releaseErr) {
      // If fn() already threw, preserve that original error for the caller — a
      // secondary failure while releasing the lock must not mask the real cause.
      // If fn() succeeded, the release error is the only failure, so surface it.
      if (!hasFnError) throw releaseErr;
    }
  }
}

async function readJsonIfExists(path: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  return JSON.parse(raw);
}

/**
 * Locked read-mutate-write over a JSON artifact: `mutate` receives the current
 * parsed value (`undefined` when the file does not yet exist) and returns the
 * next value, which is written back under the same file lock — closing the
 * TOCTOU window between reading a JSON artifact and writing it back that a
 * caller doing its own read + lock + write can reintroduce. Uses the same
 * atomic acquire/heartbeat/release machinery as {@link withFileLock}.
 */
export async function lockedJsonMutate<T>(
  lockPath: string,
  jsonPath: string,
  mutate: (current: unknown) => T,
  options: { timeoutMs?: number; logger?: RunLogger } & LockOptions = {},
): Promise<T> {
  return withFileLock(
    lockPath,
    async (assertOwnership) => {
      const current = await readJsonIfExists(jsonPath);
      const next = mutate(current);
      // Persisted through the SHARED atomic writer (temp + rename), not a bare
      // `writeFile`: this is a guarded artifact whose every other locked writer
      // (`createLockedJsonStore`, `writeJsonFile`) already lands atomically, and
      // a crash mid-write here used to truncate or tear it permanently — the one
      // state the lock cannot recover, because the bytes never existed whole.
      // `writeJsonFile` also creates the parent directory itself, so the former
      // explicit `mkdir` folds into it.
      await assertOwnership();
      await writeJsonFile(jsonPath, next);
      return next;
    },
    options.timeoutMs,
    options.logger,
    options,
  );
}
