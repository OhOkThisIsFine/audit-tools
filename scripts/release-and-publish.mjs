#!/usr/bin/env node
// sites-pinned: tests/release-wiring.test.mjs, tests/release-qualification-regressions.test.mjs
// Single-package release helper for `audit-tools`. Bumps the version, tags `vX.Y.Z`,
// pushes, creates a GitHub Release (which triggers the OIDC trusted-publishing
// workflow), then waits for the publish run + npm registry propagation.
//
// Usage: node scripts/release-and-publish.mjs <patch|minor|major> [--bump-only] [--dry-run] [--skip-ci-green]
//        node scripts/release-and-publish.mjs <patch|minor|major> --prepare
//        node scripts/release-and-publish.mjs <patch|minor|major> --publish-prepared <version> [--no-wait]
//        node scripts/release-and-publish.mjs patch --retry-landing-cleanup

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { parse as parseYaml } from "yaml";

import { pollStatusKey, shouldLogPollAttempt } from "./poll-log-throttle.mjs";
import { toSeconds, writeProfileLedger } from "./shared/profile.mjs";
import { resolveSpawn } from "./shared/spawn-shell.mjs";
import { latestFailedWorkflows } from "./shared/ciRedWorkflows.mjs";
import {
  CI_CONCLUSION_WAIT_MS,
  CI_POLL_MS,
  MAX_CONSECUTIVE_POLL_FAILURES,
  finishReleaseLandingCleanup,
  landThroughPullRequest,
  pollFailureBackoffMs,
} from "./shared/landThroughPullRequest.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const packageJsonPath = resolve(repoRoot, "package.json");
const allowedBumps = new Set(["patch", "minor", "major"]);
const bump = process.argv[2] ?? "patch";
const bumpOnly = process.argv.includes("--bump-only");
const prepareOnly = process.argv.includes("--prepare");
const retryLandingCleanup = process.argv.includes("--retry-landing-cleanup");
const preparedFlag = process.argv.indexOf("--publish-prepared");
const publishPrepared = preparedFlag !== -1;
const preparedVersion = publishPrepared ? process.argv[preparedFlag + 1] : undefined;
const dryRun = process.argv.includes("--dry-run");
// --no-wait: tag + push + create the Release, then return WITHOUT blocking on the
// publish CI run + npm propagation (~minutes). CI still publishes asynchronously;
// confirm with `npm view audit-tools version` before reinstalling the global bin.
const noWait = process.argv.includes("--no-wait");
// --skip-ci-green: bypass the pre-tag CI-green gate (ensureCiGreenOnHeadSha below),
// loudly. Tagging a SHA GitHub Actions never confirmed risks shipping a broken
// release, so bypassing it must never be the quiet default.
const skipCiGreen = process.argv.includes("--skip-ci-green");
const pollIntervalMs = CI_POLL_MS;
const releaseRunTimeoutMs = 10 * 60 * 1000;
// Registry propagation has exceeded two minutes after a successful publish.
// This observation window is separate from GitHub release-event delivery.
const registryTimeoutMs = 10 * 60 * 1000;
// Tag-trigger watch: the publish-package run for a just-pushed tag must be
// DETECTED within this window, or the trigger itself is broken — never silently
// keep waiting the full releaseRunTimeoutMs for a run that will never appear, and
// never dispatch it by hand (a workflow_dispatch run would not carry this
// release's tag/SHA provenance). Only gates detection; once a run is found,
// waitForRunCompletion starts a separate, resumable observation window.
//
// WHY 30 MINUTES AND NOT 60 SECONDS. This was 60s, justified as "the trigger is
// either working or it is not". It is not: GitHub's `release`-event DELIVERY is
// upstream weather. For v0.49.0 the event fired ~13 minutes after
// `gh release create` (v0.48.0 triggered in seconds the same morning), so the
// local watchdog declared "no run matched" and exited 1 — and the operator's
// hand-built recovery dispatches turned out to be COLLISIONS with the delayed
// canonical run that arrived, went green and published. A delay read as a
// missing run is the failure; the note below makes the correct action explicit
// for the whole wait rather than only at the exit.
const tagTriggerTimeoutMs = 30 * 60 * 1000;

// Bounded wait for a CI run already IN FLIGHT on the pre-tag HEAD SHA. The gate
// used to refuse immediately ("no completed run with conclusion=success") while
// the runs for that exact SHA were still `in_progress`, and its own message said
// "wait for CI (or the in-flight run) to complete, then retry" — so it knew the
// state and declined to act on it, costing the operator a hand-rolled
// `gh run watch <id> --exit-status && npm run release:patch:publish` chain that
// re-implemented a wait this script already knows how to do. The bound and its
// reason live with the landing protocol, which waits on the same runs.
const ciInFlightWaitMs = CI_CONCLUSION_WAIT_MS;

// The consecutive-failure budget for `gh api` polls (MAX_CONSECUTIVE_POLL_FAILURES,
// pollFailureBackoffMs) lives with the landing protocol, which polls the same API
// for the same reason; its reason is recorded there.

if (!allowedBumps.has(bump)) {
  console.error(
    `Unsupported release bump '${bump}'. Expected one of: ${Array.from(allowedBumps).join(", ")}.`,
  );
  process.exit(1);
}

function commandName(name) {
  return process.platform === "win32" ? `${name}.cmd` : name;
}

function getRemoteName() {
  const remotes = run("git", ["remote"], { capture: true }).stdout.trim().split(/\r?\n/);
  if (remotes.includes("origin")) return "origin";
  if (remotes.length > 0 && remotes[0].length > 0) return remotes[0];
  throw new Error("No git remotes found.");
}

// Same resolution, but for MESSAGE text only: a refusal must never be turned
// into a crash by the absence of a remote it is already refusing over.
function tryRemoteName() {
  try {
    return getRemoteName();
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function run(command, args, options = {}) {
  const resolved = resolveSpawn(command, args);
  const result = spawnSync(resolved.command, resolved.args, {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    windowsHide: true,
    ...(options.maxBuffer == null ? {} : { maxBuffer: options.maxBuffer }),
    ...(options.timeoutMs == null ? {} : { timeout: options.timeoutMs, killSignal: "SIGKILL" }),
  });
  if (result.error) {
    throw result.error;
  }
  if ((result.status ?? 1) !== 0) {
    const detail = options.capture ? (result.stderr || result.stdout || "").trim() : "";
    throw new Error(
      detail.length > 0
        ? `${command} ${args.join(" ")} failed: ${detail}`
        : `${command} ${args.join(" ")} failed with exit code ${result.status}.`,
    );
  }
  return result;
}

function runJson(command, args, options = {}) {
  const result = run(command, args, { ...options, capture: true });
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(`Failed to parse JSON from ${command} ${args.join(" ")}: ${result.stdout}`, {
      cause: error instanceof Error ? error : undefined,
    });
  }
}

function readPackageJson() {
  return JSON.parse(readFileSync(packageJsonPath, "utf8"));
}

function getRepoSlug() {
  const remoteName = getRemoteName();
  const remoteUrl = run("git", ["remote", "get-url", remoteName], { capture: true }).stdout.trim();
  const httpsMatch = remoteUrl.match(/github\.com[/:]([^/]+)\/(.+?)(?:\.git)?$/);
  if (!httpsMatch) {
    throw new Error(`Unable to determine GitHub repository from remote URL: ${remoteUrl}`);
  }
  return `${httpsMatch[1]}/${httpsMatch[2]}`;
}

/** @param {string} repoSlug @param {string} remote */
function verifyReleasePushDestination(repoSlug, remote) {
  const urls = run("git", ["remote", "get-url", "--push", "--all", remote], { capture: true }).stdout.trim().split(/\r?\n/);
  const match = urls.length === 1 && urls[0].match(/^(?:https:\/\/(?:[^/@]+@)?github\.com\/|ssh:\/\/(?:git@)?github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?$/i);
  if (!match || match[1].toLowerCase() !== repoSlug.toLowerCase()) {
    throw new Error("Cannot release: the Git push destination does not resolve to the exact release repository.");
  }
}

function ensureCleanWorktree() {
  // Raw stdout, never trimmed: a whole-output trim would eat the leading space
  // of a first-sorted ` M path` row before the assessor classifies it.
  const status = run("git", ["status", "--porcelain", "--ignore-submodules=all"], {
    capture: true,
  }).stdout;
  const verdict = assessWorktreeCleanliness(status);
  if (!verdict.ok) {
    throw new Error(
      "Release publishing requires a clean git worktree (tracked changes present). " +
        "Commit, stash, or discard these first:\n" +
        verdict.blockingPaths.map((row) => `  ${row}`).join("\n"),
    );
  }
  if (verdict.warnPaths.length > 0) {
    console.warn(
      `WARNING: ${verdict.warnPaths.length} untracked path(s) in the worktree — not blocking ` +
        "(npm pack ships by allowlist; the bump commit stages only package.json/package-lock):\n" +
        verdict.warnPaths.map((row) => `  ${row}`).join("\n"),
    );
  }
}

function getDefaultBranch() {
  const remoteName = getRemoteName();
  const symref = spawnSync("git", ["symbolic-ref", `refs/remotes/${remoteName}/HEAD`], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  if (!symref.error && symref.status === 0) {
    return symref.stdout.trim().replace(new RegExp(`^refs/remotes/${remoteName}/`), "");
  }
  const lsRemote = spawnSync("git", ["ls-remote", "--symref", remoteName, "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  if (!lsRemote.error && lsRemote.status === 0) {
    const match = lsRemote.stdout.match(/^ref: refs\/heads\/(\S+)\s+HEAD/m);
    if (match) return match[1];
  }
  return "main";
}

// Pure worktree-cleanliness assessment over plain `git status --porcelain`
// text. Deliberately LOCAL to the release script, not sessionRegistry.mjs: it
// parses a different porcelain dialect (plain rows, kept verbatim for the
// operator-facing refusal/warn lists), not the session gates' `-z` identity
// parse.
//
// Tracked dirt (any row not starting '??') blocks a release — it is the thing
// a release could actually absorb. Untracked rows only WARN: npm pack ships by
// allowlist and the bump commit stages only package.json/package-lock, so an
// untracked sibling file cannot reach the artifact.
// Returns { ok: boolean, blockingPaths: string[], warnPaths: string[] }.
export function assessWorktreeCleanliness(statusText) {
  const rows = String(statusText ?? "")
    .split(/\r?\n/)
    .map((row) => row.replace(/\r$/, ""))
    .filter((row) => row.trim().length > 0);
  const blockingPaths = rows.filter((row) => !row.startsWith("?? "));
  const warnPaths = rows.filter((row) => row.startsWith("?? "));
  return { ok: blockingPaths.length === 0, blockingPaths, warnPaths };
}

// Pure, deterministic release-branch gate. Decides whether the current branch is
// admissible to release from, given the default branch and (for a linked
// worktree / feature branch) whether the local HEAD is already identical to the
// remote default tip.
//
// Admits either:
//   1. The default branch itself (the classic primary-worktree ship).
//   2. Any other branch (e.g. a `claude/<lap>` worktree) whose local HEAD SHA
//      equals <remote>/<default>'s SHA — i.e. the lap already landed on the remote
//      default, so releasing in place mutates no primary worktree and introduces
//      no new manual flag. Requires a git remote (isDetached branches with no
//      current branch name are never admitted).
//
// Returns { allowed: true, branch, reason } or { allowed: false, reason }.
// `reason` is a stable machine tag; the caller renders the operator message.
/** @param {{branch?: string, defaultBranch?: string, headSha?: string|null, remoteDefaultSha?: string|null}} [options] */
export function evaluateReleaseBranch({
  branch,
  defaultBranch,
  headSha,
  remoteDefaultSha,
} = {}) {
  const currentBranch = typeof branch === "string" ? branch.trim() : "";
  if (currentBranch.length === 0) {
    return { allowed: false, reason: "detached_head" };
  }
  if (currentBranch === defaultBranch) {
    return { allowed: true, branch: currentBranch, reason: "on_default_branch" };
  }
  const localSha = typeof headSha === "string" ? headSha.trim() : "";
  const remoteSha = typeof remoteDefaultSha === "string" ? remoteDefaultSha.trim() : "";
  if (localSha.length > 0 && remoteSha.length > 0 && localSha === remoteSha) {
    return {
      allowed: true,
      branch: currentBranch,
      reason: "worktree_head_equals_remote_default",
    };
  }
  return { allowed: false, reason: "branch_not_synced_with_remote_default" };
}

function tryGitSha(revision) {
  const result = spawnSync("git", ["rev-parse", "--verify", "--quiet", revision], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  if (result.error || result.status !== 0) return null;
  const sha = result.stdout.trim();
  return sha.length > 0 ? sha : null;
}

function ensureMainBranch() {
  const branch = run("git", ["branch", "--show-current"], { capture: true }).stdout.trim();
  const defaultBranch = getDefaultBranch();

  // Only reach for remote-tip comparison when we're off the default branch —
  // e.g. releasing in place from a `claude/<lap>` linked worktree whose HEAD has
  // already been fast-forwarded onto <remote>/<default>.
  let headSha = null;
  let remoteDefaultSha = null;
  let remoteName = null;
  if (branch !== defaultBranch) {
    remoteName = getRemoteName();
    headSha = tryGitSha("HEAD");
    remoteDefaultSha = tryGitSha(`refs/remotes/${remoteName}/${defaultBranch}`);
  }

  const verdict = evaluateReleaseBranch({ branch, defaultBranch, headSha, remoteDefaultSha });
  if (!verdict.allowed) {
    // Name the ref that EXISTS in this checkout. The remote is already resolved
    // at runtime by getRemoteName(), so a hard-coded "origin/" would print a ref
    // the operator cannot look up whenever their only remote is named something
    // else. Never assert a concrete remote name here — it has drifted in both
    // directions before. Resolve lazily: the guard must still refuse (not
    // crash) in a checkout with no remote at all.
    const remoteRef = `${remoteName ?? tryRemoteName() ?? "<remote>"}/${defaultBranch}`;
    throw new Error(
      `Release publishing expects the default branch ('${defaultBranch}') or a linked worktree whose ` +
        `HEAD already equals ${remoteRef}, but current branch is '${branch}' ` +
        `(${verdict.reason}).`,
    );
  }
  return { branch: verdict.branch, defaultBranch, reason: verdict.reason };
}

// Normalizes `gh api .../actions/runs` rows onto the shape
// `latestFailedWorkflows` (scripts/shared/ciRedWorkflows.mjs) expects. That
// helper exists because `ci` sat green for three commits while
// `audit-code-test-suite` — the only workflow that runs vitest — was red
// (2026-07-25): reading one workflow is not reading CI. The pre-tag gate below
// reuses the SAME exhaustive-by-inversion red/green split for a single commit
// SHA instead of re-deriving a parallel one.
function toWorkflowRedGreenRows(rawRuns) {
  return (Array.isArray(rawRuns) ? rawRuns : []).map((runEntry) => ({
    workflowName: typeof runEntry?.name === "string" ? runEntry.name : null,
    status: typeof runEntry?.status === "string" ? runEntry.status : null,
    conclusion: typeof runEntry?.conclusion === "string" ? runEntry.conclusion : null,
    createdAt: typeof runEntry?.created_at === "string" ? runEntry.created_at : null,
  }));
}

// Pure CI-green verdict for one exact commit SHA. Green requires ALL of:
//   1. at least one completed run with conclusion=success on this SHA — a SHA
//      with zero matching runs is "CI never ran here", not green;
//   2. no workflow's most-recent completed run on this SHA is red
//      (latestFailedWorkflows — cancelled/skipped carry no signal either way); and
//   3. no run on this SHA is still in flight (`runs_in_flight`) — one workflow
//      concluding green says nothing about another that has not concluded, and
//      the vitest workflow is routinely the slower one.
// `rawRuns` is the `workflow_runs` array from
// `gh api repos/{owner}/{repo}/actions/runs?head_sha=<sha>`; filtered here
// defensively by headSha rather than trusting the query param alone.
// Every branch returns the same keys (redWorkflows/successfulRuns default to
// `[]`) rather than a strict discriminated union: TS's inferred return type
// for this file (checkJs, no return-type annotation) does not narrow
// `verdict.successfulRuns` from `!verdict.ok` reliably, and a uniform shape
// sidesteps that instead of fighting it.
/** @param {any[]} rawRuns @param {{headSha?: string}} [options] */
export function evaluateCiGreenForSha(rawRuns, { headSha } = {}) {
  const runs = (Array.isArray(rawRuns) ? rawRuns : []).filter(
    (runEntry) => runEntry != null && runEntry.head_sha === headSha,
  );
  const redWorkflows = latestFailedWorkflows(toWorkflowRedGreenRows(runs));
  if (redWorkflows.length > 0) {
    return { ok: false, reason: "red_workflows", redWorkflows, successfulRuns: [] };
  }
  if (classifyCiInFlight(runs, { headSha }).waiting) {
    return { ok: false, reason: "runs_in_flight", redWorkflows: [], successfulRuns: [] };
  }
  const successfulRuns = runs.filter(
    (runEntry) => runEntry.status === "completed" && runEntry.conclusion === "success",
  );
  if (successfulRuns.length === 0) {
    return { ok: false, reason: "no_successful_run", redWorkflows: [], successfulRuns: [] };
  }
  return { ok: true, reason: "green", redWorkflows: [], successfulRuns };
}

// Pure split of the NOT-YET-GREEN case into the states the gate must tell apart:
// a run that has not CONCLUDED will conclude and can be waited out (the
// 2026-08-29 friction — the gate refused ~2 min after a push while both runs for
// that exact SHA were `in_progress`), and a SHA with no run LISTED may simply be
// one GitHub has not listed yet (v0.54.0: the gate refused ~17s after the push).
// Both are waited on within the same bound; only completed runs with no success
// are final. Kept pure and separate from `evaluateCiGreenForSha` so the green/red
// verdict stays order-independent and testable without a clock.
/** @param {any[]} rawRuns @param {{headSha?: string}} [options] */
export function classifyCiInFlight(rawRuns, { headSha } = {}) {
  const runs = (Array.isArray(rawRuns) ? rawRuns : []).filter(
    (runEntry) => runEntry != null && runEntry.head_sha === headSha,
  );
  const inFlight = runs.filter(
    (runEntry) =>
      runEntry.status !== "completed" &&
      (typeof runEntry.status !== "string" || runEntry.status.length > 0),
  );
  return {
    inFlight,
    /** True when GitHub lists at least one run for this SHA, concluded or not. */
    listed: runs.length > 0,
    /** True when GitHub has at least one run for this SHA that has not concluded. */
    waiting: inFlight.length > 0,
    workflows: [
      ...new Set(
        inFlight.map((runEntry) => (typeof runEntry.name === "string" ? runEntry.name : "(unnamed workflow)")),
      ),
    ].sort(),
  };
}

/** @param {string} repoSlug @param {string} headSha */
function fetchRunsForSha(repoSlug, headSha) {
  try {
    return runJson("gh", [
      "api",
      `repos/${repoSlug}/actions/runs?head_sha=${headSha}&per_page=100`,
    ]);
  } catch (error) {
    throw new Error(
      `Pre-tag CI-green gate: failed to query GitHub Actions runs for ${headSha} (` +
        `${error instanceof Error ? error.message : String(error)}). Refusing to tag an ` +
        "unverified commit — retry, or bypass with --skip-ci-green (not recommended).",
    );
  }
}

const preparedWorkflows = [".github/workflows/ci.yml", ".github/workflows/audit-code-test-suite.yml"];

/**
 * Both required workflows must have one unambiguous push run from this
 * repository's default branch. Their display names are not identity.
 * @param {any} response
 * @param {{headSha: string, branch: string, repoId: number, pushedTag?: string}} identity
 */
export function evaluatePreparedRuns(response, { headSha, branch, repoId, pushedTag }) {
  const listed = response?.workflow_runs;
  if (!Array.isArray(listed) || response.total_count !== listed.length) {
    throw new Error("Prepared release CI evidence is incomplete.");
  }
  // A recovered exact tag may already have its own downstream publish run.
  // Neither its success nor its failure describes the protected branch push.
  const publishPath = ".github/workflows/publish-package.yml";
  const runs = pushedTag ? listed.filter((row) => !(
    row?.event === "release" && row.head_sha === headSha && row.head_branch === pushedTag &&
    (row.path === publishPath || row.path === `${publishPath}@refs/tags/${pushedTag}`) &&
    row.repository?.id === repoId && row.head_repository?.id === repoId
  )) : listed;
  const red = evaluateCiGreenForSha(runs, { headSha }).redWorkflows;
  if (red.length) throw new Error(`Prepared release has red CI on ${headSha}: ${red.join(", ")}.`);
  const required = preparedWorkflows.map((path) => {
    const candidates = runs.filter((row) => (row?.path === path || row?.path === `${path}@refs/heads/${branch}`) && row.head_sha === headSha &&
      row.head_branch === branch && row.event === "push" &&
      row.repository?.id === repoId && row.head_repository?.id === repoId);
    if (!candidates.length) return null;
    if (candidates.length !== 1 || !Number.isSafeInteger(candidates[0].run_attempt) ||
        candidates[0].run_attempt < 1 || !Number.isSafeInteger(candidates[0].id)) {
      throw new Error(`Prepared release CI is ambiguous for ${path}.`);
    }
    const [candidate] = candidates;
    if (candidate.status === "completed" && candidate.conclusion !== "success") {
      throw new Error(`Prepared release CI did not pass for ${path} (${candidate.conclusion}).`);
    }
    return candidate;
  });
  return required.every((row) => row?.status === "completed") &&
    !classifyCiInFlight(runs, { headSha }).waiting ? required[0] : null;
}

/** @param {any} response @param {{runId: number, headSha: string}} identity */
export function verifyPreparedChecksJob(response, { runId, headSha }) {
  const jobs = response?.jobs;
  if (!Array.isArray(jobs) || jobs.length !== response.total_count) {
    throw new Error("Prepared release checks job evidence is incomplete.");
  }
  const checks = jobs.filter((job) => job?.name === "checks");
  const [job] = checks;
  const steps = Array.isArray(job?.steps)
    ? job.steps.filter((step) => step?.name === "Verify release checks (non-test gate)") : [];
  if (checks.length !== 1 || job.run_id !== runId || job.head_sha !== headSha ||
      job.status !== "completed" || job.conclusion !== "success" ||
      steps.length !== 1 || steps[0].status !== "completed" || steps[0].conclusion !== "success") {
    throw new Error("Prepared release requires the actual successful checks job and verify:checks step on the exact push; skipped jobs do not qualify.");
  }
}

/** @param {any} comparison @param {string} headSha */
export function isProtectedReleaseAncestor(comparison, headSha) {
  return comparison?.status === "ahead" && comparison.base_commit?.sha === headSha &&
    comparison.merge_base_commit?.sha === headSha;
}

/** @param {string} repoSlug @param {string} headSha @param {boolean} [alreadyPushed] */
function requireProtectedDefaultTip(repoSlug, headSha, alreadyPushed = false) {
  const repository = runJson("gh", ["api", `repos/${repoSlug}`]);
  const branch = repository?.default_branch;
  if (typeof repository?.full_name !== "string" || repository.full_name.toLowerCase() !== repoSlug.toLowerCase() ||
      !Number.isSafeInteger(repository.id) || typeof branch !== "string" || !branch) {
    throw new Error("Cannot establish the prepared release repository/default branch identity.");
  }
  const tip = runJson("gh", ["api", `repos/${repoSlug}/branches/${encodeURIComponent(branch)}`]);
  if (tip.name !== branch || tip.protected !== true || !/^[a-f0-9]{40}$/.test(tip.commit?.sha ?? "")) {
    throw new Error("Cannot establish the protected GitHub default-branch tip.");
  }
  if (tip.commit.sha !== headSha && !alreadyPushed) {
    throw new Error("Prepared publishing requires HEAD to equal the protected GitHub default-branch tip.");
  }
  if (tip.commit.sha !== headSha) {
    const comparison = runJson("gh", ["api", `repos/${repoSlug}/compare/${headSha}...${tip.commit.sha}?per_page=1`]);
    if (!isProtectedReleaseAncestor(comparison, headSha)) {
      throw new Error("Cannot finish a pushed prepared release: its exact commit is no longer on the protected default branch.");
    }
  }
  return { branch, repoId: repository.id };
}

/**
 * @param {string} refs
 * @param {{tag: string, localTagSha: string|null, headSha: string}} identity
 */
export function assessPreparedRemoteTag(refs, { tag, localTagSha, headSha }) {
  if (!refs.trim()) return false;
  const ref = `refs/tags/${tag}`;
  const rows = refs.trim().split(/\r?\n/);
  if (!localTagSha || rows.length !== 2 || !rows.includes(`${localTagSha}\t${ref}`) ||
      !rows.includes(`${headSha}\t${ref}^{}`)) {
    throw new Error(`Cannot resume ${tag}: the remote tag object or peeled commit differs from the prepared local tag.`);
  }
  return true;
}

/** @param {string} remote @param {string} tag @param {string} headSha */
function inspectPreparedRemoteTag(remote, tag, headSha) {
  const ref = `refs/tags/${tag}`;
  const refs = run("git", ["ls-remote", "--tags", remote, ref, `${ref}^{}`], { capture: true }).stdout;
  return assessPreparedRemoteTag(refs, { tag, headSha, localTagSha: tryGitSha(ref) });
}

/** @param {string} repoSlug @param {string} headSha @param {string} [pushedTag] */
async function qualifyPreparedHead(repoSlug, headSha, pushedTag) {
  const identity = { ...requireProtectedDefaultTip(repoSlug, headSha, Boolean(pushedTag)), headSha, pushedTag };
  const deadline = Date.now() + ciInFlightWaitMs;
  console.log(`[release] waiting for the protected default-branch push checks and tests on ${headSha}`);
  for (;;) {
    const runs = runJson("gh", ["api", `repos/${repoSlug}/actions/runs?head_sha=${headSha}&per_page=100`]);
    const ci = evaluatePreparedRuns(runs, identity);
    if (ci) {
      const jobs = runJson("gh", ["api", `repos/${repoSlug}/actions/runs/${ci.id}/attempts/${ci.run_attempt}/jobs?per_page=100`]);
      verifyPreparedChecksJob(jobs, { runId: ci.id, headSha });
      const current = runJson("gh", ["api", `repos/${repoSlug}/actions/runs/${ci.id}`]);
      if (current.id !== ci.id || current.run_attempt !== ci.run_attempt || current.status !== "completed" || current.conclusion !== "success") {
        throw new Error("Prepared release checks changed during qualification; wait for the new attempt and retry.");
      }
      const tip = requireProtectedDefaultTip(repoSlug, headSha, Boolean(pushedTag));
      if (tip.branch !== identity.branch || tip.repoId !== identity.repoId) {
        throw new Error("Prepared release default-branch identity changed during CI qualification.");
      }
      console.log(`[release] exact default-branch CI qualified ${headSha}: ${ci.html_url}`);
      return ci.id;
    }
    if (Date.now() >= deadline) {
      throw new Error(`No unambiguous successful protected default-branch CI evidence for ${headSha}. Nothing was tagged or pushed.`);
    }
    await sleep(pollIntervalMs);
  }
}

/** @param {string} previous @param {string} next @param {string} kind */
export function isPreparedVersionBump(previous, next, kind) {
  const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
  const match = stable.exec(previous);
  if (!match || !stable.test(next)) return false;
  const parts = match.slice(1).map(Number);
  const index = ["major", "minor", "patch"].indexOf(kind);
  if (index < 0 || parts.some((part) => !Number.isSafeInteger(part))) return false;
  parts[index] += 1;
  parts.fill(0, index + 1);
  return Number.isSafeInteger(parts[index]) && parts.join(".") === next;
}

// Pre-tag CI-green gate. Resolves the exact SHA `bumpVersionAndTag` is about to
// build the tag commit on top of (the tag itself lands on a NEW bump commit that
// changes only the version; its required `checks` run happens on the landing pull
// request, and the vitest suite skips its push to main — see the release-bump
// skip guards — so gating on this pre-bump HEAD is gating on the code actually
// being shipped) and requires GitHub Actions to have confirmed it green.
//
// When the SHA's runs are merely IN FLIGHT, or not yet LISTED, the gate WATCHES
// THEM OUT rather than refusing, and it refuses only when a run has concluded
// red, when the listed runs all concluded without a success, or when the wait
// bound passes. That is the whole point of the gate — a tag is the one
// expensive-to-undo step — so declining to wait on a run that is going to
// conclude in a few minutes was never protecting anything: it turned the
// script's own remedy into operator prose ("wait for CI (or the in-flight run)
// to complete, then retry"), and the retry re-ran the entire pre-tag gate from
// scratch. `skip` defaults to the --skip-ci-green flag; tests override it
// directly. `waitMs` and `pollMs` are seams for the same reason.
/** @param {string} repoSlug @param {{skip?: boolean, waitMs?: number, pollMs?: number}} [options] */
export async function ensureCiGreenOnHeadSha(
  repoSlug,
  { skip = skipCiGreen, waitMs = ciInFlightWaitMs, pollMs = pollIntervalMs } = {},
) {
  const headSha = run("git", ["rev-parse", "HEAD"], { capture: true }).stdout.trim();
  if (skip) {
    console.warn(
      `WARNING: --skip-ci-green set — bypassing the pre-tag CI-green gate for ${headSha}. ` +
        "Tagging without a confirmed green CI run risks shipping a broken release.",
    );
    return { headSha, skipped: true };
  }

  console.log(`[release] pre-tag CI-green gate: checking GitHub Actions runs for HEAD ${headSha}`);
  let response = fetchRunsForSha(repoSlug, headSha);
  let verdict = evaluateCiGreenForSha(response.workflow_runs, { headSha });
  const waitedFrom = Date.now();
  let announcedWait = false;

  // A red verdict refuses at once; every other not-green verdict is waited on
  // while a run for the SHA is still in flight or none is listed yet.
  let unlistedWaitSec = null;
  while (!verdict.ok && verdict.reason !== "red_workflows") {
    const inFlight = classifyCiInFlight(response.workflow_runs, { headSha });
    if (inFlight.listed && !inFlight.waiting) break; // every listed run concluded, none green
    const waitedSec = Math.round((Date.now() - waitedFrom) / 1000);
    if (!inFlight.listed) {
      if (Date.now() - waitedFrom >= waitMs) {
        unlistedWaitSec = waitedSec;
        break;
      }
      if (!announcedWait) {
        console.log(
          `[release] pre-tag CI-green gate: GitHub lists no run for ${headSha} yet — waiting up to ` +
            `${Math.round(waitMs / 1000)}s for the push's runs to appear. Nothing has been tagged or ` +
            "pushed; do NOT dispatch anything by hand.",
        );
        announcedWait = true;
      }
      await sleep(pollMs);
      response = fetchRunsForSha(repoSlug, headSha);
      verdict = evaluateCiGreenForSha(response.workflow_runs, { headSha });
      continue;
    }
    if (Date.now() - waitedFrom >= waitMs) {
      throw new Error(
        `Pre-tag CI-green gate: ${inFlight.workflows.length} run(s) for HEAD ${headSha} are still in ` +
          `flight after waiting ${waitedSec}s ` +
          `(${inFlight.workflows.join(", ")}). This is a WAIT TIMEOUT, not a red run — the runs exist ` +
          `and have not concluded. Inspect them with \`gh run list --commit ${headSha}\`, wait for ` +
          "them to finish, then retry the release; nothing has been tagged or pushed yet.",
      );
    }
    if (!announcedWait) {
      console.log(
        `[release] pre-tag CI-green gate: ${inFlight.workflows.length} run(s) in flight for ` +
          `${headSha} (${inFlight.workflows.join(", ")}) — watching them to conclusion rather than ` +
          "refusing. Nothing has been tagged or pushed; do NOT dispatch anything by hand.",
      );
      announcedWait = true;
    }
    await sleep(pollMs);
    response = fetchRunsForSha(repoSlug, headSha);
    verdict = evaluateCiGreenForSha(response.workflow_runs, { headSha });
  }

  if (!verdict.ok) {
    const detail =
      verdict.reason === "red_workflows"
        ? `the latest completed run of ${verdict.redWorkflows.length} workflow(s) on this SHA failed: ` +
          verdict.redWorkflows.join(", ")
        : unlistedWaitSec !== null
          ? `no run was listed for this SHA after waiting ${unlistedWaitSec}s`
          : "no completed run with conclusion=success was found for this SHA";
    throw new Error(
      `Pre-tag CI-green gate FAILED for HEAD ${headSha}: ${detail}. Refusing to tag an ` +
        "unverified commit. Push and wait for CI to complete, then retry, or bypass with " +
        "--skip-ci-green (not recommended).",
    );
  }

  if (announcedWait) {
    const waitedSec = Math.round((Date.now() - waitedFrom) / 1000);
    console.log(`[release] in-flight run(s) for ${headSha} concluded green after ${waitedSec}s.`);
  }
  for (const successRun of verdict.successfulRuns) {
    console.log(
      `[release] CI green: ${successRun.name ?? "workflow"} ${successRun.html_url} (head_sha ${headSha})`,
    );
  }
  return { headSha, successfulRuns: verdict.successfulRuns };
}

/** @param {string} npm @param {(prepared: {tag: string, version: string}) => void} [beforeCommit] */
function bumpVersionAndTag(npm, beforeCommit) {
  run(npm, ["version", bump, "--no-git-tag-version"]);
  const packageAfter = readPackageJson();
  const tag = `v${packageAfter.version}`;

  run("git", ["add", "package.json", "package-lock.json"]);
  beforeCommit?.({ tag, version: packageAfter.version });
  run("git", ["commit", "-m", `release: ${tag}`]);
  if (!beforeCommit) run("git", ["tag", "-a", tag, "-m", tag]);

  return { packageAfter, tag };
}

/** @param {string} tag @param {string} commit */
function ensurePreparedLocalTag(tag, commit) {
  const ref = `refs/tags/${tag}`;
  if (tryGitSha(ref) === null) run("git", ["tag", "-a", tag, commit, "-m", tag]);
  const type = run("git", ["cat-file", "-t", ref], { capture: true }).stdout.trim();
  if (type !== "tag" || tryGitSha(`${ref}^{commit}`) !== commit) {
    throw new Error(`Cannot resume ${tag}: its local tag conflicts with the prepared release commit.`);
  }
}

// Skew tolerance (ms) applied to the created_at > tagPushedAtMs fallback gate:
// a genuine run can be stamped a few seconds before the local push instant
// (clock skew, run row created as the push lands), so allow a small grace.
const RELEASE_RUN_SKEW_MS = 5_000;

// Pure, deterministic run selector. Given the raw list of workflow runs and the
// tag identity (name + push timestamp + tag-commit SHA), returns the matching
// run object or null. Independent of input array order.
//
// Selection rules:
//   1. Identity gate — only runs whose head_branch===tag OR display_title===tag.
//   2. If headSha is known, require head_sha===headSha. Among those, newest by
//      created_at, tiebreak greatest run_number then id.
//   3. Only if headSha is absent, fall back to runs whose
//      created_at is strictly after (tagPushedAtMs - skew), newest first.
//   4. Never return a run by array position / name alone — return null if
//      nothing qualifies the identity + freshness gate.
/** @param {any[]} runs @param {{tag?: string, tagPushedAtMs?: number, headSha?: string|null}} [options] */
export function selectReleaseRun(runs, { tag, tagPushedAtMs, headSha } = {}) {
  if (!Array.isArray(runs)) return null;

  const sameTag = runs.filter(
    (runEntry) =>
      runEntry != null &&
      (runEntry.head_branch === tag || runEntry.display_title === tag),
  );
  if (sameTag.length === 0) return null;

  const createdAtMs = (runEntry) => {
    const parsed = Date.parse(runEntry?.created_at ?? "");
    return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
  };
  const newerFirst = (a, b) => {
    const byCreated = createdAtMs(b) - createdAtMs(a);
    if (byCreated !== 0) return byCreated;
    const byRunNumber = (b.run_number ?? 0) - (a.run_number ?? 0);
    if (byRunNumber !== 0) return byRunNumber;
    return (b.id ?? 0) - (a.id ?? 0);
  };

  if (headSha != null) {
    const bySha = sameTag.filter((runEntry) => runEntry.head_sha === headSha);
    return bySha.sort(newerFirst)[0] ?? null;
  }

  const threshold =
    typeof tagPushedAtMs === "number" && Number.isFinite(tagPushedAtMs)
      ? tagPushedAtMs - RELEASE_RUN_SKEW_MS
      : Number.NEGATIVE_INFINITY;
  const fresh = sameTag.filter((runEntry) => createdAtMs(runEntry) > threshold);
  if (fresh.length === 0) return null;
  return [...fresh].sort(newerFirst)[0];
}

// One deadline covers workflow inspection, every page, retries and sleeps.
// No candidate is selected until the complete traversal has been validated.
function discoveryRemainingMs(deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("Release-run discovery deadline exhausted.");
  return remaining;
}

/** Fetch the complete bounded result set, rather than exhausting release history. */
export function fetchReleaseRuns(repoSlug, deadline, { headSha, tagPushedAtMs }, query = runJson) {
  const identity = new URLSearchParams({ event: "release", per_page: "100" });
  if (headSha != null) {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(headSha)) throw new Error("Invalid release commit ID.");
    identity.set("head_sha", headSha);
  } else {
    if (!Number.isFinite(tagPushedAtMs)) throw new Error("Release discovery requires a commit or a recorded tag push time.");
    // Keep the client freshness check as well: the API may round its bound.
    identity.set("created", ">=" + new Date(tagPushedAtMs - RELEASE_RUN_SKEW_MS).toISOString());
  }
  const runsById = new Map();
  let total;
  for (let page = 1; ; page += 1) {
    // A 100-run page can exceed Node's default 1 MiB capture limit.
    identity.set("page", String(page));
    const response = query("gh", [
      "api",
      `repos/${repoSlug}/actions/workflows/publish-package.yml/runs?${identity}`,
    ], { timeoutMs: discoveryRemainingMs(deadline), maxBuffer: 4 * 1024 * 1024 });
    discoveryRemainingMs(deadline);
    if (!Number.isSafeInteger(response?.total_count) || response.total_count < 0 ||
        !Array.isArray(response.workflow_runs) || response.workflow_runs.length > 100) {
      throw new Error("Release-run completeness: malformed pagination response.");
    }
    // GitHub caps event-filtered searches at 1,000. At the ceiling we cannot
    // prove that the server has not truncated the matching set.
    if (response.total_count >= 1_000) {
      throw new Error("Release-run completeness: event-filtered search reached GitHub's 1,000-run ceiling.");
    }
    if (total == null) total = response.total_count;
    if (response.total_count !== total) {
      throw new Error("Release-run completeness: total_count changed during pagination; restart the traversal.");
    }
    const rows = response.workflow_runs;
    const previousSize = runsById.size;
    for (const row of rows) {
      if (!row || !Number.isSafeInteger(row.id) || row.id <= 0 ||
          !Number.isSafeInteger(row.run_number) || row.run_number < 0 ||
          typeof row.created_at !== "string" || !Number.isFinite(Date.parse(row.created_at))) {
        throw new Error("Release-run completeness: malformed workflow run.");
      }
      runsById.set(row.id, row);
    }
    if (rows.length > 0 && runsById.size === previousSize) {
      throw new Error("Release-run completeness: repeated page made no progress.");
    }
    if (rows.length !== Math.min(100, total - (page - 1) * 100)) {
      throw new Error("Release-run completeness: incomplete page.");
    }
    if (page * 100 >= total) {
      if (runsById.size !== total) {
        throw new Error("Release-run completeness: duplicate IDs left an incomplete traversal.");
      }
      return [...runsById.values()];
    }
  }
}

// Run discovery and observation have separate windows.
/** @param {string} repoSlug @param {string} tag @param {{tagPushedAtMs?: number, headSha?: string|null, detectionTimeoutMs?: number}} [options] */
export async function waitForReleaseRun(
  repoSlug,
  tag,
  { tagPushedAtMs, headSha, detectionTimeoutMs = tagTriggerTimeoutMs } = {},
) {
  const startedAt = Date.now();
  const deadline = startedAt + detectionTimeoutMs;
  run("gh", ["workflow", "view", "publish-package.yml", "--repo", repoSlug], {
    timeoutMs: discoveryRemainingMs(deadline),
  });
  discoveryRemainingMs(deadline);
  // Said ONCE, up front, and repeated in every heartbeat below: the tag and the
  // GitHub Release already exist, so the only wrong move is a second one. For
  // v0.49.0 the `release` event took ~13 minutes to deliver; the operator, seeing
  // a timeout, dispatched recovery runs by hand — and the delayed canonical run
  // then arrived and published, leaving each duplicate parked as a permanent red
  // (`npm publish` refuses publish-over) that had to be deleted with `gh run
  // delete`. A slow event must read as slow, never as missing.
  console.log(
    `[release] waiting for the publish-package run for ${tag}. The tag and GitHub Release already ` +
      `exist — a GitHub \`release\`-event delivery delay of several minutes is normal upstream ` +
      `weather, so this wait is ${Math.round(detectionTimeoutMs / 1000)}s. ` +
      "Do NOT re-dispatch a publish run by hand.",
  );
  let attempt = 0;
  let lastLoggedStatusKey = null;
  let consecutivePollFailures = 0;
  let lastDiscoveryError = null;
  while (Date.now() < deadline) {
    attempt += 1;
    let runs;
    try {
      runs = fetchReleaseRuns(repoSlug, deadline, { headSha, tagPushedAtMs });
    } catch (error) {
      consecutivePollFailures += 1;
      const message = error instanceof Error ? error.message : String(error);
      lastDiscoveryError = message;
      if (Date.now() >= deadline) break;
      console.log(
        `[release] poll ${attempt} detecting publish run for ${tag} failed transiently ` +
          `(${consecutivePollFailures}/${MAX_CONSECUTIVE_POLL_FAILURES} consecutive): ${message}`,
      );
      if (consecutivePollFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
        throw new Error(
          `Giving up after ${consecutivePollFailures} consecutive failed polls detecting the publish run for ` +
            `${tag} (last error: ${message}). This is a monitoring failure, not necessarily a release failure — ` +
            `the tag and GitHub Release already landed before this wait started. Verify manually: ` +
            `gh run list --workflow publish-package.yml, or https://github.com/${repoSlug}/actions.`,
        );
      }
      await sleep(Math.min(pollFailureBackoffMs(consecutivePollFailures), discoveryRemainingMs(deadline)));
      continue;
    }
    consecutivePollFailures = 0;
    lastDiscoveryError = null;
    discoveryRemainingMs(deadline);
    const match = selectReleaseRun(runs, {
      tag,
      tagPushedAtMs,
      headSha,
    });
    discoveryRemainingMs(deadline);
    if (match) {
      const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
      console.log(
        `[release] publish run for ${tag} found after ${elapsedSec}s (${attempt} ${attempt === 1 ? "attempt" : "attempts"}).`,
      );
      discoveryRemainingMs(deadline);
      return match;
    }
    const statusKey = "pending";
    if (shouldLogPollAttempt(attempt, statusKey, lastLoggedStatusKey)) {
      console.log(
        `[release] still waiting for the publish run for ${tag} after ${Math.round((Date.now() - startedAt) / 1000)}s (attempt ${attempt}) — the tag and release exist, this is a delivery delay, do NOT re-dispatch`,
      );
      lastLoggedStatusKey = statusKey;
    }
    await sleep(Math.min(pollIntervalMs, discoveryRemainingMs(deadline)));
  }
  if (lastDiscoveryError) {
    throw new Error(`Release-run discovery timed out without a complete listing: ${lastDiscoveryError}`);
  }
  const pushedAtIso =
    typeof tagPushedAtMs === "number" && Number.isFinite(tagPushedAtMs)
      ? new Date(tagPushedAtMs).toISOString()
      : "unknown";
  throw new Error(
    `No matching publish-package workflow run was found for ${tag}${headSha ? ` at ${headSha}` : ""} within ` +
      `${Math.round(detectionTimeoutMs / 1000)}s of pushing the tag (pushed at ${pushedAtIso}). ` +
      `The tag and GitHub Release already exist. Not dispatching it manually (a workflow_dispatch run would not carry this ` +
      `release's tag/SHA provenance) and not extending the wait. Inspect ` +
      `.github/workflows/publish-package.yml's trigger config and ` +
      `https://github.com/${repoSlug}/actions, then retry once the run appears.`,
  );
}

/** Observe only the selected run; a local observation budget is not a remote failure. */
export async function waitForRunCompletion(repoSlug, runId, {
  packageName = "", packageVersion = "", timeoutMs = releaseRunTimeoutMs,
  now = Date.now, pause = sleep, query = runJson,
} = {}) {
  const startedAt = now();
  const deadline = startedAt + timeoutMs;
  const runUrl = `https://github.com/${repoSlug}/actions/runs/${runId}`;
  let lastObserved;
  let attempt = 0;
  let lastLoggedStatusKey = null;
  let consecutivePollFailures = 0;
  while (now() < deadline) {
    attempt += 1;
    let runEntry;
    try {
      runEntry = query("gh", ["api", `repos/${repoSlug}/actions/runs/${runId}`], {
        timeoutMs: Math.max(1, deadline - now()),
      });
      if (String(runEntry?.id) !== String(runId) || typeof runEntry.status !== "string") {
        throw new Error("No matching run status in API response.");
      }
      lastObserved = runEntry;
    } catch (error) {
      consecutivePollFailures += 1;
      const message = error instanceof Error ? error.message : String(error);
      console.log(
        `[release] poll ${attempt} for run ${runId} completion failed transiently ` +
          `(${consecutivePollFailures}/${MAX_CONSECUTIVE_POLL_FAILURES} consecutive): ${message}`,
      );
      if (consecutivePollFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
        const verifyHint =
          packageName && packageVersion
            ? `npm view ${packageName}@${packageVersion} version`
            : "npm view <package>@<version> version";
        throw new Error(
          `Giving up after ${consecutivePollFailures} consecutive failed polls for publish run ${runId} ` +
            `(last error: ${message}). This is a monitoring failure, not necessarily a release failure — the ` +
            `tag/GitHub Release already landed and CI may have completed. Verify manually: ` +
            `https://github.com/${repoSlug}/actions/runs/${runId} and ${verifyHint}.`,
        );
      }
      await pause(Math.max(0, Math.min(pollFailureBackoffMs(consecutivePollFailures), deadline - now())));
      continue;
    }
    consecutivePollFailures = 0;
    if (runEntry.status === "completed") {
      const elapsedSec = Math.round((now() - startedAt) / 1000);
      if (runEntry.conclusion !== "success") {
        throw new Error(
          `Publish workflow failed with conclusion '${runEntry.conclusion}'. Inspect ${runEntry.html_url}.`,
        );
      }
      console.log(
        `[release] publish run completed after ${elapsedSec}s (${attempt} ${attempt === 1 ? "attempt" : "attempts"}).`,
      );
      return { kind: "completed", run: runEntry };
    }
    const statusKey = pollStatusKey(runEntry.status, runEntry.conclusion);
    if (shouldLogPollAttempt(attempt, statusKey, lastLoggedStatusKey)) {
      console.log(
        `[release] publish run ${runEntry.html_url ?? runId}: attempt ${attempt}, elapsed ${now() - startedAt}ms, status ${runEntry.status ?? "unknown"}, conclusion ${runEntry.conclusion ?? "pending"}`,
      );
      lastLoggedStatusKey = statusKey;
    }
    await pause(Math.max(0, Math.min(pollIntervalMs, deadline - now())));
  }
  return { kind: "pending", runUrl, lastStatus: lastObserved?.status ?? "unknown" };
}

const RELEASE_WORKFLOW_DEFAULT_PATH = resolve(repoRoot, ".github/workflows/publish-package.yml");

function normalizeNeedName(value) {
  return String(value ?? "").trim();
}

function normalizeNeeds(needs) {
  if (Array.isArray(needs)) return needs.map(normalizeNeedName).filter(Boolean);
  if (typeof needs === "string") return [normalizeNeedName(needs)];
  return [];
}

function normalizeBaseJobName(name) {
  return String(name ?? "")
    .trim()
    .replace(/\s*\([^)]*\)\s*$/, "");
}

function resolveWorkflowPath(path) {
  if (typeof path !== "string" || path.trim().length === 0) return RELEASE_WORKFLOW_DEFAULT_PATH;
  const trimmed = path.trim();
  if (trimmed.startsWith("/")) return resolve(repoRoot, trimmed.replace(/^\/+/, ""));
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return trimmed;
  return resolve(repoRoot, trimmed);
}

function loadWorkflowNeeds(runEntry = {}) {
  const workflowPath = resolveWorkflowPath(runEntry.path);
  let workflowText;
  try {
    workflowText = readFileSync(workflowPath, "utf8");
  } catch (error) {
    console.log(
      `[release] failed to read workflow definition for dependency graph (${workflowPath}): ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }

  let workflow;
  try {
    workflow = parseYaml(workflowText);
  } catch (error) {
    console.log(
      `[release] failed to parse workflow definition for dependency graph (${workflowPath}): ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
  if (!workflow || typeof workflow !== "object" || !workflow.jobs || typeof workflow.jobs !== "object") {
    return null;
  }

  return { path: workflowPath, jobs: workflow.jobs };
}

function buildNeedsByRunJob(workflowJobs, runJobs = []) {
  const runJobsByTemplate = new Map();
  for (const job of runJobs) {
    const name = normalizeNeedName(job?.name);
    if (!name) continue;
    const base = normalizeBaseJobName(name);
    for (const key of [name, base]) {
      const existing = runJobsByTemplate.get(key);
      if (!existing) {
        runJobsByTemplate.set(key, []);
      }
      if (!runJobsByTemplate.get(key).includes(name)) {
        runJobsByTemplate.get(key).push(name);
      }
    }
  }

  const needsByRunJob = new Map();
  for (const [templateName, config] of Object.entries(workflowJobs)) {
    const needs = normalizeNeeds(config?.needs);
    if (needs.length === 0) continue;
    const targetNames = runJobsByTemplate.get(normalizeNeedName(templateName)) ?? [];
    if (targetNames.length === 0) continue;
    const sourceNames = [];
    for (const need of needs) {
      const aliases = runJobsByTemplate.get(need) ?? [];
      for (const sourceName of aliases) {
        if (!sourceNames.includes(sourceName)) sourceNames.push(sourceName);
      }
    }
    if (sourceNames.length === 0) continue;
    for (const targetName of targetNames) {
      needsByRunJob.set(targetName, [...sourceNames]);
    }
  }
  return needsByRunJob;
}

function durationMs(start, end) {
  const a = Date.parse(start ?? "");
  const b = Date.parse(end ?? "");
  return Number.isNaN(a) || Number.isNaN(b) ? 0 : Math.max(0, b - a);
}

function computeCriticalPathMs(perJobMap, needsByRunJob) {
  if (perJobMap.size === 0) return 0;
  if (needsByRunJob == null || needsByRunJob.size === 0) {
    return [...perJobMap.values()].reduce((max, job) => Math.max(max, job.ms), 0);
  }

  const memo = new Map();
  const visiting = new Set();

  const walk = (jobName) => {
    if (memo.has(jobName)) return memo.get(jobName);
    if (visiting.has(jobName)) {
      return perJobMap.get(jobName)?.ms ?? 0;
    }
    const needs = needsByRunJob.get(jobName) ?? [];
    visiting.add(jobName);
    let predecessorMs = 0;
    for (const dependency of needs) {
      const depMs = walk(dependency);
      if (depMs > predecessorMs) predecessorMs = depMs;
    }
    visiting.delete(jobName);
    const selfMs = perJobMap.get(jobName)?.ms ?? 0;
    const total = selfMs + predecessorMs;
    memo.set(jobName, total);
    return total;
  };

  let best = 0;
  for (const name of perJobMap.keys()) {
    const candidate = walk(name);
    if (candidate > best) best = candidate;
  }
  return best;
}

function summarizeCiTiming(repoSlug, runEntry, meta = {}) {
  const runId = typeof runEntry === "number" ? runEntry : runEntry?.id;
  if (!runId) {
    console.log("[release] CI timing profile skipped: missing run id.");
    return;
  }

  let payload;
  try {
    payload = runJson("gh", ["api", `repos/${repoSlug}/actions/runs/${runId}/jobs?per_page=100`]);
  } catch (error) {
    console.log(`[release] CI timing profile skipped: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  const jobs = Array.isArray(payload?.jobs) ? payload.jobs : [];
  const steps = [];
  const perJob = [];
  for (const job of jobs) {
    const jobMs = durationMs(job.started_at, job.completed_at);
    perJob.push({ name: job.name, ms: jobMs, conclusion: job.conclusion });
    steps.push({ label: `job:${job.name}`, ms: jobMs });
    for (const step of Array.isArray(job.steps) ? job.steps : []) {
      steps.push({ label: `  ${job.name} › ${step.name}`, ms: durationMs(step.started_at, step.completed_at) });
    }
  }
  if (steps.length === 0) return;

  const perJobMap = new Map(perJob.map((job) => [job.name, { ms: job.ms, conclusion: job.conclusion }]));
  let criticalPathMs = perJobMap.size === 0 ? 0 : Math.max(.../** @type {any} */ (perJobMap.values()).map((job) => job.ms));
  const workflow = loadWorkflowNeeds(runEntry);
  if (workflow) {
    const needsByRunJob = buildNeedsByRunJob(workflow.jobs, perJob);
    const computedCriticalPathMs = computeCriticalPathMs(perJobMap, needsByRunJob);
    if (computedCriticalPathMs > 0) {
      criticalPathMs = computedCriticalPathMs;
    }
  } else {
    console.log("[release] dependency graph unavailable; critical path defaults to max single-job duration.");
  }

  const summedJobMs = [...perJobMap.values()].reduce((sum, job) => sum + job.ms, 0);
  console.log("[release] CI timing (per job):");
  for (const j of [...perJob].sort((a, b) => b.ms - a.ms)) {
    console.log(`[release]   ${toSeconds(j.ms)}s  ${j.name} (${j.conclusion})`);
  }
  console.log(
    `[release]   critical-path ${toSeconds(criticalPathMs)}s · summed ${toSeconds(summedJobMs)}s across ${perJob.length} jobs`,
  );
  writeProfileLedger("publish-ci", steps, {
    ...meta,
    runId,
    jobCount: perJob.length,
    criticalPathMs: Math.round(criticalPathMs),
    summedJobMs: Math.round(summedJobMs),
  });
}

async function waitForRegistryVersion(packageName, version) {
  const deadline = Date.now() + registryTimeoutMs;
  const startedAt = Date.now();
  let attempt = 0;
  let lastResult = "not checked";
  let lastLoggedStatusKey = null;
  while (Date.now() < deadline) {
    attempt += 1;
    const resolved = resolveSpawn(commandName("npm"), ["view", `${packageName}@${version}`, "version"]);
    const result = spawnSync(resolved.command, resolved.args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    if (!result.error && result.status === 0) {
      const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
      console.log(
        `[release] ${packageName}@${version} resolved from registry after ${elapsedSec}s (${attempt} ${attempt === 1 ? "attempt" : "attempts"}).`,
      );
      return result.stdout.trim();
    }
    lastResult = result.error
      ? result.error.message
      : (result.stderr || result.stdout || `exit ${result.status}`).trim();
    const statusKey = "pending";
    if (shouldLogPollAttempt(attempt, statusKey, lastLoggedStatusKey)) {
      console.log(
        `[release] waiting for npm registry ${packageName}@${version}: attempt ${attempt}, elapsed ${Date.now() - startedAt}ms, last result: ${lastResult.slice(0, 200)}`,
      );
      lastLoggedStatusKey = statusKey;
    }
    await sleep(pollIntervalMs);
  }
  throw new Error(
    `Timed out waiting for ${packageName}@${version} to resolve from the npm registry. ` +
      `Last poll result: ${lastResult.slice(0, 200)}`,
  );
}

// ── the resumable release record ─────────────────────────────────────────────
//
// The release spans phases that cannot all be re-entered the same way: the
// observation half (await the run, await the registry, reinstall, smoke) is
// idempotent and safe to repeat, while `bumpVersionAndTag` is DESTRUCTIVE and
// would double-bump if it ran twice on the same checkout. A stall part-way used
// to be recovered by hand — re-deriving which phases had already happened from
// git log and `gh release view` — which is the host-remembering shape this
// project bans. The journal is that derivation, written mechanically.
//
// It lives under `.audit-tools-profile/`, which is gitignored: the release gate
// requires a CLEAN worktree (tracked dirt blocks), and a record of the release
// is not a change to what is being released.

/** @param {string} root */
export function releaseJournalPath(root) {
  return resolve(root, ".audit-tools-profile", "release-journal.json");
}

/** @typedef {{repo: string, base: string, previousVersion: string, bump: string, skipped: boolean, prepared?: {tree: string, tag: string, version: string}}} ReleaseIntent */
/** @typedef {{schema?: string, repo?: string, tag?: string, version?: string, commit?: string, updated_at?: string, phases?: Record<string, unknown>, intent?: ReleaseIntent, preTagCiSkipped?: boolean, preparedCiRun?: number, preparedTagSha?: string}} ReleaseJournal */

/** @param {string} root @returns {ReleaseJournal | null} */
export function readReleaseJournal(root) {
  try {
    const journal = JSON.parse(readFileSync(releaseJournalPath(root), "utf8"));
    if (!journal || typeof journal !== "object" || Array.isArray(journal)) throw new Error("expected an object");
    return journal;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
    throw new Error(`Cannot read release journal: ${error instanceof Error ? error.message : String(error)}. No new release was started.`, { cause: error });
  }
}

/** @param {string} root @param {ReleaseJournal} journal */
function writeReleaseJournal(root, journal) {
  const path = releaseJournalPath(root);
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  // A killed process leaves either the previous checkpoint or the new one.
  // An orphan temp is never a resume input. This is not a power-loss guarantee.
  writeFileSync(temp, `${JSON.stringify(journal, null, 2)}\n`, { flag: "wx" });
  renameSync(temp, path);
}

/** @param {string} root @param {{repo: string, tag: string, version: string, commit: string, preTagCiSkipped: boolean, preparedCiRun?: number}} identity */
function checkpointReleaseCommit(root, identity) {
  const at = new Date().toISOString();
  const journal = {
    schema: "release-journal/v1alpha1", ...identity,
    phases: identity.preparedCiRun === undefined
      ? { "bump+tag": { at, tag: identity.tag, version: identity.version } }
      : { land: { at, alreadyLanded: true } },
  };
  writeReleaseJournal(root, journal);
  return journal;
}

// Use an exclusive marker in the Git common directory: linked worktrees have
// separate journals but share tags. Do not time-steal this marker: a running
// npm/Git subprocess can outlive a blocked or stopped Node runner.
function claimReleaseWriter() {
  const commonDir = run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { capture: true }).stdout.trim();
  if (!commonDir) throw new Error("Cannot release: the Git common directory is unavailable.");
  const path = resolve(commonDir, "audit-tools-release.lock");
  const owner = JSON.stringify({ pid: process.pid, token: randomUUID() });
  try {
    writeFileSync(path, owner, { flag: "wx" });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") {
      throw new Error(`Cannot release: another invocation holds ${path}. If its runner was interrupted, verify the runner and its npm/Git/GitHub child commands have stopped before removing just this marker and retrying from the original checkout.`);
    }
    throw error;
  }
  return () => {
    try {
      if (readFileSync(path, "utf8") === owner) unlinkSync(path);
    } catch {
      console.warn(`[release] could not remove the release writer marker ${path}; verify the runner has stopped before removing it.`);
    }
  };
}

/**
 * Record a phase of the in-flight release. Best-effort by design: losing the
 * journal costs a hand-derived resume, which is exactly what it replaced — it
 * must never fail a release that is otherwise proceeding.
 * @param {string} root
 * @param {string} phase
 * @param {Record<string, unknown>} [detail]
 */
export function recordReleasePhase(root, phase, detail = {}) {
  try {
    const journal = readReleaseJournal(root) ?? {};
    journal.phases = { ...(journal.phases ?? {}), [phase]: { at: new Date().toISOString(), ...detail } };
    journal.updated_at = new Date().toISOString();
    writeReleaseJournal(root, journal);
  } catch {
    /* the journal is a convenience; failing to write it must not fail the release */
  }
}

/**
 * @param {ReleaseIntent} intent
 * @param {{repoSlug: string, head: string|null, version: string}} current
 */
function hasPreparedReleaseCommit(intent, { repoSlug, head, version }) {
  if (intent.repo !== repoSlug || !intent.base || !allowedBumps.has(intent.bump) || typeof intent.skipped !== "boolean") {
    throw new Error("Cannot resume release: the pending intent does not match this repository or is incomplete.");
  }
  if (head === intent.base && version === intent.previousVersion) {
    if (bump !== intent.bump) throw new Error(`Cannot start a different release: pending intent requests ${intent.bump}.`);
    return false;
  }
  const prepared = intent.prepared;
  if (!head || !prepared || prepared.version !== version || prepared.tag !== `v${version}`) {
    throw new Error("Cannot resume release: HEAD or version does not match the pending intent.");
  }
  const [parents, tree, subject] = run("git", ["show", "-s", "--format=%P%n%T%n%s", head], { capture: true }).stdout.trim().split(/\r?\n/);
  if (parents !== intent.base || tree !== prepared.tree || subject !== `release: ${prepared.tag}`) {
    throw new Error("Cannot resume release: HEAD is not the exact prepared version commit.");
  }
  if (intent.skipped && !skipCiGreen) {
    throw new Error("Cannot resume release: the pending version commit was prepared with --skip-ci-green, which this invocation did not select.");
  }
  return true;
}

/**
 * Is this invocation a RESUMPTION of an in-flight release, i.e. must the
 * destructive bump be SKIPPED? True only when the journal names THIS checkout's
 * HEAD commit and the tag that version implies — so a stale journal from an
 * earlier release, or a checkout that has moved, is never treated as a resume
 * (which would silently skip the bump and re-tag an old commit).
 *
 * Pure over the two facts, so the rule is unit-testable without a repository.
 * @param {{tag?: string, commit?: string, phases?: Record<string, unknown>} | null} journal
 * @param {{tag?: string, headSha?: string|null}} [current]
 */
export function planReleaseResume(journal, { tag, headSha } = {}) {
  if (!journal || typeof journal.tag !== "string" || journal.tag.length === 0) {
    return { resume: false, reason: "no release journal" };
  }
  if (journal.phases?.["reinstall+smoke"]) {
    return { resume: false, reason: "the recorded release is complete" };
  }
  if (typeof headSha !== "string" || headSha.length === 0) {
    return { resume: false, reason: "HEAD could not be resolved" };
  }
  if (journal.commit !== headSha) {
    return { resume: false, reason: `the journal names commit ${String(journal.commit).slice(0, 8)}, HEAD is ${headSha.slice(0, 8)}` };
  }
  if (journal.tag !== tag) {
    return { resume: false, reason: `the journal names ${journal.tag}, this checkout's version implies ${tag}` };
  }
  return { resume: true, tag: journal.tag, reason: `resuming ${journal.tag} at ${headSha.slice(0, 8)}` };
}

/**
 * A cleanup-only invocation is intentionally independent of publication's
 * completed status. It can never fall through to starting a new release.
 * @param {ReleaseJournal | null} journal
 * @param {{repoSlug: string, tag: string, headSha: string|null, tagSha: string|null}} current
 */
export function planLandingCleanupRetry(journal, { repoSlug, tag, headSha, tagSha }) {
  const pushed = journal?.phases?.["tag+release"];
  if (!journal || journal.preparedCiRun || journal.repo !== repoSlug ||
      !headSha || journal.commit !== headSha || tagSha !== headSha || journal.tag !== tag ||
      !pushed || typeof pushed !== "object" || !("tag" in pushed) || pushed.tag !== tag ||
      !("headSha" in pushed) || pushed.headSha !== headSha) {
    throw new Error("Cleanup retry requires the exact tagged release checkout and its non-prepared release journal. No release was started.");
  }
  return { done: Boolean(journal.phases?.["landing-cleanup"]), tag, headSha };
}

/** @param {ReleaseJournal | null} journal @param {string} fallbackBase */
function landingReceipt(journal, fallbackBase) {
  const saved = journal?.phases?.land;
  const land = saved && typeof saved === "object" ? saved : undefined;
  const prUrl = land && "pullRequest" in land && typeof land.pullRequest === "string" ? land.pullRequest : "";
  const defaultBranch = land && "defaultBranch" in land && typeof land.defaultBranch === "string" &&
    land.defaultBranch ? land.defaultBranch : fallbackBase;
  return { prUrl, defaultBranch };
}

const retryCleanupCommand = "node scripts/release-and-publish.mjs patch --retry-landing-cleanup";

/** After publishing has been checkpointed, set the separate cleanup outcome. */
function recordReleaseLandingCleanup({ cwd, repoSlug, remote, branch, defaultBranch, sha, prUrl }) {
  const cleaned = finishReleaseLandingCleanup({ cwd, repoSlug, remote, branch, defaultBranch, sha, prUrl });
  if (cleaned.prUrl && cleaned.prUrl !== prUrl) {
    recordReleasePhase(repoRoot, "land", { pullRequest: cleaned.prUrl, defaultBranch });
  }
  if (cleaned.done) {
    recordReleasePhase(repoRoot, "landing-cleanup", { branch });
  } else {
    recordReleasePhase(repoRoot, "landing-cleanup-pending", { branch, reason: cleaned.reason, retry: retryCleanupCommand });
    console.log("[release] Landing-branch cleanup is separate from publication. To retry from this release checkout: " + retryCleanupCommand);
  }
  return cleaned.done;
}

/** @param {ReleaseJournal | null} journal @param {boolean} publishPrepared @param {boolean} resumes */
export function assertPreparedReleaseMode(journal, publishPrepared, resumes) {
  if ((!publishPrepared && journal?.preparedCiRun && !journal.phases?.["reinstall+smoke"]) ||
      (publishPrepared && resumes && !journal?.preparedCiRun)) {
    throw new Error("Cannot resume this release in a different mode. Retry with the original release command.");
  }
}

/** Does the GitHub Release for `tag` already exist? Idempotence guard — never recreate. */
function releaseExists(repoSlug, tag) {
  const result = spawnSync("gh", ["release", "view", tag, "--repo", repoSlug], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  return !result.error && result.status === 0;
}

/**
 * The FINISH half of the pipeline: what used to be agent prose in
 * `.claude/skills/ship/SKILL.md` §5 — reinstall the global bin, finish the
 * postinstall npm defers on a `-g` install, and smoke both binaries. It ran only
 * because a host remembered to run it, which is the host-discretion shape the
 * auditor-agnostic rule bans; a release that stopped at registry visibility
 * shipped a package nobody had installed or executed.
 *
 * `--allow-scripts` is passed so npm 12+ runs our postinstall, and the deferred
 * case is then VERIFIED rather than trusted: the installed slash commands are
 * the postinstall's observable effect, so a missing one re-runs the global
 * package's own postinstall explicitly and a still-missing one refuses.
 */
/** @param {string} npm @param {string} packageName @param {string} version */
async function finishGlobalInstall(npm, packageName, version) {
  const globalRoot = run(npm, ["root", "-g"], { capture: true }).stdout.trim();
  const globalPrefix = run(npm, ["prefix", "-g"], { capture: true }).stdout.trim();
  // `--allow-scripts=<pkg>` is npm 12+'s per-package approval for the install
  // lifecycle scripts; older npm ignores the unknown config and runs them.
  run(npm, ["install", "-g", `--allow-scripts=${packageName}`, `${packageName}@${version}`]);

  const globalPackageRoot = join(globalRoot, packageName);
  const deployedCommands = ["audit-code", "remediate-code"].map((name) =>
    join(homedir(), ".claude", "commands", `${name}.md`),
  );
  if (!deployedCommands.every((path) => existsSync(path))) {
    const postinstall = join(globalPackageRoot, "scripts", "postinstall.mjs");
    if (existsSync(postinstall)) {
      console.log(
        "[release] npm deferred the global postinstall (host assets not deployed) — running the " +
          `installed package's own postinstall: ${postinstall}`,
      );
      run(process.execPath, [postinstall]);
    }
  }
  const stillMissing = deployedCommands.filter((path) => !existsSync(path));
  if (stillMissing.length > 0) {
    throw new Error(
      `Global reinstall finished but the host assets were not deployed: ${stillMissing.join(", ")}. ` +
        `Run \`node ${join(globalPackageRoot, "scripts", "postinstall.mjs")}\` and retry; the slash ` +
        "commands are what a consumer actually invokes.",
    );
  }

  // Exercise the GLOBAL shims, not package entry paths. A silent no-op can exit
  // zero, so require the exact release version and the CLI's own usage line.
  // resolveSpawn preserves Windows .cmd support as well as POSIX symlink coverage.
  for (const bin of ["audit-code", "remediate-code"]) {
    for (const flag of ["--version", "--help"]) {
      const globalBin = join(globalPrefix, ...(process.platform === "win32" ? [] : ["bin"]), commandName(bin));
      const resolved = resolveSpawn(globalBin, [flag]);
      const result = spawnSync(resolved.command, resolved.args, {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      if (result.error || (result.status ?? 1) !== 0) {
        throw new Error(
          `\`${bin} ${flag}\` failed after the global reinstall (` +
            `${result.error?.message ?? `exit ${result.status}`}). Check the installed shim and package.`,
        );
      }
      const output = result.stdout.trim();
      const valid = flag === "--version"
        ? output === version
        : new RegExp(`^Usage: .*\\b${bin}\\b`, "m").test(output);
      if (!valid) {
        throw new Error(`\`${bin} ${flag}\` returned unexpected output after the global reinstall: ${JSON.stringify(output)}`);
      }
      console.log(`[release] global smoke ok: ${bin} ${flag}${flag === "--version" ? ` ${output}` : ""}`);
    }
  }
}

export async function main() {
  if (retryLandingCleanup && (process.argv.length !== 4 || process.argv[3] !== "--retry-landing-cleanup")) {
    throw new Error("Use " + retryCleanupCommand + " by itself.");
  }
  if ((prepareOnly && (publishPrepared || noWait)) ||
      ((prepareOnly || publishPrepared) && (bumpOnly || skipCiGreen)) ||
      (publishPrepared && !/^\d+\.\d+\.\d+$/.test(preparedVersion ?? ""))) {
    throw new Error("Use --prepare alone, or --publish-prepared <version> [--no-wait]. Prepared releases cannot bypass CI.");
  }
  if (dryRun) return runRelease();
  const releaseWriter = claimReleaseWriter();
  try {
    return await runRelease();
  } finally {
    releaseWriter();
  }
}

async function runRelease() {
  const npm = commandName("npm");
  const repoSlug = getRepoSlug();
  const packageBefore = readPackageJson();

  console.log(`[release] repository: ${repoSlug}`);
  console.log(`[release] package: ${packageBefore.name}@${packageBefore.version}`);

  if (dryRun) {
    if (prepareOnly || publishPrepared) {
      console.log(prepareOnly
        ? `[release] --dry-run: would stage the ${bump} version bump without committing or tagging.`
        : `[release] --dry-run: would verify the exact protected default-branch tip for ${preparedVersion}, then tag and publish without a new PR.`);
      return;
    }
    console.log(`[release] --dry-run: would bump ${bump}, tag v<next>, push, GitHub Release, await publish.`);
    console.log(
      "[release] --dry-run: would verify GitHub Actions has a completed, successful CI run on " +
        "HEAD (git rev-parse HEAD) before tagging" +
        (skipCiGreen ? " — --skip-ci-green is set, so this check would be bypassed." : "."),
    );
    return;
  }

  // Phase timing for the local orchestration half of the release. The CI half is
  // profiled separately from the publish run's job/step API (summarizeCiTiming).
  const phases = [];
  const runPhase = async (label, fn) => {
    const start = performance.now();
    try {
      return await fn();
    } finally {
      const ms = performance.now() - start;
      phases.push({ label, ms });
      console.log(`[profile:release] ${label}: ${toSeconds(ms)}s`);
    }
  };

  ensureCleanWorktree();
  let journal = readReleaseJournal(repoRoot);
  if (journal && (Object.hasOwn(journal, "repo") || Object.hasOwn(journal, "preTagCiSkipped")) && journal.repo !== repoSlug) {
    throw new Error("Cannot resume release: the finalized journal names a different or missing repository.");
  }

  if (retryLandingCleanup) {
    const tag = "v" + packageBefore.version;
    const cleanup = planLandingCleanupRetry(journal, {
      repoSlug, tag, headSha: tryGitSha("HEAD"), tagSha: tryGitSha("refs/tags/" + tag + "^{commit}"),
    });
    if (cleanup.done) {
      console.log("[release] Landing cleanup is already recorded as complete for " + tag + ".");
      return;
    }
    const remote = getRemoteName();
    verifyReleasePushDestination(repoSlug, remote);
    const binding = landingReceipt(journal, "");
    const done = recordReleaseLandingCleanup({
      cwd: repoRoot, repoSlug, remote, branch: "release/" + tag, sha: cleanup.headSha,
      ...binding, defaultBranch: binding.defaultBranch || getDefaultBranch(),
    });
    if (!done) process.exitCode = 75;
    return;
  }

  if ((prepareOnly || publishPrepared) && journal?.intent) {
    throw new Error("Cannot use the prepared release path while a legacy release intent is pending.");
  }
  if (prepareOnly) {
    if (journal && !journal.phases?.["reinstall+smoke"]) {
      throw new Error("Cannot prepare a new version while a release is pending in this worktree.");
    }
    run(npm, ["version", bump, "--no-git-tag-version", "--ignore-scripts"]);
    run("git", ["add", "package.json", "package-lock.json"]);
    const { version } = readPackageJson();
    console.log(`[release] staged ${version}; land it with the fixes through the normal protected PR, with final commit subject "release: prepare v${version}". No tag was created.`);
    return;
  }

  if (publishPrepared) {
    const lock = JSON.parse(readFileSync(resolve(repoRoot, "package-lock.json"), "utf8"));
    if (packageBefore.version !== preparedVersion || lock.version !== preparedVersion ||
        lock.packages?.[""]?.version !== preparedVersion) {
      throw new Error(`Prepared version ${preparedVersion} does not match package.json and package-lock.json.`);
    }
  }

  if (bumpOnly) {
    if (journal && (Object.hasOwn(journal, "intent") ||
        (journal.preparedCiRun && !journal.phases?.["reinstall+smoke"]))) {
      throw new Error("Cannot bump only while a full release intent is pending.");
    }
    console.log(`[release] bumping ${bump} version`);
    const { packageAfter, tag } = bumpVersionAndTag(npm);
    console.log(`[release] created ${tag} for ${packageAfter.name}@${packageAfter.version}.`);
    return;
  }

  // ── resumption: is this a CONTINUATION of an in-flight release? ────────────
  //
  // Decided from the journal before anything destructive runs. The observation
  // half is idempotent and always safe to re-enter; the bump is not, so a
  // resume skips it and re-verifies the refs it already produced instead of
  // re-deriving which phases happened by hand.
  // Pending intents name the checked base, then the staged tree produced by
  // npm. Finalized journals name the post-bump version and its exact commit.
  const headAtStart = tryGitSha("HEAD");
  if (publishPrepared) {
    const subject = run("git", ["show", "-s", "--format=%s", "HEAD"], { capture: true }).stdout.trim();
    const previous = runJson("git", ["show", "HEAD^1:package.json"]);
    if (subject !== `release: prepare v${preparedVersion}` ||
        !isPreparedVersionBump(previous?.version, preparedVersion ?? "", bump)) {
      throw new Error(`Prepared publishing requires a landed "release: prepare v${preparedVersion}" commit with a ${bump} version bump against its first parent.`);
    }
  }
  if (journal && Object.hasOwn(journal, "intent")) {
    const intent = journal.intent;
    if (!intent || typeof intent !== "object" || Array.isArray(intent)) throw new Error("Cannot resume release: invalid pending intent.");
    if (hasPreparedReleaseCommit(intent, { repoSlug, head: headAtStart, version: packageBefore.version })) {
      if (!headAtStart || !intent.prepared) throw new Error("Cannot resume release: missing prepared commit identity.");
      const { tag, version } = intent.prepared;
      verifyReleasePushDestination(repoSlug, getRemoteName());
      ensurePreparedLocalTag(tag, headAtStart);
      journal = checkpointReleaseCommit(repoRoot, { repo: repoSlug, tag, version, commit: headAtStart, preTagCiSkipped: intent.skipped });
    }
  }
  const resume = planReleaseResume(journal, {
    tag: `v${packageBefore.version}`,
    headSha: headAtStart,
  });
  assertPreparedReleaseMode(journal, publishPrepared, resume.resume);
  if (publishPrepared && !resume.resume && journal && !journal.phases?.["reinstall+smoke"]) {
    throw new Error("Cannot begin a prepared release while a different release is pending in this worktree.");
  }

  // A fresh release must start from the remote default branch (ensureMainBranch).
  // A RESUME continues the journal's own bump commit, which is not the remote
  // default while its landing is unfinished — so its gate is the recorded tag
  // naming HEAD, checked below, not the branch gate a fresh release passes.
  const releaseGate = publishPrepared ? null : resume.resume
    ? { branch: run("git", ["branch", "--show-current"], { capture: true }).stdout.trim(), defaultBranch: getDefaultBranch(), reason: "resume" }
    : ensureMainBranch();
  const published = resume.resume && Boolean(journal?.phases?.["tag+release"]);
  let ciGate;
  let preparedTagAlreadyPushed = false;

  if (resume.resume) {
    if (journal?.preTagCiSkipped && !skipCiGreen) {
      throw new Error("Cannot resume release: the version commit was prepared with --skip-ci-green, which this invocation did not select.");
    }
    if (publishPrepared && !published && headAtStart && resume.tag) {
      const remote = getRemoteName();
      verifyReleasePushDestination(repoSlug, remote);
      preparedTagAlreadyPushed = inspectPreparedRemoteTag(remote, resume.tag, headAtStart);
      if (preparedTagAlreadyPushed && journal?.preparedTagSha !== tryGitSha(`refs/tags/${resume.tag}`)) {
        throw new Error("Cannot finish a pushed prepared release without its checkpointed tag object.");
      }
      await runPhase("pre-tag-gate(prepared-ci)", () =>
        qualifyPreparedHead(repoSlug, headAtStart, preparedTagAlreadyPushed ? resume.tag : undefined));
      ensureCleanWorktree();
      if (tryGitSha("HEAD") !== headAtStart) throw new Error("Prepared release HEAD changed; refusing to tag or push.");
      ensurePreparedLocalTag(resume.tag, headAtStart);
    }
    if (tryGitSha(`${resume.tag}^{commit}`) !== headAtStart) {
      throw new Error(`Cannot resume ${resume.tag}: its local tag is missing or does not name the recorded release commit. Restore the recorded tag before retrying; no new release was started.`);
    }
    console.log(
      `[release] ${resume.reason} — skipping the pre-tag gate and the bump (both already ran)` +
        (published ? "." : "; the landing and the tag push did not finish, so they run again (both are idempotent)."),
    );
  } else if (!publishPrepared) {
    // The pre-tag gate runs the WHOLE non-test gate, because a tag is the one thing
    // this script does that cannot be taken back cheaply: once `vX.Y.Z` exists and the
    // GitHub Release is created, a CI failure costs a delete + cleanup-tag + forward-bump.
    //
    // It was `npm run check` (typecheck) alone, justified by "the /ship preflight already
    // ran it locally" — but the preflight is deliberately a fast SUBSET and never runs
    // verify:checks, so nothing linted before the tag. v0.39.7 was tagged and released
    // with five eslint errors and had to be deleted; `tsc` cannot see an unused
    // destructured binding or a newly-dead import, which is exactly what a refactor
    // leaves. The vitest suite stays in CI (sharded, parallel) — this adds the ~27
    // non-test gates, not minutes of tests, and it fails BEFORE the tag exists.
    console.log("[release] checking pre-tag CI-green gate");
    ciGate = await runPhase("pre-tag-gate(ci-green)", () => ensureCiGreenOnHeadSha(repoSlug));

    console.log("[release] running local pre-tag gate (verify:checks)");
    await runPhase("pre-tag-gate(verify:checks)", () => run(npm, ["run", "verify:checks"]));
  }

  const remoteName = getRemoteName();
  let packageAfter = packageBefore;
  let tag = `v${packageBefore.version}`;
  let headSha = null;
  let tagPushedAtMs = Date.now();

  if (resume.resume) {
    tag = /** @type {string} */ (resume.tag);
    packageAfter = readPackageJson();
  } else if (publishPrepared) {
    if (!headAtStart) throw new Error("Cannot resolve prepared release HEAD.");
    verifyReleasePushDestination(repoSlug, remoteName);
    const ciRun = await runPhase("pre-tag-gate(prepared-ci)", () => qualifyPreparedHead(repoSlug, headAtStart));
    ensureCleanWorktree();
    if (tryGitSha("HEAD") !== headAtStart || readPackageJson().version !== packageBefore.version) {
      throw new Error("Prepared release HEAD or version changed; refusing to tag or push.");
    }
    if (tryGitSha(`refs/tags/${tag}`) !== null ||
        run("git", ["ls-remote", "--tags", remoteName, `refs/tags/${tag}`], { capture: true }).stdout.trim()) {
      throw new Error(`Cannot start prepared release ${tag}: the local or remote tag already exists.`);
    }
    // Checkpoint before creating the local tag: a stop between these two
    // operations can re-qualify and continue without a new bump or landing.
    journal = checkpointReleaseCommit(repoRoot, {
      repo: repoSlug, tag, version: packageBefore.version, commit: headAtStart,
      preTagCiSkipped: false, preparedCiRun: ciRun,
    });
    ensurePreparedLocalTag(tag, headAtStart);
  } else {
    if (!headAtStart || ciGate?.headSha !== headAtStart || tryGitSha("HEAD") !== headAtStart || readPackageJson().version !== packageBefore.version) {
      throw new Error("The verified release base changed before version preparation. No new release was started.");
    }
    ensureCleanWorktree();
    verifyReleasePushDestination(repoSlug, remoteName);
    /** @type {ReleaseIntent} */
    const intent = { repo: repoSlug, base: headAtStart, previousVersion: packageBefore.version, bump, skipped: skipCiGreen };
    const pendingJournal = { schema: "release-journal/v1alpha1", intent };
    writeReleaseJournal(repoRoot, pendingJournal);
    console.log(`[release] bumping ${bump} version`);
    const bumped = await runPhase("bump+tag", () => bumpVersionAndTag(npm, ({ tag, version }) => {
      const staged = run("git", ["diff", "--cached", "--name-only"], { capture: true }).stdout.trim().split(/\r?\n/).sort();
      if (version === intent.previousVersion || staged.join("\n") !== "package-lock.json\npackage.json" || tryGitSha(`refs/tags/${tag}`) !== null) {
        throw new Error("Cannot commit prepared release: unexpected staged paths or a local tag already exists.");
      }
      const tree = run("git", ["write-tree"], { capture: true }).stdout.trim();
      if (!tree) throw new Error("Cannot prepare release: staged tree is unavailable.");
      intent.prepared = { tree, tag, version };
      writeReleaseJournal(repoRoot, pendingJournal);
    }));
    packageAfter = bumped.packageAfter;
    tag = bumped.tag;
    const commit = tryGitSha("HEAD");
    ensureCleanWorktree();
    if (!commit || !hasPreparedReleaseCommit(intent, { repoSlug, head: commit, version: packageAfter.version })) {
      throw new Error("Cannot release: the prepared commit is unavailable.");
    }
    ensurePreparedLocalTag(tag, commit);
    journal = checkpointReleaseCommit(repoRoot, { repo: repoSlug, tag, version: packageAfter.version, commit, preTagCiSkipped: intent.skipped });
  }

  // Resolve the tag commit SHA so the publish-run waiter can key on run identity
  // (head_sha) rather than the reusable display name. Degrade to timestamp-only
  // selection if rev-parse fails.
  headSha = tryGitSha(`${tag}^{commit}`);
  const journalBoundCommit = journal?.repo ? journal.commit : undefined;
  if (journal?.repo) verifyReleasePushDestination(repoSlug, remoteName);
  if (journalBoundCommit && headSha !== journalBoundCommit) {
    throw new Error(`Cannot release ${tag}: its tag no longer names the prepared release commit.`);
  }
  if (headSha === null) {
    console.log(`[release] could not resolve tag commit SHA for ${tag}; falling back to timestamp-only run selection.`);
  }

  const landingBranch = `release/${tag}`;
  const landing = landingReceipt(journal, releaseGate?.defaultBranch ?? "");
  let prUrl = landing.prUrl;
  if (published) {
    // The ORIGINAL push instant, not "now". `selectReleaseRun` falls back to a
    // freshness gate on `created_at > tagPushedAtMs - skew` when the run cannot be
    // keyed by SHA; stamped at resume time it would reject the very run the resume
    // is here to observe. The journal recorded it when the tag was pushed.
    const recordedPush = journal?.phases?.["tag+release"];
    const recordedMs =
      recordedPush && typeof recordedPush === "object" && "tagPushedAtMs" in recordedPush
        ? Number(recordedPush.tagPushedAtMs)
        : Number.NaN;
    tagPushedAtMs = Number.isFinite(recordedMs) ? recordedMs : Date.now();
  } else {
    // Branch protection binds admins, so the bump commit cannot be pushed onto
    // the default branch directly: it lands through a pull request whose
    // required checks run on this exact commit, which keeps the local tag valid.
    // A resume after a failed landing simply runs it again; a resume after a
    // landing that succeeded (the tag push or the release failed) skips it.
    const recordedLand = resume.resume || publishPrepared ? journal?.phases?.land : undefined;
    if (recordedLand) {
      console.log(`[release] ${tag} already landed (${prUrl || "recorded"}) — skipping the landing.`);
    } else {
      if (!releaseGate) throw new Error("Prepared release must already be on the default branch; no release PR will be created.");
      const bumpSha = journalBoundCommit ?? tryGitSha("HEAD");
      if (bumpSha === null) throw new Error(`Cannot land ${tag}: HEAD does not resolve to a commit. Nothing was pushed.`);
      console.log(`[release] landing ${tag} on ${remoteName}/${releaseGate.defaultBranch} through a pull request`);
      const landed = await runPhase("land", () =>
        landThroughPullRequest({
          cwd: repoRoot,
          repoSlug,
          remote: remoteName,
          sha: bumpSha,
          branch: landingBranch,
          defaultBranch: releaseGate.defaultBranch,
          title: `release: ${tag}`,
          body: `Version bump for ${tag}, landed by scripts/release-and-publish.mjs.`,
          waitMs: ciInFlightWaitMs,
          pollMs: pollIntervalMs,
        }),
      );
      prUrl = landed.prUrl;
      recordReleasePhase(repoRoot, "land", { pullRequest: prUrl, defaultBranch: releaseGate.defaultBranch });
    }

    // Capture the push instant immediately BEFORE pushing the tag: any genuine
    // publish run is created at or after this moment, so it gates out stale
    // same-name runs from an earlier reverted release of the same version.
    tagPushedAtMs = Date.now();
    await runPhase("push+release", () => {
      // Exactly-once, by INSPECTION rather than by retry: a tag/release pair that
      // already exists is left alone (a re-create is the one unrecoverable-cheaply
      // mistake here — `gh release create` on an existing tag fails, and a retry
      // loop around it would re-upload assets). Every other phase is idempotent.
      if (publishPrepared) {
        if (!headSha || tryGitSha(`refs/tags/${tag}^{commit}`) !== headSha || tryGitSha("HEAD") !== headSha) {
          throw new Error("Prepared release tag or HEAD changed; refusing to push.");
        }
        requireProtectedDefaultTip(repoSlug, headSha, preparedTagAlreadyPushed);
        const localTagSha = tryGitSha(`refs/tags/${tag}`);
        if (!journal || !localTagSha || (journal.preparedTagSha && journal.preparedTagSha !== localTagSha)) {
          throw new Error("Prepared local tag disappeared or changed before publication.");
        }
        if (!preparedTagAlreadyPushed) {
          // Unlike the best-effort phase log, the exact pushed tag object
          // must survive an interruption after the push but before release creation.
          journal.preparedTagSha = localTagSha;
          writeReleaseJournal(repoRoot, journal);
          console.log(`[release] pushing tag ${tag}`);
          run("git", ["push", remoteName, `${localTagSha}:refs/tags/${tag}`]);
        }
        if (!inspectPreparedRemoteTag(remoteName, tag, headSha)) {
          throw new Error("Prepared remote tag is missing; refusing to create a release.");
        }
      } else {
        console.log(`[release] pushing tag ${tag}`);
        run("git", ["push", remoteName, tag]);
      }
      if (releaseExists(repoSlug, tag)) {
        console.log(`[release] GitHub Release ${tag} already exists — leaving it untouched.`);
      } else {
        console.log(`[release] creating GitHub Release ${tag}`);
        run("gh", ["release", "create", tag, "--repo", repoSlug, "--title", tag, "--generate-notes",
          ...(publishPrepared ? ["--verify-tag"] : [])]);
      }
    });
    recordReleasePhase(repoRoot, "tag+release", { tag, headSha, tagPushedAtMs });

  }

  // Both normal and resumed releases reach this idempotent cleanup after the
  // tag/release checkpoint. Prepared publishing never owns a landing branch.
  if (!publishPrepared && !journal?.phases?.["landing-cleanup"]) {
    recordReleaseLandingCleanup({
      cwd: repoRoot, repoSlug, remote: remoteName, branch: landingBranch,
      defaultBranch: landing.defaultBranch, sha: headSha, prUrl,
    });
  }

  const releaseMeta = { version: packageAfter.version, tag };

  if (noWait) {
    console.log(
      `[release] --no-wait: GitHub Release ${tag} created; publish-package CI will publish ` +
        `${packageAfter.name}@${packageAfter.version} asynchronously. ` +
        `Check the matching publish-package run for registry integrity and dist-tag confirmation.`,
    );
    writeProfileLedger("release", phases, { ...releaseMeta, mode: "no-wait" });
    return;
  }

  console.log(`[release] waiting for publish-package release run for ${tag}`);
  const runEntry = await runPhase("await-run-detect", () =>
    waitForReleaseRun(repoSlug, tag, { tagPushedAtMs, headSha }),
  );
  console.log(`[release] publish run detected: ${runEntry.html_url}`);
  recordReleasePhase(repoRoot, "await-run-detect", { runId: runEntry.id, htmlUrl: runEntry.html_url });

  const observation = await runPhase("await-ci-complete", () =>
    waitForRunCompletion(repoSlug, runEntry.id, {
      packageName: packageAfter.name,
      packageVersion: packageAfter.version,
    }),
  );
  if (observation.kind === "pending") {
    recordReleasePhase(repoRoot, "await-ci-pending", { runId: runEntry.id, htmlUrl: observation.runUrl, lastStatus: observation.lastStatus });
    console.log(`[release] Publication still pending (last status: ${observation.lastStatus}): ${observation.runUrl}. Retry this command in the same checkout to resume observation; do not re-dispatch.`);
    writeProfileLedger("release", phases, { ...releaseMeta, mode: "publish-pending" });
    process.exitCode = 75; // EX_TEMPFAIL: observation can resume; publication was not verified.
    return;
  }
  const completedRun = observation.run;
  console.log(`[release] publish run completed: ${completedRun.html_url}`);
  recordReleasePhase(repoRoot, "await-ci-complete", { conclusion: completedRun.conclusion ?? "success" });

  // Profile the CI half from the completed run's job/step timings.
  summarizeCiTiming(repoSlug, runEntry, releaseMeta);

  console.log(`[release] waiting for ${packageAfter.name}@${packageAfter.version} on npm`);
  await runPhase("await-npm-propagation", () =>
    waitForRegistryVersion(packageAfter.name, packageAfter.version),
  );
  recordReleasePhase(repoRoot, "await-npm-propagation", { version: packageAfter.version });

  // ── the finish: reinstall + host assets + both binary smokes ───────────────
  await runPhase("reinstall+smoke", () => finishGlobalInstall(npm, packageAfter.name, packageAfter.version));
  recordReleasePhase(repoRoot, "reinstall+smoke", { packageName: packageAfter.name });

  writeProfileLedger("release", phases, releaseMeta);
  console.log(
    `[release] published ${packageAfter.name}@${packageAfter.version} successfully — registry, global ` +
      "reinstall, host assets and both binaries verified.",
  );
}

// Only run the release flow when invoked directly as the entry script. Importing
// this module (e.g. unit-testing the pure `selectReleaseRun`) must not execute
// `main()` — which would push/tag/publish.
const invokedDirectly =
  process.argv[1] != null &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  await main();
}
