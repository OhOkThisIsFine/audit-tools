import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const checkout = resolve(process.env.AUDIT_TOOLS_TRIAL_CHECKOUT ?? process.cwd());
const load = file => import(pathToFileURL(join(checkout, "dist", file)).href);

test("first-plan approval sends unknown counterexample references back to the author", async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "plan-reference-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const artifactsDir = join(root, ".audit-tools", "remediation");
  const options = { root, artifactsDir, runId: "plan-reference" };
  const { executionPlanPaths, readCanonicalPlan, readApprovedExecutionPlan } = await load("remediate/contractPipeline/executionPlan.js");
  const { buildNextContractPipelineStep } = await load("remediate/steps/contractPipeline.js");
  const { verifyPersistedRuntimePlan } = await load("remediate/contractPipeline/runtimePlanAuthority.js");
  const paths = executionPlanPaths(artifactsDir);
  const put = (path, value) => writeFile(path, JSON.stringify(value));
  const get = async path => JSON.parse(await readFile(path, "utf8"));
  await mkdir(paths.directory, { recursive: true });
  await writeFile(join(root, "title.txt"), "Fixture title\n");
  await put(paths.source, { plan_id: "plan-reference", findings: [], audit_read: null, sources: [] });
  const plan = {
    plan_id: "plan-reference", objective: "Record the title", non_goals: [], source_dispositions: [],
    requirements: [{ id: "req", description: "Record the title", source_finding_ids: [], change_kind: "addition",
      assertions: [{ kind: "positive", description: "Title is recorded", scope_paths: ["title.txt"] }] }],
    units: [{ id: "title", title: "Record title", description: "Record the title", source_finding_ids: [],
      requirement_ids: ["req"], dependencies: [], read_paths: ["title.txt"], allowed_files: ["title.txt"],
      required_tests: [], affected_interfaces: [], addresses_counterexample_ids: ["seen", "invented"] }],
  };
  const example = { id: "seen", claim: "The fixture title needs checking", reproduction_steps: ["Read the fixture title specification"],
    expected: "Title check", actual: "Title check", requirement_ids: ["req"], unit_ids: ["title"] };
  const reviewResults = {
    critique: { verdict: "approved", issues: [] },
    critic: { counterexamples: [example] },
    judge: { verdict: "approved", classifications: [{ counterexample_id: "seen", classification: "invalid", rationale: "Fixture check is covered" }],
      requirement_assessments: [{ requirement_id: "req", verdict: "satisfied", evidence: ["The fixture checks the title"] }],
      disposition_assessments: [] },
  };
  const review = async () => {
    for (const [role, result] of Object.entries(reviewResults)) {
      const step = await buildNextContractPipelineStep(options);
      const prompt = await readFile(step.prompt_path, "utf8");
      assert.ok(prompt.includes(`# Executable plan ${role}`), prompt);
      const { prompt_sha256 } = await get(paths.review(role).request);
      await put(paths.review(role).submission, { contract_version: "review-submission/v1", prompt_sha256,
        review: { mode: "independent", reason: "Synthetic review fixture" }, result });
    }
    return buildNextContractPipelineStep(options);
  };
  await put(paths.submission, { base_revision_sha256: null, plan });
  const repair = await review();
  const repairPrompt = await readFile(repair.prompt_path, "utf8");
  assert.match(repairPrompt, /Revise the executable change plan/);
  assert.match(repairPrompt, /Unit "title" cites unknown counterexample "invented"/);
  assert.doesNotMatch(repairPrompt, /unknown counterexample "seen"/);
  await assert.rejects(readFile(paths.approval), { code: "ENOENT" });
  const first = await readCanonicalPlan(artifactsDir);
  const { contentSha256 } = await load("shared/index.js");
  const history = { counterexamples: [example], accepted_ids: [], repair_rounds: 0 };
  const reviews = Object.fromEntries(await Promise.all(Object.keys(reviewResults).map(
    async role => [role, await get(paths.review(role).accepted)]
  )));
  // An older release could persist this exact approval despite the bad ID.
  await put(paths.history, history);
  await put(paths.approval, {
    revision_sha256: first.revision_sha256,
    judge_input_sha256: reviews.judge.input_sha256,
    owner_decision_sha256: contentSha256(null),
    risk_decision_sha256: contentSha256(null),
    history_sha256: contentSha256(history),
    review_sha256: Object.fromEntries(Object.entries(reviews).map(([role, receipt]) => [role, contentSha256(receipt)])),
  });
  assert.equal(await readApprovedExecutionPlan(artifactsDir), undefined);
  const reopened = await buildNextContractPipelineStep(options);
  const reopenedPrompt = await readFile(reopened.prompt_path, "utf8");
  assert.match(reopenedPrompt, /Revise the executable change plan/);
  assert.match(reopenedPrompt, /Unit "title" cites unknown counterexample "invented"/);
  assert.match(reopenedPrompt, /Recorded references \(ID and claim\)/);
  plan.units[0].addresses_counterexample_ids = ["seen"];
  await put(paths.submission, { base_revision_sha256: first.revision_sha256, plan });
  assert.equal(await review(), null);
  const approved = await readApprovedExecutionPlan(artifactsDir);
  assert.deepEqual(approved.history.counterexamples, [example]);
  assert.ok(await verifyPersistedRuntimePlan(artifactsDir, { plan: { ...approved.canonical.plan,
    review_revision_sha256: approved.canonical.revision_sha256, review_counterexamples: [example], findings: [] } }));
});

test("the remediation seed carries only themes tied to selected findings as advice", async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "plan-themes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const artifactsDir = join(root, "remediation");
  const { writePathASeedFromFindings } = await load("remediate/steps/contractPipeline.js");
  const { executionPlanPaths, readPlanSource } = await load("remediate/contractPipeline/executionPlan.js");
  const report = join(root, "audit-findings.json");
  const findings = [{
    id: "one", theme_id: "handoff", title: "Check output", category: "workflow",
    severity: "medium", confidence: "high", lens: "behavior", summary: "Check passed output.", affected_files: [],
  }];
  const theme = {
    theme_id: "handoff", title: "Handoff", root_cause: "The intake and consumer disagree.",
    suggested_fix_pattern: "Verify the shared rule at the handoff.", finding_ids: ["one", "outside"],
  };
  const payload = {
    findings,
    themes: [theme, { ...theme, theme_id: "other" }, { title: "Incomplete" }],
  };
  await writeFile(report, JSON.stringify(payload));
  await mkdir(executionPlanPaths(artifactsDir).directory, { recursive: true });
  await writePathASeedFromFindings(artifactsDir, report, payload);
  const source = await readPlanSource(artifactsDir);
  assert.deepEqual(source.advisory_themes, [{ ...theme, finding_ids: ["one"] }]);
  assert.equal(source.request, undefined);
  assert.deepEqual(source.findings.map(({ id }) => id), ["one"]);
});

test("closeout matches archived obligation IDs regardless of order, including a later writer", async t => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "plan-obligations-"));
  t.after(async () => {
    const name = relative(temp, await realpath(root));
    assert.ok(name.startsWith("plan-obligations-") && !isAbsolute(name) && !name.includes(sep));
    await rm(root, { recursive: true, force: true });
  });
  const artifactsDir = join(root, ".audit-tools", "remediation");
  const { contentSha256 } = await load("shared/index.js");
  const { refreshReplannedHostConformance } = await load("remediate/phases/triageConformance.js");
  const { conformanceReviewPaths, conformanceSubjectsDir } = await load("remediate/steps/dispatch/contractConformanceReview.js");
  const git = (...args) => execFileSync("git", args, { cwd: root, windowsHide: true, encoding: "utf8" }).trim();
  git("init", "--template=", "-q");
  const record = async value => {
    await writeFile(join(root, "title.txt"), value);
    git("add", "title.txt");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-qm", value);
    return git("rev-parse", "HEAD");
  };
  await record("original");
  const first = await record("first reviewed change");
  const second = await record("second reviewed change");
  const unit = id => ({
    id, requirement_ids: [id + "-z", id + "-a"], allowed_files: ["title.txt"], addresses_counterexample_ids: [],
  });
  const units = [unit("reader"), unit("writer")];
  const plan = { plan_id: "obligation-order", review_revision_sha256: "1".repeat(64), units,
    requirements: units.flatMap(item => item.requirement_ids.map(id => ({ id }))) };
  const declaration = { mode: "independent", reason: "Synthetic independent review fixture." };
  const state = { plan, conformance_review: { enabled: true }, items: {} };
  const subjects = conformanceSubjectsDir(artifactsDir);
  await mkdir(subjects, { recursive: true });
  const archive = async (item, landed_commit, obligation_ids) => {
    const content = { repository_root: root, run_id: plan.plan_id, work_item_id: item.id, unit: item,
      review_revision_sha256: plan.review_revision_sha256,
      requirements: plan.requirements.filter(entry => item.requirement_ids.includes(entry.id)),
      accepted_counterexamples: [], obligation_ids, result: { landed_commit } };
    const binding = contentSha256(content);
    const response = { schema_version: "contract-conformance-review/v1", binding,
      declaration, verdict: "pass", summary: "Fixture obligations verified.",
      obligations: item.requirement_ids.map(obligation_id => ({ obligation_id, verdict: "satisfied", evidence: ["title.txt"] })) };
    await writeFile(join(subjects, binding + ".json"), JSON.stringify({ binding, content }));
    await writeFile(join(subjects, binding + ".review.json"), JSON.stringify(response));
    state.items[item.id] = { status: "resolved", host_landed_commit: landed_commit, host_landed_files: ["title.txt"],
      conformance_review: { requirement: "independent", binding, review: declaration, summary: response.summary } };
  };
  await archive(units[0], first, [...units[0].requirement_ids].reverse());
  await archive(units[1], second, [...units[1].requirement_ids].reverse());
  const issues = await refreshReplannedHostConformance(root, artifactsDir, state);
  assert.deepEqual(issues.map(({ code, work_item_id }) => [code, work_item_id]), [["conformance_review_required", "reader"]]);
  const paths = conformanceReviewPaths(artifactsDir, plan.plan_id, "reader");
  const request = JSON.parse(await readFile(paths.request, "utf8"));
  assert.equal(request.content.scope_transitions[0].landed_commit, second);
  for (const invalid of [["writer-a"], ["writer-a", "writer-a"], ["writer-a", "other"], ["writer-a", "writer-z", "other"]]) {
    await archive(units[1], second, invalid);
    assert.ok((await refreshReplannedHostConformance(root, artifactsDir, state)).some(
      issue => issue.work_item_id === "writer" && issue.code === "conformance_review_insufficient"));
  }
});

test("a plan replays without change and closes only after approval and a verified fixture edit", async t => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "plan-contract-"));
  t.after(async () => {
    const name = relative(temp, await realpath(root));
    assert.ok(name.startsWith("plan-contract-") && !isAbsolute(name) && !name.includes(sep));
    await rm(root, { recursive: true, force: true });
  });
  const artifactsDir = join(root, ".audit-tools", "remediation");
  const options = { root, artifactsDir };
  const { executionPlanPaths, ingestExecutionPlan, readApprovedExecutionPlan, readCanonicalPlan, readExecutionIntent } = await load("remediate/contractPipeline/executionPlan.js");
  const { buildNextContractPipelineStep } = await load("remediate/steps/contractPipeline.js");
  const { contentSha256: hash, hashContent } = await load("shared/index.js");
  const { readFinalGateReport, runClosePhase } = await load("remediate/phases/close.js");
  const paths = executionPlanPaths(artifactsDir);
  const put = (p,v) => writeFile(p,JSON.stringify(v));
  await mkdir(paths.directory,{recursive:true});
  const { intakePaths } = await load("remediate/intake.js");
  const gateIntake = intakePaths(artifactsDir);
  await mkdir(gateIntake.dir, { recursive: true });
  await put(gateIntake.intentCheckpoint, { schema_version: "intent-checkpoint/v1", confirmed_by: "host",
    confirmed_at: new Date().toISOString(), scope_summary: "Only title", intent_summary: "Improve the title" });
  const code = "export const title = count => String(count);";
  await writeFile(join(root,"title.mjs"),code);
  await put(join(root,"package.json"),{name:"approved-close-fixture",private:true,scripts:{build:"node --version",test:"node verify.mjs"}});
  await writeFile(join(root,"verify.mjs"),'import assert from "node:assert/strict";import {appendFileSync} from "node:fs";import {title} from "./title.mjs";appendFileSync(".audit-tools/check-runs","test\\n");assert.equal(title(2),"Items (2)");');
  const git = (...args) => execFileSync("git",args,{cwd:root,windowsHide:true,encoding:"utf8"});
  const commit = label => git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","--no-gpg-sign","-qm",label);
  git("init","--template=","-q");
  // Both byte sequences decode to the same UTF-8 text; only one was agreed.
  const guidance = join(root, "guidance.md");
  const agreed = Buffer.from([0x41, 0xff]);
  const changed = Buffer.from([0x41, 0xfe]);
  assert.equal(agreed.toString("utf8"), changed.toString("utf8"));
  await writeFile(guidance, agreed);
  await writeFile(join(root, "outside.test.mjs"), "");
  await writeFile(join(root, "outside.mjs"), "");
  git("add","package.json","title.mjs","verify.mjs","guidance.md","outside.test.mjs","outside.mjs");
  commit("Baseline");
  const request = {id:"title-request",text:"Expose the item count in the title",source_paths:[guidance]};
  await put(paths.source,{plan_id:"title-plan",findings:[],request,audit_read:null,sources:[{path:guidance,sha256:hashContent(agreed)}],intent:await readExecutionIntent(artifactsDir)});
  const plan = {
    plan_id:"title-plan", objective:"Show the item count", non_goals:[],
    requirements:[{id:"title-count",description:"The title should contain its item count",source_finding_ids:[],change_kind:"behavior_change",
      assertions:[
        {kind:"positive",description:"Two items are shown as a count of two",scope_paths:["title.mjs"]},
        {kind:"negative",description:"Zero items do not use a made-up count",scope_paths:["title.mjs"]}
      ]}],
    units:[{id:"title",title:"Fix title",description:"Include the actual count",source_finding_ids:[],requirement_ids:["title-count"],dependencies:[],
      read_paths:["title.mjs"],allowed_files:["title.mjs"],required_tests:[],affected_interfaces:[],addresses_counterexample_ids:[]}],
    source_dispositions:[]
  };
  const submission={base_revision_sha256:null,plan};
  await put(paths.submission,submission);
  assert.deepEqual(await ingestExecutionPlan(options),{changed:true,issues:[]});
  const canonical = await readCanonicalPlan(artifactsDir);
  assert.equal(canonical.plan.plan_id,"title-plan");
  assert.match(canonical.revision_sha256,/^[0-9a-f]{64}$/);
  const original = await readFile(paths.canonical);
  await put(paths.submission,submission);
  assert.deepEqual(await ingestExecutionPlan(options),{changed:false,issues:[]});
  assert.deepEqual(await readFile(paths.canonical),original);

  const state={status:"closing",run_start_dirty:[],run_start_dirty_encoding:"git-z/v1",
    plan:{...canonical.plan,request,review_revision_sha256:canonical.revision_sha256,findings:[],project_type:"node",candidate_closing_actions:["none"],test_command:"npm test",test_command_source:"project_facts"},
    items:{title:{unit_id:"title",status:"resolved"}},closing_plan:{action:"none"}};
  await assert.rejects(runClosePhase(state,options),{code:"plan_repair_required"});
  await assert.rejects(readFile(join(root,".audit-tools","remediation-outcomes.json")),{code:"ENOENT"});
  assert.equal(await readFile(join(root,"title.mjs"),"utf8"),code);

  const unchangedStep = await buildNextContractPipelineStep({...options,runId:"guidance-unchanged"});
  assert.doesNotMatch(await readFile(unchangedStep.prompt_path, "utf8"), /changed or disappeared/);

  // Simulate the completed review inputs to isolate the real closing boundary.
  // These records belong only to this fixture; no reviewer or user is contacted.
  const revision = canonical.revision_sha256;
  const history = {counterexamples:[],accepted_ids:[],repair_rounds:0};
  const review = { mode:"independent",reason:"Synthetic independent-answer fixture." };
  const reviewResults = {
    critique:{verdict:"approved",issues:[]},
    critic:{counterexamples:[]},
    judge:{verdict:"approved",classifications:[],requirement_assessments:[
      {requirement_id:"title-count",verdict:"satisfied",evidence:["The fixture covers the count behavior."]}],
      disposition_assessments:[]}
  };
  const reviewHashes = {};
  for (const [role,result] of Object.entries(reviewResults)) {
    const input = hash({role,revision});
    const receipt = {revision_sha256:revision,role,input_sha256:input,
      provenance:{requirement:"independent",prompt_sha256:input,review,reviewed_content_hash:revision},result};
    await put(paths.review(role).accepted,receipt);
    reviewHashes[role] = hash(receipt);
  }
  await put(paths.history,history);
  await put(paths.approval,{revision_sha256:revision,judge_input_sha256:hash({role:"judge",revision}),
    owner_decision_sha256:hash(null),risk_decision_sha256:hash(null),history_sha256:hash(history),review_sha256:reviewHashes});
  assert.ok(await readApprovedExecutionPlan(artifactsDir), "Unchanged input bytes must retain approval");
  await writeFile(guidance, changed);
  assert.equal(await readApprovedExecutionPlan(artifactsDir), undefined);
  const changedStep = await buildNextContractPipelineStep({...options,runId:"guidance-changed"});
  assert.equal(changedStep.status, "blocked");
  assert.match(await readFile(changedStep.prompt_path, "utf8"), /changed or disappeared/);
  await writeFile(guidance, agreed);
  const blocked = await runClosePhase(state,options);
  assert.equal(blocked.status,"closing");
  const red = await readFinalGateReport(artifactsDir);
  assert.equal(red.outcome,"executed");
  assert.equal(red.passed,false);
  assert.equal(red.commands_run,2);
  await assert.rejects(readFile(join(root,".audit-tools","remediation-outcomes.json")),{code:"ENOENT"});

  await writeFile(join(root,"title.mjs"),'export const title = count => "Items (" + count + ")";');
  git("add","title.mjs");
  commit("Include actual count");
  const landed = git("rev-parse","HEAD").trim();
  const closing = {...state,applied_edit_surface:["title.mjs"],items:{title:{...state.items.title,host_landed_commit:landed,host_landed_files:["title.mjs"]}}};
  const { decideNextStep, renderRepositoryFloorPreview } = await load("remediate/steps/nextStep.js");
  const { finalGateRecordPath } = await load("remediate/steps/finalGate.js");
  const { StateStore } = await load("remediate/state/store.js");
  await new StateStore(artifactsDir).saveState(closing);
  await put(join(artifactsDir, "confirm_resume_ack.json"), { choice: "resume" });
  for (const [files, verdict, explanation] of [
    ["outside.test.mjs outside.mjs", "unattributable", /at least one failing path is a test file/],
    ["outside.test.mjs title.mjs", "run", /Attribution: RUN/],
    ["outside.mjs", "environment", /Attribution: ENVIRONMENT/],
  ]) {
    const redStep = await decideNextStep({ ...options, finalGateRunner: () => ({ status: 1, stdout: files }) });
    assert.equal(redStep.step_kind, "final_gate_red", await readFile(redStep.prompt_path, "utf8"));
    const record = JSON.parse(await readFile(finalGateRecordPath(artifactsDir), "utf8"));
    assert.equal(record.attribution.verdict, verdict);
    const prompt = await readFile(redStep.prompt_path, "utf8");
    assert.match(prompt, explanation);
    assert.doesNotMatch(prompt, /every path it named is a TEST|most plausibly caused/);
  }

  // A deliberate filesystem obstruction interrupts reporting after verification.
  // Removing just that empty directory must resume the recorded operation.
  const markdownPath = join(root,".audit-tools","remediation-report.md");
  await mkdir(markdownPath);
  await assert.rejects(runClosePhase(closing,options));
  const receipt = JSON.parse(await readFile(join(artifactsDir,"remediation-closing-result.json"),"utf8"));
  assert.ok(receipt.pending_report,"A report interruption must retain the closing receipt.");
  const verificationRuns = join(root,".audit-tools","check-runs");
  const beforeResume = await readFile(verificationRuns,"utf8");
  assert.equal(beforeResume,"test\ntest\n");
  await rmdir(markdownPath);
  const completed = await runClosePhase(closing,options);
  assert.equal(await readFile(verificationRuns,"utf8"),beforeResume);
  assert.equal(completed.status,"complete");
  const report = JSON.parse(await readFile(join(root,".audit-tools","remediation-outcomes.json"),"utf8"));
  assert.equal(report.final_gate.passed,true);
  assert.equal(report.execution_outcomes[0].landed_commit,landed);
  assert.equal(report.request_outcome.status,"resolved");
  const markdown = await readFile(join(root,".audit-tools","remediation-report.md"),"utf8");
  assert.match(markdown,/All reviewed execution units were verified/);
  const persisted = JSON.parse(await readFile(join(root,".audit-tools","remediation-state.complete.json"),"utf8"));
  assert.equal(persisted.status,"complete");
  assert.equal(persisted.items.title.host_landed_commit,landed);

  const { readFinalGateVerdict, writeFinalGateVerdict } = await load("remediate/steps/finalGate.js");
  const preview = renderRepositoryFloorPreview(root, state, {}).join("\n");
  assert.match(preview, /unit: npm test/);
  assert.match(preview, /Do not run the repository-wide suite here/);
  assert.match(renderRepositoryFloorPreview(root, {
    ...state, plan: { ...state.plan, test_command_source: "explicit", test_command: "node verify.mjs" },
  }, {}).join("\n"), /unit: node verify\.mjs/);
  assert.deepEqual(renderRepositoryFloorPreview(root, state, { skipFinalGate: true }), []);
  const cliHelp = execFileSync(process.execPath, [join(checkout, "dist", "remediate", "index.js"), "next-step", "--help"], {
    cwd: root, encoding: "utf8", windowsHide: true,
  });
  assert.match(cliHelp, /--retry-final-gate\b/);

  const scope = "phase 1 boundary";
  const commandBinding = hash(preview);
  const verdict = { scope, tree: landed, binding: commandBinding, scoped_out: false, outcome: "executed", results: [] };
  await writeFinalGateVerdict(artifactsDir, { ...verdict, passed: false });
  assert.equal((await readFinalGateVerdict(artifactsDir, scope, landed, commandBinding)).passed, false);
  assert.equal(await readFinalGateVerdict(artifactsDir, scope, landed, commandBinding, true), undefined);
  await writeFinalGateVerdict(artifactsDir, { ...verdict, passed: true });
  assert.equal((await readFinalGateVerdict(artifactsDir, scope, landed, commandBinding, true)).passed, true);
  assert.equal(await readFinalGateVerdict(artifactsDir, scope, landed, "other binding", true), undefined);

  const { intentInterpretationPath } = await load("remediate/intent/intentPersistence.js");
  const discoverOptions = { root, artifactsDir: join(root, ".audit-tools", "discover-fixture") };
  const intake = intakePaths(discoverOptions.artifactsDir);
  const interpretation = intentInterpretationPath(discoverOptions.artifactsDir);
  const discovered = join(root, "audit-report.md");
  await writeFile(discovered, "Change the title.");
  const confirmSource = async () => {
    const offered = await decideNextStep(discoverOptions);
    assert.equal(offered.step_kind, "confirm_auto_discovered_input");
    const offer = JSON.parse(await readFile(intake.discoveredInputOffer, "utf8"));
    await put(intake.discoveredInputAck, { ...offer, path: offer.path.replaceAll("\\", "/"), status: "confirmed" });
    assert.equal((await decideNextStep(discoverOptions)).step_kind, "synthesize_intake");
  };
  await confirmSource();
  const checkpoint = {
    schema_version: "intent-checkpoint/v1", confirmed_by: "host", confirmed_at: new Date().toISOString(),
    scope_summary: "Only title", intent_summary: "Improve the title",
  };
  await put(intake.intentCheckpoint, checkpoint);
  await put(interpretation, { fixture: "old interpretation" });
  await decideNextStep(discoverOptions);
  assert.deepEqual(JSON.parse(await readFile(intake.intentCheckpoint, "utf8")), checkpoint);
  await writeFile(discovered, "Replace the title and its markup.");
  await confirmSource();
  await assert.rejects(readFile(intake.intentCheckpoint), { code: "ENOENT" });
  await assert.rejects(readFile(interpretation), { code: "ENOENT" });

  const { buildAuditFindingsDeliverable } = await load("shared/index.js");
  const { isAuditFindingsReport } = await load("remediate/phases/plan.js");
  const { buildOutcomeCoverageLedger } = await load("remediate/phases/close.js");
  const finding = { id: "dropped", title: "Dropped finding", category: "confirmed_defect",
    lens: "behavior", severity: "low", confidence: "high", summary: "Fixture evidence",
    affected_files: [{ path: "title.mjs", line_start: 1, line_end: 1 }], evidence: ["title.mjs"] };
  const legacy = buildAuditFindingsDeliverable([finding], null);
  const question = { ...buildAuditFindingsDeliverable([], null), contract_version: "audit-tools/audit-findings/v2",
    question_review: { schema_version: "audit-tools/question-review/v1", snapshot_id: "fixture", completion: "complete",
      inventory: [], omissions: [], lens_decisions: [], signal_dispositions: [], questions: [],
      findings: [], consolidations: [], accepted: [], adjudications: [], evidence: [] } };
  const { findings: _omitted, ...missing } = question;
  const reportPath = join(root, "audit-findings.json");
  const coverageState = { ...state, plan_coverage: { entries: [
    { finding_id: finding.id, disposition: "dropped_no_evidence" },
  ] } };
  for (const [name, source, count] of [
    ["legacy", legacy, 1], ["question", question, 0],
    ["missing", missing], ["string", { ...question, findings: "not an array" }],
    ["invalid", { ...question, findings: [finding] }],
  ]) {
    const reportOptions = { root, artifactsDir: join(root, ".audit-tools", "discovery-" + name) };
    const paths = intakePaths(reportOptions.artifactsDir);
    await put(reportPath, source);
    assert.equal(isAuditFindingsReport(source), count !== undefined, name);
    const preview = await decideNextStep(reportOptions);
    assert.equal(preview.step_kind, "confirm_auto_discovered_input");
    const row = (await readFile(preview.prompt_path, "utf8")).split("\n").find(line => line.includes("type: structured_audit"));
    assert.ok(row, name);
    if (count === undefined) {
      assert.match(row, /invalid report/);
      assert.doesNotMatch(row, /finding\(s\)/);
    } else {
      assert.ok(row.includes(count + " finding(s)"), row);
    }
    const binding = JSON.parse(await readFile(paths.discoveredInputOffer, "utf8"));
    await put(paths.discoveredInputAck, { ...binding, path: binding.path.replaceAll("\\", "/"), status: "confirmed" });
    const next = await decideNextStep(reportOptions);
    if (count === undefined) {
      assert.equal(next.step_kind, "collect_starting_point", name);
      assert.match(await readFile(next.prompt_path, "utf8"), /Invalid audit report:.*findings/s);
      await assert.rejects(readFile(paths.sourceManifest), { code: "ENOENT" });
      // Close may be looking at already-recorded sources that changed after intake.
      await put(reportPath, legacy);
      await decideNextStep({ ...reportOptions, input: reportPath });
      await put(reportPath, source);
    }
    const manifest = JSON.parse(await readFile(paths.sourceManifest, "utf8"));
    assert.equal(manifest.sources[0].type, "structured_audit");
    const coverage = await buildOutcomeCoverageLedger(coverageState, reportOptions);
    assert.deepEqual(coverage.entries[0].finding, name === "legacy" ? finding : undefined);
  }
});
