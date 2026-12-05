import fs from "node:fs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { CLOSEOUT_SECTIONS } from "../scripts/closeout-sections-data.mjs";
import { coverageStampPath, dispatchBoundedItems } from "../scripts/shared/lane-dispatch.mjs";
import { sessionsDir } from "../scripts/shared/sessionRegistry.mjs";
import { writeSuiteGreenStamp } from "../scripts/shared/suiteGreenStamp.mjs";
import { finishTriageRecord, UNVERIFIED_SHIPPED_VERDICT } from "../scripts/shared/triage-backlog.mjs";
import { worktreeTree } from "../scripts/shared/worktree-tree.mjs";
import { collectRoadmap } from "../scripts/shared/generate-handoff-roadmap.mjs";
import { INDEX_SOURCES, collectIndex, collectWatchRows } from "../scripts/shared/generate-backlog-index.mjs";

const localPath = relative => fileURLToPath(new URL(relative, import.meta.url));

function scratch(t) {
  const parent = fs.realpathSync(tmpdir());
  const root = fs.mkdtempSync(join(parent, "audit-maintainer-"));
  t.after(() => {
    assert.equal(dirname(fs.realpathSync(root)), parent);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function git(root, ...args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function fixtureGit(root) {
  git(root, "init", "-q");
  git(root, "config", "user.email", "fixture@example.test");
  git(root, "config", "user.name", "Fixture");
  git(root, "config", "commit.gpgsign", "false");
  git(root, "config", "core.hooksPath", join(root, "no-fixture-hooks"));
  fs.writeFileSync(join(root, ".gitignore"), ".claude/hooks/.state/\n");
  git(root, "add", ".gitignore");
  git(root, "commit", "-qm", "Starting checkout");
}

function cli(root, path, argv, opts = {}) {
  const result = spawnSync(process.execPath, [localPath(path), ...argv], {
    cwd: root, encoding: "utf8", windowsHide: true, ...opts,
  });
  assert.ifError(result.error);
  return result;
}

test("a failed result append retains a restart hold and stops admitting work", async t => {
  const root = scratch(t);
  const outPath = join(root, "results.jsonl");
  const admitted = [];
  const options = {
    items: [{ id: "unknown" }, { id: "next" }],
    outPath,
    concurrency: 1,
    callLane: async ({ id }) => {
      admitted.push(id);
      return id === "unknown" ? { raw: "", executionUnknown: { error: "No terminal reply" } } : { raw: "ok" };
    },
    buildRecord: ({ id }) => ({ id, verdict: "ok" }),
  };
  const original = fs.appendFileSync;
  const failed = t.mock.method(fs, "appendFileSync", (path, ...args) => {
    if (path === outPath) throw new Error("fixture result append failure");
    return original(path, ...args);
  });
  await assert.rejects(dispatchBoundedItems(options), /stopped; reconcile unknown/);
  failed.mock.restore();
  assert.deepEqual(admitted, ["unknown"]);
  assert.match(JSON.parse(fs.readFileSync(coverageStampPath(outPath), "utf8")).aborted, /fixture result append failure/);
  const resumed = await dispatchBoundedItems(options);
  assert.deepEqual(admitted, ["unknown", "next"]);
  assert.equal(resumed.stamp.unresolved_execution, 1);
  assert.equal(resumed.stamp.classified_total, 1);
  assert.deepEqual(resumed.records.map(row => row.id), ["next"]);
  assert.deepEqual(fs.readdirSync(outPath + ".in-flight").length, 1);
});

test("a good premise probe cannot hide an unresolved symbol-only sibling", t => {
  const root = scratch(t);
  fixtureGit(root);
  fs.mkdirSync(join(root, "src"));
  fs.writeFileSync(join(root, "src", "one.js"), "const present = 1;\nconst ambiguous = 1;\n");
  fs.writeFileSync(join(root, "src", "two.js"), "const ambiguous = 2;\n");
  git(root, "add", "src");
  git(root, "commit", "-qm", "Premise fixtures");
  const present = { file: "src/one.js", contains: "const present" };
  const base = { verdict: "already_shipped_or_stale", code_paths: [] };
  const control = finishTriageRecord({ ...base, premise_probes: [present] }, { root });
  assert.equal(control.premise, "holds");
  assert.equal(control.verdict, base.verdict);
  for (const symbol of ["ambiguous", "missing"]) {
    const unresolved = { symbol, contains: "other outstanding premise" };
    const result = finishTriageRecord({ ...base, premise_probes: [present, unresolved] }, { root });
    assert.equal(result.premise, "premise_unconfirmed");
    assert.equal(result.verdict, UNVERIFIED_SHIPPED_VERDICT);
    assert.deepEqual(result.premise_probes_unresolved.map(r => r.probe), [unresolved]);
  }
});

function closeoutInput() {
  return Object.fromEntries(CLOSEOUT_SECTIONS.map(({ id, required }) => [id, required ? ["Recorded confirmation"] : "none"]));
}
const render = "../scripts/render-closeout.mjs";
const receiptPath = (root, sid) => join(root, ".claude", "hooks", ".state", "closeout-render", sid + ".json");

test("closeout rejects non-string section input without leaving a render receipt", t => {
  const root = scratch(t);
  const env = { ...process.env, CLAUDE_PROJECT_DIR: root, CLAUDE_CODE_SESSION_ID: "malformed" };
  for (const value of [null, 0, true, { verification: "green" }, ["green", false]]) {
    const child = cli(root, render, ["--in", "-"], {
      env, input: JSON.stringify({ ...closeoutInput(), verification: value }),
    });
    assert.equal(child.status, 1, child.stderr);
    assert.match(child.stderr, /section "verification" must be a string or an array of strings/);
    assert.equal(child.stdout, "");
    assert.equal(fs.existsSync(receiptPath(root, "malformed")), false);
  }
  const valid = cli(root, render, ["--in", "-"], { env, input: JSON.stringify(closeoutInput()) });
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(JSON.parse(fs.readFileSync(receiptPath(root, "malformed"), "utf8")).disposition.cleanup, "none");
});

test("closeout checks and records the linked worktree, not the project checkout", t => {
  const temp = scratch(t);
  const main = join(temp, "main");
  const lap = join(temp, "lap");
  fs.mkdirSync(main);
  fixtureGit(main);
  const start = git(main, "rev-parse", "HEAD");
  git(main, "worktree", "add", "--detach", lap);
  fs.writeFileSync(join(lap, "lap.txt"), "new lap work\n");
  git(lap, "add", "lap.txt");
  git(lap, "commit", "-qm", "Only in the lap");
  const head = git(lap, "rev-parse", "HEAD");
  const tree = worktreeTree(lap);
  assert.ok(tree);
  assert.equal(writeSuiteGreenStamp(lap, tree), true);
  const result = cli(lap, render, ["--in", "-", "--start", start], {
    env: { ...process.env, CLAUDE_PROJECT_DIR: main, CLAUDE_CODE_SESSION_ID: "linked" },
    input: JSON.stringify(closeoutInput()),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Only in the lap/);
  const receipt = JSON.parse(fs.readFileSync(receiptPath(lap, "linked"), "utf8"));
  assert.equal(receipt.head, head);
  assert.equal(receipt.tree, tree);
  assert.equal(fs.existsSync(receiptPath(main, "linked")), false);
});

test("explicit self-registration refuses corrupt existing records and retains valid first writes", t => {
  const root = scratch(t);
  const entry = "../scripts/shared/sessionRegistry.mjs";
  const env = { ...process.env, CLAUDE_PROJECT_DIR: root };
  const dir = sessionsDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const malformed = join(dir, "broken.json");
  fs.writeFileSync(malformed, "{malformed");
  const corrupt = cli(root, entry, ["--register", "broken"], { env });
  assert.equal(corrupt.status, 1, corrupt.stderr);
  assert.match(corrupt.stderr, /corrupt or unreadable/);
  assert.equal(fs.readFileSync(malformed, "utf8"), "{malformed");
  const valid = cli(root, entry, ["--register", "valid"], { env });
  assert.equal(valid.status, 0, valid.stderr);
  const validPath = join(dir, "valid.json");
  const first = fs.readFileSync(validPath);
  const resume = cli(root, entry, ["--register", "valid"], { env });
  assert.equal(resume.status, 0, resume.stderr);
  assert.match(resume.stdout, /already registered/);
  assert.deepEqual(fs.readFileSync(validPath), first);
});

test("triage CLI rejects flags before opening an external lane", t => {
  const root = scratch(t);
  const result = cli(root, "../scripts/shared/triage-backlog.mjs", ["--not-a-triage-option"]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /unrecognized option/);
  assert.doesNotMatch(result.stderr, /coverage|preflight failed/);
});

test("roadmap scoped track errors report original document coordinates", () => {
  const scoped = ["# Backlog", "", "Intro", "", "## Open tracks", "", "**unterminated title", "",
    "## Forward tracks", "", "- **Valid title.**  Body", ""].join("\r\n");
  assert.throws(() => collectRoadmap(new Map([
    ["open-bugs.md", ""], ["deferred.md", ""], ["forward-tracks.md", scoped],
  ])), /docs\/backlog\/forward-tracks\.md:7: entry has an UNTERMINATED bold title/);
});

test("backlog index and watch matrix preserve scoped source locations", () => {
  const scoped = ["# Backlog", "", "Intro", "", "## Open tracks", "", "**Valid title.**  Body",
    "", "## Forward tracks", "", "- **Forward title.**  Body", ""].join("\n");
  const files = new Map(INDEX_SOURCES.map(({file}) => [file, file === "forward-tracks.md" ? scoped : ""]));
  const open = collectIndex(files).find(group => group.section === "Open tracks");
  assert.equal(open.items[0].line, 7);
  assert.deepEqual(collectWatchRows(files), []);
  files.set("forward-tracks.md", scoped.replace("**Valid title.**", "**unterminated title"));
  const original = /docs\/backlog\/forward-tracks\.md:7: entry has an UNTERMINATED bold title/;
  assert.throws(() => collectIndex(files), original);
  assert.throws(() => collectWatchRows(files), original);
});

test("default cleanup preview and real cleanup reject the same bad snapshot receipts", t => {
  const root = scratch(t);
  fixtureGit(root);
  const work = join(root, ".audit-tools", "audit");
  fs.mkdirSync(work, { recursive: true });
  const state = join(work, "audit_state.json");
  fs.writeFileSync(state, '{"status":"not_started"}');
  const snapshot = join(work, "run-snapshot.json");
  const acquiring = join(work, "run-snapshot-acquiring.json");
  const run = (dry) => {
    const result = spawnSync(process.execPath, [
      "--import", import.meta.resolve("tsx"), localPath("../src/audit/cli.ts"),
      "cleanup", "--root", root, ...(dry ? ["--dry-run"] : []),
    ], {
      cwd: localPath("../"),
      env: { ...process.env, TSX_TSCONFIG_PATH: localPath("../tsconfig.json") },
      encoding: "utf8", windowsHide: true,
    });
    assert.ifError(result.error);
    return { result, payload: JSON.parse(result.stdout) };
  };
  assert.equal(run(true).payload.action, "dry-run");
  fs.writeFileSync(snapshot, "{bad snapshot");
  for (const second of [false, true]) {
    if (second) fs.writeFileSync(acquiring, "{}");
    const preview = run(true);
    const actual = run(false);
    assert.equal(preview.result.status, 1, preview.result.stderr);
    assert.equal(actual.result.status, 1, actual.result.stderr);
    assert.equal(preview.payload.action, "refused");
    assert.equal(actual.payload.action, "refused");
    assert.equal(preview.payload.reason, actual.payload.reason);
    assert.match(preview.payload.reason, /snapshot/i);
    assert.equal(fs.readFileSync(state, "utf8"), '{"status":"not_started"}');
    assert.equal(fs.readFileSync(snapshot, "utf8"), "{bad snapshot");
  }
});
