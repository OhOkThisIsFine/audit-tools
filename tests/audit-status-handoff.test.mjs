import { writeHandoffOnly } from "../dist/audit/cli/reviewRun.js";
import { buildAuditCodeHandoff } from "../dist/audit/supervisor/operatorHandoff.js";
import { FRICTION_CAPTURE_SCHEMA_VERSION, frictionCaptureDir, frictionCapturePath } from "../dist/shared/io/frictionCapture.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { STEP_CONTRACT_VERSION, writeCurrentStep } from "../dist/audit/cli/steps.js";
import { functionalPreflightStep } from "../dist/audit/cli/functionalPreflight.js";
import { nextStepCommand } from "../dist/audit/cli/prompts.js";
import { writeBlockedStepContract } from "../dist/shared/io/stepContractWriter.js";

const exec = promisify(execFile);
const bin = fileURLToPath(new URL("../audit-code.mjs", import.meta.url));

async function fixture(t) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "audit-status-handoff-"));
  t.after(async () => {
    const target = await realpath(root);
    assert.equal(target, root);
    assert.equal(dirname(target), temp);
    await rm(target, { recursive: true, force: true });
  });
  const artifactsDir = join(root, "artifacts");
  const auditState = join(artifactsDir, "audit_state.json");
  const latest = join(artifactsDir, "steps", "current-step.json");
  const publish = overrides => writeCurrentStep({
    artifactsDir, repoRoot: root, runId: null, stepKind: "blocked", status: "blocked",
    allowedCommands: [], stopCondition: "Report the blocker and stop.",
    artifactPaths: {}, prompt: "# Blocked",
    ...overrides,
  });
  async function status(exitCode = 0) {
    const args = [bin, "status", "--root", root, "--artifacts-dir", artifactsDir];
    const result = await exec(process.execPath, args, { cwd: root, windowsHide: true, timeout: 15000 })
      .then(({ stdout }) => ({ code: 0, stdout }), error => {
        if (typeof error.code !== "number") throw error;
        return { code: error.code, stdout: error.stdout };
      });
    assert.equal(result.code, exitCode, result.stdout);
    return JSON.parse(result.stdout);
  }
  return { root, artifactsDir, auditState, latest, publish, status };
}

test("status reports the last local review block with or without persisted state", async t => {
  const f = await fixture(t);
  const step = await f.publish({
    allowedCommands: [nextStepCommand(f.root, f.artifactsDir)],
    stopCondition: "Stop until an independent reviewer is available. Preserve the existing response and completed work.",
    artifactPaths: {
      review_prompt: join(f.artifactsDir, "review-prompt.md"),
      review_result: join(f.artifactsDir, "review-result.json"),
    },
    prompt: "# Independent review unavailable",
    access: { read_paths: [], write_paths: [] },
  });
  const recorded = {
    step_kind: "blocked",
    status: "blocked",
    run_id: null,
    stop_condition: step.stop_condition,
    allowed_commands: step.allowed_commands,
    prompt_path: step.prompt_path,
    artifact_paths: step.artifact_paths,
  };
  const noState = await f.status();
  assert.equal(noState.status, "blocked");
  assert.deepEqual(noState.recorded_blocked_publication, recorded);
  assert.equal(noState.current_step, undefined);

  await writeFile(f.auditState, JSON.stringify({
    status: "active", last_obligation: "review-gate", blockers: ["persisted blocker"],
    obligations: [{ id: "review-gate", state: "missing" }],
  }));
  const active = await f.status();
  assert.equal(active.status, "active");
  assert.equal(active.last_obligation, "review-gate");
  assert.deepEqual(active.blockers, ["persisted blocker"]);
  assert.equal(active.obligations_summary.missing, 1);
  assert.equal(active.question_review_handoff, null);
  assert.equal(active.systemic_challenge_continuation, null);
  assert.equal(active.conceptual_review_progress, undefined);
  assert.deepEqual(active.recorded_blocked_publication, recorded);
});

test("status keeps operator configuration blocks generic and preserves their recovery references", async t => {
  const f = await fixture(t);
  const reason = "Resolve the local operator configuration conflict.";
  const step = await writeBlockedStepContract({
    tool: "audit-code", contractVersion: STEP_CONTRACT_VERSION,
    artifactsDir: f.artifactsDir, repoRoot: f.root, runId: null,
    reason, artifactPaths: { operator_handoff: join(f.artifactsDir, "operator-handoff.json") },
  });
  const out = await f.status();
  assert.equal(out.status, "blocked");
  assert.deepEqual(out.recorded_blocked_publication, {
    step_kind: "blocked", status: "blocked", run_id: null, stop_condition: step.stop_condition,
    allowed_commands: [], prompt_path: step.prompt_path, artifact_paths: step.artifact_paths,
    summary: reason,
  });
  assert.doesNotMatch(JSON.stringify(out), /independent review/i);
});

test("status does not adopt absent, malformed, foreign, or non-blocked publications", async t => {
  const f = await fixture(t);
  async function expectStatus(expected) {
    const result = await f.status(1);
    assert.equal(result.status, expected);
    assert.equal(result.recorded_blocked_publication, undefined);
    return result;
  }
  await expectStatus("no_active_audit");
  await f.publish({});
  await writeFile(f.latest, "{");
  assert.equal((await expectStatus("current_step_unavailable")).current_step.state, "unavailable");

  const foreign = join(f.root, "foreign");
  await f.publish({ artifactsDir: foreign });
  await copyFile(join(foreign, "steps", "current-step.json"), f.latest);
  await expectStatus("no_active_audit");

  await f.publish({ status: "ready" });
  await expectStatus("no_active_audit");

  await f.publish({});
  await writeFile(f.auditState, JSON.stringify({ status: "invalid" }));
  await expectStatus("invalid_audit_state");
});

test("status keeps functional preflight and completed conceptual progress distinct from a generic block", async t => {
  const f = await fixture(t);
  const preflight = await functionalPreflightStep(f.root, f.artifactsDir);
  assert.ok(preflight);
  await writeCurrentStep(preflight);
  const pending = await f.status();
  assert.equal(pending.status, "preflight");
  assert.equal(pending.functional_preflight.status, "pending");
  assert.equal(pending.recorded_blocked_publication, undefined);

  await f.publish({ stepKind: "design_review_conceptual", status: "ready" });
  await writeFile(f.auditState, JSON.stringify({ status: "complete" }));
  const complete = await f.status();
  assert.equal(complete.status, "complete");
  assert.equal(complete.conceptual_review_progress.state, "stale");
  assert.equal(complete.recorded_blocked_publication, undefined);
});

test("next-step warns against old instructions if it cannot publish a blocked step", async t => {
  const f = await fixture(t);
  await f.publish({ stepKind: "blocked", stopCondition: "A prior invocation's instruction." });
  const previous = await readFile(f.latest, "utf8");
  const sharedPrompt = join(f.artifactsDir, "steps", "current-prompt.md");
  await rm(sharedPrompt, { force: true });
  await mkdir(sharedPrompt);
  const failure = await exec(process.execPath, [
    bin, "next-step", "--root", f.root, "--artifacts-dir", f.artifactsDir,
    "--guidance-file", join(f.root, "missing-guidance.md"),
  ], { cwd: f.root, windowsHide: true, timeout: 15000 })
    .then(() => assert.fail("next-step should have failed"), error => error);
  assert.equal(failure.code, 1);
  assert.match(failure.stderr, /audit-code next-step failed/);
  assert.match(failure.stderr, /Do not follow an existing current-step\.json or current-prompt\.md/);
  assert.equal(await readFile(f.latest, "utf8"), previous);
});


test("writeHandoffOnly links the validated existing friction path without materializing it", async t => {
  const f = await fixture(t);
  const dir = frictionCaptureDir(f.artifactsDir);
  const legacy = join(dir, "run.json");
  const canonical = frictionCapturePath(f.artifactsDir, "run");
  const state = { status: "complete", obligations: [] };
  const params = { root: f.root, artifactsDir: f.artifactsDir, bundle: {} };
  const direct = buildAuditCodeHandoff({ ...params, state, progressSummary: "Done" });
  assert.equal(direct.artifact_paths.friction_record, canonical);
  const { operator_handoff_json: json, operator_handoff_markdown: md } = direct.artifact_paths;
  const record = overrides => JSON.stringify({
    schema_version: FRICTION_CAPTURE_SCHEMA_VERSION, tool: "audit-code", run_id: "run",
    captured_at: "2026-01-01T00:00:00Z", frictions: [], step_run_ids: [], dispatch_run_ids: [],
    ...overrides,
  });
  async function handoff(expected, files) {
    await writeHandoffOnly({ ...params, audit_state: state, progress_summary: "Done" });
    assert.equal(JSON.parse(await readFile(json, "utf8")).artifact_paths.friction_record, expected);
    assert.ok((await readFile(md, "utf8")).includes(expected));
    assert.deepEqual((await readdir(dir)).sort(), files.sort());
  }
  await mkdir(dir, { recursive: true });
  await handoff(canonical, []);
  for (const invalid of [record({ run_id: "other" }), record({ schema_version: "old" }), "{"]) {
    await writeFile(legacy, invalid);
    await handoff(canonical, ["run.json"]);
    assert.equal(await readFile(legacy, "utf8"), invalid);
  }

  // Case aliases are rejected independently of the host's own folding behavior.
  await rm(legacy);
  const alias = join(dir, "RUN.json");
  const valid = record();
  await writeFile(alias, valid);
  await handoff(canonical, ["RUN.json"]);
  assert.equal(await readFile(alias, "utf8"), valid);
  await rm(alias);

  // A second directory entry for the same file is not an independent record.
  const target = join(dir, "alias-target.json");
  await writeFile(target, valid);
  await link(target, legacy);
  await handoff(canonical, ["alias-target.json", "run.json"]);
  assert.equal(await readFile(legacy, "utf8"), valid);
  await rm(target);

  await handoff(legacy, ["run.json"]);
  assert.equal(await readFile(legacy, "utf8"), valid);
  const current = record({ captured_at: "2026-02-01T00:00:00Z" });
  await writeFile(canonical, current);
  await handoff(canonical, ["run.json", basename(canonical)]);
  assert.equal(await readFile(legacy, "utf8"), valid);
  assert.equal(await readFile(canonical, "utf8"), current);
});
