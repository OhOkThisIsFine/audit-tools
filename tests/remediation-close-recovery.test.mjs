import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { contentSha256 } from "../dist/shared/index.js";
import { retryIncompleteCloseReport } from "../dist/remediate/phases/close.js";

async function fixture(t, action) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "audit-close-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const artifactsDir = join(root, ".audit-tools", "remediation");
  await mkdir(artifactsDir, { recursive: true });
  const receipt = join(artifactsDir, "remediation-closing-result.json");
  const state = {
    status: "closing", started_at: "2026-12-04T00:00:00.000Z", items: {},
    run_start_dirty: [], run_start_dirty_encoding: "git-z/v1",
    applied_edit_surface: ["work.txt"], closing_plan: { action },
    plan: { plan_id: "fixture", objective: "Synthetic close", non_goals: [], project_type: "other",
      candidate_closing_actions: [action], review_revision_sha256: "d".repeat(64),
      findings: [], units: [], requirements: [], source_dispositions: [] },
  };
  const report_inputs = {
    combinedTest: { ran: false, passed: true, duration_ms: 0 },
    e2eResult: { ran: false, passed: true },
    landingGates: { passed: true, commands: [], gates: [] },
    contractReviews: [],
  };
  return { root, artifactsDir, receipt, state, report_inputs,
    save: value => writeFile(receipt, JSON.stringify(value)),
    read: async () => JSON.parse(await readFile(receipt, "utf8")) };
}

test("a published close retries archival and removes scratch only after archival", async t => {
  const f = await fixture(t, "none");
  const rootOutput = dirname(f.artifactsDir);
  const scratch = join(f.artifactsDir, "friction", "fixture.json");
  const archived = join(rootOutput, "remediation-friction-fixture.json");
  await mkdir(dirname(scratch));
  await writeFile(scratch, "{}");
  // A directory at the file destination makes this one archive attempt fail
  // after the normal report publication callback has finished.
  await mkdir(archived);
  const result = { contract_version: "remediate-code-closing-result/v1alpha1",
    action: "none", status: "skipped", commands: [] };
  const context = { ...f.report_inputs, endedAt: "2026-12-04T00:01:00.000Z" };
  await f.save({ ...result, pending_report: { verified_state: f.state, context, sha256: contentSha256([result, f.state, context]) } });
  let published = 0;
  const options = { root: f.root, artifactsDir: f.artifactsDir, assertOwnership: async () => {},
    publishReport: async complete => { assert.equal(complete.status, "complete"); published++; } };
  const completed = await retryIncompleteCloseReport(f.state, options);
  assert.equal(published, 1);
  assert.ok((await f.read()).pending_report);
  assert.equal(await readFile(scratch, "utf8"), "{}");
  await rm(archived, { recursive: true });
  await retryIncompleteCloseReport(completed, options);
  assert.equal(await readFile(archived, "utf8"), "{}");
  await assert.rejects(readFile(scratch), { code: "ENOENT" });
  assert.deepEqual(await f.read(), result);
});

test("successful local preparation resumes by object identity without replay", async t => {
  const f = await fixture(t, "push");
  const git = (...args) => execFileSync("git", args, { cwd: f.root, windowsHide: true, encoding: "utf8" }).trim();
  git("init", "--template=", "-q");
  await writeFile(join(f.root, "work.txt"), "original\n");
  git("add", "work.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-qm", "Baseline");
  const parent = git("rev-parse", "HEAD");
  await writeFile(join(f.root, "work.txt"), "edited\n");
  git("add", "work.txt");
  const stdout = git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-m", "Edit");
  const candidate = git("rev-parse", "HEAD");
  const argv = ["git", "--literal-pathspecs", "commit", "-m", "Edit", "--", "work.txt"];
  const body = {
    root: f.root, action: "push", plan_id: f.state.plan.plan_id, started_at: f.state.started_at,
    review_revision_sha256: f.state.plan.review_revision_sha256,
    in_flight: null, verified_state: f.state, report_inputs: f.report_inputs,
    preparation: { parent, files: ["work.txt"], commit_message: "Edit" },
    receipts: [
      { command: ["git", "--literal-pathspecs", "add", "--", "work.txt"], exit_code: 0 },
      { command: argv, exit_code: 0, stdout },
    ],
  };
  const options = { root: f.root, artifactsDir: f.artifactsDir, assertOwnership: async () => {},
    closingCommandRunner: async (_root, command, args) => {
      assert.equal(command, "git");
      assert.ok(args.includes("rev-parse") || args.includes("cat-file"), `unexpected command: ${args}`);
      return { command: [command, ...args], exit_code: 0, stdout: git(...args), stderr: "", duration_ms: 0 };
    } };
  for (const accepted of [body, { ...body, prepared_candidate: candidate }]) {
    await f.save({ in_progress: { ...accepted, sha256: contentSha256(accepted) } });
    assert.equal(await retryIncompleteCloseReport(f.state, options), undefined);
    assert.equal((await f.read()).prepared_local.candidate, candidate);
  }
  for (const rejected of [
    { ...body, in_flight: argv, receipts: body.receipts.slice(0, 1) },
    { ...body, prepared_candidate: parent },
  ]) {
    await f.save({ in_progress: { ...rejected, sha256: contentSha256(rejected) } });
    await assert.rejects(retryIncompleteCloseReport(f.state, options), /outcome is unresolved/);
    assert.ok((await f.read()).in_progress);
  }
  assert.equal(git("rev-parse", "HEAD"), candidate);
});
