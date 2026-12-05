import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep} from "node:path";
import test, {describe} from "node:test";
import {promisify} from "node:util";
import {persistAnalyzerSettings} from "../dist/shared/analyzerPolicy.js";
import {EXTERNAL_ANALYZER_CANDIDATES} from "../dist/shared/analyzers/candidates.js";

const refs = ["src/app.ts", "src/value.ts"].map(path => ({path,start_line:1,end_line:1}));
const [app, value] = refs;
const empty = {relationships:[], disputes:[], checks:[], unresolved:[]};
const laneKeys = (step, role) => Object.keys(step.artifact_paths).filter(k =>
  k.startsWith("purpose_" + role + "_") && k.endsWith("_prompt"));
const one = (step, role) => {
  const keys = laneKeys(step, role);
  assert.equal(keys.length,1,role + " in " + JSON.stringify(step.progress));
  return keys[0];
};
const put = async (path, value) => {
  assert.ok(path, "Fixture submission must have an issued destination");
  await mkdir(dirname(path), {recursive:true});
  await writeFile(path,JSON.stringify(value));
};
async function readJson(path) {return JSON.parse(await readFile(path,"utf8"));}
async function worker(step,key,result,mode="independent") {
  const prompt = await readFile(step.artifact_paths[key],"utf8");
  const prompt_sha256 = prompt.match(/"prompt_sha256": "([a-f0-9]{64})"/)?.[1];
  assert.ok(prompt_sha256,key);
  await put(step.artifact_paths[key.replace(/_prompt$/,"_results")],{
    contract_version:"review-submission/v1",prompt_sha256,
    review:{mode,reason:"Independence and availability simulated by isolated fixture inputs."},result,
  });
  return prompt;
}
async function packet(step,key,name) {
  const prompt = await readFile(step.artifact_paths[key],"utf8");
  const paths = step.access.read_paths.filter(path => basename(path)===name && prompt.includes(path.replaceAll("\\","/")));
  assert.equal(paths.length,1,key+" "+name);
  return readJson(paths[0]);
}
async function primary(step,key,id,{source=value, declared=[source], contents, effect, claim, verification=[], requests=[], traces, mode="independent"}={}) {
  const contract = await packet(step,key,"finding-contract.json");
  const {empty_submission: seed} = contract;
  const {schema_version,snapshot_id,question_id,revision_id} = seed;
  const identity = {schema_version,snapshot_id,question_id,revision_id};
  const outcome = effect ? "findings" : "clean";
  const finding_id = "claim-"+id;
  const observations = [{...identity,observation_id:"obs",part_id:"assessment",kind:"source_confirmed",
    statement:contents ?? "The fallback accounts for the documented path.",source_refs:[source],evidence_refs:[]}];
  await worker(step,key,{narrative:"Traced the fixture from entry to result.",support_requests:requests,
    ...(traces ? {purpose_traces:traces} : {}),
    submission:{...seed,inspected_sources:declared,answer:{outcome,observations,
      parts:[{part_id:"assessment",outcome,observation_ids:["obs"]}],
      findings:effect ? [{schema_version,question_id,revision_id,finding_id,kind:"confirmed_defect",severity:"medium",confidence:"high",
        claim:claim ?? "The promised operation changes state unexpectedly",consequence:effect,next_step:"Preserve the state on failure",
        source_refs:[source],evidence_ids:[],observation_ids:["obs"],verification}] : []}}},mode);
  return {answer_id:seed.submission_id,finding_id};
}
async function fixture(t,focused, auditReview, delta=false) {
  const temp=await realpath(tmpdir());
  const root=await mkdtemp(join(temp,"auditor-handoff-entry-"));
  t.after(async () => {
    const sub=relative(temp,await realpath(root));
    assert.ok(sub.startsWith("auditor-handoff-entry-") && !isAbsolute(sub) && !sub.includes(sep));
    await rm(root,{recursive:true,force:true});
  });
  const bin=resolve("dist/audit/index.js");
  const env={...process.env,PATH:delta ? process.env.PATH : [dirname(process.execPath),...(process.env.SystemRoot ? [join(process.env.SystemRoot,"System32")] : [])].join(delimiter),
    AUDIT_CODE_STATE_DIR:join(root,"state")};
  delete env.AUDIT_TOOLS_CBM_BIN;
  const invoke = async (...argv) => JSON.parse((await promisify(execFile)(process.execPath,[bin,...argv],
    {cwd:root,env,windowsHide:true,timeout:25000})).stdout);
  const next = (...argv) => invoke("next-step", ...argv);
  await mkdir(join(root,"src"));
  await writeFile(join(root,"src/app.ts"),"export const apply = (state: string[]) => { state.splice(0); return false; };\n");
  await writeFile(join(root,"src/value.ts"),"export const display = (amount: number) => String(amount);\n");
  await persistAnalyzerSettings(root,Object.fromEntries([...EXTERNAL_ANALYZER_CANDIDATES.map(x=>x.id),"typescript","python","css","html","sql"].map(id=>[id,"skip"])));
  let deltaBase;
  if (delta) {
    const git = async (...args) => (await promisify(execFile)("git",args,{cwd:root,env,windowsHide:true,timeout:15000})).stdout.trim();
    await git("init","--quiet");
    await git("add","src");
    const commit=(message)=>git("-c","user.name=Audit Fixture","-c","user.email=fixture@example.invalid","-c","commit.gpgsign=false",
      "commit","--quiet","-m",message);
    await commit("Add fixture");
    deltaBase = await git("rev-parse","HEAD");
    await writeFile(join(root,"src/value.ts"),"export const display = (amount: number) => String(amount + 1);\n");
    await git("add","src/value.ts");
    await commit("Change display");
  }
  for (let i=0;i<14;i++) {
    const step=await next(...(i===0&&deltaBase?["--since",deltaBase]:[]));
    if (step.step_kind==="purpose_review") return {next,step,invoke,deltaBase};
    const prompt=await readFile(step.prompt_path,"utf8");
    const artifacts=step.artifact_paths;
    switch (step.step_kind) {
      case "functional_preflight":
        await put(artifacts.functional_preflight,{contract_version:"audit-functional-preflight/v1",run_id:step.run_id,repository_root:root,
          source_inspection:{available:true,evidence:"src/app.ts: exported apply"},
          relationship_inspection:{available:true,evidence:"Two independent exported operations"},decision:"ready"}); break;
      case "analyzer_selection":
        await put(artifacts.analyzer_selection,{input_sha256:prompt.match(/"input_sha256": "([a-f0-9]{64})"/)?.[1],
          decisions:[],additional_checks:[],gaps:[]}); break;
      case "analyzer_calibration":
        await put(artifacts.analyzer_calibration,{input_sha256:prompt.match(/"input_sha256": "([a-f0-9]{64})"/)?.[1],
          decisions:[{tool:"codebase-memory-mcp",action:"limited",reason:"No runner in fixture PATH",coverage:"Source used directly",
            recovery:{failure:"complete",disposition:"exhausted",detail:"Fixture PATH checked"}}],unresolved:[]}); break;
      case "confirm_intent":
        await put(artifacts.intent_checkpoint,{schema_version:"intent-checkpoint/v1",confirmed_at:new Date().toISOString(),confirmed_by:"host",
          scope_summary:focused ? "The one display operation" : "Repository-wide",
          intent_summary:focused ? "Check the display operation" : "full-audit",purpose_audit_scope:focused?"focused":"broad",
          ...(auditReview ? { audit_review:auditReview } : {})}); break;
      case "critical_flow_fallback":
        await put(artifacts.critical_flow_fallback_results,{flows:[{id:"display",name:"Display",entrypoints:["src/value.ts:1"],paths:["src/value.ts"],concerns:[]}]}); break;
      default:
        assert.fail("Unexpected normal-entry step " + step.step_kind + " " + prompt.slice(0,600));
    }
  }
  assert.fail("The normal entry point did not reach the auditor");
}
async function plan(t,focused, auditReview, mapFlows=false) {
  const {step,next:invokeNext,invoke}=await fixture(t,focused,auditReview);
  const next=async(...args)=>{
    const step=await invokeNext(...args);
    if (mapFlows || !step.progress?.summary.includes("repair behavior mapping") || args.includes("--pause-audit")) return step;
    const mapper=one(step,"mapper");
    const issued=await packet(step,mapper,"coverage-map-repair.json");
    await worker(step,mapper,{repairs:issued.map(({task})=>({id:task.id,action:"keep",reason:"No route was established in this fixture.",evidence:[value]}))});
    return invokeNext(...args);
  };
  const mapper=one(step,"mapper");
  const flows=await packet(step,mapper,"critical-flows.json");
  await worker(step,mapper,{goal:"Retain saved state and display values",nodes:[
    {id:"start",kind:"start",purpose:"Receive a value",regions:[value]},
    {id:"out",kind:"outcome",purpose:"Display value",regions:[value]},
    {id:"apply",kind:"step",purpose:"Apply an operation",regions:[app],uncertainty:"Not part of display flow."},
  ],edges:[{from:"start",to:"out",when:"The value is supplied"}],
  critical_traces:flows.map(flow=>mapFlows ? {flow_id:flow.id,paths:[["start","out"]]} :
      {flow_id:flow.id,paths:[],uncertainty:"Fixture flow not yet independently traced."})});
  const planning=await next();
  await worker(planning,one(planning,"lens_designer_owned"),{lenses:[
    {id:"behavior",purpose:"What does display return?",distinct_contribution:"Display contract",nodes:["start","out"],primary_regions:[value],inspect_regions:[],
      prompt:"Trace whether display preserves the supplied number."},
    ...(!focused ? [{id:"reliability",purpose:"What happens if applying fails?",distinct_contribution:"State after failure",nodes:["apply"],primary_regions:[app],
      inspect_regions:[],prompt:"Trace existing state after apply returns false."}] : []),
  ]},"degraded");
  return {next,invoke,discovery:await next(),flowIds:flows.map(flow=>"flow:"+flow.id)};
}

// Each fixture owns its source, Git index, and artifact directory.
describe("purpose audit entry", {concurrency: 3}, () => {
test("normal entry: focused review can finish without an auxiliary owner",async t=>{
  const {next,discovery}=await plan(t,true);
  const role=one(discovery,"focused_lead");
  assert.equal(discovery.progress.pending_packets,1);
  assert.equal(laneKeys(discovery,"behavior").length,0);
  await primary(discovery,role,"focused",{mode:"degraded",declared:[app]});
  await assert.rejects(next,/outside declared inspection/);
  await primary(discovery,role,"focused",{mode:"degraded",requests:[{question:"Bad scope",why:"Fixture exercises repair before sealing.",
    regions:[{path:"outside.ts",start_line:1,end_line:1}],action:"continue_owner"}]});
  await assert.rejects(next,/outside\.ts/);
  await primary(discovery,role,"focused",{mode:"degraded",contents:"String(amount) formats the value without changing the input.",requests:[{question:"What does the upstream public API promise about formatting?",
    why:"The external contract is not in the pinned snapshot.",regions:[value],action:"inaccessible"},
    {question:"Can the formatter mutate the input value?",why:"A mutation would change the caller's state.",
      regions:[value],action:"continue_owner"}]});
  const continuation=await next();
  const followup=one(continuation,"owner_followup");
  const trace=await packet(continuation,followup,"established-trace.json");
  assert.ok(trace.assignment_id);
  assert.match(trace.handoff.submission.answer.observations[0].statement,/without changing the input/);
  await worker(continuation,followup,{narrative:"String(amount) formats a primitive without mutating it.",inspected:[value],unresolved:[]},"degraded");
  const synthesis=await next();
  await worker(synthesis,one(synthesis,"lead_synthesis"),empty,"degraded");
  const done=await next();
  assert.equal(done.status,"blocked");
  const report=await readJson(done.artifact_paths.findings);
  assert.equal(report.findings.length,0);
  assert.equal(report.question_review.completion,"incomplete");
  assert.ok(report.question_review.material_gaps.some(gap=>gap.includes("upstream public API")));
  const prose=await readFile(done.artifact_paths.report,"utf8");
  assert.match(prose,/No findings confirmed/);
  assert.match(prose,/What does the upstream public API promise/);
});

test("normal entry: parallel blind reviewer, unavailable resume, seal, preserved merge and publication",async t=>{
  const {next,discovery}=await plan(t,false);
  const behavior=one(discovery,"behavior");
  const leadKeys=laneKeys(discovery,"lead");
  assert.equal(leadKeys.length,2);
  assert.equal(discovery.progress.pending_packets,3);
  const prompt=await readFile(discovery.artifact_paths[behavior],"utf8");
  assert.doesNotMatch(prompt,/Trace whether display preserves|Trace existing state after apply|prior-claims\.json|lead-review\.json/);
  const leads = await Promise.all(leadKeys.map(async k=>({k, q:(await packet(discovery,k,"finding-contract.json")).question.question_id})));
  const id = q=>leads.find(row=>row.q==="purpose:"+q).k;
  const lead=await primary(discovery,id("behavior"),"display",{effect:"The input is mutated before the returned text is formatted.",source:value,
    verification:[{kind:"assertion",obligation_id:"restore-original",expected:"Undo the claimed mutation.",source_refs:[value]}]});
  const second=await primary(discovery,id("reliability"),"apply",{claim:"The caller supplies a saved list",effect:"Failure clears the list.",source:app});
  await worker(discovery,behavior,{},"unavailable");
  const blocked=await next();
  assert.equal(blocked.status,"blocked");
  assert.equal(one(blocked,"behavior"),behavior);
  assert.equal(blocked.progress.pending_packets,1);
  assert.equal(laneKeys(blocked,"lead").length,0);
  const wide=await primary(blocked,behavior,"independent",{source:app,contents:"apply clears entries before returning false",
    claim:"A second caller holds an alias",effect:"Failure clears the list.",
    requests:[{question:"Can an alias still see the list after failure?",why:"This decides the scope of the alias effect.",
      regions:[app],action:"continue_owner"}]});
  const targeted=await next();
  const behaviorFollowup=one(targeted,"owner_followup");
  const behaviorTrace=await packet(targeted,behaviorFollowup,"established-trace.json");
  assert.equal(behaviorTrace.handoff.submission.submission_id,wide.answer_id);
  await worker(targeted,behaviorFollowup,{narrative:"Aliasing preserves list identity, not entries.",inspected:[app],unresolved:[]},"degraded");
  const followupKeys=laneKeys(targeted,"targeted_followup");
  // The off-flow module accounting may ask for a separate named trace.
  const synthesis=followupKeys.length ? (await (async()=>{
    for (const key of followupKeys) await worker(targeted,key,{narrative:"Failure clears existing entries",inspected:[app],
      unresolved:["Deployment contract absent from the fixture."]});
    return next();
  })()) : await next();
  // The sealed first answer is authoritative even if the inbox is overwritten.
  await worker(blocked,behavior,{},"unavailable");
  const same=await next();
  const synthesisKey=one(synthesis,"lead_synthesis");
  assert.equal(one(same,"lead_synthesis"),synthesisKey);
  const question={kind:"claim_challenge",members:[lead],question:"Does the format change also mutate the input?",regions:[value]};
  await worker(same,synthesisKey,{...empty,checks:[question]},"degraded");
  const independent=await next();
  const evidence=[{source:value,establishes:"String(amount) changes representation without mutating amount."}];
  await worker(independent,one(independent,"synthesis_check"),{answer:"Representation changes only.",outcome:"established",claim_disposition:"narrow",
    narrowing:{retained_claim:"Display formats the number as text",retained_consequence:"Number formatting yields text.",severity:"low",reason:"Only representation changes."},
    inspected:[value],evidence});
  const pausedAfterCheck=await next("--pause-audit");
  const pausedReport=await readJson(pausedAfterCheck.artifact_paths.findings);
  const pausedProse=await readFile(pausedAfterCheck.artifact_paths.report,"utf8");
  assert.equal(pausedAfterCheck.status,"blocked");
  assert.ok(pausedReport.findings.some(finding=>finding.summary==="Number formatting yields text."));
  assert.match(pausedProse,/Number formatting yields text\./);
  assert.doesNotMatch(pausedProse,/The input is mutated before the returned text is formatted\./);
  const reconsider=await next();
  const checks=await packet(reconsider,one(reconsider,"lead_synthesis"),"synthesis-checks.json");
  const relations=[{kind:"same_defect",members:[second,wide],title:"Applying a failed update clears shared state",
    rationale:"Both reports trace the same in-place clear before returning false.",
    differences:"Keep both the failure condition and observable effect on an alias of the same list.",
    evidence:[{source:app,establishes:"splice(0) changes the original object before the failure return."}],check_ids:[]}];
  await worker(reconsider,one(reconsider,"lead_synthesis"),{...empty,relationships:relations,disputes:[{claim:lead,disposition:"confirmed",
    rationale:"Retain the narrower observed effect.",evidence,check_ids:[checks.receipts[0].id]}]},"degraded");
  const done=await next();
  assert.equal(done.status,"blocked");
  const report=await readJson(done.artifact_paths.findings);
  const prose=await readFile(done.artifact_paths.report,"utf8");
  assert.equal(report.findings.length,2);
  assert.equal(report.question_review.accepted.filter(({submission})=>submission.submission_id===wide.answer_id).length,1);
  for (const finding of report.findings) {
    assert.ok(prose.includes(finding.title)); assert.ok(prose.includes(finding.summary));
  }
  assert.ok(report.findings.some(finding=>finding.summary==="Number formatting yields text."));
  assert.doesNotMatch(prose,/The input is mutated before the returned text is formatted\./);
  const archive=await readJson(done.artifact_paths.purpose_archive);
  assert.equal(archive.independent_behavior.first_handoff.result.submission.submission_id,wide.answer_id);
  const merged=report.findings.find(finding=>finding.question_review_sources.length===2);
  assert.match(merged.summary,/The caller supplies a saved list: Failure clears the list/);
  assert.match(merged.summary,/A second caller holds an alias: Failure clears the list/);
  const narrowed=report.findings.find(finding=>finding.summary==="Number formatting yields text.");
  assert.equal(narrowed.severity,"low");
  assert.deepEqual(narrowed.question_review_sources[0].verification,[]);
  assert.equal(report.question_review.accepted.find(({submission})=>submission.submission_id===lead.answer_id)
    .submission.answer.findings[0].verification[0].obligation_id,"restore-original");
  assert.equal(report.question_review.completion,"incomplete");
  assert.ok(report.question_review.material_gaps.some(gap=>gap.startsWith("Unresolved flow:")));
  assert.equal(archive.candidate_dispositions.find(row=>row.answer_id===second.answer_id).disposition,"merged");
  assert.ok(archive.candidate_dispositions.every(row=>row.final_finding_id));
});

test("normal entry preserves a historical question checkpoint without dispatching the retired graph", async t => {
  const {step, next} = await fixture(t, false);
  const {makePurposeReportBinding, buildPurposeReport} = await import("../dist/audit/orchestrator/purposeReport.js");
  const sources = { [app.path]: await readFile(join(step.repo_root, app.path), "utf8") };
  const binding = makePurposeReportBinding({
    snapshotId:"historical-snapshot", sources,
    lens:{id:"legacy",purpose:"Review unexpected state mutation",distinct_contribution:"Historical question",
      prompt:"Trace saved state when the operation returns false",nodes:[],primary_regions:[app],inspect_regions:[]},
  });
  const {schema_version,question_id,revision_id,snapshot_id} = binding.question;
  const identity = {schema_version,question_id,revision_id};
  const submission = {...identity,snapshot_id,assignment_id:binding.assignment.assignment_id,
    submission_id:"historical-answer",inspected_sources:[app],evidence_ids:[],limitations:[],
    answer:{outcome:"findings",parts:[{part_id:"assessment",outcome:"findings",observation_ids:["obs"]}],
      observations:[{...identity,snapshot_id,observation_id:"obs",part_id:"assessment",kind:"source_confirmed",
        statement:"The failed operation removes every saved item before returning false.",source_refs:[app],evidence_refs:[]}],
      findings:[{...identity,finding_id:"historical-defect",kind:"confirmed_defect",severity:"medium",confidence:"high",
        claim:"A failure clears saved state.",consequence:"The caller loses saved items despite the failure indication.",
        next_step:"Preserve state when the operation fails.",source_refs:[app],evidence_ids:[],observation_ids:["obs"],verification:[]}]}};
  const report = buildPurposeReport({bindings:[binding],submissions:[submission],auditRead:null,coverageGapPaths:[],
    acceptedAt:"2026-12-04T00:00:00Z"});
  const planPath=join(step.artifacts_dir,"review_plan.json");
  const reportPath=join(step.artifacts_dir,"audit-findings.json");
  await put(planPath,{schema_version,snapshot_id,inventory:[],questions:[binding.question],omissions:[],lens_decisions:[]});
  await put(reportPath,report);
  const originalPlan=await readFile(planPath);
  const originalReport=await readFile(reportPath);
  for (let resume=0;resume<2;resume++) {
    const partial=await next();
    assert.equal(partial.step_kind,"purpose_review");
    assert.equal(partial.status,"blocked");
    assert.equal(partial.progress.pending_packets,0);
    assert.deepEqual(partial.access.write_paths,[]);
    const findings=await readJson(partial.artifact_paths.findings);
    assert.equal(findings.question_review.completion,"incomplete");
    assert.deepEqual(findings.findings.map(x=>x.id),report.findings.map(x=>x.id));
    assert.deepEqual(findings.question_review.accepted,report.question_review.accepted);
    const markdown=await readFile(partial.artifact_paths.report,"utf8");
    assert.match(markdown,/Coverage: \*\*incomplete\*\*/);
    assert.match(markdown,/A failure clears saved state/);
    assert.deepEqual(await readFile(planPath),originalPlan);
    assert.deepEqual(await readFile(reportPath),originalReport);
    const status=JSON.parse((await promisify(execFile)(process.execPath,[resolve("dist/audit/index.js"),"status"],
      {cwd:step.repo_root,windowsHide:true,timeout:25000})).stdout);
    assert.equal(status.status,"partial");
    assert.equal(status.purpose_review_handoff.completion,"incomplete");
    assert.deepEqual(status.purpose_review_handoff.material_gaps,findings.question_review.material_gaps);
    assert.ok(findings.question_review.material_gaps.every(gap => markdown.includes(gap)));
    if (resume===0) {
      // An interrupted or overwritten Markdown render cannot look current
      // simply because the older JSON remained on disk.
      await writeFile(partial.artifact_paths.report,"interrupted render");
      await assert.rejects(promisify(execFile)(process.execPath,[resolve("dist/audit/index.js"),"status"],
        {cwd:step.repo_root,windowsHide:true,timeout:25000}), error =>
        Number(error.code)===1 && JSON.parse(error.stdout).status==="current_step_unavailable");
    }
  }
});

test("normal entry gives the purpose mapper historical charter evidence instead of another charter lane", async t => {
  const {step,next} = await fixture(t,false);
  const charter=join(step.artifacts_dir,"charter_register.json");
  await put(charter,{
    schema_version:"charter-register/v5",generated_at:"2026-12-03T12:00:00Z",target:"charter",
    ceiling:{rung:"deep"},lanes:[],candidates:[],correspondences:[],differences:[],findings:[],
    comparison_pending:true,validation_issues:[],citation_validation:{status:"no_citations"},evidence_coverage:[],
  });
  const saved=await readFile(charter);
  const resumed=await next();
  assert.equal(resumed.step_kind,"purpose_review");
  const mapper=one(resumed,"mapper");
  const prompt=await readFile(resumed.artifact_paths[mapper],"utf8");
  assert.match(prompt,/existing charter is historical input only/i);
  assert.deepEqual(await readFile(charter),saved);
});

test("normal entry: explicit independence challenges an unflagged plan",async t=>{
  const {discovery}=await plan(t,false,{independently_review_plan_and_primaries:true,skip_optional_challenges:true});
  const key=one(discovery,"plan_challenger");
  const proposal=await packet(discovery,key,"lens-plan.json");
  assert.equal(proposal.plan.blocking_boundary,undefined);
  assert.equal(laneKeys(discovery,"lead").length,0);
  assert.match(await readFile(discovery.artifact_paths[key],"utf8"),/Challenge the plan independently/);
});

test("normal entry: residual coverage recomputes after a partial and survives pause",async t=>{
  const {next,invoke,discovery}=await plan(t,false,{coverage:"comprehensive"},true);
  const candidates=laneKeys(discovery,"lead");
  await primary(discovery,candidates[0],"retained",{source:value,effect:"A number is returned as text."});
  await primary(discovery,candidates[1],"partial",{source:value});
  await primary(discovery,one(discovery,"behavior"),"blind",{source:value});
  const initial=await next();
  for (const k of laneKeys(initial,"targeted_followup")) {
    await worker(initial,k,{narrative:"Only the formatting code was read.", inspected:[value],
      unresolved:[]});
  }
  const fresh=await next();
  assert.match(fresh.progress.summary,/remaining required ranges and behaviors/);
  const packets=await Promise.all(laneKeys(fresh,"targeted_followup").map(k=>packet(fresh,k,"followups.json")));
  assert.ok(packets.some(p=>p.task.kind==="ranges" && p.task.regions.some(r=>r.path===app.path)));
  assert.ok(packets.some(p=>p.task.kind==="behavior" && p.purpose_tasks.some(task=>task.id==="module:apply")));
  const paused=await next("--pause-audit");
  assert.equal(paused.status,"blocked");
  const machine=await readJson(paused.artifact_paths.findings);
  const prose=await readFile(paused.artifact_paths.report,"utf8");
  const status=await invoke("status");
  assert.equal(status.status,"partial");
  assert.equal(status.purpose_review_handoff.completion,machine.question_review.completion);
  assert.deepEqual(status.purpose_review_handoff.material_gaps,machine.question_review.material_gaps);
  assert.ok(machine.findings.some(finding=>finding.summary.includes("A number is returned as text")));
  assert.ok(machine.question_review.material_gaps.every(gap=>prose.includes(gap)));
  const resumed=await next();
  assert.deepEqual(laneKeys(resumed,"targeted_followup"),laneKeys(fresh,"targeted_followup"),JSON.stringify(resumed));
  let withheldFlow, unavailableKey;
  for (const k of laneKeys(resumed,"targeted_followup")) {
    const {task}=await packet(resumed,k,"followups.json");
    if (task.kind==="behavior" && task.task.kind==="flow" && !unavailableKey) {
      unavailableKey=k;
      withheldFlow=task.task.id;
      await worker(resumed,k,{},"unavailable");
    } else {
      await worker(resumed,k,{narrative:"The isolated reviewer did not finish the trace.",inspected:[],unresolved:["Trace did not reach caller outcome."]});
    }
  }
  assert.ok(unavailableKey);
  const retry=await next();
  assert.match(retry.progress.summary,/remaining required ranges and behaviors/);
  assert.notDeepEqual(laneKeys(retry,"targeted_followup"),laneKeys(fresh,"targeted_followup"));
  const retryPrompts=await Promise.all(laneKeys(retry,"targeted_followup").map(k=>readFile(retry.artifact_paths[k],"utf8")));
  assert.ok(retryPrompts.some(prompt=>prompt.includes("earned-coverage.json")));
  assert.ok(laneKeys(retry,"targeted_followup").includes(unavailableKey));
  const acceptedLater=[];
  for (const key of laneKeys(retry,"targeted_followup")) {
    if (key===unavailableKey) continue;
    acceptedLater.push(key);
    const {task,purpose_tasks}=await packet(retry,key,"followups.json");
    if (task.kind==="ranges") {
      await worker(retry,key,{narrative:"Inspected the exact remaining contiguous source range.",inspected:task.regions,unresolved:[]});
      continue;
    }
    const trace=purpose_tasks[0];
    const evidence=trace.nodes.map(node=>[node.id,node.regions[0].path,node.regions[0].start_line,node.regions[0].end_line]);
    const path_receipts=trace.paths.map((path,i)=>[i,"Caller receives the documented result.",path.slice(1).map((node,j)=>{
      const [, ...region]=evidence.find(entry=>entry[0]===node);
      return [j,...region];
    })]);
    await worker(retry,key,{narrative:"Established the required caller outcome.",inspected:task.regions,unresolved:[],
      purpose_traces:[{id:trace.id,status:"checked",outcome:"Caller receives the documented result.",evidence,
        ...(trace.kind==="flow"?{path_receipts}:{})}]});
  }
  assert.ok(acceptedLater.length);
  const deferred=await next();
  assert.equal(deferred.status,"blocked");
  assert.deepEqual(laneKeys(deferred,"targeted_followup"),[unavailableKey]);
  const partial=(await readJson(deferred.artifact_paths.findings)).question_review.material_gaps;
  assert.ok(partial.some(gap=>gap.includes(withheldFlow)));
  assert.ok(!partial.some(gap=>gap.startsWith("Uninspected required range")));
  await worker(deferred,unavailableKey,{narrative:"The trace needs an inaccessible contract.",inspected:[],unresolved:[],
    blocker:{missing_observation:"External callback contract",prevented_by:"The documented host contract is absent.",
      alternative_unavailable_because:"No source fallback establishes the host callback."}});
  const synthesis=await next();
  await worker(synthesis,one(synthesis,"lead_synthesis"),empty,"degraded");
  const done=await next();
  const gaps=(await readJson(done.artifact_paths.findings)).question_review.material_gaps;
  assert.equal(done.status,"blocked");
  assert.ok(gaps.some(gap=>gap.includes(withheldFlow) && gap.includes("External callback contract")));
  assert.ok(done.allowed_commands.some(command=>command.includes("--retry-coverage")));
});

test("normal entry: an evidenced focused operation publishes a complete zero-finding audit",async t=>{
  const {next,invoke,discovery,flowIds}=await plan(t,true,undefined,true);
  await primary(discovery,one(discovery,"focused_lead"),"clean",{mode:"degraded",
    traces:flowIds.map(id=>({id,status:"checked",outcome:"Formatting returns text and leaves the source unchanged.",
      evidence:[["start",value.path,1,1],["out",value.path,1,1]],
      path_receipts:[[0,"String returns the expected text",[[0,value.path,1,1]]]]}))});
  const synthesis=await next();
  const initialKey=one(synthesis,"lead_synthesis");
  await worker(synthesis,initialKey,{...empty,unresolved:["Whether the caller's output changes remains unresolved."]},"degraded");
  const incomplete=await next();
  assert.equal(incomplete.status,"blocked");
  assert.ok(incomplete.allowed_commands.some(command=>command.includes("--retry-synthesis")));
  const reopened=await next("--retry-synthesis");
  const reopenedKey=one(reopened,"lead_synthesis");
  assert.notEqual(reopenedKey,initialKey);
  assert.equal(reopened.progress.pending_packets,1);
  const previous=await packet(reopened,reopenedKey,"reopened-synthesis.json");
  assert.match(previous.unresolved[0],/output changes/);
  assert.equal(one(await next(),"lead_synthesis"),reopenedKey);
  await worker(reopened,reopenedKey,empty,"degraded");
  const done=await next();
  const machine=await readJson(done.artifact_paths.findings);
  const status=await invoke("status");
  assert.equal(done.status,"complete");
  assert.equal(status.status,"complete");
  assert.equal(machine.question_review.completion,"complete");
  assert.equal(machine.findings.length,0);
});

test("normal entry: a frozen wrong route is corrected without redoing accepted reviews",async t=>{
  const {next,invoke,discovery,flowIds}=await plan(t,true,undefined,true);
  assert.ok(flowIds.length);
  await primary(discovery,one(discovery,"focused_lead"),"clean",{mode:"degraded",
    traces:flowIds.map(id=>({id,status:"unresolved",outcome:"The mapped route uses the wrong entrypoint.",evidence:[]}))});
  const repair=await next();
  const key=one(repair,"mapper");
  const issued=await packet(repair,key,"coverage-map-repair.json");
  assert.deepEqual(issued.map(({task})=>task.id),flowIds);
  const decisions=issued.map(({task})=>({id:task.id,action:"route",reason:"The actual entry returns the converted value.",
    evidence:[value],nodes:[{id:"display",kind:"start",purpose:"Receive call to display",regions:[value]},
      {id:"returned",kind:"outcome",purpose:"Return string",regions:[value]}],
    edges:[{from:"display",to:"returned",when:"String conversion completes"}],paths:[["display","returned"]]}));
  await worker(repair,key,{repairs:[...decisions,{...decisions[0],id:"unissued"}]});
  await assert.rejects(next,/Unexpected or duplicate map repair/);
  await worker(repair,key,{repairs:decisions});
  const retrace=await next();
  assert.equal(laneKeys(retrace,"focused_lead").length,0);
  const traceKeys=laneKeys(retrace,"targeted_followup");
  assert.equal(traceKeys.length,flowIds.length);
  assert.deepEqual(laneKeys(await next(),"targeted_followup"),traceKeys);
  for(const traceKey of traceKeys) {
    const {purpose_tasks:[task]}=await packet(retrace,traceKey,"followups.json");
    assert.ok(flowIds.includes(task.id));
    assert.deepEqual(task.paths,[["display","returned"]]);
    await worker(retrace,traceKey,{narrative:"Inspected the corrected route.",inspected:[value],unresolved:[],
      purpose_traces:[{id:task.id,status:"checked",outcome:"The caller receives the converted string.",
        evidence:[["display",value.path,1,1],["returned",value.path,1,1]],
        path_receipts:[[0,"String conversion result is returned",[[0,value.path,1,1]]]]}]});
  }
  const integration=await next();
  await worker(integration,one(integration,"lead_synthesis"),empty,"degraded");
  const done=await next();
  assert.equal(done.status,"complete");
  assert.equal((await invoke("status")).status,"complete");
});

test("normal entry: delta survives preflight and continuation without repeating --since",async t=>{
  const {next,step,deltaBase}=await fixture(t,true,undefined,true);
  assert.ok(deltaBase);
  const first=await packet(step,one(step,"mapper"),"purpose-inventory.json");
  assert.equal(first.scope.mode,"delta");
  assert.equal(first.scope.since,deltaBase);
  assert.deepEqual(first.scope.seed_files,[value.path]);
  assert.deepEqual(first.files.map(file=>file.path),[value.path]);
  const restored=await next();
  assert.equal(one(restored,"mapper"),one(step,"mapper"));
  assert.equal((await packet(restored,one(restored,"mapper"),"purpose-inventory.json")).snapshot,first.snapshot);
});

for (const unavailable of [false,true]) test("normal entry: residual evidence supersedes " +
  (unavailable ? "unavailable" : "partial") + " supplemental coverage only", async t => {
  const {next,discovery}=await plan(t,false,{coverage:"comprehensive"},true);
  for (const [i,key] of laneKeys(discovery,"lead").entries()) await primary(discovery,key,"owner-"+i,{source:value});
  await primary(discovery,one(discovery,"behavior"),"blind",{source:value});
  const initial=await next();
  const original=laneKeys(initial,"targeted_followup");
  assert.ok(original.length);
  for (const key of original) await worker(initial,key,
    {narrative:"Only formatting has been inspected.",inspected:[value],unresolved:["The issued trace remains open."]},
    unavailable?"unavailable":"independent");
  const residual=await next();
  const residualKeys=laneKeys(residual,"targeted_followup").filter(key=>!original.includes(key));
  assert.ok(residualKeys.length);
  for (const key of residualKeys) {
    const {task,purpose_tasks}=await packet(residual,key,"followups.json");
    const trace=purpose_tasks[0];
    const evidence=trace?.nodes.map(node=>[node.id,node.regions[0].path,node.regions[0].start_line,node.regions[0].end_line]) ?? [];
    const path_receipts=trace?.paths.map((path,i)=>[i,"Observed caller outcome.",path.slice(1).map((node,j)=>[
      j,...evidence.find(entry=>entry[0]===node).slice(1),
    ])]);
    await worker(residual,key,{narrative:"Inspected the remaining issued evidence.",inspected:task.regions,unresolved:[],
      ...(trace?{purpose_traces:[{id:trace.id,status:"checked",outcome:"Observed caller outcome.",evidence,
        ...(trace.kind==="flow"?{path_receipts}:{})}]}:{})});
  }
  const synthesis=await next();
  await worker(synthesis,one(synthesis,"lead_synthesis"),empty,"degraded");
  const done=await next();
  assert.equal(done.status,"complete");
  const result=await readJson(done.artifact_paths.findings);
  assert.ok(!result.question_review.material_gaps?.includes("The issued trace remains open."));
});

for (const disposition of ["reject","unresolved"]) test("normal entry: partial publication applies an accepted " + disposition +
  " before integration", async t => {
  const {next,discovery,flowIds}=await plan(t,true,undefined,true);
  const original="The formatter changes the caller's numeric input.";
  const finding=await primary(discovery,one(discovery,"focused_lead"),"tentative",{mode:"degraded",effect:original,
    traces:flowIds.map(id=>({id,status:"checked",outcome:"The formatter returns text.",
      evidence:[["start",value.path,1,1],["out",value.path,1,1]],
      path_receipts:[[0,"Returns text",[[0,value.path,1,1]]]]}))});
  const synthesis=await next();
  const request={kind:"claim_challenge",members:[finding],question:"Does formatting change the input?",regions:[value]};
  await worker(synthesis,one(synthesis,"lead_synthesis"),{...empty,checks:[request]},"degraded");
  const check=await next();
  await worker(check,one(check,"synthesis_check"),{answer:"The pinned expression returns only text.",
    outcome:disposition==="reject"?"refuted":"inconclusive",claim_disposition:disposition,inspected:[value],
    evidence:[{source:value,establishes:"String returns a new string."}]});
  const paused=await next("--pause-audit");
  assert.equal(paused.status,"blocked");
  const result=await readJson(paused.artifact_paths.findings);
  const prose=await readFile(paused.artifact_paths.report,"utf8");
  assert.equal(result.findings.length,0);
  assert.ok(!prose.includes(original));
  assert.equal(result.question_review.finding_holds.find(row=>row.finding_id===finding.finding_id).disposition,
    disposition==="reject"?"rejected":"unresolved");
  if (disposition === "unresolved") {
    const follow = await next();
    const oldChecks = await packet(follow,one(follow,"lead_synthesis"),"synthesis-checks.json");
    await worker(follow,one(follow,"lead_synthesis"),{...empty,disputes:[{
      claim:finding,disposition:"unresolved",evidence:[],rationale:"The source leaves the caller question open.",
      check_ids:[oldChecks.receipts[0].id],
    }]}, "degraded");
    const blocked = await next();
    assert.ok(blocked.allowed_commands.some(command=>command.includes("--retry-synthesis")));
    const retry = await next("--retry-synthesis");
    assert.equal(retry.status,"ready");
    assert.equal(laneKeys(retry,"lead_synthesis").length,1);
  }
});

});
