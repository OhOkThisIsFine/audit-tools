import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hashContent, contentSha256 as hash } from "../dist/shared/index.js";
import { executionPlanPaths, ingestExecutionPlan, readApprovedExecutionPlan, readCanonicalPlan, readExecutionIntent } from "../dist/remediate/contractPipeline/executionPlan.js";
import { intakePaths } from "../dist/remediate/intake.js";
import { StateStore } from "../dist/remediate/state/store.js";
import { decideNextStep } from "../dist/remediate/steps/nextStep.js";

test("explicit verification belongs to the admitted run across intake, conflicting input, and reviewed replacement", async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "remediation-command-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const artifactsDir = join(root, ".audit-tools", "remediation");
  const options = { root, artifactsDir };
  const git = (...args) => execFileSync("git", args, { cwd: root, windowsHide: true, stdio: "pipe" });
  const put = (path, value) => writeFile(path, JSON.stringify(value));
  const ip = intakePaths(artifactsDir);
  const paths = executionPlanPaths(artifactsDir);
  const store = new StateStore(artifactsDir);
  const command = "node --version";
  await writeFile(join(root, "title.txt"), "Old title\n");
  await writeFile(join(root, ".gitignore"), ".audit-tools/\n");
  git("init", "--template=", "-q");
  git("add", "title.txt", ".gitignore");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-qm", "Baseline");

  await assert.rejects(decideNextStep({ ...options, verificationCommand: " " }), /must name an executable/);
  const first = await decideNextStep({ ...options, guidanceText: "Change the title.", verificationCommand: command });
  assert.notEqual(first.step_kind, "input_conflict");
  assert.equal(await store.loadState(), null, "The process returned before any plan activation");

  const plan = {
    plan_id: "command-plan", objective: "Change the title", non_goals: [], source_dispositions: [],
    requirements: [{ id: "req", description: "Change the title", source_finding_ids: [], change_kind: "behavior_change",
      assertions: [
        { kind: "positive", description: "The new title appears", scope_paths: ["title.txt"] },
        { kind: "negative", description: "The old title does not appear", scope_paths: ["title.txt"] },
      ] }],
    units: [{ id: "title", title: "Change title", description: "Change title", source_finding_ids: [],
      requirement_ids: ["req"], dependencies: [], read_paths: ["title.txt"], allowed_files: ["title.txt"],
      required_tests: [], affected_interfaces: [], addresses_counterexample_ids: [] }],
  };
  const source = join(root, "title.txt");
  await mkdir(paths.directory, { recursive: true });
  await put(ip.intentCheckpoint, { schema_version: "intent-checkpoint/v1", confirmed_by: "host",
    confirmed_at: new Date().toISOString(), scope_summary: "Title only", intent_summary: "Change title" });
  await put(paths.source, { plan_id: plan.plan_id, findings: [], audit_read: null, intent: await readExecutionIntent(artifactsDir),
    request: { id: "title", text: "Change the title", source_paths: [source] },
    sources: [{ path: source, sha256: hashContent(await readFile(source)) }] });

  async function approve(candidate, base_revision_sha256) {
    await put(paths.submission, { base_revision_sha256, plan: candidate });
    assert.deepEqual(await ingestExecutionPlan(options), { changed: true, issues: [] });
    const { revision_sha256: revision } = await readCanonicalPlan(artifactsDir);
    const history = { counterexamples: [], accepted_ids: [], repair_rounds: 0 };
    const review = { mode: "independent", reason: "Synthetic review fixture" };
    const results = {
      critique: { verdict: "approved", issues: [] },
      critic: { counterexamples: [] },
      judge: { verdict: "approved", classifications: [], disposition_assessments: [],
        requirement_assessments: [{ requirement_id: "req", verdict: "satisfied", evidence: ["Title assertion"] }] },
    };
    const review_sha256 = {};
    for (const [role, result] of Object.entries(results)) {
      const input = hash({ role, revision });
      const receipt = { revision_sha256: revision, role, input_sha256: input,
        provenance: { requirement: "independent", prompt_sha256: input, review, reviewed_content_hash: revision }, result };
      await put(paths.review(role).accepted, receipt);
      review_sha256[role] = hash(receipt);
    }
    await put(paths.history, history);
    await put(paths.approval, { revision_sha256: revision, judge_input_sha256: hash({ role: "judge", revision }),
      owner_decision_sha256: hash(null), risk_decision_sha256: hash(null), history_sha256: hash(history), review_sha256 });
    assert.ok(await readApprovedExecutionPlan(artifactsDir));
    return revision;
  }

  const firstRevision = await approve(plan, null);
  await decideNextStep(options);
  const verify = async revision => {
    const state = await store.loadState();
    assert.equal(state.plan.review_revision_sha256, revision);
    assert.equal(state.plan.test_command, command);
    assert.equal(state.plan.test_command_source, "explicit");
    return state;
  };
  await verify(firstRevision);
  await writeFile(join(root, "different.md"), "A new request");
  const rejected = await decideNextStep({ ...options, input: "different.md", verificationCommand: "node --help" });
  assert.equal(rejected.step_kind, "input_conflict");
  const state = await verify(firstRevision);
  const { host_handoff: _handoff, ...idle } = state;
  await store.saveState({ ...idle, status: "planning" });

  const secondRevision = await approve({ ...plan, objective: "Change the visible title" }, firstRevision);
  await decideNextStep(options);
  await verify(secondRevision);
});
