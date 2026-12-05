// sites-pinned: none - Test-suite reduction removed the bound test.
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTrackedAsync, TRACKED_CHILD_DEADLINE_MS } from "./tooling/exec.js";
import { compareCodeUnits } from "./compareCodeUnits.js";
import { AUDIT_TOOLS_DIRNAME } from "./io/auditToolsPaths.js";
import { errorMessage } from "./io/json.js";
import { toPosixPath } from "./paths.js";

// Git helpers shared by both orchestrators. The remediator previously issued
// `git` calls inline in close.ts and plan.ts; the auditor's Phase 3 delta mode
// needs the same primitives. All run through the shared `runTrackedAsync` so
// the one Windows-wrapping implementation applies. Most helpers degrade to
// empty/false when git is unavailable; dirty-path discovery instead distinguishes
// an unknown tree from a clean one (audit returns null; remediation throws).
// ASYNC twin, never `runTracked`: these helpers are fold-reachable (intake,
// scope, structure executors run inside the artifact-tree lock's hold), and a
// synchronous child blocks the event loop, which starves the held lock's
// mtime heartbeat until another process classifies the LIVE lock stale and
// steals it (INV-SSF, tests/shared/sync-spawn-fold-safety.test.ts).

/**
 * Output bound for one git child. Declared (not the 10MiB capture backstop) so
 * a large-but-legitimate output — a monorepo's `git log --name-only` walk —
 * returns COMPLETE, while a larger one dies as a classified `ENOBUFS` and the
 * caller takes its documented degrade-to-empty path instead of silently
 * consuming a truncated stream.
 */
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

async function gitLines(root: string, args: string[]): Promise<string[]> {
  const result = await runTrackedAsync(["git", ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: TRACKED_CHILD_DEADLINE_MS,
    maxBuffer: GIT_MAX_BUFFER,
  });
  if (result.status !== 0) return [];
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** True when `root` is inside a git working tree. */
export async function isGitRepo(root: string): Promise<boolean> {
  if (existsSync(join(root, ".git"))) return true;
  const result = await runTrackedAsync(
    ["git", "rev-parse", "--is-inside-work-tree"],
    { cwd: root, encoding: "utf8", timeout: TRACKED_CHILD_DEADLINE_MS },
  );
  return result.status === 0 && result.stdout.trim() === "true";
}

/**
 * True when `ref` resolves to a commit in `root`. Lets callers distinguish a
 * mistyped/unknown `--since` ref (fall back to a full audit) from a valid ref
 * with no changes. `readChangedFiles` keeps a discovery failure distinct from
 * a clean result even after a valid ref probe.
 */
export async function gitRefExists(root: string, ref: string): Promise<boolean> {
  const result = await runTrackedAsync(
    ["git", "rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
    { cwd: root, encoding: "utf8", timeout: TRACKED_CHILD_DEADLINE_MS },
  );
  return result.status === 0 && result.stdout.trim().length > 0;
}

/**
 * The current HEAD commit SHA, or `null` when `root` is not a git repo / the
 * command fails. Cheap (one `rev-parse`) relative to a full history mine — the
 * git-history artifact is a pure function of the commit graph reachable from
 * HEAD, so an unchanged HEAD means an unchanged mine, letting the structure
 * executor skip the expensive `git log` walk. Never throws.
 */
export async function headCommit(root: string): Promise<string | null> {
  const result = await runTrackedAsync(["git", "rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
    timeout: TRACKED_CHILD_DEADLINE_MS,
  });
  if (result.status !== 0) return null;
  const sha = result.stdout.trim();
  return sha.length > 0 ? sha : null;
}

/**
 * The tree id of `root`'s working tree as a commit would record it — tracked
 * content with its uncommitted changes, plus untracked files that are not
 * ignored — minus the `.audit-tools/` scratch. A repository with no commit yet
 * starts from the empty tree.
 *
 * Built in a TEMPORARY index (`GIT_INDEX_FILE` on these spawns only, under the
 * OS temp dir so it is never a dirty path of the tree it describes): the
 * caller's real index and refs are never touched. `.audit-tools/` is
 * subtracted explicitly for a repository whose `.gitignore` does not know it,
 * because the run rewrites that scratch on every call.
 *
 * `excludePaths` (repository-relative) are subtracted the same way: a caller's
 * own placements that are not content, such as an audit snapshot's links.
 * `trackedOnly` instead retains tracked scratch and ignores untracked files
 * except explicitly named `includePaths` in the prospective commit scope.
 *
 * `null` is "cannot tell" — not a repository, or any plumbing step failing. A
 * partial id is never returned. Never throws.
 */
export async function workingTreeTree(
  root: string,
  options: { excludePaths?: readonly string[]; trackedOnly?: boolean; onlyPaths?: readonly string[]; includePaths?: readonly string[] } = {},
): Promise<string | null> {
  const indexFile = join(
    process.env.TMPDIR ?? tmpdir(),
    `audit-tools-tree-${String(process.pid)}-${randomUUID()}.idx`,
  );
  const git = async (args: string[]): Promise<string | null> => {
    const result = await runTrackedAsync(["git", ...args], {
      cwd: root,
      encoding: "utf8",
      timeout: TRACKED_CHILD_DEADLINE_MS,
      env: { ...process.env, GIT_INDEX_FILE: indexFile },
    });
    return result.status === 0 ? result.stdout.trim() : null;
  };
  try {
    const head = await headCommit(root);
    if ((await git(head === null ? ["read-tree", "--empty"] : ["read-tree", head])) === null) return null;
    if (options.onlyPaths) {
      if (options.onlyPaths.length && await git(["--literal-pathspecs", "add", "-A", "--", ...options.onlyPaths]) === null) return null;
    } else if (options.trackedOnly) {
      // The temporary index starts from HEAD. Include files added to the
      // actual index and any explicitly approved new commit paths, not test output.
      const added = await readGitPathList(root, ["diff", "--cached", "--no-renames", "--diff-filter=A", "--name-only", "-z"]);
      if (!added.ok || await git(["add", "-u", "--", "."]) === null) return null;
      const explicit = [...new Set([...added.paths, ...(options.includePaths ?? [])])].filter(path => {
        try { lstatSync(join(root, path)); return true; }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw error;
        }
      });
      if (explicit.length && await git(["--literal-pathspecs", "add", "-Af", "--", ...explicit]) === null) return null;
    } else {
      if ((await git(["add", "-A", "--", `:(top,glob,exclude)${AUDIT_TOOLS_DIRNAME.replace(/^\./u, "[.]")}/**`])) === null) return null;
      if (await git(["rm", "-r", "-q", "--cached", "-f", "--ignore-unmatch", `${AUDIT_TOOLS_DIRNAME}/`]) === null) return null;
    }
    for (const path of options.excludePaths ?? []) {
      await git(["rm", "-r", "-q", "--cached", "-f", "--ignore-unmatch", "--", path]);
    }
    const tree = await git(["write-tree"]);
    // A tree id is 40 hex chars (SHA-1) or 64 (SHA-256); anything else is not an identity.
    return tree !== null && /^[0-9a-f]{40}$|^[0-9a-f]{64}$/u.test(tree) ? tree : null;
  } catch {
    return null;
  } finally {
    try {
      rmSync(indexFile, { force: true });
    } catch {
      /* temp index already gone — nothing to reclaim */
    }
  }
}

/**
 * The content of `path` (a repo-relative path, forward- or back-slash) as it
 * stands at `ref` — the committed blob, not the working tree. `undefined` when
 * the path is not a readable blob at that ref (absent, a directory, a
 * submodule, or `ref`/`root` is not a git repo): every failure collapses to one
 * answer, because a caller asking "is this file like this at HEAD" has no use
 * for which of the two it was.
 *
 * The `--` separator is load-bearing: without it a path that collides with a
 * ref name is resolved as the ref. `-z`-free plain capture, and the text is
 * returned byte-exact (no trim, no newline normalization) so a caller counting
 * lines or matching a quoted span sees the blob as git stores it.
 */
export async function fileContentAtRef(
  root: string,
  ref: string,
  path: string,
): Promise<string | undefined> {
  const result = await runTrackedAsync(
    ["git", "show", `${ref}:${toPosixPath(path)}`],
    {
      cwd: root,
      encoding: "utf8",
      timeout: TRACKED_CHILD_DEADLINE_MS,
      maxBuffer: GIT_MAX_BUFFER,
    },
  );
  return result.status === 0 ? result.stdout : undefined;
}

/**
 * Files differing between `since` (a ref/SHA) and the current working tree —
 * committed, staged, and unstaged. Exact paths or an explicit discovery failure.
 * Backs the auditor's `--since` delta mode; untracked-only files are not included.
 */
export async function readChangedFiles(
  root: string,
  since: string,
): Promise<GitPathListResult> {
  // The trailing separator protects paths, not a ref parsed as a Git option.
  if (since.startsWith("-")) {
    return { ok: false, reason: "Delta ref must not be a Git option" };
  }
  return readGitPathList(root, ["diff", "--name-only", "-z", since, "--"]);
}

/**
 * One commit's metadata plus the set of repo-relative file paths it touched.
 * Used by the git-history miner; the raw log is parsed into these records, then
 * the deterministic co-change / churn / authorship aggregates are derived.
 */
interface GitCommitRecord {
  sha: string;
  author: string;
  files: string[];
}

/** Parse NUL paths verbatim. An empty field starts the explicit commit header. */
function parseCommitRecords(stdout: string): GitCommitRecord[] {
  const fields = stdout.split("\0");
  const records: GitCommitRecord[] = [];
  let index = 0;
  while (index < fields.length - 1) {
    const boundary = fields[index++];
    const sha = fields[index++];
    const author = fields[index++];
    if (boundary !== "" || !sha || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(sha) || author === undefined) return [];
    const files: string[] = [];
    // Git inserts exactly one LF before the first name. Preserve name bytes.
    if (fields[index]?.startsWith("\n")) {
      const first = fields[index++]!.slice(1);
      if (first) files.push(first);
      while (fields[index]) files.push(fields[index++]!);
    }
    records.push({ sha, author, files });
  }
  return records;
}

/** A pair of files that changed together, with the number of shared commits. */
export interface CoChangePair {
  a: string;
  b: string;
  commits: number;
}

/** Per-file change frequency (number of commits that touched the file). */
export interface ChurnEntry {
  path: string;
  commits: number;
}

/** Per-file authorship breadth (number of distinct authors that touched it). */
export interface AuthorshipEntry {
  path: string;
  authors: number;
}

/** Deterministic git-history aggregates mined from the commit log. */
export interface GitHistory {
  co_change: CoChangePair[];
  churn: ChurnEntry[];
  authorship: AuthorshipEntry[];
  /**
   * Count of in-window commits whose file count exceeded
   * `maxCoChangeFilesPerCommit` and were therefore SKIPPED for co-change pair
   * expansion (churn/authorship still counted them — only pairing was
   * skipped). Optional so existing `GitHistory` literals built by other
   * callers (e.g. the audit extractor's in-scope filter, the no-root
   * fallback) remain valid without updating — this field is additive.
   * Absent/`undefined` means "no commit was skipped" (equivalent to `0`).
   */
  skipped_cochange_commits?: number;
}

export interface MineGitHistoryOptions {
  /** Cap on commits scanned, newest first (bounds cost on large repos). */
  maxCommits?: number;
  /** Minimum shared-commit count for a co-change pair to be reported. */
  minCoChangeCommits?: number;
  /**
   * Cap on files touched by a single commit before it is skipped for
   * co-change pair expansion (bounds the O(files^2) blow-up a single wide
   * commit — a vendor/format/rename sweep — would otherwise cause). A commit
   * touching more files than this carries almost no per-pair signal anyway
   * (any two files it "explains" are also very likely explained by other,
   * narrower commits), so skipping it loses little while capping cost.
   */
  maxCoChangeFilesPerCommit?: number;
}

const DEFAULT_MAX_COMMITS = 1000;
const DEFAULT_MIN_CO_CHANGE_COMMITS = 2;
/**
 * See `MineGitHistoryOptions.maxCoChangeFilesPerCommit` for rationale. 100 is
 * generous for ordinary commits (which touch a handful of files) while
 * cutting off the O(n^2) pair count (100^2 = 10_000 pairs) well before a
 * repo-wide reformat/vendor-drop commit (which can touch thousands of files,
 * i.e. millions of pairs) turns co-change mining into a memory/CPU cliff.
 */
const DEFAULT_MAX_COCHANGE_FILES_PER_COMMIT = 100;

/**
 * Mine deterministic git-history signals from `root`'s commit log:
 *  - **co_change**: file pairs that changed in the same commit, counted across
 *    history (a temporal-coupling signal), filtered by `minCoChangeCommits`.
 *    A commit touching more than `maxCoChangeFilesPerCommit` files is SKIPPED
 *    for pair expansion entirely (churn/authorship still see it) — bounds the
 *    per-commit O(files^2) cost; `skipped_cochange_commits` on the result
 *    counts how many commits this affected.
 *  - **churn**: per-file commit-touch frequency.
 *  - **authorship**: per-file distinct-author count (a bus-factor signal).
 *
 * Fully deterministic: every list is sorted by a total order (counts descending,
 * then lexicographic ids) so identical history yields byte-identical output.
 * Degrades to empty (`{co_change:[],churn:[],authorship:[]}`) when `root` is not
 * a git repo or the log command fails — never throws.
 */
export async function mineGitHistory(
  root: string,
  options: MineGitHistoryOptions = {},
): Promise<GitHistory> {
  const empty: GitHistory = { co_change: [], churn: [], authorship: [] };
  if (!(await isGitRepo(root))) return empty;

  const maxCommits = options.maxCommits ?? DEFAULT_MAX_COMMITS;
  const minCoChange =
    options.minCoChangeCommits ?? DEFAULT_MIN_CO_CHANGE_COMMITS;
  const maxCoChangeFiles =
    options.maxCoChangeFilesPerCommit ?? DEFAULT_MAX_COCHANGE_FILES_PER_COMMIT;

  const result = await runTrackedAsync(
    [
      "git",
      "log",
      // Canonicalize author identity through .mailmap so two display names for
      // one person (or one person split across emails) roll up to ONE author:
      // `--use-mailmap` activates the mapping, `%aN` is the mailmap-canonical
      // author name. This keeps the per-file distinct-author count (bus-factor
      // signal) correct — output changes iff the authorship signal changes.
      "--use-mailmap",
      `--max-count=${maxCommits}`,
      "--no-merges",
      "--name-only",
      "-z",
      "--format=%x00%H%x00%aN",
    ],
    {
      cwd: root,
      encoding: "utf8",
      timeout: TRACKED_CHILD_DEADLINE_MS,
      maxBuffer: GIT_MAX_BUFFER,
    },
  );
  if (result.status !== 0 || result.error || result.signal) return empty;

  const records = parseCommitRecords(result.stdout);
  if (records.length === 0) return empty;

  const churn = new Map<string, number>();
  const authors = new Map<string, Set<string>>();
  const coChange = new Map<string, number>();
  let skippedCoChangeCommits = 0;

  for (const record of records) {
    // Dedup files within a commit so a rename/edit pair cannot double-count.
    const files = [...new Set(record.files)];
    for (const file of files) {
      churn.set(file, (churn.get(file) ?? 0) + 1);
      let authorSet = authors.get(file);
      if (!authorSet) {
        authorSet = new Set();
        authors.set(file, authorSet);
      }
      if (record.author.length > 0) authorSet.add(record.author);
    }
    // Pair expansion is O(files^2); a commit touching more than
    // maxCoChangeFiles is SKIPPED ENTIRELY for pairing (never a truncated
    // subset — a biased subset of an oversized commit's files would produce
    // arbitrary, order-dependent pairs, which is worse than reporting none).
    // Churn/authorship above are unaffected: every touched file still counts.
    if (files.length > maxCoChangeFiles) {
      skippedCoChangeCommits += 1;
      continue;
    }
    files.sort();
    for (let i = 0; i < files.length; i += 1) {
      for (let j = i + 1; j < files.length; j += 1) {
        // a < b guaranteed by the sort above, so the pair key is canonical.
        const key = `${files[i]}\0${files[j]}`;
        coChange.set(key, (coChange.get(key) ?? 0) + 1);
      }
    }
  }

  const churnList: ChurnEntry[] = [...churn.entries()]
    .map(([path, commits]) => ({ path, commits }))
    .sort((x, y) => y.commits - x.commits || compareCodeUnits(x.path, y.path));

  const authorshipList: AuthorshipEntry[] = [...authors.entries()]
    .map(([path, set]) => ({ path, authors: set.size }))
    .sort((x, y) => y.authors - x.authors || compareCodeUnits(x.path, y.path));

  const coChangeList: CoChangePair[] = [...coChange.entries()]
    .filter(([, commits]) => commits >= minCoChange)
    .map(([key, commits]) => {
      const [a, b] = key.split("\0");
      return { a: a ?? "", b: b ?? "", commits };
    })
    .sort(
      (x, y) =>
        y.commits - x.commits ||
        compareCodeUnits(x.a, y.a) ||
        compareCodeUnits(x.b, y.b),
    );

  return {
    co_change: coChangeList,
    churn: churnList,
    authorship: authorshipList,
    ...(skippedCoChangeCommits > 0
      ? { skipped_cochange_commits: skippedCoChangeCommits }
      : {}),
  };
}

/**
 * Configured remote NAMES (`git remote`), never URLs — a remote URL may carry a
 * token, and the callers only need to know that a push target exists. Empty
 * when `root` is not a repository or git is unavailable.
 */
export async function gitRemotes(root: string): Promise<string[]> {
  return await gitLines(root, ["remote"]);
}

type GitDiscoveryFailure = { ok: false; reason: string };
type GitPathListResult = { ok: true; paths: string[] } | GitDiscoveryFailure;
type GitDiscoveryOptions = { timeout?: number; windowsHide?: boolean };

/** A remediation authority check could not establish the complete dirty set. */
export class DirtyPathDiscoveryError extends Error {
  constructor(operation: string, reason: string) {
    super(`Dirty path discovery failed (${operation}): ${reason}`);
    this.name = "DirtyPathDiscoveryError";
  }
}

/** Complete bounded output only; a failed child never contributes partial paths. */
async function runGitDiscovery(
  root: string,
  args: readonly string[],
  options: GitDiscoveryOptions = {},
): Promise<{ ok: true; stdout: string } | GitDiscoveryFailure> {
  const operation = `git ${args.join(" ")}`;
  const timeout = options.timeout ?? TRACKED_CHILD_DEADLINE_MS;
  if (!Number.isFinite(timeout) || timeout <= 0) {
    return { ok: false, reason: `${operation}: invalid discovery timeout` };
  }
  try {
    const result = await runTrackedAsync(["git", ...args], {
      cwd: root,
      encoding: "utf8",
      timeout,
      maxBuffer: GIT_MAX_BUFFER,
      ...(options.windowsHide === undefined ? {} : { windowsHide: options.windowsHide }),
    });
    if (result.error !== undefined) {
      return { ok: false, reason: `${operation}: ${result.error.message}` };
    }
    if (result.status !== 0) {
      return { ok: false, reason: `${operation}: exited with status ${String(result.status)}` };
    }
    return { ok: true, stdout: result.stdout };
  } catch (error) {
    return {
      ok: false,
      reason: `${operation}: ${errorMessage(error)}`,
    };
  }
}

/** Exact NUL records. No trimming, unquoting, normalization or partial success. */
function parseGitNulRecords(stdout: string): GitPathListResult {
  if (stdout.length === 0) return { ok: true, paths: [] };
  if (!stdout.endsWith("\0")) return { ok: false, reason: "missing terminal NUL" };
  const paths = stdout.slice(0, -1).split("\0");
  if (paths.some((path) => path.length === 0)) {
    return { ok: false, reason: "empty NUL record" };
  }
  return { ok: true, paths };
}

/**
 * Internal shared query boundary for Git commands whose output is exclusively
 * NUL-delimited paths. The caller owns argv and policy; this owns bounded async
 * transport and complete parsing. A failure never becomes an empty/partial set.
 */
export async function readGitPathList(
  root: string,
  args: readonly string[],
  options: GitDiscoveryOptions = {},
): Promise<GitPathListResult> {
  const result = await runGitDiscovery(root, args, options);
  if (!result.ok) return result;
  const parsed = parseGitNulRecords(result.stdout);
  return parsed.ok ? parsed : { ok: false, reason: `git ${args.join(" ")}: ${parsed.reason}` };
}

/** Strip only one ordinary line ending from a Git control response. */
function gitControlLine(stdout: string): string {
  return stdout.replace(/\r?\n$/u, "");
}

async function admitGitWorkingTreeRoot(
  root: string,
  includeHead = false,
): Promise<{ ok: true; commit: string | null } | GitDiscoveryFailure> {
  // Git emits one terminated line per requested control value, including the
  // empty prefix at the top level. Read them together rather than starting a
  // new Git process for each value (and possibly reading a different HEAD).
  const args = ["rev-parse", "--is-inside-work-tree", "--show-prefix", ...(includeHead ? ["HEAD"] : [])];
  const probe = await runGitDiscovery(root, args);
  if (!probe.ok) return probe;
  const lines = probe.stdout.split(/\r?\n/u);
  if (lines.length !== (includeHead ? 4 : 3) || lines[0] !== "true" ||
      lines[1] !== "" || lines.at(-1) !== "") {
    return { ok: false, reason: "git rev-parse: expected complete control output for a top-level working-tree root" };
  }
  return { ok: true, commit: includeHead ? gitCommitControl(lines[2] ?? "") : null };
}

function gitCommitControl(stdout: string): string | null {
  const commit = gitControlLine(stdout);
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(commit) ? commit : null;
}

/** The complete porcelain-v1 status grammar, including defensive R/C pairs. */
function parseGitStatusPaths(stdout: string): GitPathListResult {
  const parsed = parseGitNulRecords(stdout);
  if (!parsed.ok) return parsed;
  const paths = new Set<string>();
  const unmerged = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
  for (let index = 0; index < parsed.paths.length; index += 1) {
    const record = parsed.paths[index];
    const pair = record.slice(0, 2);
    const ordinary = /^[ MTARC][ MTD]$/u.test(pair) && pair !== "  ";
    const valid = ordinary || pair === "??" || pair === "D " ||
      pair === " A" || pair === " R" || pair === " C" || unmerged.has(pair);
    if (record.length < 4 || record[2] !== " " || !valid) {
      return { ok: false, reason: `malformed porcelain-v1 record ${String(index + 1)}` };
    }
    paths.add(record.slice(3));
    if (pair.includes("R") || pair.includes("C")) {
      const source = parsed.paths[++index];
      if (source === undefined) return { ok: false, reason: "missing rename/copy source path" };
      if (pair.includes("R")) paths.add(source);
    }
  }
  return { ok: true, paths: [...paths] };
}

/**
 * What an audit of `root`'s working tree is reading RIGHT NOW, in the shape the
 * findings contract records (`AuditRead`): `HEAD`, plus every path whose
 * working-tree content differs from it (modified or staged vs `HEAD`, and
 * untracked non-ignored files).
 *
 * FAIL-CLOSED: `null` — "no commit is known" — when `root` has no resolvable
 * `HEAD` or EITHER listing fails. A partial answer is never returned, because an
 * incomplete `dirty_paths` reads as "these files were committed", which is the
 * one false statement the field exists to prevent.
 *
 * STABLE ACROSS A RE-SYNTHESIS. `prior` is the value the previous report
 * carried. It is returned UNCHANGED when BOTH hold:
 *   1. it is still TRUE — the working tree differs from `prior.commit` by
 *      precisely `prior.dirty_paths`, so every other file's content still equals
 *      its blob at `prior.commit`; and
 *   2. a fresh stamp would say NOTHING MORE — the dirty set against `HEAD` is
 *      that same list.
 * The first alone is not enough: a commit that merely COMMITTED the dirty files
 * leaves `prior` true while a fresh stamp clears them, and keeping `prior` would
 * withhold every finding in those files for good. Stability matters because the
 * report's content hash re-stales the narrative pass (a host LLM step), and a
 * commit that changed nothing the audit read must not re-run it.
 */
export async function readAuditReadState(
  root: string,
  prior?: { commit: string; dirty_paths: readonly string[] } | null,
  options: {
    /**
     * Paths the tool itself placed in `root` that are not audit input: a run's
     * frozen snapshot links the live tree's ignored directories into place, and
     * a dir-only ignore pattern (`node_modules/`) does not match a symlink, so on
     * POSIX git would list each link as untracked.
     */
    excludePaths?: readonly string[];
  } = {},
): Promise<{ commit: string; dirty_paths: string[] } | null> {
  // Audit paths are relative to this root; never silently rebase a nested root.
  const admitted = await admitGitWorkingTreeRoot(root, true);
  if (!admitted.ok || admitted.commit === null) return null;
  const { commit } = admitted;
  const excluded = options.excludePaths ?? [];
  const dirty = await dirtyPathsAgainst(root, commit, excluded);
  if (dirty === null) return null;
  if (prior && prior.commit !== commit) {
    // Prior equivalence is optional evidence. An unavailable ref or listing
    // cannot establish it, but must not discard the valid current stamp.
    const priorRef = await runGitDiscovery(root, [
      "rev-parse", "--verify", "--quiet", `${prior.commit}^{commit}`,
    ]);
    const sameAsPrior = (paths: readonly string[] | null): boolean =>
      paths !== null &&
      paths.length === prior.dirty_paths.length &&
      paths.every((path, index) => path === prior.dirty_paths[index]);
    if (priorRef.ok && gitCommitControl(priorRef.stdout) !== null &&
      sameAsPrior(dirty) && sameAsPrior(await dirtyPathsAgainst(root, prior.commit, excluded))) {
      return { commit: prior.commit, dirty_paths: dirty };
    }
  }
  return { commit, dirty_paths: dirty };
}

/**
 * Every path whose working-tree content differs from `ref` (modified or staged
 * against it, plus untracked non-ignored files), in code-unit order; `null` when
 * either listing failed.
 */
async function dirtyPathsAgainst(
  root: string,
  ref: string,
  excluded: readonly string[],
): Promise<string[] | null> {
  // `--no-renames`: with rename detection (git's default) a moved file is
  // reported under its NEW path only, and the old path — whose blob at `ref` is
  // just as much "not what the audit read" — would be missing from the list.
  const changed = await readGitPathList(root, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    ref,
  ]);
  if (!changed.ok) return null;
  const untracked = await readGitPathList(root, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ]);
  if (!untracked.ok) return null;
  // The tool's own state dir is never audit input, and in a repository that
  // does not ignore it every step rewrites files there — which would both bloat
  // the list and defeat the re-synthesis stability rule above.
  const ownState = `${AUDIT_TOOLS_DIRNAME}/`;
  const isExcluded = (path: string): boolean =>
    excluded.some((entry) => path === entry || path.startsWith(`${entry}/`));
  return [...new Set([...changed.paths, ...untracked.paths])]
    .filter((path) => !path.startsWith(ownState) && !isExcluded(path))
    .sort(compareCodeUnits);
}

/**
 * Pre-existing index AND working-tree changes, plus individually listed
 * nonignored untracked paths. Preserves exact spelling and discovery order.
 * Unknown/non-top-level trees throw DirtyPathDiscoveryError rather than look clean.
 */
export async function stagedAndUntracked(root: string): Promise<string[]> {
  const admitted = await admitGitWorkingTreeRoot(root);
  if (!admitted.ok) throw new DirtyPathDiscoveryError("root admission", admitted.reason);
  const args = [
    "--no-optional-locks", "status", "--porcelain=v1", "-z",
    "--untracked-files=all", "--ignore-submodules=none", "--no-renames",
  ];
  const status = await runGitDiscovery(root, args);
  if (!status.ok) throw new DirtyPathDiscoveryError("status", status.reason);
  const parsed = parseGitStatusPaths(status.stdout);
  if (!parsed.ok) {
    throw new DirtyPathDiscoveryError("status", `git ${args.join(" ")}: ${parsed.reason}`);
  }
  return parsed.paths;
}
