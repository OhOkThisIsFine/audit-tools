// sites-pinned: none - Test-suite reduction removed the bound test.
// Session registry + the `-z` porcelain identity the session-scoped gates
// share. Consumers: session-start-guards (registration + baseline capture),
// closeout-challenge-gate (partition read + child skip), and the
// question-philosophy / pre-commit gates (registry read).
//
// Every function is fail-soft: fs/git faults return the empty/neutral value,
// never throw — a registry fault must degrade a gate to its old behavior, not
// wedge a session.
//
// The plain-porcelain classifier in scripts/release-and-publish.mjs
// (assessWorktreeCleanliness) is deliberately NOT here: it parses a different
// dialect (plain rows, kept verbatim for operator-facing refusal/warn lists),
// not this identity parse.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SESSIONS_DIR_SEGMENTS = ['.claude', 'hooks', '.state', 'sessions'];

// The registry keys on the REPOSITORY, never on the checkout it is read from.
//
// Keying on the checkout made the child-session refusal's arming a property of
// HOW a worktree was made (measured 2026-08-30). `git worktree add` leaves this
// gitignored dir empty, so the registry was unarmed and pre-commit-gate's
// commit/push refusal could not fire — giving a lane its own worktree, the
// correct answer to every other hazard here, was exactly what removed the guard.
// The harness worktree mechanism instead COPIES the dir, so the same guard came
// up ARMED there, on records describing sessions that never ran in that
// checkout. Nothing stated which of the two applied, and nothing checked it.
//
// The common git dir is shared by every worktree of a repository, which is the
// identity the registry should have keyed on all along — the same resolution
// `fb341ae8` gave the pre-commit gate's target repo. There is deliberately NO
// fallback to a checkout-local store: a fallback would leave a copied record
// able to arm a worktree, which is the defect itself, softened.
//
// Memoized per root because every gate invocation resolves this, and the answer
// cannot change inside one process. A git fault returns the root unchanged —
// "cannot tell" degrades to today's per-checkout path, never to a throw.
const repositoryRootCache = new Map();

function repositoryRoot(root) {
  const key = resolve(root);
  const cached = repositoryRootCache.get(key);
  if (cached !== undefined) return cached;
  let resolved = key;
  try {
    const r = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: key,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
      windowsHide: true,
    });
    const commonDir = r.error || r.status !== 0 ? '' : (r.stdout ?? '').trim();
    // `<main>/.git` in an ordinary checkout and in every linked worktree alike.
    if (commonDir && basename(commonDir) === '.git') resolved = resolve(dirname(commonDir));
  } catch {
    /* not a repository, or git absent — keep the root as given */
  }
  repositoryRootCache.set(key, resolved);
  return resolved;
}

// The checkout a session WORKS IN, for the gates that read per-checkout state —
// the lap record, the suite-green stamp, the closeout render, tree dirt. That is
// the git top level of the hook payload's `cwd` when it belongs to the same
// repository as the project folder: a session in a lap worktree keeps
// CLAUDE_PROJECT_DIR on the main checkout, so a gate rooted there read the wrong
// tree (2026-10-01). Another repository, no cwd, or a git fault → the project
// folder, which is the old behavior.
export function sessionCheckout(sessionCwd, projectDir) {
  const fallback = resolve(projectDir);
  if (typeof sessionCwd !== 'string' || sessionCwd === '') return fallback;
  let top = '';
  try {
    const r = spawnSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: sessionCwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    top = r.error || r.status !== 0 ? '' : (r.stdout ?? '').trim();
  } catch {
    return fallback;
  }
  if (!top) return fallback;
  return repositoryRoot(top) === repositoryRoot(fallback) ? resolve(top) : fallback;
}

export function sessionsDir(root) {
  return join(repositoryRoot(root), ...SESSIONS_DIR_SEGMENTS);
}

// The same `[^\w.-]` strip the session-keyed gates use — the id doubles as a
// file name, so anything path-shaped is removed.
export function sanitizeSessionId(raw) {
  return String(raw ?? '').replace(/[^\w.-]/g, '');
}

// Canonical porcelain argv — BOTH the baseline capture and every partition read
// must run exactly this, or partition identity silently breaks:
// `--untracked-files=all` stops an untracked DIRECTORY from collapsing into one
// `?? dir/` row (a baseline `dir/` would otherwise swallow session-created
// files beneath it — silently missing own-session work, the one ruled-out
// failure); `--ignore-submodules=all` keeps entry sets stable and matches the
// release script's read.
export const PORCELAIN_STATUS_ARGS = [
  'status',
  '--porcelain',
  '-z',
  '--untracked-files=all',
  '--ignore-submodules=all',
];

// Parse `git status --porcelain -z` stdout into entries. NUL-separated records;
// each record is `XY<space><path>`; when XY names a rename/copy ('R'/'C' in
// either column, defensively), the NEXT NUL token is the rename/copy ORIGIN
// path and is consumed into the same entry.
//
// Paths are git-emitted: forward-slash, repo-root-relative, unquoted (`-z`
// emits raw bytes — no C-style quoting, so no unquoting logic and no
// core.quotepath sensitivity). No further normalization is applied: identity is
// exact-string equality of these root-relative paths. A path containing \r or
// \n is carried verbatim (records are NUL-separated). The trailing empty token
// from the final NUL is dropped.
//
// One scan, two mappings. `scanPorcelainZ` — the core — returns null when any
// record fails the shape check, so a caller can tell MALFORMED from EMPTY
// (empty stdout is a well-formed zero-record stream, i.e. a clean tree).
// `parsePorcelainZ` is the standalone fail-soft view: malformed input → [],
// the neutral value, never a throw.
function scanPorcelainZ(stdout) {
  if (typeof stdout !== 'string') return null;
  if (stdout.length === 0) return [];
  const tokens = stdout.split('\0');
  if (tokens[tokens.length - 1] === '') tokens.pop();
  const entries = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.length < 4 || token[2] !== ' ') return null;
    const xy = token.slice(0, 2);
    const paths = [token.slice(3)];
    if (/[RC]/.test(xy)) {
      i += 1;
      const origin = tokens[i];
      if (origin === undefined || origin.length === 0) return null;
      paths.push(origin);
    }
    entries.push({
      xy,
      paths,
      display: paths.length > 1 ? `${xy} ${paths[0]} <- ${paths[1]}` : `${xy} ${paths[0]}`,
    });
  }
  return entries;
}

export function parsePorcelainZ(stdout) {
  const entries = scanPorcelainZ(stdout);
  return entries ?? [];
}

// The baseline value stored in a record: every path named by any entry (both
// sides of a rename — either name pre-existing the session is pre-session
// dirt), deduplicated, LEXICOGRAPHICALLY SORTED (repo invariant: stable
// content-derived array order).
export function baselineFromEntries(entries) {
  const paths = new Set();
  for (const entry of Array.isArray(entries) ? entries : []) {
    for (const path of entry?.paths ?? []) paths.add(path);
  }
  return [...paths].sort();
}

// The one porcelain read every consumer shares. stdout is used RAW, never
// trimmed: String.trim() would eat the leading space of a first-sorted
// ` M path` record — an unstaged tracked modification, the modal closeout
// dirt — and slice a phantom path out of the very identity the partition
// compares.
//
// `ok` means "this read is trustworthy": git exited zero AND the stream
// parsed. A malformed stream from a SUCCESSFUL git run is a GATE FAULT
// (ok:false), not a clean tree — collapsing it into ok:true + [] reads
// unparseable status as zero dirt and silences every session gate, the exact
// fail-open this module bans. Consumers report clean ONLY on ok AND empty
// entries; a fault degrades each gate to its pre-partition whole-tree behavior
// (over-fire), never silence.
export function runPorcelainStatus(root) {
  try {
    const r = spawnSync('git', PORCELAIN_STATUS_ARGS, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
      windowsHide: true,
    });
    if (r.error || r.status !== 0) return { ok: false, entries: [] };
    const entries = scanPorcelainZ(r.stdout ?? '');
    if (entries === null) return { ok: false, entries: [] };
    return { ok: true, entries };
  } catch {
    return { ok: false, entries: [] };
  }
}

/**
 * Publish a complete record without replacing a concurrent winner. A resume
 * keeps the original baseline but refreshes its mtime for stale pruning.
 * Returns true only for the writer that installed the record.
 */
export function writeSessionRecord(root, record) {
  let tmpPath;
  try {
    const sid = sanitizeSessionId(record?.session_id);
    if (!sid) return false;
    const dir = sessionsDir(root);
    const finalPath = join(dir, `${sid}.json`);
    if (!existsSync(finalPath)) {
      mkdirSync(dir, { recursive: true });
      tmpPath = join(dir, `${sid}.json.${process.pid}.${randomUUID()}.tmp`);
      writeFileSync(tmpPath, JSON.stringify(record, null, 2));
      try {
        // Unlike rename, a hard link atomically publishes only if absent.
        linkSync(tmpPath, finalPath);
        return true;
      } catch (error) {
        // No replace/partial-write fallback if this filesystem cannot link.
        if ((/** @type {NodeJS.ErrnoException} */ (error))?.code !== 'EEXIST') return false;
      }
    }
    if (readSessionRecord(root, sid).state === 'ok') {
      const now = new Date();
      utimesSync(finalPath, now, now);
    }
    return false;
  } catch {
    return false;
  } finally {
    if (tmpPath) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // A cleanup fault must not change whether the record was published.
      }
    }
  }
}

// The starting HEAD, as a DERIVABLE FACT rather than an author-supplied one.
//
// The closeout's commit range used to be typed by the report's author (or
// passed as `--start` from a lap file), which is the same defect class as any
// hand-written state the repository already holds: the value is knowable at
// session start and unknowable-with-certainty afterwards. So SessionStart
// records it here, beside the registered_at stamp it already keeps, and
// `scripts/render-closeout.mjs` derives `x..HEAD` from THAT — meaning a report
// rendered in the session that did the work lists its commits without anyone
// pasting a sha.
//
// It is NOT a second copy of `git log`: the record holds only the STARTING
// point, and the range is computed at render time against the live HEAD. A
// stale record therefore yields a wrong RANGE, never a wrong list of commits.
export function readSessionStartingHead(root, sessionId) {
  const { state, record } = readSessionRecord(root, sessionId);
  if (state !== 'ok') return null;
  const head = record?.starting_head;
  return typeof head === 'string' && /^[0-9a-f]{7,40}$/i.test(head) ? head : null;
}

// Read + classify: { state: 'absent' | 'ok' | 'corrupt', record: object|null }.
//   absent  — file does not exist
//   ok      — parsed, record.session_id matches, baseline is an array
//   corrupt — exists but unreadable/unparseable/wrong-shape
// The three-way split is load-bearing: gates treat 'absent' as UNREGISTERED
// (child) but 'corrupt' as REGISTERED with an empty baseline — a corrupt
// record must degrade to today's whole-tree over-firing ("no worse than
// today"), never to gate silence for the owner.
export function readSessionRecord(root, sessionId) {
  const sid = sanitizeSessionId(sessionId);
  if (!sid) return { state: 'absent', record: null };
  const recordPath = join(sessionsDir(root), `${sid}.json`);
  try {
    const parsed = JSON.parse(readFileSync(recordPath, 'utf8'));
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      parsed.session_id === sid &&
      Array.isArray(parsed.baseline)
    ) {
      return { state: 'ok', record: parsed };
    }
    return { state: 'corrupt', record: null };
  } catch (error) {
    return {
      state: /** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT' ? 'absent' : 'corrupt',
      record: null,
    };
  }
}

// Enforcement-armed predicate: the sessions dir exists AND contains ≥1 `*.json`
// record. Protects the transitional window — until the first post-feature
// session starts, no gate changes behavior anywhere. readdir fault → false
// (not armed → old behavior).
export function enforcementArmed(root) {
  try {
    return readdirSync(sessionsDir(root)).some((name) => name.endsWith('.json'));
  } catch {
    return false;
  }
}

// A dispatched child announces itself by ENVIRONMENT: the explicit
// `AUDIT_TOOLS_CHILD_SESSION=1` a hand-launched lane sets.
//
// <!-- comment-citation-exempt: names the retired llm-relay depth marker -->
// Retired 2026-09-22 (switch/agent-dispatch lap): this used to also recognize
// `LLM_RELAY_DISPATCH_DEPTH` (a positive integer llm-relay `dispatch` set in
// every lane child it spawned — measured 2026-09-10, probe job-0011: a relay
// lane in a fresh worktree carried only the depth marker, registered itself as
// an owner session, and was recruited by the closeout Stop gate). llm-relay is
// retired and its successor, agent-dispatch, spawns no Claude Code session at
// all — its workers are OpenCode or AGY, neither of which fires SessionStart —
// so there is no marker for this function to read any more.
export function isDispatchedChildEnv(env = process.env) {
  return env.AUDIT_TOOLS_CHILD_SESSION === '1';
}

// The open lap record, in any checkout of this repository, whose `sessionId` is
// this session; null when none is. Every worktree, not only `root`: the
// registry keys on the repository, and a gate's root is the project folder
// while the lap may run in a linked worktree. Fail-soft like the rest of the
// module — a git or fs fault finds no lap, which leaves the old refusal.
export function lapOwnedBy(root, sessionId) {
  const sid = sanitizeSessionId(sessionId);
  if (!sid) return null;
  let listing = '';
  try {
    const r = spawnSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: resolve(root),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    if (r.error || r.status !== 0) return null;
    listing = r.stdout ?? '';
  } catch {
    return null;
  }
  for (const line of listing.split(/\r?\n/)) {
    if (!line.startsWith('worktree ')) continue;
    try {
      const lap = JSON.parse(readFileSync(join(line.slice('worktree '.length), '.claude', 'lap-start.json'), 'utf8'));
      if (lap !== null && typeof lap === 'object' && sanitizeSessionId(lap.sessionId) === sid) return lap;
    } catch {
      /* no lap record in this checkout, or an unreadable one */
    }
  }
  return null;
}

// One-call read for every Stop/PreToolUse gate. An EMPTY sessionId is never
// classified as a child: real children always carry session_id (probed
// 2026-08-18), so an empty one means an older payload shape — gates keep their
// current empty-sid behavior (closeout/question: fail open for cap reasons).
// A child by env marker is a child ARMED OR NOT: a fresh
// worktree holds no owner record to arm the registry, and a delegated lane must
// never be recruited there either.
//
// A session the registry does not know but that OWNS an open lap of this
// repository is registered here, at its first gated action, and is not a child.
// A desktop session started with no project folder fires no SessionStart hook in
// the repository, so it had no record and every commit of the session that owned
// the lap was refused as a child's (2026-10-01). Ownership is a positive fact,
// never a guess: the machine-wide lap tool writes the opening session's id into
// the lap record (`sessionId` in `<checkout>/.claude/lap-start.json`), and a
// child of that session runs under its own id. The env marker still wins — a
// lane that declares itself a child stays one.
export function readSessionRegistry(root, rawSessionId, env = process.env) {
  const sessionId = sanitizeSessionId(rawSessionId);
  const armed = enforcementArmed(root);
  let { state: recordState, record } = readSessionRecord(root, sessionId);
  if (armed && sessionId !== '' && recordState === 'absent' && !isDispatchedChildEnv(env)) {
    const lap = lapOwnedBy(root, sessionId);
    if (lap) {
      writeSessionRecord(root, {
        version: 1,
        session_id: sessionId,
        registered_at: new Date().toISOString(),
        starting_head: typeof lap.start === 'string' ? lap.start : null,
        source: 'lap-owner',
        baseline: [],
      });
      ({ state: recordState, record } = readSessionRecord(root, sessionId));
    }
  }
  return {
    armed,
    sessionId,
    recordState,
    record,
    isUnregisteredChild:
      isDispatchedChildEnv(env) || (armed && sessionId !== '' && recordState === 'absent'),
  };
}

// Best-effort hygiene: unlink `*.json` records older than maxAgeMs by mtime.
// 30 days, not shorter: writeSessionRecord's first-write-wins skip refreshes
// mtime on every resume re-fire, so only a session untouched for the whole
// horizon loses its record (accepted residual — its Stop gates then go silent
// until it restarts). Every stat/unlink individually try/caught (concurrent
// prune races → ENOENT → ignore).
export function pruneStaleSessionRecords(root, maxAgeMs = 30 * 24 * 60 * 60 * 1000) {
  let names = [];
  try {
    names = readdirSync(sessionsDir(root));
  } catch {
    return;
  }
  const cutoff = Date.now() - maxAgeMs;
  for (const name of names) {
    // Records, plus `.json.*.tmp` residue that an interrupted publication
    // can strand — nothing else ever reaps those.
    if (!name.endsWith('.json') && !(name.includes('.json.') && name.endsWith('.tmp'))) continue;
    const recordPath = join(sessionsDir(root), name);
    try {
      if (statSync(recordPath).mtimeMs < cutoff) unlinkSync(recordPath);
    } catch {
      /* concurrent prune / vanished file — ignore */
    }
  }
}

// ── CLI: explicit-id self-registration ───────────────────────────────────────
//   node scripts/shared/sessionRegistry.mjs --register <session-id>
// Explicit id ONLY — deliberately NO discovery mode: a newest-transcript guess
// can register a CONCURRENT session's id, arming enforcement while leaving the
// invoker refused. The id comes from a hook payload the operator already holds.
const invokedDirectly =
  process.argv[1] != null && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    // A real flag, exit 0: `--help` is also the module's declared smoke command
    // (it proves the module loads and executes), so it must not share the
    // missing-argument usage path's non-zero exit.
    console.log('usage: node scripts/shared/sessionRegistry.mjs --register <session-id>');
    process.exit(0);
  }
  const flagIndex = args.indexOf('--register');
  const rawId = flagIndex === -1 ? undefined : args[flagIndex + 1];
  if (rawId === undefined) {
    console.error('usage: node scripts/shared/sessionRegistry.mjs --register <session-id>');
    process.exit(1);
  }
  const sid = sanitizeSessionId(rawId);
  if (!sid) {
    console.error(
      `refusing to register: session id ${JSON.stringify(rawId)} sanitizes to an empty string.`,
    );
    process.exit(1);
  }
  const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  // The starting HEAD, same as the SessionStart leg records: a recovery
  // registration is still the START of a session's work, and the closeout
  // derives its commit range from this rather than from a hand-typed sha.
  let head = '';
  try {
    const r = spawnSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
      windowsHide: true,
    });
    head = r.error || r.status !== 0 ? '' : (r.stdout ?? '').trim();
  } catch {
    /* not a repository — the field is null, nothing else changes */
  }
  const wrote = writeSessionRecord(root, {
    version: 1,
    session_id: sid,
    registered_at: new Date().toISOString(),
    starting_head: head || null,
    source: 'self-registration',
    baseline: [],
  });
  if (!wrote) {
    const existing = readSessionRecord(root, sid);
    if (existing.state !== 'ok') {
      console.error(existing.state === 'corrupt'
        ? `session record for ${sid} is corrupt or unreadable; repair it before registering.`
        : `failed to write the session record for ${sid}.`);
      process.exit(1);
    }
  }
  console.log(
    wrote
      ? `registered session ${sid} (baseline: empty — whole-tree behavior for this session).`
      : `session ${sid} was already registered — record left unchanged (first-write-wins).`,
  );
}
