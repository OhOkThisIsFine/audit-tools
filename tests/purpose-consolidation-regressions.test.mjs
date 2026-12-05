import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hashContent } from "../dist/shared/hash.js";
import { computeAuditScope } from "../dist/audit/orchestrator/scope.js";
import { applyPurposeMapRepairs, purposeTraceCoverage, splitPurposePaths, validatePurposeTraces } from "../dist/audit/orchestrator/purposeFlowCoverage.js";
import { preparePurposeAuditStep } from "../dist/audit/cli/purposeAuditStep.js";
import { refuseUnaskedRequestIds } from "../dist/audit/orchestrator/charterClarificationExecutor.js";
import { commitReportPublication, readOwnedReportPublication,
  resumeReportRender } from "../dist/audit/io/reportPublication.js";
import { auditReportPath, auditFindingsPath, promotedAuditReportPath, promotedAuditFindingsPath,
} from "../dist/shared/io/auditToolsPaths.js";
import { recoverSubmission } from "../dist/shared/submission/handRecovery.js";
import { readSubmissionLedger, submissionLedgerPath } from "../dist/shared/submission/submissionLedger.js";
import { materializeFanoutLanes } from "../dist/audit/cli/fanoutLanes.js";
import { submitGateResult } from "../dist/audit/cli/submitGateResult.js";
import { designReviewInputRevision } from "../dist/audit/orchestrator/designReviewProjection.js";
import { loadArtifactBundle } from "../dist/audit/io/artifacts.js";
import { cmdRecoverSubmission } from "../dist/audit/cli/recoverSubmissionCommand.js";
import { runAuditStep } from "../dist/audit/cli/auditStep.js";

async function workspace(t) {
  const root=await mkdtemp(join(tmpdir(),"purpose-consolidation-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const artifactsDir=join(root,"audit");
  await mkdir(artifactsDir);
  return {root,artifactsDir};
}

test("an alternate path contributes only after one receipt establishes its whole caller-visible trace", () => {
  const refs=[1,2,3].map(line=>({path:"flow.js",start_line:line,end_line:line}));
  const nodes=["start","yes","no"].map((id,i)=>({id,purpose:id,regions:[refs[i]]}));
  const task={kind:"flow",id:"flow:result",title:"Return a result",paths:[["start","yes"],["start","no"]],
    transitions:[{from:"start",to:"yes",when:"valid"},{from:"start",to:"no",when:"otherwise"}],nodes};
  const paths=splitPurposePaths(task);
  assert.deepEqual(paths.map(path=>path.paths),[[task.paths[0]],[task.paths[1]]]);
  const check=(path,i)=>({id:path.id,status:"checked",outcome:"Caller sees result "+i,
    evidence:path.nodes.map(node=>[node.id,"flow.js",node.regions[0].start_line,node.regions[0].end_line]),
    path_receipts:[[0,"Caller sees the result",[[0,"flow.js",i+2,i+2]]]]});
  const first=check(paths[0],0), second=check(paths[1],1);
  validatePurposeTraces([paths[0]],[first],refs);
  assert.throws(()=>validatePurposeTraces([paths[1]],[{...second,path_receipts:[[0,"Partial",[]]]}],refs),/every edge/);
  validatePurposeTraces([paths[1]],[second],refs);
  const readerA={reviewer:"A",traces:[first]}, readerB={reviewer:"B",traces:[second]};
  assert.deepEqual(purposeTraceCoverage([task],[readerA])[0].remaining_paths,[2]);
  assert.deepEqual(purposeTraceCoverage([task],[readerA])[0].checked_by,[]);
  assert.deepEqual(purposeTraceCoverage([task],[readerA,readerB])[0].checked_by,["A","B"]);
});

test("delta membership preserves both byte-identical case spellings as exact source paths", () => {
  const both=["src/Run.ts","src/run.ts"];
  const result=computeAuditScope({since:"base",changed:both,includedFiles:both});
  assert.deepEqual(result.seed_files,both);
  const one=computeAuditScope({since:"base",changed:[both[1]],includedFiles:both});
  assert.deepEqual(one.seed_files,[both[1]]);
});

test("a reclassified trace keeps its canonical denominator ID and requires a new trace", () => {
  const region={path:"helpers.js",start_line:1,end_line:1};
  const inventory={"helpers.js":"export const fallback = 0;"};
  const original={id:"flow:fallback",kind:"flow",title:"Fallback behavior",paths:[],transitions:[],nodes:[],uncertainty:"No independent entry."};
  const decision={id:original.id,action:"module",reason:"This is a helper, not an entry point.",evidence:[region],
    node:{id:"fallback",kind:"step",purpose:"Define caller fallback",regions:[region]}};
  const replacements=applyPurposeMapRepairs([original],{repairs:[decision]},inventory);
  const replacement=replacements.get(original.id);
  assert.equal(replacement.id,original.id);
  assert.equal(replacement.kind,"module");
  assert.deepEqual(purposeTraceCoverage([replacement],[])[0].checked_by,[]);
  const trace={id:original.id,status:"checked",outcome:"This helper supplies zero.",evidence:[["fallback","helpers.js",1,1]]};
  validatePurposeTraces([replacement],[trace],[region]);
  assert.deepEqual(purposeTraceCoverage([replacement],[{reviewer:"reader",traces:[trace]}])[0].checked_by,["reader"]);
  assert.throws(()=>applyPurposeMapRepairs([original],{repairs:[]},inventory),/account for each/);
  assert.throws(()=>applyPurposeMapRepairs([original],{repairs:[{...decision,evidence:[{...region,path:"absent.js"}]}]},inventory),/unknown source/);
});

test("an unrelated replacement cannot satisfy the original anchored outcome", () => {
  const writer={path:"writer.js",start_line:1,end_line:1};
  const fmt={path:"formatter.js",start_line:1,end_line:1};
  const original={id:"flow:write",kind:"flow",title:"Persist a record",paths:[["caller","persisted"]],
    transitions:[{from:"caller",to:"persisted",when:"called"}],nodes:[
      {id:"caller",purpose:"Caller",regions:[fmt]}, {id:"persisted",purpose:"Write the value",regions:[writer]},
    ]};
  const source={"writer.js":"write(value);","formatter.js":"String(value);"};
  const repair={id:original.id,action:"route",reason:"Update guessed route.",evidence:[fmt],
    nodes:[{id:"from",kind:"start",purpose:"Read",regions:[fmt]}, {id:"to",kind:"outcome",purpose:"Format",regions:[fmt]}],
    edges:[{from:"from",to:"to",when:"called"}],paths:[["from","to"]]};
  assert.throws(()=>applyPurposeMapRepairs([original],{repairs:[repair]},source),/originally anchored outcome/);
  repair.nodes[1]={id:"to",kind:"outcome",purpose:"Persist",regions:[writer]};
  repair.evidence=[writer];
  assert.ok(applyPurposeMapRepairs([original],{repairs:[repair]},source).has(original.id));
});

test("governing channel must have an account for that exact charter question", () => {
  const asked=[{request_id:"q",accounts:[{kind:"stated",claim:"The API accepts values."}]}];
  assert.throws(()=>refuseUnaskedRequestIds({answers:[{request_id:"q",answer:{governs:"revealed"}}]},asked),
    /that channel has no account/);
  assert.doesNotThrow(()=>refuseUnaskedRequestIds({answers:[{request_id:"q",answer:{governs:"stated"}}]},asked));
});

test("invalid UTF-8 is a named source limit while the regular role still receives the remaining source", async t=>{
  const {root,artifactsDir}=await workspace(t);
  const good=Buffer.from("export const a = 1;\n");
  const invalid=Buffer.from([0x63,0xff,0x0a]);
  await writeFile(join(root,"good.js"),good);
  await writeFile(join(root,"bad.js"),invalid);
  const contents=[["good.js",good],["bad.js",invalid]];
  const bundle={repo_manifest:{files:contents.map(([path,bytes])=>({path,hash:hashContent(bytes)}))},
    file_disposition:{files:contents.map(([path])=>({path,status:"included"}))}};
  const step=await preparePurposeAuditStep({root,sourceRoot:root,artifactsDir,bundle});
  const inventory=step.access.read_paths.find(path=>path.endsWith("purpose-inventory.json"));
  const files=JSON.parse(await readFile(inventory,"utf8")).files;
  assert.equal(files.find(file=>file.path==="bad.js").unavailable,"not valid UTF-8");
  assert.equal(files.find(file=>file.path==="good.js").lines,1);
});

test("an interrupted Markdown-only refresh is retried without modifying the canonical findings",async t=>{
  const {artifactsDir}=await workspace(t);
  const markdown=Buffer.from("# Before\n");
  const findings=Buffer.from('{"findings":[]}\n');
  const own=async()=>{};
  const out=promotedAuditReportPath(artifactsDir);
  await mkdir(dirname(out),{recursive:true});
  await Promise.all([[auditReportPath(artifactsDir),markdown],[out,markdown],
    [auditFindingsPath(artifactsDir),findings],[promotedAuditFindingsPath(artifactsDir),findings]].map(([path,bytes])=>writeFile(path,bytes)));
  await commitReportPublication(artifactsDir,{markdown,findings},own);
  const next="# After\n";
  await writeFile(join(artifactsDir,"audit-render-pending.json"),JSON.stringify({
    version:1,before:hashContent(markdown),findings:hashContent(findings),markdown:next,
  }));
  await writeFile(auditReportPath(artifactsDir),next);
  assert.equal(await readOwnedReportPublication(artifactsDir),undefined);
  await resumeReportRender(artifactsDir,own);
  const current=await readOwnedReportPublication(artifactsDir);
  assert.equal(current.markdown.toString(),next);
  assert.ok(current.findings.equals(findings));
});

test("a rescue cannot expose new bytes before its exact recovery provenance",async t=>{
  const {root,artifactsDir}=await workspace(t);
  const source=join(root,"candidate.json");
  const content={value:"recovered"};
  await writeFile(source,JSON.stringify(content));
  const request={root,artifactsDir,runId:"run",submissionId:"candidate",fromPath:source};
  const outcome=await recoverSubmission(request,()=>null);
  assert.equal(outcome.ok,true);
  const events=(await readSubmissionLedger(artifactsDir)).filter(row=>row.submission_id==="candidate");
  assert.deepEqual(events.map(row=>row.kind),["recovery_prepared","recovered_by_hand"]);
  assert.ok(events.every(row=>row.content_sha256===hashContent(JSON.stringify(content))));
  const ledger=submissionLedgerPath(artifactsDir);
  await rm(ledger);
  await mkdir(ledger);
  await assert.rejects(recoverSubmission({...request,submissionId:"candidate2"},()=>null));
  await assert.rejects(readFile(join(dirname(join(root,outcome.submission_path)),"candidate2.json")),{code:"ENOENT"});
});

test("hand recovery of design-contract results shares gate schema and current semantic binding",async t=>{
  const {root,artifactsDir}=await workspace(t);
  const lane="design_review_contract";
  const semanticInputRevision=designReviewInputRevision(await loadArtifactBundle(artifactsDir));
  const issued=await materializeFanoutLanes({sourceRoot:root,artifactsDir,runId:"audit-host-gates",lanes:[{
    id:lane,label:"Review contract",promptFilename:"contract.md",promptText:"Inspect the contract.",semanticInputRevision,fileCount:0,
  }]});
  const body=await readFile(issued.pendingLanes[0].promptPath,"utf8");
  const prompt_sha256=body.match(/"prompt_sha256": "([a-f0-9]{64})"/)[1];
  const payload={contract_version:"review-submission/v1",prompt_sha256,review:{mode:"independent",reason:"Independent fixture"},result:[{}]};
  const source=join(root,"bad-contract.json");
  await writeFile(source,JSON.stringify(payload));
  const submitted=await submitGateResult({artifactsDir,lane,source:JSON.stringify(payload)});
  assert.equal(submitted.written,false);
  await assert.rejects(cmdRecoverSubmission(["--artifacts-dir",artifactsDir,"--lane",lane,"--from",source]),/submission_contract_invalid/);
});

test("distinct analyzer import leaves a finished purpose report untouched for rollover", async t=>{
  const {root,artifactsDir}=await workspace(t);
  const report="# Finished audit\n";
  await writeFile(auditReportPath(artifactsDir),report);
  await writeFile(join(artifactsDir,"run-ended.json"),"{}");
  await assert.rejects(runAuditStep({root,artifactsDir,preferredExecutor:"external_analyzer_import_executor",
    externalAnalyzerData:{tool:"fixture",results:[]}}),/already published/);
  assert.equal(await readFile(auditReportPath(artifactsDir),"utf8"),report);
});
