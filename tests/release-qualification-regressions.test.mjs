
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { readPinDeclaration } from "../scripts/check-sites-pinned.mjs";
import { runBacklogCheck } from "../scripts/check-backlog.mjs";
import { reconcile } from "../scripts/check-guard-reach.mjs";
import { fetchReleaseRuns, planLandingCleanupRetry, selectReleaseRun, waitForRunCompletion } from "../scripts/release-and-publish.mjs";
import { finishReleaseLandingCleanup } from "../scripts/shared/landThroughPullRequest.mjs";
import { resolveSmokeTarball } from "../scripts/shared/smoke-tarball.mjs";
import { trackedRepositoryPaths } from "../scripts/shared/tracked-repository-paths.mjs";
import { verifyReleaseSource } from "../scripts/shared/verify-release-source.mjs";

const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
function fixture(t) {
  const tmp = resolve(tmpdir());
  const root = mkdtempSync(join(tmp, "audit-release-qualification-"));
  t.after(() => {
    assert.equal(dirname(resolve(root)), tmp);
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}
function git(cwd, args, input) {
  const result = spawnSync("git", args, { cwd, input, encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return result.stdout.trim();
}
function initGit(t) {
  const cwd = fixture(t);
  git(cwd, ["init", "-q"]);
  git(cwd, ["config", "user.email", "release-fixture@example.invalid"]);
  git(cwd, ["config", "user.name", "Release Fixture"]);
  return cwd;
}

test("#24 a release is refused when its tag names a different version at the qualified commit", () => {
  const sha = "a".repeat(40);
  const git = args => {
    assert.equal(args[0], "--no-replace-objects");
    const cmd = args.slice(1);
    if (cmd[0] === "rev-parse") return ok(cmd[1] === "--is-shallow-repository" ? "false" : sha);
    if (cmd[0] === "show") {
      assert.deepEqual(cmd, ["show", sha + ":package.json"]);
      return ok('{"version":"1.2.3"}');
    }
    return ok();
  };
  const settings = { eventSha: sha, eventName: "release", defaultBranch: "main", dryRun: false };
  assert.equal(verifyReleaseSource({ ...settings, ref: "refs/tags/v1.2.3", releaseTag: "v1.2.3" }, git), sha);
  assert.throws(() => verifyReleaseSource({ ...settings, ref: "refs/tags/v1.2.4", releaseTag: "v1.2.4" }, git), /tag does not match package.json version/);
  assert.equal(verifyReleaseSource({ ...settings, eventName: "workflow_dispatch", ref: "refs/heads/example", releaseTag: "", dryRun: true },
    args => { assert.notEqual(args[1], "show", "manual dry run is not version-bound to a tag"); return git(args); }), sha);
});

test("#21 standalone attestation cannot attest an unresolved index but still accepts an explicit tree", t => {
  const cwd = initGit(t);
  const rel = "docs/sample.txt";
  mkdirSync(join(cwd, "docs"));
  writeFileSync(join(cwd, rel), "baseline\n");
  git(cwd, ["add", "--", rel]);
  git(cwd, ["commit", "-qm", "fixture"]);
  const run = args => spawnSync(process.execPath,
    [fileURLToPath(new URL("../scripts/check-loop-core-attestations.mjs", import.meta.url)), ...args],
    { cwd, encoding: "utf8", windowsHide: true });
  assert.equal(run([]).status, 0);
  const old = git(cwd, ["rev-parse", ":" + rel]);
  const newBlob = git(cwd, ["hash-object", "-w", "--stdin"], "different stage\n");
  git(cwd, ["update-index", "--index-info"], [
    "0 " + "0".repeat(old.length) + "\t" + rel,
    "100644 " + old + " 1\t" + rel,
    "100644 " + old + " 2\t" + rel,
    "100644 " + newBlob + " 3\t" + rel,
    "",
  ].join("\n"));
  const refused = run([]);
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /unresolved index.*no verdict/);
  assert.equal(run(["--rev", "HEAD"]).status, 0);
});

test("#42 modifying inherited compiler settings invalidates the smoke tarball cache", t => {
  const root = fixture(t);
  const repoRoot = join(root, "repo");
  const cacheDir = join(root, "cache");
  mkdirSync(repoRoot);
  writeFileSync(join(repoRoot, "package.json"), '{"version":"1.2.3"}');
  writeFileSync(join(repoRoot, "tsconfig.json"), '{"extends":"./tsconfig.base.json"}');
  const base = join(repoRoot, "tsconfig.base.json");
  writeFileSync(base, '{"compilerOptions":{"removeComments":false}}');
  for (const f of ["package.json", "tsconfig.json", "tsconfig.base.json"]) {
    utimesSync(join(repoRoot, f), 1_000, 1_000);
  }
  let packs = 0;
  const pack = () => {
    const filename = "fixture.tgz";
    const tarballPath = join(cacheDir, filename);
    writeFileSync(tarballPath, "pack receipt " + ++packs);
    utimesSync(tarballPath, 2_000 + 1_000 * (packs - 1), 2_000 + 1_000 * (packs - 1));
    return { tarballPath, metadata: { filename, files: [] } };
  };
  const options = { repoRoot, cacheDir, pack };
  assert.equal(resolveSmokeTarball(options).packed, true);
  assert.equal(resolveSmokeTarball(options).packed, false);
  writeFileSync(base, '{"compilerOptions":{"removeComments":true}}');
  utimesSync(base, 2_500, 2_500);
  assert.equal(resolveSmokeTarball(options).packed, true);
  assert.equal(packs, 2);
});

test("#11 discover a specific release without listing historic releases; validate bounded pagination", () => {
  const headSha = "e".repeat(40);
  const created_at = "2026-12-04T20:01:00.000Z";
  const rows = Array.from({ length: 101 }, (_, i) => ({ id: i + 1, run_number: i + 1, created_at, head_sha: headSha, head_branch: "v1.2.3" }));
  for (const options of [{ headSha }, { headSha: null, tagPushedAtMs: Date.parse(created_at) }]) {
    const observedPages = [];
    const query = (cmd, [verb, url]) => {
      assert.equal(cmd, "gh");
      assert.equal(verb, "api");
      const parsed = new URL(url, "https://api.github.com/");
      const q = parsed.searchParams;
      assert.equal(q.get("event"), "release");
      assert.equal(q.get("head_sha"), options.headSha ?? null);
      assert.equal(q.get("created"), options.headSha ? null : ">=2026-12-04T20:00:55.000Z");
      const page = Number(q.get("page"));
      observedPages.push(page);
      return { total_count: rows.length, workflow_runs: rows.slice((page - 1) * 100, page * 100) };
    };
    const result = fetchReleaseRuns("X/Y", Date.now() + 5000, options, query);
    assert.deepEqual(observedPages, [1, 2]);
    assert.equal(selectReleaseRun(result, { ...options, tag: "v1.2.3" }).id, 101);
  }
  assert.throws(() => fetchReleaseRuns("X/Y", Date.now() + 5000, { headSha },
    () => ({ total_count: 100, workflow_runs: rows.slice(0, 99) })), /incomplete page/);
});

test("#47 a still-running publish is pending at the observer deadline, not failed or complete", async () => {
  let time = 0;
  const options = { now: () => time, pause: async ms => { time += ms; }, timeoutMs: 5,
    query: (_cmd, args) => {
      assert.equal(args.at(-1), "repos/X/Y/actions/runs/914");
      return { id: 914, status: "in_progress" };
    },
  };
  assert.deepEqual(await waitForRunCompletion("X/Y", 914, options), {
    kind: "pending", runUrl: "https://github.com/X/Y/actions/runs/914", lastStatus: "in_progress",
  });
  const success = { id: 914, status: "completed", conclusion: "success" };
  assert.deepEqual(await waitForRunCompletion("X/Y", 914, { ...options, query: () => success }), { kind: "completed", run: success });
  await assert.rejects(() => waitForRunCompletion("X/Y", 914, { ...options,
    query: () => ({ ...success, conclusion: "failure" }),
  }), /failed with conclusion/);
});

test("#46 exact landing PR tuple is required even for a recorded URL, and OPEN defers once", () => {
  const sha = "b".repeat(40);
  const branch = "release/v1.2.3";
  const ref = "refs/heads/" + branch;
  const prUrl = "https://github.com/X/Y/pull/61";
  for (const recorded of [prUrl, ""]) {
    let mismatch = {};
    let removed = false;
    let prState = "OPEN";
    const ops = [];
    const runCommand = (command, args) => {
      ops.push(args[0] + ":" + args[1]);
      if (command === "git" && args[0] === "ls-remote") {
        if (removed) return { ...ok(), status: 2 };
        return ok(sha + "\t" + ref + "\n");
      }
      if (command === "gh") {
        assert.match(args.at(-1), /headRefOid,headRefName,baseRefName/);
        const row = { url: prUrl, state: prState, isCrossRepository: false,
          headRefOid: sha, headRefName: branch, baseRefName: "main", ...mismatch };
        return ok(JSON.stringify(args[1] === "list" ? [row] : row));
      }
      assert.equal(command, "git");
      assert.deepEqual(args, ["push", "--force-with-lease=" + ref + ":" + sha, "origin", ":" + ref]);
      removed = true;
      return ok();
    };
    const options = { cwd: ".", repoSlug: "X/Y", remote: "origin", branch, defaultBranch: "main",
      sha, prUrl: recorded, runCommand, log: () => {} };
    for (mismatch of [{ headRefOid: "c".repeat(40) }, { headRefName: "unrelated" },
      { baseRefName: "dev" }, { isCrossRepository: true }]) {
      const rejected = finishReleaseLandingCleanup(options);
      assert.equal(rejected.done, false);
      assert.match(rejected.reason, /does not match|no uniquely identified/);
      assert.equal(removed, false);
    }
    mismatch = {};
    const beforeDeferred = ops.length;
    const pending = finishReleaseLandingCleanup(options);
    assert.equal(pending.done, false);
    assert.equal(pending.prUrl, prUrl);
    assert.match(pending.reason, /has not confirmed a merge/);
    assert.equal(ops.length - beforeDeferred, 2, "one branch probe and one PR probe; no polling or deletion");
    assert.equal(removed, false);
    prState = "MERGED";
    assert.deepEqual(finishReleaseLandingCleanup(options), { done: true, prUrl });
    assert.equal(removed, true);
    assert.equal(finishReleaseLandingCleanup(options).done, true);
    assert.equal(ops.filter(op => op.startsWith("push:")).length, 1);
  }
});

test("#46 cleanup-only retry stays available after a verified release is complete", () => {
  const headSha = "a".repeat(40);
  const tag = "v1.2.3";
  const current = { repoSlug: "X/Y", headSha, tag, tagSha: headSha };
  const journal = { repo: "X/Y", commit: headSha, tag, phases: {
    "tag+release": { tag, headSha },
    "reinstall+smoke": { packageName: "audit-tools" },
    "landing-cleanup-pending": { reason: "matching PR not yet merged" },
  }};
  assert.deepEqual(planLandingCleanupRetry(journal, current), { done: false, tag, headSha });
  assert.throws(() => planLandingCleanupRetry(journal, { ...current, tagSha: "b".repeat(40) }), /exact tagged release checkout/);
  assert.throws(() => planLandingCleanupRetry(journal, { ...current, repoSlug: "Z/Y" }), /exact tagged release checkout/);
  assert.throws(() => planLandingCleanupRetry({ ...journal, preparedCiRun: 424 }, current), /non-prepared release journal/);
  assert.equal(planLandingCleanupRetry({ ...journal, phases: {
    ...journal.phases, "landing-cleanup": { branch: "release/" + tag },
  } }, current).done, true);
});

test("#14 Git-backed reconciliation accepts exact non-ASCII tracked paths", async t => {
  const cwd = initGit(t);
  git(cwd, ["config", "core.quotePath", "true"]);
  const file = "src/ide\u00e9s.ts";
  mkdirSync(join(cwd, "src"));
  writeFileSync(join(cwd, file), "export {};\n");
  git(cwd, ["add", "--", file]);
  assert.notEqual(git(cwd, ["ls-files"]), file);
  const onDisk = trackedRepositoryPaths(cwd);
  assert.deepEqual(onDisk, [file]);
  assert.deepEqual(reconcile({ guards: [], reach: [
    { area: "unicode fixture", files: [file], guardedBy: "declared-gap", note: "fixture" },
  ], onDisk, packageScripts: {}, settingsHookCommands: [] }), []);
  const { tsImport } = await import("tsx/esm/api");
  const { reconcileContractSites } = await tsImport("../scripts/check-contract-sites.mjs", import.meta.url);
  const reads = [];
  assert.deepEqual(reconcileContractSites({
    tracked: onDisk, contractTypes: [], schemaProducers: {},
    readText: path => { reads.push(path); return readFileSync(join(cwd, path), "utf8"); },
  }), []);
  assert.deepEqual(reads, [file]);
});

test("#40 staged backlog checks the index, not ignored drafts or unstaged versions", t => {
  const cwd = initGit(t);
  const dir = join(cwd, "docs", "backlog");
  mkdirSync(dir, { recursive: true });
  const good = "# Backlog\n\n## Item\n\nSome text.\n";
  const bad = good + "See \x60src/test.ts:21\x60.\n";
  writeFileSync(join(cwd, ".gitignore"), "docs/backlog/local.md\n");
  writeFileSync(join(dir, "main.md"), good);
  git(cwd, ["add", "--", ".gitignore", "docs/backlog/main.md"]);
  git(cwd, ["commit", "-qm", "fixture"]);
  writeFileSync(join(dir, "local.md"), bad);
  writeFileSync(join(dir, "main.md"), bad);
  assert.equal(runBacklogCheck(cwd).diagnostics.some(d => d.check === "line-citation"), false);
  assert.equal(runBacklogCheck(cwd, { writeTime: true }).diagnostics.filter(d => d.check === "line-citation").length, 2);
  git(cwd, ["add", "--", "docs/backlog/main.md"]);
  const citations = runBacklogCheck(cwd).diagnostics.filter(d => d.check === "line-citation");
  assert.equal(citations.length, 1);
  assert.match(citations[0].message, /main\.md/);
});

test("changed-site declarations recognize CRLF without losing nearest preceding scope", () => {
  const lines = ["// sites-pinned: tests/one.test.mjs", "const before = 1;",
    "// sites-pinned: tests/two.test.mjs", "const after = 2;"];
  for (const ending of ["\n", "\r\n"]) {
    const source = lines.join(ending);
    assert.deepEqual(readPinDeclaration(source, 2)?.names, ["tests/one.test.mjs"]);
    assert.deepEqual(readPinDeclaration(source, 4)?.names, ["tests/two.test.mjs"]);
  }
});
