import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildRemediationOutcomesReport } from "../dist/remediate/phases/close.js";
import { verifyHeadEvidenceAgainstFindings } from "../dist/remediate/phases/closeVerifyHeadEvidence.js";
import { runPhaseBoundaryGate } from "../dist/remediate/steps/nextStep.js";

async function checkout(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "audit-closure-regression-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: root, windowsHide: true, encoding: "utf8" }).trim();
  const commit = () => git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-qm", "Fixture");
  git("init", "--template=", "-q");
  return { root, git, commit };
}

test("renaming a quoted statement is not proof that the original defect was fixed", async t => {
  const { root, git, commit } = await checkout(t);
  const src = join(root, "count.mjs");
  const original = "export const count = values => values.length + 1;";
  await writeFile(src, original);
  git("add", "count.mjs");
  commit();
  const auditCommit = git("rev-parse", "HEAD");
  await writeFile(src, "export const count = items => items.length + 1;");
  git("add", "count.mjs");
  commit();
  assert.equal(execFileSync(process.execPath, ["--input-type=module", "-e",
    "import {count} from './count.mjs'; console.log(count([]));"], { cwd: root, encoding: "utf8" }).trim(), "1");
  const finding = { id: "count-offset", title: "Offset", lens: "correctness", affected_files: [{ path: "count.mjs", line_start: 1, line_end: 1, quoted_text: original }] };
  const state = {
    status: "closing", run_start_dirty: [], run_start_dirty_encoding: "git-z/v1",
    items: { count: { status: "resolved_no_change" } },
    plan: { plan_id: "count-verify", findings: [finding],
      units: [{ id: "count", title: "Check count", source_finding_ids: [finding.id], dependencies: [], required_tests: [] }],
      source_dispositions: [], audit_read: { commit: auditCommit, dirty_paths: [] }, review_revision_sha256: "d".repeat(64) },
  };
  const result = await verifyHeadEvidenceAgainstFindings({ state, root });
  assert.match(result.withheld[0].reason, /relocate the behavior and verify its observable outcome/);
  assert.equal(state.source_verifications[finding.id].disposition_override, undefined);
  assert.equal(state.source_verifications[finding.id].behavior_recheck_reason, result.withheld[0].reason);
  const closing = { contract_version: "remediate-code-closing-result/v1alpha1", action: "none", status: "skipped", commands: [] };
  const outcome = () => buildRemediationOutcomesReport(state, closing).outcomes[0];
  assert.equal(outcome().outcome, "blocked");
  assert.match(outcome().reason, /relocate the behavior/);

  await writeFile(src, "export const count = items => items.length;");
  git("add", "count.mjs");
  commit();
  const behaviorCheck = "import assert from 'node:assert/strict'; import {count} from './count.mjs'; assert.equal(count([]), 0);";
  execFileSync(process.execPath, ["--input-type=module", "-e", behaviorCheck], { cwd: root, windowsHide: true });
  await verifyHeadEvidenceAgainstFindings({ state, root });
  assert.equal(outcome().outcome, "blocked", "Even a real fix still needs accepted evidence.");
  // Fixture for a bound independent conformance receipt, which runClosePhase
  // validates before building outcomes. It represents the behavior above.
  state.conformance_review = { enabled: true };
  state.items.count.host_result_evidence = ["The empty input returns zero on the corrected commit."];
  state.items.count.conformance_review = { requirement: "independent", binding: "a".repeat(64),
    review: { mode: "independent", reason: "Synthetic independent outcome check" }, summary: "Empty input returns zero." };
  assert.equal(outcome().outcome, "verified_no_change");

  finding.affected_files[0].quoted_text = "not the original source";
  delete state.conformance_review;
  delete state.items.count.conformance_review;
  await verifyHeadEvidenceAgainstFindings({ state, root });
  assert.equal(state.source_verifications[finding.id].disposition_override, undefined);
  assert.equal(outcome().outcome, "blocked");
  assert.match(outcome().reason, /citation, not the defect/);
});

test("a green phase runner whose candidate changed does not authorize dispatch", async t => {
  const { root, git, commit } = await checkout(t);
  await writeFile(join(root, "fixture.mjs"), "export const result = 1;");
  git("add", "fixture.mjs");
  commit();
  const artifactsDir = join(root, ".audit-tools", "remediation");
  const state = {
    status: "implementing", run_start_dirty: [], run_start_dirty_encoding: "git-z/v1",
    plan: { plan_id: "phase-drift", test_command: "node fixture.mjs", test_command_source: "explicit",
      units: [
        { id: "base", phase_ordinal: 0, allowed_files: [], dependencies: [] },
        { id: "next", phase_ordinal: 1, allowed_files: ["fixture.mjs"], dependencies: ["base"] },
      ] },
    items: { base: { status: "resolved" }, next: { status: "pending" } },
  };
  let drifted = false;
  let checks = 0;
  const options = { root, artifactsDir, state, runLogger: { event() {} }, options: { finalGateRunner: async () => {
    checks++;
    if (!drifted) {
      drifted = true;
      await writeFile(join(root, "fixture.mjs"), "export const result = 2;");
      git("add", "fixture.mjs");
      commit();
    }
    return { status: 0 };
  } } };
  const blocked = await runPhaseBoundaryGate(options);
  assert.equal(blocked.kind, "emit");
  assert.equal(blocked.step.step_kind, "final_gate_red");
  assert.match(await readFile(blocked.step.prompt_path, "utf8"), /Candidate identity changed/);
  assert.equal(state.items.next.status, "pending");
  const oldChecks = checks;
  assert.equal(await runPhaseBoundaryGate(options), null);
  assert.ok(checks > oldChecks);
  const newChecks = checks;
  assert.equal(await runPhaseBoundaryGate(options), null);
  assert.equal(checks, newChecks);
});
