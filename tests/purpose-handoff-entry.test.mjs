import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep} from "node:path";
import test from "node:test";
import {promisify} from "node:util";
import {persistAnalyzerSettings} from "../dist/shared/analyzerPolicy.js";
import {EXTERNAL_ANALYZER_CANDIDATES} from "../dist/shared/analyzers/candidates.js";
import {loadArtifactBundle} from "../dist/audit/io/artifacts.js";
import {readRunSourceRoot} from "../dist/audit/io/runSnapshot.js";
import {preparePurposeAuditStep} from "../dist/audit/cli/purposeAuditStep.js";
import {writeCurrentStep} from "../dist/audit/cli/steps.js";
import {runCli} from "../dist/audit/cli.js";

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
async function fixture(t, full) {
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
  const savedEnv=Object.fromEntries(["PATH","AUDIT_CODE_STATE_DIR","AUDIT_TOOLS_CBM_BIN","GIT_CEILING_DIRECTORIES"].map(key=>[key,process.env[key]]));
  t.after(()=>{
    for (const [key,value] of Object.entries(savedEnv)) {
      if (value===undefined) delete process.env[key];
      else process.env[key]=value;
    }
  });
  process.env.PATH=env.PATH;
  process.env.AUDIT_CODE_STATE_DIR=env.AUDIT_CODE_STATE_DIR;
  delete process.env.AUDIT_TOOLS_CBM_BIN;
  const fresh = async (...argv) => JSON.parse((await promisify(execFile)(process.execPath,[bin,...argv],
    {cwd:root,env,windowsHide:true,timeout:25000})).stdout);
  const next = async () => {
    const {log}=console;
    const exitCode=process.exitCode;
    const lines=[];
    try {
      console.log=line=>lines.push(line);
      process.exitCode=0;
      await runCli([process.execPath,bin,"next-step","--root",root]);
      assert.equal(process.exitCode,0,lines.join("\n"));
      return JSON.parse(lines.join("\n"));
    } finally {
      console.log=log;
      process.exitCode=exitCode;
    }
  };
  await mkdir(join(root,"src"));
  await writeFile(join(root,"src/app.ts"),"export const apply = (state: string[]) => { state.splice(0); return false; };\n");
  await writeFile(join(root,"src/value.ts"),"export const display = (amount: number) => String(amount);\n");
  await persistAnalyzerSettings(root,Object.fromEntries([...EXTERNAL_ANALYZER_CANDIDATES.map(x=>x.id),"typescript","python","css","html","sql"].map(id=>[id,"skip"])));
  for (let i=0;i<14;i++) {
    const step=i===0 ? await fresh("next-step") : await next();
    if (step.step_kind==="purpose_review") return {step,fresh,root};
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
          scope_summary:"Repository-wide",intent_summary:"full-audit",purpose_audit_scope:"broad",
          ...(full ? {audit_review:{independently_review_plan_and_primaries:true}} : {})}); break;
      case "critical_flow_fallback":
        await put(artifacts.critical_flow_fallback_results,{flows:[{id:"display",name:"Display",entrypoints:["src/value.ts:1"],paths:["src/value.ts"],concerns:[]}]}); break;
      default:
        assert.fail("Unexpected normal-entry step " + step.step_kind + " " + prompt.slice(0,600));
    }
  }
  assert.fail("The normal entry point did not reach the auditor");
}
async function plan(t, route, full) {
  const {step,fresh,root}=await fixture(t,full);
  // The CLI already froze the source and reached purpose review. Its upstream
  // artifacts are unchanged in this scenario; drive that production phase
  // directly between the real CLI retry, completion, and replay boundaries.
  const artifactsDir=step.artifacts_dir;
  const sourceRoot=await readRunSourceRoot(root,artifactsDir);
  const bundle=await loadArtifactBundle(artifactsDir,{});
  const purposeStep=async()=>writeCurrentStep(await preparePurposeAuditStep({root,sourceRoot,artifactsDir,bundle}));
  const next=async()=>{
    const nextStep=await purposeStep();
    if (!nextStep.progress?.summary.includes("repair behavior mapping")) return nextStep;
    const mapper=one(nextStep,"mapper");
    const issued=await packet(nextStep,mapper,"coverage-map-repair.json");
    await worker(nextStep,mapper,{repairs:issued.map(({task})=>({
      id:task.id,action:"route",reason:"Separate the normal and alternate result paths.",evidence:[value],...route,
    }))});
    return purposeStep();
  };
  const mapper=one(step,"mapper");
  const flows=await packet(step,mapper,"critical-flows.json");
  const flowIds=flows.map(flow=>"flow:"+flow.id);
  await worker(step,mapper,{goal:"Retain saved state and display values",nodes:[
    {id:"start",kind:"start",purpose:"Receive a value",regions:[value]},
    {id:"out",kind:"outcome",purpose:"Display value",regions:[value]},
    {id:"apply",kind:"step",purpose:"Apply an operation",regions:[app],uncertainty:"Not part of display flow."},
  ],edges:[{from:"start",to:"out",when:"The value is supplied"}],
  critical_traces:flows.map(flow=>({flow_id:flow.id,paths:[["start","out"]]}))});
  const planning=await next();
  await worker(planning,one(planning,"lens_designer_owned"),{lenses:[
    {id:"behavior",purpose:"What does display return?",distinct_contribution:"Display contract",nodes:["start","out"],primary_regions:[value],inspect_regions:[],
      prompt:"Trace whether display preserves the supplied number."},
    {id:"reliability",purpose:"What happens if applying fails?",distinct_contribution:"State after failure",nodes:["apply"],primary_regions:[app],
      inspect_regions:[],prompt:"Trace existing state after apply returns false."},
  ]},"degraded");
  if(full){
    const challenge=await next();
    const key=one(challenge,"plan_challenger");
    const {plan_digest}=await packet(challenge,key,"lens-plan.json");
    await worker(challenge,key,{plan_digest,verdict:"accept",issues:[]});
  }
  return {next,purposeStep,discovery:await next(),fresh,flowIds};
}

async function verifyMapRetry(t, full=false) {
  const route=purpose=>({
    nodes:[{id:"entry",kind:"start",purpose:"Receive a number",regions:[value]},
      {id:"normal",kind:"outcome",purpose:"Return the ordinary string",regions:[value]},
      {id:"other",kind:"outcome",purpose,regions:[value]}],
    edges:[{from:"entry",to:"normal",when:"Ordinary value"},{from:"entry",to:"other",when:"Alternate value"}],
    paths:[["entry","normal"],["entry","other"]],
  });
  const {next,purposeStep,fresh,discovery,flowIds}=await plan(t,route("Misidentified alternate outcome"),full);
  const leads=laneKeys(discovery,"lead");
  assert.equal(leads.length,2);
  const retained=await primary(discovery,leads[0],"retained",{effect:"A retained source finding.",
    traces:flowIds.map(id=>({id,status:"unresolved",evidence:[],outcome:"The mapped route omits an alternate outcome."}))});
  await primary(discovery,leads[1],"clean",{source:app});
  const behavior=one(discovery,"behavior");
  const blind=await readFile(discovery.artifact_paths[behavior],"utf8");
  assert.doesNotMatch(blind,/prior-claims\.json|lead-review\.json/);
  await primary(discovery,behavior,"independent",{source:app});
  let step=await next();
  if(full){
    const challenges=laneKeys(step,"lens_challenger");
    assert.equal(challenges.length,leads.length);
    for(const key of challenges){
      const {lens}=await packet(step,key,"lead-review.json");
      await worker(step,key,{narrative:"Checked the assigned source.",inspected:lens.primary_regions,
        followups:[],disputed_claims:[]});
    }
    step=await next();
  }
  const trace=task=>({id:task.id,status:"checked",outcome:"The formatter returns text.",
    evidence:task.nodes.map(node=>[node.id,value.path,1,1]),
    path_receipts:[[0,"Text returned",[[0,value.path,1,1]]]]});
  let changedId;
  let missingAttempts=0;
  for(let i=0;i<5 && step.progress.pending_packets;i++){
    if(laneKeys(step,"lead_synthesis").length){
      await worker(step,one(step,"lead_synthesis"),empty,"degraded");
    }else{
      const keys=laneKeys(step,"targeted_followup");
      assert.ok(keys.length,step.progress.summary);
      for(const key of keys){
        const {task}=await packet(step,key,"followups.json");
        if(task?.task?.title.endsWith("(path 2)")){
          changedId=task.task.id;
          missingAttempts++;
          await worker(step,key,{narrative:"The map assigns an incompatible terminal outcome.",inspected:[value],
            unresolved:["The mapped terminal cannot occur on the alternate path."],
            purpose_traces:[{...trace(task.task),status:"unresolved"}]});
        }else if(task?.task?.title.endsWith("(path 1)")){
          await worker(step,key,{narrative:"Checked the ordinary path.",inspected:[value],
            unresolved:[],purpose_traces:[trace(task.task)]});
        }else{
          await worker(step,key,{narrative:"Reviewed the named source.",inspected:[value],unresolved:[]});
        }
      }
    }
    step=await next();
  }
  assert.ok(changedId);
  assert.equal(missingAttempts,2);
  assert.equal(step.status,"blocked");
  assert.equal(step.progress.pending_packets,0);
  const partial=await readJson(step.artifact_paths.findings);
  assert.ok(partial.findings.some(row=>row.summary==="A retained source finding."));
  assert.ok(partial.question_review.material_gaps.some(gap=>gap.includes("Two accepted attempts")));
  assert.match(step.prompt ?? await readFile(step.prompt_path,"utf8"),/--retry-coverage/);
  const reopened=await fresh("next-step","--retry-coverage");
  const mapper=one(reopened,"mapper");
  const issued=await packet(reopened,mapper,"coverage-map-repair.json");
  assert.equal(issued.length,1);
  await worker(reopened,mapper,{repairs:[{
    id:issued[0].task.id,action:"route",reason:"Correct the alternate result path.",evidence:[value],
    ...route("Return text for the alternate value"),
  }]});
  const review=await purposeStep();
  const only=one(review,"targeted_followup");
  const {task}=await packet(review,only,"followups.json");
  assert.equal(task.task.id,changedId);
  assert.match(task.task.nodes.find(node=>node.id==="other").purpose,/Return text/);
  await worker(review,only,{narrative:"Checked the corrected alternate outcome.",inspected:[value],
    unresolved:[],purpose_traces:[trace(task.task)]});
  let closed=await purposeStep();
  if(full){
    const checks=["Does the fallback return a value?","Can it return an empty string?"]
      .map(question=>({members:[retained],question,regions:[value]}));
    await worker(closed,one(closed,"lead_synthesis"),{...empty,checks},"degraded");
    closed=await purposeStep();
    const keys=laneKeys(closed,"synthesis_check");
    assert.equal(keys.length,checks.length);
    for(const key of keys) await worker(closed,key,{outcome:"inconclusive",inspected:[value],
      evidence:[],answer:"The assigned region does not establish this property."});
    closed=await purposeStep();
  }
  if(laneKeys(closed,"lead_synthesis").length){
    await worker(closed,one(closed,"lead_synthesis"),empty,"degraded");
    closed=await purposeStep();
  }
  assert.equal(closed.status,"complete");
  const {findings,report}=closed.artifact_paths;
  const {stdout}=await promisify(execFile)(process.execPath,
    ["scripts/review-replay.mjs","--purpose",closed.artifact_paths.purpose_archive]);
  const archiveSummary=JSON.parse(stdout);
  assert.ok(archiveSummary.covered_bytes>0 && archiveSummary.total_traces>0);
  const {inspection,final_inspection,synthesis}=await readJson(closed.artifact_paths.purpose_archive);
  assert.equal(Object.keys(inspection.owner_bytes).filter(id=>id.startsWith("challenge:")).length,full ? leads.length : 0);
  assert.ok(Object.keys(inspection.owner_bytes).some(id=>id.startsWith("followup:")));
  assert.equal(synthesis.receipts.length,full ? 2 : 0);
  const owners={...inspection.owner_bytes};
  for(const {id} of synthesis.receipts) owners["synthesis:"+id]=owners["challenge:behavior"];
  assert.deepEqual(final_inspection.owner_bytes,owners);
  assert.equal(final_inspection.covered_bytes,inspection.covered_bytes);
  const extra=Object.values(owners).reduce((sum,n)=>sum+n,0)-inspection.covered_bytes;
  assert.equal(archiveSummary.repeated_owner_bytes,extra);
  const machine=await readFile(findings,"utf8");
  const markdown=await readFile(report,"utf8");
  assert.ok(markdown.includes("Assignment overlap: "+extra+" additional normalized UTF-8 bytes"));
  assert.match(archiveSummary.basis,/across review assignments/);
  const finding=JSON.parse(machine).findings.find(row=>row.summary==="A retained source finding.");
  assert.ok(finding);
  assert.ok(markdown.includes(finding.summary));

  // Recovery must use the archived report, not the now-edited live source.
  await rm(join(closed.artifacts_dir,"run-ended.json"));
  await writeFile(join(closed.repo_root,value.path),"export const display = () => 'edited';\n");
  const replay=await fresh("next-step");
  assert.equal(replay.status,"complete");
  assert.equal(await readFile(replay.artifact_paths.findings,"utf8"),machine);
  assert.equal(await readFile(replay.artifact_paths.report,"utf8"),markdown);
}

test("normal entry, independent review, targeted map retry and terminal replay",verifyMapRetry);
test("full review counts each lens challenger once alongside followups",t=>verifyMapRetry(t,true));
