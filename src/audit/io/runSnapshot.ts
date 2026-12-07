// sites-pinned: none - Test-suite reduction removed the bound test.
import { assertOutsideAuthoritativeGuards, assertLifecycleHold, withExclusiveLifecycle, type ExclusiveLifecycleHold } from "../../shared/io/processFileMutex.js";
/**
 * The frozen snapshot an audit run reads (docs/backlog/forward-tracks.md, the
 * frozen-snapshot track; design record docs/reviews/frozen-snapshot-design-2026-10-08.md).
 *
 * PROPERTY: no edit to the live tree during a run changes that run's inputs. At
 * run start the repository's working tree — uncommitted and untracked work
 * included — is copied BYTE-EXACT into a directory OUTSIDE the repository root.
 * Every content read and every repo-local spawn of the run uses that directory
 * (the SOURCE root); identity (consent, policy, artifacts dir, re-issued
 * commands) stays on the LIVE root.
 *
 * A GIT root becomes a detached `git worktree` whose `HEAD` is the live `HEAD`
 * at run start (the BASE — unborn when the repository has no commit), whose
 * index is the live INDEX at run start, and whose files are the live bytes. So
 * git inside the snapshot answers exactly as it did in the live tree when the
 * run started: the same commit, the same tracked and staged set, the same dirty
 * and untracked paths, the same history — `audit_read` keeps its meaning, and no
 * synthetic commit reaches history mining, the report, or a ref anybody else
 * reads. A content PIN (a commit of the copied bytes) is kept only under this
 * run's own ref, so a checkout that went missing can be restored; the run end
 * deletes it. Each populated submodule is snapshotted the same way inside its
 * parent's checkout, so `ls-files --recurse-submodules` still recurses.
 *
 * A NON-GIT root is frozen by a COPY. A missing copy fails closed: the frozen
 * content is gone, and re-copying the live tree would break the property.
 *
 * Git-ignored entries (dependency directories, build output, local config) are
 * not snapshot content: a directory is LINKED from the live root (so repo-local
 * tools resolve as they do there), a symlink is re-created, and a file is
 * COPIED — never hard-linked, so a tool writing an ignored file in the snapshot
 * (a build cache) can never write into the user's file. One entry that cannot
 * be placed is reported, never fatal. A `.audit-tools` path at any depth and
 * `.git` are never placed.
 *
 * RESIDUAL: git discovery inside a COPY snapshot is fenced for this process
 * (`GIT_CEILING_DIRECTORIES`), not for a host lane's own git; host lanes are
 * told only to read files there.
 *
 * Location: `<state dir>/snapshots/<key>` (the machine-global state dir,
 * `resolveAuditCodeStateDir`), `<key>` derived from the live root and the
 * artifacts dir. Outside the root, so the target's own test runner never
 * discovers the copy and the node-worktree CLI guard never fires on it; short,
 * so `git worktree add` stays clear of the Windows long-path failure; not under
 * the OS temp dir, so no temp cleaner removes it mid-run; deterministic, so a
 * snapshot leaked by a crashed run is replaced, never accumulated.
 */
import { removeWindowsReviewerCbmCache, reviewerCbmCacheDirectory } from "./reviewerCbmCache.js";
import { constants as fsConstants, existsSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, rmdir, stat, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { z } from "zod";
import { compareCodeUnits, hashContent, isFileMissingError, isSha256, readJsonFile, readOptionalJsonFile, resolveAuditCodeStateDir, resolveWithinRoot, toPosixPath, writeJsonFile } from "audit-tools/shared";
import { headCommit, isGitRepo, workingTreeTree } from "../../shared/git.js";
import { runTrackedAsync, shellQuote, TRACKED_CHILD_DEADLINE_MS } from "../../shared/tooling/exec.js";
import { AUDIT_TOOLS_DIRNAME } from "../../shared/io/auditToolsPaths.js";
import { buildRepoManifestFromFs, isIntakeIgnored } from "../extractors/fsIntake.js";
import { loadIgnoreFile } from "../extractors/ignore.js";
import { RepoManifestSchema } from "../types.js";

const GitPinSchema = z.object({
  /** realpath of the live repository directory that owns this pin's objects. */
  repository: z.string(),
  /** The checkout inside the snapshot. */
  path: z.string(),
  /** The live `HEAD` at run start — the checkout's `HEAD`; `null` when unborn. */
  base: z.string().nullable(),
  /** The tree of the live INDEX at run start — the checkout's index. */
  index: z.string(),
  /** The copied bytes as a commit, kept only to restore the checkout. */
  commit: z.string(),
  /** This run's own ref holding `commit`. */
  ref: z.string(),
}).strict();
type GitPin = z.infer<typeof GitPinSchema>;

const RunSnapshotSchema = z.object({
  schema_version: z.literal("audit-run-snapshot/v1"),
  repository_root: z.string(),
  source_root: z.string(),
  kind: z.enum(["git", "copy"]),
  /** Root repository first, then each submodule after its parent. Empty for `copy`. */
  pins: z.array(GitPinSchema),
  /** Snapshot-relative (POSIX) paths of the directory links the snapshot placed. */
  linked: z.array(z.string()),
  /** Each `--since` ref this run was given, resolved ONCE against the live root. */
  since: z.record(z.string(), z.string()),
  /** A recovery attempt must prove identity before this can be cleared. */
  restore_unverified: z.literal(true).optional(),
  /** Raw intake identity of the current repin, before normal intake refreshes. */
  repinned_source_digest: z.string().refine(isSha256).optional(),
}).strict();
export type RunSnapshot = z.infer<typeof RunSnapshotSchema>;

export const runSnapshotPath = (artifactsDir: string): string => join(artifactsDir, "run-snapshot.json");
export const acquiringSnapshotPath = (artifactsDir: string): string => join(artifactsDir, "run-snapshot-acquiring.json");

/** The branch an unborn checkout's `HEAD` names; it is never created. */
const UNBORN_BRANCH = "refs/heads/audit-tools-unborn-snapshot";

const SNAPSHOT_COMMIT_ENV = {
  GIT_AUTHOR_NAME: "audit-tools",
  GIT_AUTHOR_EMAIL: "audit-tools@localhost",
  GIT_COMMITTER_NAME: "audit-tools",
  GIT_COMMITTER_EMAIL: "audit-tools@localhost",
};

/**
 * Every git call of this module runs with `core.fsmonitor` off: a monitor
 * daemon started inside a snapshot checkout would hold it open and block its
 * removal.
 */
async function git(cwd: string, args: string[], env?: Record<string, string>, input?: string): Promise<string> {
  const result = await runTrackedAsync(["git", "-c", "core.fsmonitor=false", ...args], {
    cwd,
    encoding: "utf8",
    timeout: TRACKED_CHILD_DEADLINE_MS,
    ...(input === undefined ? {} : { input }),
    ...(env ? { env: { ...process.env, ...env } } : {}),
  });
  if (result.status !== 0) {
    throw new Error(`audit snapshot: git ${args.join(" ")} failed in ${cwd}: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

const snapshotsRoot = (): string => join(resolveAuditCodeStateDir(), "snapshots");

/**
 * Stop git discovery at the snapshots dir. A COPY snapshot has no `.git`, and
 * without this fence git run inside it would climb to whatever repository holds
 * the state dir (a home directory under version control) and answer for that
 * one. A git snapshot's own `.git` sits below the fence, so it is unaffected.
 * Process-wide, so every git child of the run inherits it.
 */
function fenceSnapshotsFromParentRepositories(): void {
  const fence = resolve(snapshotsRoot());
  const current = process.env.GIT_CEILING_DIRECTORIES ?? "";
  if (current.split(delimiter).includes(fence)) return;
  process.env.GIT_CEILING_DIRECTORIES = current.length > 0 ? `${current}${delimiter}${fence}` : fence;
}

/**
 * Unlink every link inside `dir` without following it: each one points INTO THE
 * LIVE TREE (a linked dependency directory), so nothing may recurse through it.
 */
async function unlinkPlacedLinks(dir: string): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink() || (await lstat(path)).isSymbolicLink()) {
      // A win32 junction refuses `unlink` on some versions; `rmdir` removes the
      // link itself, never its target.
      await unlink(path).catch(() => rmdir(path));
    } else if (entry.isDirectory()) {
      await unlinkPlacedLinks(path);
    }
  }
}

/** Remove `dir`: its links first, then the remainder. */
async function removeSnapshotDir(dir: string): Promise<void> {
  await unlinkPlacedLinks(dir);
  await rm(dir, { recursive: true, force: true });
}

/**
 * `git worktree add --detach --force --no-checkout` with hooks off (a user's
 * post-checkout hook must not run in the snapshot). `--force` re-registers the
 * deterministic path when an earlier run's registration outlived its
 * directory, so nothing here ever prunes the user's OTHER worktrees.
 */
async function addEmptyWorktree(repository: string, path: string, commit: string): Promise<void> {
  // Re-check after a parent checkout was restored: its content can introduce links.
  await checkSnapshotDirectories(resolve(resolveAuditCodeStateDir()), path);
  await removeSnapshotDir(path);
  await mkdir(dirname(path), { recursive: true });
  await git(repository, [
    "-c", `core.hooksPath=${join(dirname(path), ".no-hooks")}`,
    "worktree", "add", "--detach", "--force", "--no-checkout", path, commit,
  ]);
}

async function commitTree(repository: string, tree: string, parent: string | null): Promise<string> {
  return (await git(repository, ["commit-tree", tree, ...(parent === null ? [] : ["-p", parent]), "-m", "audit-tools run snapshot"],
    SNAPSHOT_COMMIT_ENV)).trim();
}

async function emptyTree(repository: string): Promise<string> {
  return (await git(repository, ["mktree"])).trim();
}

/**
 * The checkout's `HEAD` and index: the base commit (or unborn) and the live
 * index tree. An unborn checkout is first added at a throwaway empty commit (a
 * worktree needs one) and then pointed at a branch that is never created.
 */
async function setCheckoutState(pin: GitPin): Promise<void> {
  if (pin.base === null) await git(pin.path, ["symbolic-ref", "HEAD", UNBORN_BRANCH]);
  await git(pin.path, ["read-tree", pin.index]);
  await git(pin.path, ["update-index", "-q", "--refresh"]).catch(() => undefined);
}

async function addCheckout(pin: Pick<GitPin, "repository" | "path" | "base">): Promise<void> {
  const start = pin.base ?? await commitTree(pin.repository, await emptyTree(pin.repository), null);
  await addEmptyWorktree(pin.repository, pin.path, start);
}

/** A live directory and the snapshot directory that mirrors it. */
type TreeMapping = { live: string; snap: string };

/**
 * Re-create a symlink as a symlink. A target inside `mapping.live` — relative or absolute
 * — is mapped onto the snapshot, so it resolves there and never reaches the live
 * tree; one outside points at its absolute live path. A win32 junction needs an
 * absolute target, so it gets the snapshot-side one; any other link a relative one.
 */
async function copySymlink(source: string, dest: string, mapping: TreeMapping): Promise<void> {
  const absolute = resolve(dirname(source), await readlink(source));
  const inside = resolveWithinRoot(mapping.live, absolute) !== null;
  const pointsAtDirectory = await stat(source).then((info) => info.isDirectory(), () => false);
  const junction = pointsAtDirectory && process.platform === "win32";
  const snapTarget = join(mapping.snap, relative(mapping.live, absolute));
  const linkTarget = !inside ? absolute : junction ? snapTarget : relative(dirname(dest), snapTarget) || ".";
  await symlink(linkTarget, dest, pointsAtDirectory ? (junction ? "junction" : "dir") : "file");
}

async function copyAdmittedSymlink(source: string, dest: string, mapping: TreeMapping): Promise<void> {
  try {
    await copySymlink(source, dest, mapping);
  } catch (error) {
    throw new Error("Cannot copy admitted audit symlink " + source + ": " + (error as Error).message, { cause: error });
  }
}

/**
 * True for a path the snapshot never places when it is NOT tracked: `.git`, and
 * a `.audit-tools` segment at any depth (this tool's own state). A TRACKED path
 * is snapshot content wherever it sits.
 */
function isNeverPlaced(relativePath: string): boolean {
  const segments = toPosixPath(relativePath).split("/");
  return segments[0] === ".git" || segments.includes(AUDIT_TOOLS_DIRNAME);
}

const splitNul = (out: string): string[] => out.split("\0").filter((entry) => entry.length > 0);
const withoutTrailingSlash = (path: string): string => (path.endsWith("/") ? path.slice(0, -1) : path);

/**
 * Copy the files git lists in `liveDir` (tracked, plus untracked and not
 * ignored) into `snapDir`, byte-exact. `skip` names the populated submodules,
 * each snapshotted as its own checkout. An untracked NESTED repository (listed
 * as one directory) is copied the same way through its own listing — so its
 * ignored content (dependency and build output) is never copied — and is
 * returned so its ignored entries are placed with the others.
 */
async function copyListedFiles(
  liveDir: string,
  snapDir: string,
  mapping: TreeMapping,
  skip: readonly string[],
  nested: TreeMapping[],
): Promise<void> {
  const tracked = new Set(splitNul(await git(liveDir, ["ls-files", "-z", "--cached"])));
  const paths = new Set(tracked);
  for (const raw of splitNul(await git(liveDir, ["ls-files", "-z", "--others", "--exclude-standard"]))) {
    if (!isNeverPlaced(withoutTrailingSlash(raw))) paths.add(raw);
  }
  // Parents in this fresh, private checkout stay in place throughout the copy.
  const createdParents = new Set<string>();
  for (const raw of [...paths].sort(compareCodeUnits)) {
    const path = withoutTrailingSlash(raw);
    if (skip.includes(path)) continue;
    const source = join(liveDir, path);
    const dest = join(snapDir, path);
    let info;
    try {
      info = await lstat(source);
    } catch (error) {
      // A deleted-but-tracked file is absent from the snapshot, as from the live tree.
      if (isFileMissingError(error)) continue;
      throw new Error("Cannot inspect admitted audit source " + source + ": " + (error as Error).message, { cause: error });
    }
    const parent = dirname(dest);
    if (!createdParents.has(parent)) {
      await mkdir(parent, { recursive: true });
      createdParents.add(parent);
    }
    if (info.isSymbolicLink()) {
      await copyAdmittedSymlink(source, dest, mapping);
    } else if (info.isDirectory()) {
      // A tracked directory is a submodule that is not checked out: empty, as live.
      if (tracked.has(raw)) {
        await mkdir(dest, { recursive: true });
        continue;
      }
      await copyListedFiles(source, dest, mapping, [], nested);
      nested.push({ live: source, snap: dest });
    } else if (info.isFile()) {
      try {
        await copyFile(source, dest);
      } catch (error) {
        throw new Error("Cannot copy admitted audit source " + source + ": " + (error as Error).message, { cause: error });
      }
    }
  }
}

/**
 * Place one entry the snapshot does not own by its own type. Never throws: an
 * entry that cannot be placed is returned as a warning.
 */
async function placeEntry(
  source: string,
  dest: string,
  mapping: TreeMapping,
  linked: Set<string>,
  linkKey: string,
): Promise<string | null> {
  if (existsSync(dest)) return null;
  try {
    const info = await lstat(source);
    await mkdir(dirname(dest), { recursive: true });
    if (info.isSymbolicLink()) {
      await copySymlink(source, dest, mapping);
      return null;
    }
    if (info.isDirectory()) {
      await symlink(source, dest, process.platform === "win32" ? "junction" : "dir");
      linked.add(linkKey);
      return null;
    }
    // A copy, never a hard link: a hard link is the SAME file, so a tool that
    // rewrites it in the snapshot would rewrite the user's. FICLONE makes it a
    // free reflink where the filesystem supports one.
    if (info.isFile()) await copyFile(source, dest, fsConstants.COPYFILE_FICLONE);
    return null;
  } catch (error) {
    return `could not place ${source}: ${(error as Error).message}`;
  }
}

/**
 * Place each git-ignored entry of `repository` into `snapDir`; symlink targets
 * map through `mapping` (the enclosing checkout's live and snapshot dirs).
 */
async function placeIgnoredEntries(
  repository: string,
  snapDir: string,
  mapping: TreeMapping,
  linked: Set<string>,
  linkPrefix: string,
  warnings: string[],
): Promise<void> {
  const out = await git(repository, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]);
  for (const raw of splitNul(out).sort(compareCodeUnits)) {
    const relativePath = withoutTrailingSlash(raw);
    if (isNeverPlaced(relativePath)) continue;
    const warning = await placeEntry(
      join(repository, relativePath),
      join(snapDir, relativePath),
      mapping,
      linked,
      `${linkPrefix}${toPosixPath(relativePath)}`,
    );
    if (warning !== null) warnings.push(warning);
  }
}

/** Place the ignored entries of each untracked nested repository `copyListedFiles` copied. */
async function placeNestedIgnoredEntries(
  nested: readonly TreeMapping[],
  mapping: TreeMapping,
  linked: Set<string>,
  linkPrefix: string,
  warnings: string[],
): Promise<void> {
  for (const repository of nested) {
    const prefix = `${linkPrefix}${toPosixPath(relative(mapping.snap, repository.snap))}/`;
    try {
      await placeIgnoredEntries(repository.live, repository.snap, mapping, linked, prefix, warnings);
    } catch (error) {
      warnings.push(`could not place the ignored entries of ${repository.live}: ${(error as Error).message}`);
    }
  }
}

/** Paths of `repository`'s submodules whose live directory is a checked-out repository. */
async function populatedSubmodules(repository: string): Promise<string[]> {
  const out = await git(repository, ["ls-files", "-z", "--stage"]);
  return out.split("\0")
    .filter((line) => line.startsWith("160000 "))
    .map((line) => line.slice(line.indexOf("\t") + 1))
    .filter((path) => existsSync(join(repository, path, ".git")))
    .sort(compareCodeUnits);
}

/**
 * The tree of `repository`'s live index, written from a COPY of the index file:
 * `write-tree` on the live index would take the user's `index.lock` (failing
 * beside an editor's background `git status`, or failing the user's own commit)
 * and rewrite the user's index. `write-tree` refuses an index with unmerged
 * entries; only then does the checkout take the base's tree (or the empty tree),
 * with a warning. Any other failure is thrown.
 */
async function liveIndexTrees(
  repository: string, base: string | null, warnings: string[],
): Promise<{ indexTree: string; ownershipTree: string }> {
  const liveIndex = resolve(repository, (await git(repository, ["rev-parse", "--git-path", "index"])).trim());
  const scratch = await mkdtemp(join(tmpdir(), "audit-snapshot-index-"));
  try {
    const env = { GIT_INDEX_FILE: join(scratch, "index") };
    if (existsSync(liveIndex)) await copyFile(liveIndex, env.GIT_INDEX_FILE);
    try {
      const indexTree = (await git(repository, ["write-tree"], env)).trim();
      return { indexTree, ownershipTree: indexTree };
    } catch (error) {
      if ((await git(repository, ["ls-files", "--unmerged"], env)).trim().length === 0) throw error;
      warnings.push(`${repository} has unmerged index entries; the snapshot's index is its HEAD tree`);
      const indexTree = base === null ? await emptyTree(repository) : (await git(repository, ["rev-parse", `${base}^{tree}`])).trim();
      // The fallback is still the checkout's exact index. A separate temporary
      // tree records live Gitlinks (including newly staged submodules that
      // HEAD lacks) so an unfinished acquisition can verify their ownership.
      const links = new Map<string, string>();
      for (const row of splitNul(await git(repository, ["ls-files", "--stage", "-z"], env))) {
        const match = /^160000 ([0-9a-f]+) [0-3]\t([\s\S]+)$/u.exec(row);
        if (match && !links.has(match[2])) links.set(match[2], match[1]);
      }
      if (links.size === 0) return { indexTree, ownershipTree: indexTree };
      const proofIndex = { GIT_INDEX_FILE: join(scratch, "gitlink-index") };
      await git(repository, ["update-index", "-z", "--index-info"], proofIndex,
        [...links].map(([path, object]) => `160000 ${object}\t${path}\0`).join(""));
      const ownershipTree = (await git(repository, ["write-tree"], proofIndex)).trim();
      return { indexTree, ownershipTree };
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Snapshot `liveDir` at `snapDir`, each populated submodule inside it. The
 * checkout is added EMPTY and filled with the live bytes (a normal checkout
 * would re-apply line-ending and other filters), so the run reads exactly what
 * was on disk; the content pin is computed FROM the copy.
 */
async function snapshotRepository(
  liveDir: string,
  snapDir: string,
  ref: string,
  pins: GitPin[],
  linked: Set<string>,
  linkPrefix: string,
  warnings: string[],
  checkpoint: () => Promise<void>,
): Promise<void> {
  const repository = await realpath(liveDir);
  const mapping = { live: repository, snap: snapDir };
  const base = await headCommit(repository);
  const { indexTree, ownershipTree } = await liveIndexTrees(repository, base, warnings);
  const slot = pins.length;
  pins.push({ repository, path: snapDir, base, index: indexTree, commit: ownershipTree, ref });
  // Own the deterministic path and ref durably before Git can register either.
  await checkpoint();
  await addCheckout({ repository, path: snapDir, base });

  const submodules = await populatedSubmodules(repository);
  const nested: TreeMapping[] = [];
  await copyListedFiles(repository, snapDir, mapping, submodules, nested);
  for (const sub of submodules) {
    await snapshotRepository(join(repository, sub), join(snapDir, sub), ref, pins, linked, `${linkPrefix}${sub}/`, warnings, checkpoint);
  }

  const pin = pins[slot];
  await setCheckoutState(pin);
  const tree = await workingTreeTree(snapDir);
  if (tree === null) throw new Error(`audit snapshot: cannot read the copied working tree of ${repository}`);
  const commit = await commitTree(repository, tree, base);
  await git(repository, ["update-ref", ref, commit]);
  pins[slot] = { ...pin, commit };
  await placeIgnoredEntries(repository, snapDir, mapping, linked, linkPrefix, warnings);
  await placeNestedIgnoredEntries(nested, mapping, linked, linkPrefix, warnings);
}

/** Copy a non-git root, placing what intake ignores instead of copying it. */
async function copyTree(
  liveRoot: string,
  snapRoot: string,
  ignores: readonly string[],
  skip: string,
  linked: Set<string>,
  warnings: string[],
  relativeDir = "",
): Promise<void> {
  const entries = await readdir(join(liveRoot, relativeDir), { withFileTypes: true });
  await mkdir(join(snapRoot, relativeDir), { recursive: true });
  for (const entry of entries.sort((a, b) => compareCodeUnits(a.name, b.name))) {
    const relativePath = relativeDir ? join(relativeDir, entry.name) : entry.name;
    const source = join(liveRoot, relativePath);
    // The state dir holds the snapshot being written; copying it would recurse.
    if (isNeverPlaced(relativePath) || resolve(source) === skip) continue;
    const dest = join(snapRoot, relativePath);
    if (isIntakeIgnored(relativePath, ignores)) {
      const warning = await placeEntry(source, dest, { live: liveRoot, snap: snapRoot }, linked, toPosixPath(relativePath));
      if (warning !== null) warnings.push(warning);
    } else if (entry.isSymbolicLink()) {
      await copyAdmittedSymlink(source, dest, { live: liveRoot, snap: snapRoot });
    } else if (entry.isDirectory()) {
      await copyTree(liveRoot, snapRoot, ignores, skip, linked, warnings, relativePath);
    } else if (entry.isFile()) {
      await copyFile(source, dest);
    }
  }
}

async function readSnapshotRecord(path: string): Promise<RunSnapshot | undefined> {
  const raw = await readOptionalJsonFile<unknown>(path);
  return raw === undefined || raw === null ? undefined : RunSnapshotSchema.parse(raw);
}

function readRunSnapshot(artifactsDir: string): Promise<RunSnapshot | undefined> {
  return readSnapshotRecord(runSnapshotPath(artifactsDir));
}

/**
 * True when the checkout is still a checkout (its `.git` link is present) and
 * sits at its base — an unborn one on the unborn branch. `headCommit` answers
 * `null` on ANY failure, so an unborn pin is checked by the branch its `HEAD`
 * names, never by a `null` head.
 */
async function pinIntact(pin: GitPin): Promise<boolean> {
  if (!existsSync(join(pin.path, ".git"))) return false;
  if (pin.base !== null) return (await headCommit(pin.path)) === pin.base;
  return (await git(pin.path, ["symbolic-ref", "HEAD"]).then((out) => out.trim(), () => "")) === UNBORN_BRANCH;
}

async function pinsIntact(pins: readonly GitPin[]): Promise<boolean> {
  for (const pin of pins) {
    if (!(await pinIntact(pin))) return false;
  }
  return true;
}

export function forceCleanupCommand(root: string, artifactsDir: string): string {
  const quotePath = (path: string) => process.platform === "win32"
    ? "'" + resolve(path).replace(/'/g, "''") + "'" // PowerShell literal argument.
    : shellQuote(resolve(path));
  return `audit-code cleanup --force --root ${quotePath(root)} --artifacts-dir ${quotePath(artifactsDir)}`;
}

function restoreRefusal(root: string, artifactsDir: string, reason: string): Error {
  return new Error("Unable to verify/restore frozen bytes: " + reason +
    `. Run \`${forceCleanupCommand(root, artifactsDir)}\` to discard the run, then start a new one.`);
}

async function readRawSourceManifest(root: string) {
  return buildRepoManifestFromFs({ root, ignore: await loadIgnoreFile(root), hash_files: true });
}

function rawSourceDigest(files: readonly { path: string; hash?: string | undefined }[]): string {
  return hashContent(JSON.stringify(files.map(({ path, hash }) => [path, hash] as const)
    .sort(([left], [right]) => compareCodeUnits(left, right))));
}

/**
 * Re-create the checkouts from their pins, but do not publish the result until
 * the same intake walk proves the original path set and raw byte hashes.
 * Git clean/checkout filters can preserve normalized text without restoring
 * the exact bytes bound to this audit's evidence.
 */
async function restoreSnapshot(record: RunSnapshot, root: string, artifactsDir: string): Promise<RunSnapshot> {
  const recordPath = runSnapshotPath(artifactsDir);
  // A crash or failed comparison must not allow the next reader to mistake
  // freshly created Git metadata for an already verified recovery.
  await writeJsonFile(recordPath, { ...record, restore_unverified: true });
  const expected = record.repinned_source_digest ? undefined : RepoManifestSchema.safeParse(
    await readOptionalJsonFile<unknown>(join(artifactsDir, "repo_manifest.json")).catch(() => undefined),
  );
  if (expected && (!expected.success || !expected.data.files.length || expected.data.files.some(file => !isSha256(file.hash)))) {
    throw restoreRefusal(root, artifactsDir, "the frozen repository manifest is missing or lacks complete raw hashes");
  }
  const warnings: string[] = [];
  const linked = new Set<string>();
  for (const pin of record.pins) {
    await addCheckout(pin);
    await git(pin.path, ["read-tree", pin.commit]);
    await git(pin.path, ["checkout-index", "-a", "-f"]);
    await setCheckoutState(pin);
    const prefix = toPosixPath(relative(record.pins[0].path, pin.path));
    await placeIgnoredEntries(
      pin.repository, pin.path, { live: pin.repository, snap: pin.path }, linked, prefix ? `${prefix}/` : "", warnings,
    );
  }
  const actual = await readRawSourceManifest(record.source_root);
  if (record.repinned_source_digest) {
    if (rawSourceDigest(actual.files) !== record.repinned_source_digest) {
      throw restoreRefusal(root, artifactsDir, "the restored repository does not match the repinned bytes");
    }
  } else if (expected?.success) {
    const remaining = new Map(actual.files.map(({ path, hash }) => [path, hash]));
    for (const { path, hash } of expected.data.files) {
      if (remaining.get(path) !== hash) throw restoreRefusal(root, artifactsDir, "no matching copy of " + path);
      remaining.delete(path);
    }
    if (remaining.size > 0) throw restoreRefusal(root, artifactsDir, "the restored repository has paths outside the frozen manifest");
  }
  reportWarnings(warnings);
  const restored = { ...record, linked: [...linked].sort(compareCodeUnits) };
  await writeJsonFile(recordPath, restored);
  return restored;
}

function reportWarnings(warnings: readonly string[]): void {
  for (const warning of warnings) process.stderr.write(`[audit-code] run snapshot: ${warning}\n`);
}

function snapshotKey(repositoryRoot: string, artifactsDir: string): string {
  return hashContent(`${repositoryRoot}\0${artifactsDir}`).slice(0, 12);
}

/** Persisted paths describe a run; only the caller's identity grants ownership. */
function ownershipFailure(detail: string): never {
  throw new Error(`Audit snapshot ownership check failed: ${detail}. Refusing this operation. ` +
    "Restore the original repository/artifacts/state-directory identity or inspect the snapshot record before retrying; do not delete paths named by an inconsistent record.");
}

/** Missing suffixes are legitimate after cleanup or a lost checkout; links are not. */
async function checkSnapshotDirectories(anchor: string, path: string): Promise<void> {
  const suffix = relative(anchor, path);
  if (resolveWithinRoot(anchor, path) === null) ownershipFailure(`path escapes its owner: ${path}`);
  let current = anchor;
  for (const segment of ["", ...suffix.split(/[\\/]/).filter(Boolean)]) {
    current = join(current, segment);
    const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (info === undefined) return;
    if (info.isSymbolicLink() || !info.isDirectory()) ownershipFailure(`unsafe directory topology at ${current}`);
  }
}

async function snapshotLayout(root: string, artifactsDir: string, strictPath = false) {
  const repositoryRoot = await realpath(root);
  const target = await realpath(artifactsDir).catch(error => {
    if (strictPath) throw error;
    return resolve(artifactsDir);
  });
  const key = snapshotKey(repositoryRoot, target);
  const state = resolve(resolveAuditCodeStateDir());
  const dir = join(state, "snapshots", key);
  const tree = join(dir, "tree");
  await checkSnapshotDirectories(state, tree);
  return { repositoryRoot, dir, tree, ref: `refs/audit-tools/snapshots/${key}` };
}

/** Validate the ENTIRE record before cleanup, restoration or re-pinning mutates anything. */
async function validateSnapshotOwnership(record: RunSnapshot, root: string | undefined, artifactsDir: string, strictPath = false) {
  if (root === undefined) ownershipFailure("the caller did not supply the live repository identity");
  const layout = await snapshotLayout(root, artifactsDir, strictPath);
  if (record.repository_root !== layout.repositoryRoot) ownershipFailure("repository_root differs from the caller");
  const gitRoot = await isGitRepo(layout.repositoryRoot);
  if ((record.kind === "git") !== gitRoot) ownershipFailure("snapshot kind differs from the live repository");
  const top = gitRoot ? await realpath((await git(layout.repositoryRoot, ["rev-parse", "--show-toplevel"])).trim()) : layout.repositoryRoot;
  const source = join(layout.tree, relative(top, layout.repositoryRoot));
  // Git's --show-prefix ends in a separator; older records preserved it.
  // Strip only that harmless spelling difference, never resolve persisted ../ paths.
  const recordedSource = record.source_root.replace(process.platform === "win32" ? /[\\/]+$/ : /\/+$/, "");
  if (recordedSource !== source) ownershipFailure("source_root is not the owned source directory");
  await checkSnapshotDirectories(layout.tree, source);
  const relativePath = (path: string): boolean => path.length > 0 && !path.includes("\\") &&
    path.split("/").every((part) => part.length > 0 && part !== "." && part !== ".." && part !== ".git") &&
    resolveWithinRoot(layout.tree, resolve(layout.tree, path)) !== null && !path.startsWith("/");
  if (record.linked.some((path) => !relativePath(path))) ownershipFailure("invalid linked path");
  if (!gitRoot) {
    if (record.pins.length !== 0) ownershipFailure("a copy snapshot cannot own Git pins");
    return layout;
  }
  if (record.pins.length === 0 || record.pins[0].path !== layout.tree) ownershipFailure("missing root Git pin");
  const seen = new Map<string, GitPin>();
  const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
  for (const pin of record.pins) {
    const suffix = toPosixPath(relative(layout.tree, pin.path));
    if ((suffix !== "" && !relativePath(suffix)) || pin.path !== join(layout.tree, suffix) || seen.has(pin.path)) {
      ownershipFailure("invalid or duplicate Git checkout path");
    }
    if (pin.ref !== layout.ref || !oid.test(pin.commit) || !oid.test(pin.index) || (pin.base !== null && !oid.test(pin.base))) {
      ownershipFailure("invalid Git ref or object identity");
    }
    let repository = top;
    if (suffix !== "") {
      // Establish the historical submodule relation from frozen Git objects,
      // not the live index, which may legitimately change during this run.
      const parent = [...seen.values()].reverse().find((candidate) =>
        resolveWithinRoot(candidate.path, pin.path) !== null);
      if (parent === undefined) ownershipFailure("Git pins are not parent-first");
      const sub = toPosixPath(relative(parent.path, pin.path));
      let gitlink = false;
      // An unmerged live index may have fallen back to HEAD at capture time;
      // the content commit still contains a newly populated submodule.
      for (const tree of new Set([parent.index, parent.commit])) {
        const entries = splitNul(await git(parent.repository, ["--literal-pathspecs", "ls-tree", "-z", tree, "--", sub]));
        if (entries.some((entry) => entry.startsWith("160000 ") && entry.slice(entry.indexOf("\t") + 1) === sub)) {
          gitlink = true;
          break;
        }
      }
      if (!gitlink) ownershipFailure(`unrecognized frozen submodule ${sub}`);
      repository = join(parent.repository, sub);
      await checkSnapshotDirectories(top, repository);
      repository = await realpath(repository);
      if (await realpath((await git(repository, ["rev-parse", "--show-toplevel"])).trim()) !== repository) {
        ownershipFailure(`submodule is no longer a repository at ${repository}`);
      }
    }
    if (pin.repository !== repository) ownershipFailure("Git pin names another repository");
    await checkSnapshotDirectories(layout.tree, pin.path);
    // A checkout's .git file must point back to THIS checkout's registration
    // under the trusted repository. Never run Git through a foreign .git link.
    const dotgit = join(pin.path, ".git");
    const info = await lstat(dotgit).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (info !== undefined) {
      if (!info.isFile() || info.isSymbolicLink()) ownershipFailure(`unsafe Git metadata at ${dotgit}`);
      const text = (await readFile(dotgit, "utf8")).trim();
      if (!text.startsWith("gitdir: ")) ownershipFailure(`invalid Git metadata at ${dotgit}`);
      const common = await realpath(resolve(repository, (await git(repository, ["rev-parse", "--git-common-dir"])).trim()));
      const registration = resolve(pin.path, text.slice(8));
      if (dirname(registration) !== join(common, "worktrees")) ownershipFailure("foreign Git worktree registration");
      await checkSnapshotDirectories(common, registration);
      if (resolve(registration, (await readFile(join(registration, "gitdir"), "utf8")).trim()) !== dotgit ||
          await realpath(resolve(registration, (await readFile(join(registration, "commondir"), "utf8")).trim())) !== common) {
        ownershipFailure("Git worktree registration does not belong to this checkout");
      }
    }
    seen.set(pin.path, pin);
  }
  return layout;
}

/**
 * Read-only affirmative proof for explicit recovery where status cannot
 * establish identity. An acquisition receipt is rollback authority, but
 * creation atomically renames it on publication; two records are ambiguous.
 * The snapshot directory itself may be gone (the very reason for recovery).
 */
export async function assertCleanupSnapshotOwnership(
  root: string,
  artifactsDir: string,
  options: { snapshotAlreadyRemoved?: boolean } = {},
): Promise<string> {
  const present: string[] = [];
  for (const path of [runSnapshotPath(artifactsDir), acquiringSnapshotPath(artifactsDir)]) {
    const info = await lstat(path).catch(error => {
      if (isFileMissingError(error)) return undefined;
      throw error;
    });
    if (info === undefined) continue;
    if (!info.isFile() || info.isSymbolicLink()) ownershipFailure(`unsafe snapshot record at ${path}`);
    present.push(path);
  }
  if (present.length !== 1) ownershipFailure("expected exactly one working-run snapshot record");
  const record = RunSnapshotSchema.parse(await readJsonFile<unknown>(present[0]));
  const { dir } = await validateSnapshotOwnership(record, root, artifactsDir, true);
  if (options.snapshotAlreadyRemoved && await lstat(dir).catch(error => {
    if (isFileMissingError(error)) return undefined;
    throw error;
  })) ownershipFailure("the snapshot directory has not been removed");
  return present[0];
}

async function createRunSnapshot(root: string, artifactsDir: string, hold: ExclusiveLifecycleHold): Promise<RunSnapshot> {
  assertLifecycleHold(hold);
  const { repositoryRoot, dir, tree, ref } = await snapshotLayout(root, artifactsDir);
  await assertOutsideAuthoritativeGuards(dir);
  await removeSnapshotDir(dir);
  const linked = new Set<string>();
  const warnings: string[] = [];
  const gitBacked = await isGitRepo(repositoryRoot);
  const prefix = gitBacked ? (await git(repositoryRoot, ["rev-parse", "--show-prefix"])).trim() : "";
  const record: RunSnapshot = {
    schema_version: "audit-run-snapshot/v1", repository_root: repositoryRoot,
    source_root: resolve(tree, prefix), kind: gitBacked ? "git" : "copy",
    pins: [], linked: [], since: {},
  };
  const acquiring = acquiringSnapshotPath(artifactsDir);
  const checkpoint = () => writeJsonFile(acquiring, record);
  try {
    if (gitBacked) {
      const toplevel = (await git(repositoryRoot, ["rev-parse", "--show-toplevel"])).trim();
      await snapshotRepository(toplevel, tree, ref, record.pins, linked, "", warnings, checkpoint);
    } else {
      await checkpoint();
      const skip = resolve(await realpath(resolveAuditCodeStateDir()).catch(() => resolveAuditCodeStateDir()));
      await copyTree(repositoryRoot, tree, await loadIgnoreFile(repositoryRoot), skip, linked, warnings);
    }
    record.linked = [...linked].sort(compareCodeUnits);
    await checkpoint();
    // Only this rename publishes the source root to any audit reader. A
    // surviving acquisition receipt is solely authority to roll back.
    await rename(acquiring, runSnapshotPath(artifactsDir));
  } catch (error) {
    const problems = await removeSnapshotTreeAndPins(dir, record.pins);
    if (problems.length === 0) {
      await rm(acquiring, { force: true }).catch(cleanupError => {
        problems.push(`could not remove ${acquiring}: ${String(cleanupError)}`);
      });
    }
    reportWarnings(problems);
    throw error;
  }
  reportWarnings(warnings);
  return record;
}

/**
 * The run's snapshot: created at run start, its checkouts restored when they
 * went missing, refused when a copy went missing.
 *
 * The caller holds the artifact-tree lock (the snapshot is run state, created
 * once per run). Callers on a run path go through {@link ensureRunSourceRoot},
 * which owns the "a complete run reads nothing" rule.
 */
export async function ensureRunSnapshot(root: string, artifactsDir: string): Promise<RunSnapshot> {
  fenceSnapshotsFromParentRepositories();
  const existing = await readRunSnapshot(artifactsDir);
  if (existing !== undefined) {
    await validateSnapshotOwnership(existing, root, artifactsDir);
    if (existing.restore_unverified) throw restoreRefusal(root, artifactsDir, "a previous recovery did not prove identity");
    if (existing.kind === "copy") {
      if (!existsSync(existing.source_root)) {
        throw new Error(
          `The frozen copy this audit run reads (${existing.source_root}) is gone, so the run's inputs cannot be ` +
          `recovered. Run \`${forceCleanupCommand(root, artifactsDir)}\` to discard the run, then start a new one.`,
        );
      }
      return existing;
    }
    if (await pinsIntact(existing.pins)) return existing;
  }
  return withExclusiveLifecycle(async hold => {
    await assertOutsideAuthoritativeGuards(artifactsDir);
    const current = await readRunSnapshot(artifactsDir);
    if (current !== undefined) {
      const { dir } = await validateSnapshotOwnership(current, root, artifactsDir);
      if (current.restore_unverified) throw restoreRefusal(root, artifactsDir, "a previous recovery did not prove identity");
      if (current.kind === "copy") {
        if (!existsSync(current.source_root)) throw restoreRefusal(root, artifactsDir, "the frozen copy is gone");
        return current;
      }
      if (await pinsIntact(current.pins)) return current;
      await assertOutsideAuthoritativeGuards(dir);
      return restoreSnapshot(current, root, artifactsDir);
    }
    if (await readSnapshotRecord(acquiringSnapshotPath(artifactsDir)) !== undefined) {
      const problems = await removeRunSnapshot(artifactsDir, root, hold);
      if (problems.length > 0) throw new Error("Cannot recover the unfinished audit snapshot: " + problems.join("; "));
    }
    return createRunSnapshot(root, artifactsDir, hold);
  });
}

/**
 * The root a run's content reads use — THE one decision every run path shares
 * (the next-step fold and every standalone step command). A COMPLETE run reads
 * nothing more: it is given no snapshot (promotion removed it, and a new one
 * would freeze a tree the run never read), and its terminal step needs only the
 * live root. Any other run reads its frozen snapshot. The caller holds the
 * artifact-tree lock.
 */
export async function ensureRunSourceRoot(root: string, artifactsDir: string): Promise<string> {
  const status = (await readOptionalJsonFile<{ status?: unknown }>(join(artifactsDir, "audit_state.json")))?.status;
  if (status === "complete") return root;
  return (await ensureRunSnapshot(root, artifactsDir)).source_root;
}

/**
 * The commit a `--since` ref named when this run first saw it, resolved against
 * the LIVE root (a pseudo-ref such as the branch upstream @{u} or ORIG_HEAD does
 * not resolve in the detached snapshot) and persisted, so a moving HEAD cannot move the
 * delta mid-run. An unresolvable ref (git answered with an exit code, or git is
 * absent) is returned unchanged, for the scope resolver's own full-audit
 * fallback. A git run that did not finish (deadline, output bound, signal,
 * spawn fault) proves nothing about the ref, so it throws and binds nothing.
 * The caller holds the artifact-tree lock.
 */
export async function resolveRunSince(root: string, artifactsDir: string, since: string): Promise<string> {
  const record = await readRunSnapshot(artifactsDir);
  const known = record?.since[since];
  if (known !== undefined) return known;
  const result = await runTrackedAsync(["git", "rev-parse", "--verify", "--quiet", `${since}^{commit}`], {
    cwd: root,
    encoding: "utf8",
    timeout: TRACKED_CHILD_DEADLINE_MS,
  });
  // `runTrackedAsync` sets `error` for a deadline, output bound, signal or spawn fault.
  if (result.error && (result.error as NodeJS.ErrnoException).code !== "ENOENT") {
    throw new Error(`Could not resolve --since ${since}: git rev-parse did not finish (${result.error.message}). Nothing was bound; run the step again.`);
  }
  const sha = result.status === 0 ? result.stdout.trim() : "";
  const resolved = sha || since;
  const prior = Object.values(record?.since ?? {});
  if (prior.length && !prior.includes(resolved)) {
    throw new Error("This audit is bound to a different delta base; resume the bound scope or start a new audit.");
  }
  if (record !== undefined) {
    await writeJsonFile(runSnapshotPath(artifactsDir), { ...record, since: { ...record.since, [since]: resolved } });
  }
  return resolved;
}

/** The `--since` resolution this run recorded, without resolving anything (no lock). */
export async function lookupRunSince(artifactsDir: string, since?: string): Promise<string | undefined> {
  return (await lookupRunDeltaRequest(artifactsDir, since))?.resolved;
}

/** Preserve the operator's ref alongside its frozen resolution for scope disclosure. */
export async function lookupRunDeltaRequest(
  artifactsDir: string,
  since?: string,
): Promise<{ requested: string; resolved: string } | undefined> {
  const saved = (await readRunSnapshot(artifactsDir))?.since ?? {};
  if (since !== undefined) return { requested: since, resolved: saved[since] ?? since };
  const candidates = Object.entries(saved);
  if (new Set(candidates.map(([, resolved]) => resolved)).size > 1) {
    throw new Error("Audit snapshot has multiple delta bases; resume with the original --since value.");
  }
  const first = candidates[0];
  return first && { requested: first[0], resolved: first[1] };
}

/**
 * The source root of the run in `artifactsDir`, WITHOUT creating a snapshot ΓÇö
 * for a read-only command that holds no lock. With no run started there is no
 * frozen tree, and the live root is the only content there is.
 */
export async function readRunSourceRoot(root: string, artifactsDir: string): Promise<string> {
  fenceSnapshotsFromParentRepositories();
  const record = await readRunSnapshot(artifactsDir);
  if (record?.restore_unverified) throw restoreRefusal(root, artifactsDir, "a previous recovery did not prove identity");
  return record?.source_root ?? root;
}

/** The directory links the run's snapshot placed — never audit input (see `readAuditReadState`). */
export async function readRunSnapshotLinks(artifactsDir: string): Promise<readonly string[]> {
  return (await readRunSnapshot(artifactsDir))?.linked ?? [];
}

/**
 * The one statement of where a host lane reads repository source during a run:
 * the frozen snapshot, never its own working directory or the live repository,
 * which may have moved since the run started. Single-sourced so the work-item
 * prompts and every materialized lane prompt say it identically.
 */
export function sourceTreeInstruction(sourceRoot: string): string {
  return "Read repository source from this directory — the audit run's frozen snapshot — and resolve every " +
    `repository path against it, not against your working directory or the live repository: ${toPosixPath(sourceRoot)}`;
}

/**
 * Re-pin the run's snapshot after the tool edited it (deepest checkout first),
 * so a checkout restored later holds the edited bytes. The checkouts' `HEAD`
 * and index are unchanged: the edit is the run's, not a commit's. The placed
 * links are subtracted — on POSIX a dir-only ignore pattern does not match a
 * symlink, and a pinned link would be restored as a file.
 */
export async function repinRunSnapshot(artifactsDir: string, root: string | undefined): Promise<void> {
  const record = await readRunSnapshot(artifactsDir);
  if (record === undefined) return;
  await validateSnapshotOwnership(record, root, artifactsDir);
  if (record.kind !== "git") return;
  if (record.restore_unverified) throw restoreRefusal(record.repository_root, artifactsDir, "a previous recovery did not prove identity");
  const edited = await readRawSourceManifest(record.source_root);
  const repinned_source_digest = rawSourceDigest(edited.files);
  const pins = [...record.pins];
  for (let index = pins.length - 1; index >= 0; index--) {
    const pin = pins[index];
    const prefix = toPosixPath(relative(record.pins[0].path, pin.path));
    const own = record.linked
      .filter((path) => (prefix ? path.startsWith(`${prefix}/`) : true))
      .map((path) => (prefix ? path.slice(prefix.length + 1) : path));
    const tree = await workingTreeTree(pin.path, { excludePaths: own });
    if (tree === null) throw new Error(`audit snapshot: cannot read the edited checkout ${pin.path}`);
    if ((await git(pin.repository, ["rev-parse", `${pin.commit}^{tree}`])).trim() === tree) continue;
    const commit = await commitTree(pin.repository, tree, pin.base);
    await git(pin.repository, ["update-ref", pin.ref, commit]);
    pins[index] = { ...pin, commit };
  }
  await writeJsonFile(runSnapshotPath(artifactsDir), { ...record, pins, repinned_source_digest });
}

/**
 * Remove the run's snapshot: its links first (each points into the live tree),
 * then the directory, then each checkout's own registration and ref (deepest
 * first), then the record. Never throws — a cleanup must not fail on the
 * scratch it is reclaiming; each problem is returned for the caller to report.
 * The record goes last and only on a clean removal unless explicit cleanup
 * retains it as proof of ownership until its artifact sweep completes.
 */
export async function removeRunSnapshot(
  artifactsDir: string,
  root: string | undefined,
  hold: ExclusiveLifecycleHold,
  options: { retainRecord?: string } = {},
): Promise<string[]> {
  assertLifecycleHold(hold);
  await assertOutsideAuthoritativeGuards(artifactsDir);
  const problems: string[] = [];
  let record: RunSnapshot | undefined;
  let dir: string;
  let path = runSnapshotPath(artifactsDir);
  try {
    record = await readSnapshotRecord(path);
    if (record === undefined) {
      path = acquiringSnapshotPath(artifactsDir);
      record = await readSnapshotRecord(path);
    }
    if (options.retainRecord !== undefined && (record === undefined || path !== options.retainRecord)) {
      ownershipFailure("the verified snapshot record changed before removal");
    }
    if (record === undefined) return removeSnapshotReviewerCache(artifactsDir);
    ({ dir } = await validateSnapshotOwnership(record, root, artifactsDir));
    await assertOutsideAuthoritativeGuards(dir);
  } catch (error) {
    return [`unreadable ${path}: ${(error as Error).message}`];
  }
  problems.push(...await removeSnapshotReviewerCache(artifactsDir));
  if (problems.length > 0) return problems;
  problems.push(...await removeSnapshotTreeAndPins(dir, record.pins));
  if (problems.length === 0 && options.retainRecord === undefined) {
    await rm(path, { force: true }).catch(error => problems.push(`could not remove ${path}: ${String(error)}`));
  }
  return problems;
}

async function removeSnapshotReviewerCache(artifactsDir: string): Promise<string[]> {
  try {
    if (process.platform === "win32") {
      const target = await reviewerCbmCacheDirectory(artifactsDir).catch(error => {
        if (!isFileMissingError(error)) throw error;
      });
      if (target) await assertOutsideAuthoritativeGuards(target);
      await removeWindowsReviewerCbmCache(artifactsDir);
    }
    return [];
  } catch (error) {
    return ["could not remove the Codebase Memory reviewer cache: " + (error as Error).message];
  }
}

/** Internal primitive: callers must validate the layout or own freshly acquired pins. */
async function removeSnapshotTreeAndPins(dir: string, pins: readonly GitPin[]): Promise<string[]> {
  const problems: string[] = [];
  try {
    await removeSnapshotDir(dir);
  } catch (error) {
    problems.push(`could not remove ${dir}: ${(error as Error).message}`);
    return problems;
  }
  for (const pin of [...pins].reverse()) {
    // The directory is gone, so `worktree remove` only drops this checkout's
    // own registration; a registration git no longer lists is not an error.
    await git(pin.repository, ["worktree", "remove", "--force", "--force", pin.path]).catch(async (error: unknown) => {
      const listed = await git(pin.repository, ["worktree", "list", "--porcelain", "-z"]).catch(() => null);
      if (listed === null || splitNul(listed).includes("worktree " + toPosixPath(pin.path))) {
        problems.push((error as Error).message);
      }
    });
    await git(pin.repository, ["update-ref", "-d", pin.ref])
      .catch((error: unknown) => problems.push((error as Error).message));
  }
  return problems;
}
