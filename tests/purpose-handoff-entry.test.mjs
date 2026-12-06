import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {execFile} from "node:child_process";
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep} from "node:path";
import test from "node:test";
import {promisify} from "node:util";
import {persistAnalyzerSettings} from "../dist/shared/analyzerPolicy.js";
import {readAnalyzerCoverageGaps} from "../dist/audit/orchestrator/analyzerCalibration.js";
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
async function fixture(t) {
  const temp=await realpath(tmpdir());
  const root=await mkdtemp(join(temp,"auditor-handoff-entry-"));
  t.after(async () => {
    const sub=relative(temp,await realpath(root));
    assert.ok(sub.startsWith("auditor-handoff-entry-") && !isAbsolute(sub) && !sub.includes(sep));
    await rm(root,{recursive:true,force:true});
  });
  const bin=resolve("dist/audit/index.js");
  const env={...process.env,PATH:[dirname(process.execPath),...(process.env.SystemRoot ? [join(process.env.SystemRoot,"System32")] : [])].join(delimiter),
    AUDIT_CODE_STATE_DIR:join(root,"state")};
  delete env.AUDIT_TOOLS_CBM_BIN;
  const invoke = async (...argv) => JSON.parse((await promisify(execFile)(process.execPath,[bin,...argv],
    {cwd:root,env,windowsHide:true,timeout:25000})).stdout);
  const next = (...argv) => invoke("next-step", ...argv);
  await mkdir(join(root,"src"));
  await writeFile(join(root,"src/app.ts"),"export const apply = (state: string[]) => { state.splice(0); return false; };\n");
  await writeFile(join(root,"src/value.ts"),"export const display = (amount: number) => String(amount);\n");
  await persistAnalyzerSettings(root,Object.fromEntries([...EXTERNAL_ANALYZER_CANDIDATES.map(x=>x.id),"typescript","python","css","html","sql"].map(id=>[id,"skip"])));
  for (let i=0;i<14;i++) {
    const step=await next();
    if (step.step_kind==="purpose_review") return {next,step,invoke};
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
          scope_summary:"Repository-wide",intent_summary:"full-audit",purpose_audit_scope:"broad"}); break;
      case "critical_flow_fallback":
        await put(artifacts.critical_flow_fallback_results,{flows:[{id:"display",name:"Display",entrypoints:["src/value.ts:1"],paths:["src/value.ts"],concerns:[]}]}); break;
      default:
        assert.fail("Unexpected normal-entry step " + step.step_kind + " " + prompt.slice(0,600));
    }
  }
  assert.fail("The normal entry point did not reach the auditor");
}
async function plan(t) {
  const {step,next:invokeNext,invoke}=await fixture(t);
  const next=async(...args)=>{
    const step=await invokeNext(...args);
    if (!step.progress?.summary.includes("repair behavior mapping") || args.includes("--pause-audit")) return step;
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
  critical_traces:flows.map(flow=>({flow_id:flow.id,paths:[],uncertainty:"Fixture flow not yet independently traced."}))});
  const planning=await next();
  await worker(planning,one(planning,"lens_designer_owned"),{lenses:[
    {id:"behavior",purpose:"What does display return?",distinct_contribution:"Display contract",nodes:["start","out"],primary_regions:[value],inspect_regions:[],
      prompt:"Trace whether display preserves the supplied number."},
    {id:"reliability",purpose:"What happens if applying fails?",distinct_contribution:"State after failure",nodes:["apply"],primary_regions:[app],
      inspect_regions:[],prompt:"Trace existing state after apply returns false."},
  ]},"degraded");
  return {next,discovery:await next(),invoke};
}

test("normal entry: parallel blind reviewer, unavailable resume, seal, preserved merge and publication",async t=>{
  const {next,discovery,invoke}=await plan(t);
  // A retained checkpoint may have raw analyzer statuses without a current
  // calibration receipt, including after the evidence has changed.
  const retained=join(discovery.repo_root,"retained-calibration-fixture");
  await put(join(retained,"analyzer-calibration.json"),{input_sha256:"0".repeat(64),decisions:[],unresolved:[]});
  const coverage=await readAnalyzerCoverageGaps(retained,{external_analyzer_acquisition:{enabled:true,tool_statuses:[
    {tool:"eslint",status:"failed",resolved:true},
    {tool:"knip",status:"success",resolved:true},
  ]}});
  assert.deepEqual(coverage,["eslint (failed): no current analyzer calibration verifies coverage."]);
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
  // An invalid seal, unlike a valid one, can be reopened without deleting evidence.
  const lane=behavior.replace(/_prompt$/,"");
  const behaviorInbox=blocked.artifact_paths[behavior.replace(/_prompt$/,"_results")];
  const artifactsDir=discovery.artifacts_dir;
  const seal=join(artifactsDir,"purpose-review","sealed",lane+".json");
  const goodSeal=await readFile(seal);
  await assert.rejects(invoke("reopen-lane","--lane",lane),/No validation refusal matches/);
  await assert.rejects(invoke("reopen-lane","--lane","../other"),/exact purpose lane ID/);
  await writeFile(seal,"{broken JSON");
  await assert.rejects(next(), error => {
    assert.match(error.message,/reopen-lane.*purpose_behavior_/);
    const continuation=error.message.split(", then run ")[1]?.split(" for a fresh submission.")[0] ?? "";
    assert.match(continuation,/next-step --root .* --artifacts-dir /);
    assert.ok(continuation.replaceAll("\\","/").includes(artifactsDir.replaceAll("\\","/")));
    return true;
  });
  const reopen=await invoke("reopen-lane","--lane",lane);
  assert.equal(reopen.status,"reopened");
  assert.equal(await readFile(reopen.archived_seal,"utf8"),"{broken JSON");
  assert.equal((await readJson(reopen.archived_inbox)).review.mode,"unavailable");
  const ledger=(await readFile(join(artifactsDir,"submissions","submission-ledger.jsonl"),"utf8")).trim().split("\n").map(line=>JSON.parse(line));
  assert.ok(ledger.some(row=>row.lane===lane && row.kind==="removed_by_operator" && row.message.includes(reopen.archived_seal)));
  const redispatched=await next();
  assert.equal(one(redispatched,"behavior"),behavior);
  assert.equal(laneKeys(redispatched,"lead").length,0);
  await writeFile(behaviorInbox,goodSeal);
  const reaccepted=await next();
  assert.equal(one(reaccepted,"lead_synthesis"),synthesisKey);
  assert.equal(one(same,"lead_synthesis"),synthesisKey);
  const question={kind:"claim_challenge",members:[lead],question:"Does the format change also mutate the input?",regions:[value]};
  await worker(reaccepted,synthesisKey,{...empty,checks:[question]},"degraded");
  const independent=await next();
  const evidence=[{source:value,establishes:"String(amount) changes representation without mutating amount."}];
  await worker(independent,one(independent,"synthesis_check"),{answer:"Representation changes only.",outcome:"established",claim_disposition:"narrow",
    narrowing:{retained_claim:"Display formats the number as text",retained_consequence:"Number formatting yields text.",severity:"low",reason:"Only representation changes."},
    inspected:[value],evidence});
  const pausedAfterCheck=await next("--pause-audit");
  const pausedReport=await readJson(pausedAfterCheck.artifact_paths.findings);
  const pausedProse=await readFile(pausedAfterCheck.artifact_paths.report,"utf8");
  assert.equal(pausedAfterCheck.status,"blocked");
  const pausedAnalyzerGaps=pausedReport.question_review.analyzer_coverage_gaps;
  assert.ok(pausedAnalyzerGaps.some(gap=>gap.includes("Source used directly")));
  for (const gap of pausedAnalyzerGaps) assert.ok(pausedProse.includes(gap),gap);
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
  // A pause still applies when final integration is already sealed. The
  // accepted decisions are projected, but no completed report is promoted.
  const pausedWithFinal=await next("--pause-audit");
  const finalPauseReport=await readJson(pausedWithFinal.artifact_paths.findings);
  assert.equal((await invoke("status")).status,"partial");
  assert.ok(finalPauseReport.question_review.material_gaps.includes("The operator paused this audit."));
  assert.match(await readFile(pausedWithFinal.artifact_paths.report,"utf8"),/The operator paused this audit\./);
  assert.equal(finalPauseReport.findings.length,2);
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
  // Simulate the durable files left just after terminal promotion, before
  // next-step writes the completed handoff. The prior partial step is still current.
  const artifacts = done.artifacts_dir;
  const complete = structuredClone(report);
  complete.question_review.completion = "complete";
  delete complete.question_review.material_gaps;
  const markdown = "# Fixture completed audit\n";
  const machine = JSON.stringify(complete);
  const digest = value => createHash("sha256").update(value).digest("hex");
  for (const dir of [artifacts, dirname(artifacts)]) {
    await writeFile(join(dir,"audit-report.md"),markdown);
    await writeFile(join(dir,"audit-findings.json"),machine);
  }
  await put(join(dirname(artifacts),"audit-report-publication.json"),{
    version:1, markdown_sha256:digest(markdown), findings_sha256:digest(machine),
  });
  await put(join(artifacts,"purpose-completion.json"),{
    version:1, snapshot:complete.question_review.snapshot_id, markdown_hash:digest(markdown), findings_hash:digest(machine),
  });
  await put(join(artifacts,"run-ended.json"),{});
  const recovered = await next();
  assert.equal(recovered.step_kind,"purpose_review");
  assert.equal(recovered.status,"complete");
  assert.equal(await readFile(recovered.artifact_paths.report,"utf8"),markdown);
  assert.equal(await readFile(recovered.artifact_paths.findings,"utf8"),machine);
  assert.equal((await invoke("status")).status,"complete");
  // A persisted completion step is not proof that a caller got the response.
  const replay = await next();
  assert.equal(replay.status,"complete");
  assert.equal(await readFile(replay.artifact_paths.findings,"utf8"),machine);
  await next("--start-new");
  await assert.rejects(readFile(join(artifacts,"purpose-completion.json")), {code:"ENOENT"});
});
