import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const checkout = resolve(process.env.AUDIT_TOOLS_TRIAL_CHECKOUT ?? process.cwd());
const load = file => import(pathToFileURL(join(checkout,"dist",file)).href);

test("a valid host scope revision reaches intent equivalence instead of repeating confirmation", async () => {
  const { deriveAuditState } = await load("audit/orchestrator/state.js");
  const { normalizeCheckpointForms, computeGateVersion } = await load("audit/orchestrator/intentCheckpointGate.js");
  const { runIntentEquivalenceResolve } = await load("audit/orchestrator/intentEquivalenceExecutor.js");
  const { METADATA_SCHEMA_VERSION } = await load("audit/types/artifactMetadata.js");
  const { hashArtifactValue } = await load("shared/artifactFreshness.js");
  const original = { schema_version:"intent-checkpoint/v1", confirmed_by:"host",
    confirmed_at:"2026-11-30T19:00:00Z", scope_summary:"All source", intent_summary:"Full audit",
    design_review:{ answered_at:"2026-11-30T19:00:00Z", conceptual_depth:"deep" } };
  const { structured, prose } = normalizeCheckpointForms(original);
  const artifact_metadata = { metadata_schema_version:METADATA_SCHEMA_VERSION, artifacts:{
    "intent_checkpoint.json":{ revision:1, content_hash:hashArtifactValue("intent_checkpoint.json",original), dependency_revisions:{} },
  }, intent_baseline:{ revision:1, normalized_structured:structured, normalized_prose:prose, gate_version:computeGateVersion() } };
  const revised = { ...original, disposition_overrides:[{ path:"tests/fixture", status:"binary", reason:"Compiled test input" }] };
  const bundle = { intent_checkpoint:revised, artifact_metadata };
  const obligations = value => Object.fromEntries(deriveAuditState(value,{emitStaleness:false}).obligations.map(item=>[item.id,item.state]));
  assert.equal(obligations(bundle).intent_checkpoint_current,"satisfied");
  assert.equal(obligations(bundle).intent_equivalence_current,"missing");
  const revision = runIntentEquivalenceResolve(bundle);
  assert.equal(revision.updated.artifact_metadata.intent_baseline.revision,2);
  assert.equal(obligations(revision.updated).intent_equivalence_current,"satisfied");
  assert.equal(obligations({...bundle,intent_checkpoint:{...revised,disposition_overrides:[{path:"tests/fixture",status:"invalid",reason:"bad"}]}}).intent_checkpoint_current,"missing");
});

test("planning graph revalidates the bound sibling and never uses its warm publication as fallback", async t => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "audit-graph-sibling-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, "remediation-checkout");
  const sibling = join(directory, "audit-checkout");
  const { auditArtifactsDir, auditFindingsPath, hashContent, promotedAuditFindingsPath, remediationArtifactsDir } = await load("shared/index.js");
  const { hashArtifactValue } = await load("shared/artifactFreshness.js");
  const { buildRepoManifestFromFs } = await load("audit/extractors/fsIntake.js");
  const { auditNavigationGraphPath, navigationSourceDigest } = await load("audit/io/navigationGraph.js");
  const { queryReviewerGraph } = await load("audit/cli/reviewGraphCommand.js");
  const { buildNextContractPipelineStep, writePathASeedFromFindings } = await load("remediate/steps/contractPipeline.js");
  const { preparePlanningGraph } = await load("remediate/steps/planningGraph.js");
  const audit = auditArtifactsDir(sibling);
  const artifactsDir = remediationArtifactsDir(root);
  const report = auditFindingsPath(audit);
  const guidance = join(directory, "guidance.md");
  const reportBytes = JSON.stringify({ findings: [] });
  const put = (path, value) => writeFile(path, JSON.stringify(value));
  await mkdir(audit, { recursive: true });
  await mkdir(root);
  for (const path of [root, sibling]) {
    await writeFile(join(path, "entry.js"), "export const entry = 1;");
    await writeFile(join(path, "helper.js"), "export const helper = 2;");
  }
  await writeFile(report, reportBytes);
  await writeFile(guidance, "Use verified navigation where available.");
  const manifest = await buildRepoManifestFromFs({ root: sibling, hash_files: true });
  assert.equal(navigationSourceDigest(manifest.files), navigationSourceDigest((await buildRepoManifestFromFs({ root, hash_files: true })).files));
  const graph = { graphs: { calls: [{ from: "entry.js", to: "helper.js", kind: "supplementary" }] } };
  const repoName = "repo_manifest.json", graphName = "graph_bundle.json";
  const stampPath = join(audit, "artifact_metadata.json");
  const metadata = { artifacts: {
    [repoName]: { content_hash: hashArtifactValue(repoName, manifest), revision: 1 },
    [graphName]: { content_hash: hashArtifactValue(graphName, graph), revision: 2, dependency_revisions: { [repoName]: 1 } },
  } };
  await put(join(audit, repoName), manifest);
  await put(join(audit, graphName), graph);
  await put(stampPath, metadata);
  await writePathASeedFromFindings(artifactsDir, report, { findings: [] }, [guidance]);
  const options = { root, artifactsDir, runId: "fixture" };
  const graphOptions = { root, artifactsDir, boundReport: { path: report, sha256: hashContent(reportBytes) } };
  const run = async () => {
    const step = await buildNextContractPipelineStep(options);
    return { ...step, prompt: await readFile(step.prompt_path, "utf8") };
  };
  const publicationPrefix = "planning-graph-alternate-";
  const first = await run();
  assert.equal(first.status, "ready");
  const publications = (await readdir(artifactsDir)).filter(name => name.startsWith(publicationPrefix));
  assert.equal(publications.length, 1);
  const index = join(artifactsDir, publications[0]);
  const alternateText = await readFile(index, "utf8");
  const digest = hashContent(alternateText);
  assert.ok(first.prompt.includes(publications[0]));
  assert.ok(first.prompt.includes(`--graph-sha256 ${digest}`));
  assert.deepEqual((await queryReviewerGraph(index, digest, { path: "entry.js" })).edges,
    [{ relation: "calls", from: "entry.js", to: "helper.js", kind: "supplementary" }]);
  const fallback = join(artifactsDir, "planning-graph.json");
  await assert.rejects(readFile(fallback), { code: "ENOENT" });

  // A working report cannot fall back to an unstamped navigation file beside it.
  await writeFile(auditNavigationGraphPath(audit), alternateText);
  const stale = structuredClone(metadata);
  stale.artifacts[repoName].revision++;
  await put(stampPath, stale);
  const afterStale = await run();
  assert.ok(afterStale.prompt.includes("planning-graph.json"));
  assert.ok(!afterStale.prompt.includes(publicationPrefix));
  const localText = await readFile(fallback, "utf8");
  assert.deepEqual((await queryReviewerGraph(fallback, hashContent(localText), { path: "entry.js" })).edges, []);
  await rm(stampPath);
  assert.ok(!(await run()).prompt.includes(publicationPrefix));
  assert.equal(await readFile(index, "utf8"), alternateText);
  await put(stampPath, metadata);
  assert.ok((await run()).prompt.includes(publications[0]));

  // A promoted report may select its independently retained sibling artifact.
  const retainedReport = promotedAuditFindingsPath(audit);
  await writeFile(retainedReport, reportBytes);
  const retainedIndex = auditNavigationGraphPath(dirname(retainedReport));
  const retainedOptions = { ...graphOptions, boundReport: {
    path: retainedReport, sha256: hashContent(reportBytes),
  } };
  assert.ok(!(await preparePlanningGraph(retainedOptions)).includes(publicationPrefix), "missing retained graph");
  for (const invalid of ["not a graph", JSON.stringify({ ...JSON.parse(alternateText), source_sha256: "0".repeat(64) })]) {
    await writeFile(retainedIndex, invalid);
    assert.ok(!(await preparePlanningGraph(retainedOptions)).includes(publicationPrefix));
  }
  await writeFile(retainedIndex, alternateText);
  assert.ok((await preparePlanningGraph(retainedOptions)).includes(publications[0]));
  const customReport = join(dirname(retainedReport), "custom-report.json");
  await writeFile(customReport, reportBytes);
  assert.ok(!(await preparePlanningGraph({ ...retainedOptions, boundReport: {
    path: customReport, sha256: hashContent(reportBytes),
  } })).includes(publicationPrefix), "a custom report beside a retained graph does not inherit its promotion");

  // Direct selection is defensive; the real input authority blocks first.
  const localIndex = auditNavigationGraphPath(dirname(auditArtifactsDir(root)));
  await writeFile(localIndex, alternateText);
  await rm(fallback);
  for (const changeReport of [() => writeFile(report, reportBytes + "\n"), () => rm(report)]) {
    await changeReport();
    const blocked = await run();
    assert.equal(blocked.status, "blocked");
    assert.match(blocked.prompt, /agreed input .* changed or disappeared/);
    assert.doesNotMatch(blocked.prompt, /Dependency navigation/);
    await assert.rejects(readFile(fallback), { code: "ENOENT" });
  }
  assert.ok((await preparePlanningGraph(graphOptions)).includes("planning-graph.json"));
  assert.equal(await readFile(fallback, "utf8"), alternateText, "qualified same-root graph remains available");
  await writeFile(report, reportBytes + "\n");
  assert.ok(!(await preparePlanningGraph(graphOptions)).includes(publicationPrefix));
});

test("Rust CBM file-level calls gain only unambiguous enclosing callable hints", async () => {
  const { rustEnclosingCaller } = await load("audit/cli/reviewerCodebaseMemory.js");
  const path = "src/benchmark/mod.rs", caller = "project.src.benchmark.mod.rs.__file__";
  const run = "project.src.benchmark.mod.Benchmark.run";
  const rows = [
    ['["Module"]', "project.src.benchmark.mod", path, "1", "470"],
    ['["Method"]', run, path, "160", "468"],
    ['["Method"]', "project.src.benchmark.mod.Benchmark.run_preparation_command", path, "128", "135"],
  ];
  // Pinned Hyperfine: the self.run_preparation_command call at 181 lives in Benchmark::run.
  assert.deepEqual(rustEnclosingCaller(rows, path, caller, 181), { symbol: run, start_line: 160, end_line: 468 });
  assert.equal(rustEnclosingCaller(rows, path, run, 181), undefined);
  assert.equal(rustEnclosingCaller(rows, path, caller, 160), undefined);
  assert.equal(rustEnclosingCaller(rows, path, caller, 32), undefined);
  assert.equal(rustEnclosingCaller([...rows, ['["Function"]', "nested", path, "175", "185"]], path, caller, 181), undefined);
  assert.equal(rustEnclosingCaller([...rows, ['["Method"]', "malformed", path, "", "185"]], path, caller, 181), undefined);
});

test("selected analyzers that did not run cannot be credited as covering source", async () => {
  const { analyzerCalibrationRequest, currentAnalyzerCalibration } = await load("audit/orchestrator/analyzerCalibration.js");
  const selection = {input_sha256:"1".repeat(64),decisions:[{tool:"semgrep",action:"run",reason:"Source rules would be useful."}],additional_checks:[],gaps:[]};
  const bundle = {external_analyzer_acquisition:{tool_statuses:[{tool:"semgrep",status:"skipped"}]}};
  const request = analyzerCalibrationRequest(bundle,selection);
  assert.equal(request.tools.length,1);
  assert.equal(request.tools[0].incomplete,true);
  const answer = action => ({input_sha256:request.input_sha256,decisions:[{tool:"semgrep",action,
    reason:"The executable is unavailable.",coverage:"No source rules ran.",
    ...(action==="limited" && {recovery:{failure:"complete",disposition:"permission_refused",detail:"Run was not authorized"}})}],unresolved:[]});
  assert.equal(currentAnalyzerCalibration(answer("accept"),request),undefined);
  assert.equal(currentAnalyzerCalibration(answer("retry"),request),undefined);
  const limited = answer("limited");
  const { recovery, ...withoutFailure } = limited.decisions[0];
  assert.equal(currentAnalyzerCalibration({...limited,decisions:[withoutFailure]},request),undefined);
  assert.deepEqual(currentAnalyzerCalibration(limited,request),limited);
  const changed = analyzerCalibrationRequest({...bundle,external_analyzer_results:[{tool:"semgrep",results:[]}]},selection);
  assert.notEqual(changed.input_sha256, request.input_sha256);
  assert.equal(currentAnalyzerCalibration(answer("limited"),changed),undefined);
});

const supplemental = (tool, scope = "src/only.js") => ({tool,scope,reason:"Measure a separate invocation."});

test("only a current, structurally valid accepted selection can retain a reserved supplemental label", async () => {
  const { currentAnalyzerSelection } = await load("audit/orchestrator/analyzerSelection.js");
  const { EXTERNAL_ANALYZER_CANDIDATES } = await load("shared/index.js");
  const input_sha256 = "a".repeat(64);
  const request = {input_sha256,candidates:[{id:"semgrep"}]};
  const selection = {input_sha256,decisions:[{tool:"semgrep",action:"run",reason:"Applicable."}],
    additional_checks:[supplemental("semgrep")],gaps:[]};
  assert.deepEqual(currentAnalyzerSelection(selection,request,"persisted"),selection);
  assert.equal(currentAnalyzerSelection(selection,request,"incoming"),undefined);
  for (const id of EXTERNAL_ANALYZER_CANDIDATES.map(row=>row.id)) {
    const notOffered = {...request,candidates:[]};
    const response = {...selection,decisions:[],additional_checks:[supplemental(id)]};
    assert.equal(currentAnalyzerSelection(response,notOffered,"incoming"),undefined,id);
    assert.deepEqual(currentAnalyzerSelection(response,notOffered,"persisted"),response,id);
  }
  const explicitDistinct = {...selection,additional_checks:[supplemental("Semgrep")]};
  assert.deepEqual(currentAnalyzerSelection(explicitDistinct,request,"incoming"),explicitDistinct);
  for (const invalid of [
    {...selection,input_sha256:"b".repeat(64)},
    {...selection,decisions:[]},
    {...selection,decisions:[{...selection.decisions[0],tool:"other"}]},
    {...selection,decisions:[...selection.decisions,...selection.decisions]},
    {...selection,decisions:[{...selection.decisions[0],local_rules:"without-executable.yml"}]},
    {...selection,additional_checks:[supplemental("semgrep"," ")]},
    {...selection,additional_checks:[{...supplemental("semgrep"),unexpected:true}]},
    {...selection,additional_checks:[supplemental("semgrep"),supplemental("semgrep","src/other.js")]},
    {...selection,additional_checks:[supplemental("codebase-memory-mcp")]},
  ]) {
    assert.equal(currentAnalyzerSelection(invalid,request,"persisted"),undefined,JSON.stringify(invalid));
    assert.equal(currentAnalyzerSelection(invalid,request,"incoming"),undefined,JSON.stringify(invalid));
  }
});

test("registered findings do not create or credit a separate host measurement", async () => {
  const { analyzerCalibrationRequest, currentAnalyzerCalibration } = await load("audit/orchestrator/analyzerCalibration.js");
  const { hashContent, stableStringify } = await load("shared/index.js");
  const registered = {tool:"semgrep",status:"success",resolved:true,version:"registered"};
  const acquisition = {enabled:true,tool_statuses:[registered]};
  const selection = {input_sha256:"a".repeat(64),decisions:[{tool:"semgrep",action:"run",reason:"Applicable."}],
    additional_checks:[],gaps:[]};
  const finding = {id:"fixture-1",category:"maintainability",severity:"low",path:"src/value.js",summary:"Fixture finding"};
  for (const report of [{tool:"semgrep",results:[finding]}, {tool:"semgrep",results:[finding],tool_statuses:[registered]}]) {
    const bundle = {external_analyzer_acquisition:acquisition,external_analyzer_results:[report]};
    const ordinary = analyzerCalibrationRequest(bundle,selection);
    assert.deepEqual(ordinary.tools.map(({tool,runner,findings})=>({tool,runner,findings})),
      [{tool:"semgrep",runner:"registered",findings:1}]);
    const oldDigest = hashContent(stableStringify({acquisition,results:[report],selection}));
    assert.equal(ordinary.input_sha256,oldDigest);
    const oldReceipt = {input_sha256:oldDigest,decisions:[{tool:"semgrep",action:"accept",reason:"Measured.",coverage:"Fixture scope."}],unresolved:[]};
    assert.deepEqual(currentAnalyzerCalibration(oldReceipt,ordinary),oldReceipt);

    const lookalike = {...bundle,external_analyzer_results:[report,{tool:"syntax_resolution_executor",results:[],tool_statuses:[registered]}]};
    assert.equal(analyzerCalibrationRequest(lookalike,selection).tools.length,1);
    const syntax = {...bundle,syntax_resolution_status:{tool_statuses:[{...registered,version:"actual host"}]}};
    const separate = analyzerCalibrationRequest(syntax,{...selection,additional_checks:[supplemental("semgrep")]});
    assert.deepEqual(separate.tools.map(({runner,status,version,findings})=>({runner,status,version,findings})),[
      {runner:"host",status:"success",version:"actual host",findings:0},
      {runner:"host",status:"not_resolved",version:undefined,findings:0},
      {runner:"registered",status:"success",version:"registered",findings:1},
    ]);
  }
});

test("colliding scopes require independent calibration in the active obligation and coverage gaps", async t => {
  const { analyzerCalibrationRequest, currentAnalyzerCalibration, readAnalyzerCoverageGaps } =
    await load("audit/orchestrator/analyzerCalibration.js");
  const { buildAuditObligations } = await load("audit/cli/nextStepHelpers.js");
  const { hashContent, stableStringify } = await load("shared/index.js");
  const dir = await mkdtemp(join(tmpdir(),"audit-calibration-evidence-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const input_sha256 = "a".repeat(64);
  const registered = {tool:"semgrep",status:"success",resolved:true,version:"registered"};
  const acquired = {enabled:true,tool_statuses:[registered],codebase_memory:{status:"success"}};
  const bundle = {external_analyzer_acquisition:acquired};
  const selection = {input_sha256,decisions:[{tool:"semgrep",action:"run",reason:"Applicable."}],
    additional_checks:[supplemental("semgrep")],gaps:["Analyzer acquisitions are not authorized."]};
  const oldDigest = hashContent(stableStringify({acquisition:acquired,selection}));
  const receipt = (digest, decisions) => ({input_sha256:digest,decisions,unresolved:[]});
  const accept = tool => ({tool,action:"accept",reason:"Measured.",coverage:"Fixture scope."});
  const registeredAndIndexer = [accept("semgrep"),accept("codebase-memory-mcp")];
  const old = receipt(oldDigest,registeredAndIndexer);
  const request = analyzerCalibrationRequest(bundle,selection);
  const host = request.tools.find(row=>row.runner==="host");
  assert.equal(request.tools.length,3);
  assert.match(host.tool,/semgrep.*supplemental/);
  assert.equal(host.requestedScope,"src/only.js");
  assert.equal(host.status,"not_resolved");
  assert.equal(request.tools.find(row=>row.runner==="registered").requestedScope,undefined);
  assert.notEqual(request.input_sha256,oldDigest);
  assert.equal(currentAnalyzerCalibration(old,request),undefined);
  assert.equal(currentAnalyzerCalibration(receipt(request.input_sha256,registeredAndIndexer),request),undefined);
  assert.equal(currentAnalyzerCalibration(receipt(request.input_sha256,[...registeredAndIndexer,accept(host.tool)]),request),undefined);
  const measured = row => ({...accept(row.tool),measurement:{
    attempt_sha256:row.measurementAttempt,outcome:"complete",evidence:"Fixture invocation output.",
  }});
  const correct = {...receipt(request.input_sha256,[...registeredAndIndexer,measured(host)]),
    unresolved:["Explicit uncovered scope."]};
  assert.deepEqual(currentAnalyzerCalibration(correct,request),correct);
  const inputs = {selection,receipt:old};
  const obligation = buildAuditObligations(inputs).find(row=>row.id==="analyzer_calibration_current");
  assert.equal(obligation.derive(bundle),"missing");
  assert.equal(obligation.derive({...bundle,audit_state:{status:"complete"}}),"satisfied");
  await writeFile(join(dir,"analyzer-selection.json"),JSON.stringify(selection));
  await writeFile(join(dir,"analyzer-calibration.json"),JSON.stringify(old));
  assert.deepEqual(await readAnalyzerCoverageGaps(dir,bundle),[]);
  inputs.receipt = correct;
  assert.equal(obligation.derive(bundle),"satisfied");
  await writeFile(join(dir,"analyzer-calibration.json"),JSON.stringify(correct));
  assert.deepEqual(await readAnalyzerCoverageGaps(dir,bundle),correct.unresolved);

  const changed = {...selection,additional_checks:[supplemental("semgrep","src/different.js")]};
  const changedRequest = analyzerCalibrationRequest(bundle,changed);
  assert.equal(currentAnalyzerCalibration({...correct,input_sha256:changedRequest.input_sha256},changedRequest),undefined);
  const unique = {...selection,additional_checks:[supplemental("separately scoped check")]};
  const uniqueRequest = analyzerCalibrationRequest(bundle,unique);
  assert.equal(uniqueRequest.input_sha256,hashContent(stableStringify({acquisition:acquired,selection:unique})));
  const uniqueHost = uniqueRequest.tools.find(row=>row.runner==="host");
  assert.equal(uniqueHost.tool,"separately scoped check");
  assert.equal(currentAnalyzerCalibration(receipt(uniqueRequest.input_sha256,[...registeredAndIndexer,accept(uniqueHost.tool)]),uniqueRequest),undefined);
  assert.ok(currentAnalyzerCalibration(receipt(uniqueRequest.input_sha256,[...registeredAndIndexer,measured(uniqueHost)]),uniqueRequest));

  const measuredBundle = {...bundle,syntax_resolution_status:{tool_statuses:[
    {...registered,version:"host"},
    {...registered,tool:host.tool,version:"explicit prior host"},
    {...registered,tool:"codebase-memory-mcp",version:"separate recorded host"},
  ]}};
  const withExplicit = {...selection,additional_checks:[...selection.additional_checks,supplemental(host.tool,"src/explicit.js")]};
  const occupied = analyzerCalibrationRequest(measuredBundle,withExplicit);
  assert.equal(new Set(occupied.tools.map(row=>row.tool)).size,occupied.tools.length);
  assert.equal(occupied.tools.find(row=>row.runner==="registered").version,"registered");
  assert.equal(occupied.tools.find(row=>row.runner==="indexer").tool,"codebase-memory-mcp");
  assert.equal(occupied.tools.find(row=>row.version==="host").runner,"host");
  assert.equal(occupied.tools.find(row=>row.version==="separate recorded host").runner,"host");
  assert.equal(occupied.tools.find(row=>row.tool===host.tool).version,"explicit prior host");
  const split = occupied.tools.find(row=>row.requestedScope==="src/only.js");
  assert.notEqual(split.tool,host.tool);
  assert.equal(split.status,"not_resolved");
  assert.equal(split.version,undefined);
  assert.notEqual(split.measurementAttempt,host.measurementAttempt);
});

test("resumed external acquisition reuses a previously accepted legacy selection, not the same incoming answer", async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()),"audit-legacy-selection-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const { persistAnalyzerSettings } = await load("shared/analyzerPolicy.js");
  const { EXTERNAL_ANALYZER_CANDIDATES } = await load("shared/index.js");
  await persistAnalyzerSettings(root,Object.fromEntries([...EXTERNAL_ANALYZER_CANDIDATES.map(row=>row.id),
    "typescript","python","css","html","sql"].map(id=>[id,"skip"])));
  await mkdir(join(root,"src"));
  await writeFile(join(root,"src/value.ts"),"export function total(a: number,b: number) { return a+b; }\n");
  await writeFile(join(root,"src/app.ts"),"import {total} from './value.js';\nexport const price=total(2,3);\n");
  const env = {...process.env,PATH:[dirname(process.execPath),...(process.env.SystemRoot?[join(process.env.SystemRoot,"System32")]:[])].join(delimiter),
    AUDIT_CODE_STATE_DIR:join(root,"state")};
  delete env.AUDIT_TOOLS_CBM_BIN;
  const next = async () => JSON.parse((await promisify(execFile)(process.execPath,
    [join(checkout,"audit-code.mjs"),"next-step","--root",root],{cwd:root,env,windowsHide:true,timeout:15000})).stdout);
  const first = await next();
  assert.equal(first.step_kind,"functional_preflight");
  const save = (path,value) => writeFile(path,JSON.stringify(value));
  await save(first.artifact_paths.functional_preflight,{
    contract_version:"audit-functional-preflight/v1",run_id:first.run_id,repository_root:root,
    source_inspection:{available:true,evidence:"export function total(a: number,b: number) { return a+b; }"},
    relationship_inspection:{available:true,evidence:"import {total} from './value.js';"},decision:"ready",
  });
  const intake = await next();
  assert.equal(intake.step_kind,"analyzer_selection",await readFile(intake.prompt_path,"utf8"));
  const prompt = await readFile(intake.prompt_path,"utf8");
  assert.match(prompt,/unique descriptive label/);
  const input_sha256 = prompt.match(/"input_sha256": "([0-9a-f]{64})"/)?.[1];
  assert.ok(input_sha256);
  const scope = "src/value.ts only";
  const legacy = {input_sha256,decisions:[],additional_checks:[supplemental("semgrep",scope)],gaps:[]};
  const stored = join(dirname(intake.artifact_paths.repo_manifest),"analyzer-selection.json");
  await save(intake.artifact_paths.analyzer_selection,legacy);
  const rejected = await next();
  assert.equal(rejected.step_kind,"analyzer_selection");
  await assert.rejects(readFile(stored,"utf8"),{code:"ENOENT"});
  for (const invalid of [{...legacy,input_sha256:"0".repeat(64)},
    {...legacy,additional_checks:[supplemental("semgrep"," ")]}]) {
    await save(stored,invalid);
    assert.equal((await next()).step_kind,"analyzer_selection");
  }
  await save(stored,legacy);
  const resumed = await next();
  assert.equal(resumed.step_kind,"analyzer_calibration");
  const calibration = await readFile(resumed.prompt_path,"utf8");
  assert.match(calibration,/semgrep \(supplemental host check\)/);
  assert.match(calibration,/src\/value\.ts only/);
  assert.match(calibration,/codebase-memory-mcp/);
  const acquisition = JSON.parse(await readFile(resumed.artifact_paths.analyzer_acquisition,"utf8"));
  assert.ok(acquisition.tool_statuses.every(row=>row.status==="skipped"));
  assert.equal(acquisition.codebase_memory.status,"not_resolved");
  assert.deepEqual(JSON.parse(await readFile(stored,"utf8")),legacy);
});

test("an admitted review is replayable but is not silently replaced", async () => {
  const { acceptQuestionReview } = await load("audit/cli/dispatch/questionReviewAcceptance.js");
  const version="audit-tools/question-review/v1";
  const identity = {question_id:"Q",revision_id:"v1",snapshot_id:"s1"};
  const assignment = {...identity,assignment_id:"A",authorized_scope:{include:["value.ts"],exclude:[]},available_evidence_ids:[]};
  const binding = {assignment,question:{...identity,requested_parts:[{part_id:"body"}]},
    sourceFiles:[{path:"value.ts",line_count:1,fingerprint:"8".repeat(64)}],evidence:[],dependencies:[]};
  const submission = {...identity,schema_version:version,assignment_id:"A",submission_id:"one",
    inspected_sources:[{path:"value.ts"}],evidence_ids:[],limitations:["Inspected source only."],
    answer:{outcome:"inconclusive",parts:[{part_id:"body",outcome:"inconclusive",observation_ids:[]}],observations:[],findings:[]}};
  const at = "2026-11-27T00:00:00Z";
  const admit = (answers,value) => acceptQuestionReview(answers,binding,value,at);
  assert.throws(()=>admit([],{...submission,snapshot_id:"different"}),/does not match/);
  const accepted = admit([],submission);
  assert.equal(accepted.kind,"accepted");
  assert.equal(admit([accepted.record],submission).kind,"replay");
  assert.throws(()=>admit([accepted.record],{...submission,limitations:["Different text."]}),/Conflicting reuse/);
  assert.throws(()=>admit([accepted.record],{...submission,submission_id:"two"}),/already has an accepted response/);
  assert.deepEqual(accepted.record.submission,submission);
});

test("static review distinguishes assigned declarations, frozen citations and evidence joins", async () => {
  const { acceptQuestionReview } = await load("audit/cli/dispatch/questionReviewAcceptance.js");
  const { questionResultCorrection } = await load("audit/cli/dispatch/hostHandoff.js");
  const { admittedFileCoverage, FILE_INSPECTION_PREFIX, fileInspectionPartId } =
    await load("audit/orchestrator/fullFileReview.js");
  const schema_version = "audit-tools/question-review/v1";
  const ids = { question_id: FILE_INSPECTION_PREFIX + "1", revision_id: "v1", snapshot_id: "s1" };
  const assigned = "src/assigned.ts", supporting = "src/supporting.ts", excluded = "src/private-marker.ts";
  const issuedId = "issued-marker";
  const namedId = "issued-observation-marker";
  const localId = "local-observation-marker";
  const part_id = fileInspectionPartId(assigned);
  const sourceFiles = [assigned, supporting, excluded].map(path => ({ path, line_count: 1, fingerprint: "hash:" + path }));
  const binding = {
    assignment: { ...ids, assignment_id: "A", authorized_scope: { include: ["src"], exclude: [excluded] }, available_evidence_ids: [issuedId] },
    question: { ...ids, requested_parts: [{ part_id }], source_dependencies: [{ kind: "source", key: assigned }] },
    sourceFiles, dependencies: [],
    evidence: [{ evidence_id: issuedId, snapshot_id: ids.snapshot_id, status: "observed", source_refs: [],
      observations: [{ observation_id: namedId }] }],
  };
  const observation = { schema_version, ...ids, observation_id: localId, part_id, kind: "source_confirmed",
    statement: "Read the assigned file and checked a supporting source.",
    source_refs: [{ path: assigned, start_line: 1 }, { path: supporting, start_line: 1 }], evidence_refs: [] };
  const part = { part_id, outcome: "clean", observation_ids: [localId] };
  const submission = { schema_version, ...ids, assignment_id: "A", submission_id: "one",
    inspected_sources: [{ path: assigned }], evidence_ids: [],
    answer: { outcome: "clean", parts: [part], observations: [observation], findings: [] } };
  const admit = value => acceptQuestionReview([], binding, value, "2026-11-27T00:00:00Z");
  const withObservation = (changes, evidence_ids = []) => ({ ...submission, evidence_ids,
    answer: { ...submission.answer, observations: [{ ...observation, ...changes }] } });
  const reject = (value, correction) => assert.throws(() => admit(value), error => {
    const message = questionResultCorrection(error);
    assert.match(message, correction);
    assert.doesNotMatch(message, /-marker/);
    assert.ok(message.length < 300);
    return true;
  });

  const accepted = admit(submission);
  assert.equal(accepted.kind, "accepted");
  assert.deepEqual(accepted.record.dependency_bindings.map(row => row.key), [assigned, supporting]);
  assert.deepEqual(admittedFileCoverage([assigned, supporting], [accepted.record], new Set()),
    { admitted_count: 2, inspected_count: 1, gaps: [supporting] });
  assert.equal(admit(withObservation({ evidence_refs: [{ evidence_id: issuedId, observation_id: namedId }] }, [issuedId])).kind, "accepted");

  reject({ ...submission, inspected_sources: [...submission.inspected_sources, { path: supporting }] }, /declaration outside the assigned file list/);
  reject(withObservation({ source_refs: [{ path: supporting, start_line: 1 }] }), /declaration needs a line-anchored source-confirmed observation/);
  reject(withObservation({ source_refs: [...observation.source_refs, { path: excluded }] }), /Source reference outside scope/);
  reject(withObservation({ source_refs: [{ path: assigned, start_line: 3 }] }), /Invalid source citation span/);
  reject(withObservation({ evidence_refs: [{ evidence_id: issuedId }] }), /Evidence bundle missing or unissued/);
  reject({ ...submission, evidence_ids: ["unissued-marker"] }, /Evidence bundle missing or unissued/);
  reject(withObservation({ evidence_refs: [{ evidence_id: issuedId, observation_id: localId }] }, [issuedId]),
    /Observation ID not found inside the issued evidence bundle/);
  reject({ ...submission, evidence_ids: [issuedId],
    answer: { ...submission.answer, parts: [{ ...part, observation_ids: [namedId] }] } }, /Invalid local part observation link/);
  reject({ ...submission, answer: { ...submission.answer, findings: [
    { finding_id: "example", question_id: ids.question_id, revision_id: ids.revision_id, observation_ids: [namedId] },
  ] } }, /Unknown or duplicate local finding observation link/);
});

test("hybrid graph keeps the exact current calibrated index, not a rediscovered runtime", async () => {
  const { measuredCodebaseMemoryHandle, publishAuditEvidenceGraph, reviewerGraphIndex } = await load("audit/cli/dispatch/hostHandoff.js");
  const { buildReviewerGraph } = await load("audit/cli/reviewGraphCommand.js");
  const { hashContent, stableStringify } = await load("shared/index.js");
  const directory = await mkdtemp(join(tmpdir(),"audit-measured-graph-"));
  try {
    const files = [{path:"entry.js",fingerprint:"8".repeat(64)}];
    const meta = {engine:"codebase-memory-mcp",key:"a".repeat(64)};
    const text = buildReviewerGraph({graphs:{}},["entry.js"],meta,hashContent(stableStringify(files)));
    const digest = hashContent(text);
    const path = reviewerGraphIndex(directory,digest);
    await mkdir(dirname(path),{recursive:true});
    await writeFile(path,text);
    const acquisition = {codebase_memory:{status:"success",index_sha256:digest}};
    assert.deepEqual(measuredCodebaseMemoryHandle(directory,acquisition),{graphIndex:path,graphSha256:digest});
    const graph = {graphs:{calls:[{from:"entry.js",to:"entry.js",kind:"calls"}]}};
    const hybrid = await publishAuditEvidenceGraph(directory,join(directory,"not-a-source-dir"),files,graph,false,undefined,acquisition);
    assert.deepEqual(hybrid.indexed,meta);
    assert.notEqual(hybrid.graphSha256,digest,"native graph adds edges without replacing the measured CBM index");
  } finally {
    await rm(directory,{recursive:true,force:true});
  }
});

test("Codebase Memory distinguishes daemon startup from generic failures without exposing stderr", async () => {
  const { codebaseMemoryFailureDetail } = await load("audit/cli/reviewerCodebaseMemory.js");
  for (const error of ["CBM daemon could not start within 30000 ms", "secure CLI coordination directory rejected", "CLI exact-build admission could not be verified; retry after active CBM operations exit"]) {
    const detail = codebaseMemoryFailureDetail(error + "\nprivate/runtime/path", 1, false);
    assert.match(detail, /host already authorized for local daemon access/);
    assert.doesNotMatch(detail, /private\/runtime\/path/);
  }
  assert.equal(codebaseMemoryFailureDetail("saved runtime settings", 1, false), "could not load isolated runtime settings");
  assert.equal(codebaseMemoryFailureDetail("", null, true), "process could not complete within the runner bounds");
  assert.equal(codebaseMemoryFailureDetail("unknown stderr", 1, false), "exit 1");
});

test("shared entrypoints retain distinct flow evidence and explicitly chosen lenses", async () => {
  const { buildReviewQuestionPlan } = await load("audit/orchestrator/questionPlanning.js");
  const { questionWorkloadBindings } = await load("audit/cli/questionWorkloadBindings.js");
  const paths = ["entry.js", "calendar.sql", "mail.sql"];
  const hash = "8".repeat(64);
  const version = "audit-tools/question-review/v1";
  const scope = {mode:"full"};
  const bundle = {scope, intent_checkpoint:{lens_selection:{include:["behavior","security"]}},
    repo_manifest:{files:paths.map(path=>({path,hash}))},
    file_disposition:{files:paths.map(path=>({path,status:"included"}))},
    surface_manifest:{surfaces:[{id:"entry",kind:"interface",entrypoint:"entry.js",exposure:"local"}]},
    critical_flows:{flows:[
      {id:"calendar",name:"Calendar",entrypoints:["entry.js:2-6","entry.js:18-19"],paths:["entry.js","calendar.sql"],concerns:[]},
      {id:"mail",name:"Mail",entrypoints:["entry.js:10-15"],paths:["entry.js","mail.sql"],concerns:[]},
    ]},
    charter_register:{lanes:[{kind:"stated",nodes:[
      {purpose:"Keep Calendar work replayable.",provenance:[{ref:"entry.js:18"},{ref:"entry.js"}]},
      {purpose:"Keep unrelated mail out of billing.",provenance:[{ref:"entry.js:11"}]},
    ]}]}};
  const plan = buildReviewQuestionPlan(bundle,{snapshotId:"s1"});
  const calendar = plan.questions.find(q=>q.lens==="behavior" && q.expected_outcome.startsWith("Review Calendar."));
  const mail = plan.questions.find(q=>q.lens==="behavior" && q.expected_outcome.startsWith("Review Mail."));
  assert.ok(calendar && mail);
  assert.match(calendar.expected_outcome,/Keep Calendar work replayable/);
  assert.doesNotMatch(calendar.expected_outcome,/unrelated mail/);
  assert.deepEqual(calendar.source_dependencies.filter(dep=>dep.kind==="source").map(dep=>dep.key),["calendar.sql","entry.js"]);
  assert.equal(plan.questions.filter(q=>q.lens==="security").length,1);
  assert.equal(plan.lens_decisions.find(row=>row.lens==="security").decision,"selected");
  const direct = {kind:"evidence", key:"cross", fingerprint:hash};
  calendar.evidence_dependencies.push(direct);
  const observation = (id, refs, dependencies=[]) => ({schema_version:version,evidence_id:id,snapshot_id:"s1",
    kind:"source",status:"observed",description:"Fixture",source_refs:refs,dependencies});
  const calendarRef = {path:"entry.js",start_line:3};
  const mailRef = {path:"entry.js",start_line:11};
  const evidence = [observation("calendar",[calendarRef]),observation("mail",[mailRef]),
    observation("mixed",[calendarRef,{path:"mail.sql",start_line:1}]),
    observation("explicit",[calendarRef,mailRef],[direct])];
  const bindings = await questionWorkloadBindings({...bundle,review_plan:plan},checkout,evidence,
    paths.map(path=>({path,line_count:20,fingerprint:hash})));
  const idsFor = question => bindings.find(binding=>binding.question===question).assignment.available_evidence_ids;
  assert.deepEqual(idsFor(calendar),["calendar","explicit"]);
  assert.deepEqual(idsFor(mail),["mail"]);
});

test("native custom declarations respect delta scope and confirmation; programmatic declarations still work", async () => {
  const { buildReviewQuestionPlan } = await load("audit/orchestrator/questionPlanning.js");
  const hash = "a".repeat(64);
  const lens = "custom:ownership";
  const source_refs = [{path:"a.ts",start_line:2},{path:"b.ts",start_line:1}];
  const draft = {key:"owner",title:"Ownership",expectation:"Identify who owns the workflow",source_refs,
    parts:[{part_id:"owner",expectation:"Identify the owner"}]};
  const files = source_refs.map(({path})=>({path,hash,status:"included"}));
  const checkpoint = {confirmed_at:"confirmed",lens_selection:{include:[lens],
    custom:{answered_at:"confirmed",definitions:[{lens,questions:[draft]}]}}};
  const bundle = {intent_checkpoint:checkpoint,repo_manifest:{files},file_disposition:{files}};
  const opts = {snapshotId:"frozen",declaredLineCounts:{"a.ts":3,"b.ts":3}};
  const full = buildReviewQuestionPlan(bundle,opts);
  assert.equal(full.questions.length,1);
  const delta = buildReviewQuestionPlan(bundle,{...opts,scope:{mode:"delta",seed_files:["a.ts"],expanded_files:[]}});
  assert.equal(delta.questions.length,0);
  assert.match(delta.omissions.find(({surface_id})=>surface_id===lens+":owner").reason,/b\.ts:1: Outside the confirmed changed scope/);
  assert.ok(delta.omissions.every(({source_refs})=>source_refs.every(({path})=>path!=="b.ts")));

  const stale = structuredClone(bundle);
  stale.intent_checkpoint.confirmed_at = "new confirmation";
  const stalePlan = buildReviewQuestionPlan(stale,opts);
  assert.equal(stalePlan.questions.length,0);
  assert.match(stalePlan.lens_decisions.find(row=>row.lens===lens).reason,/not confirmed for this run/);
  const { hashArtifactValue } = await load("shared/artifactFreshness.js");
  const { normalizeCheckpointForms } = await load("audit/orchestrator/intentCheckpointGate.js");
  const reconfirmed = structuredClone(stale.intent_checkpoint);
  reconfirmed.lens_selection.custom.answered_at = reconfirmed.confirmed_at;
  const hashIntent = value => hashArtifactValue("intent_checkpoint.json", value);
  assert.notEqual(hashIntent(checkpoint),hashIntent(stale.intent_checkpoint));
  assert.notEqual(normalizeCheckpointForms(checkpoint).structured,normalizeCheckpointForms(stale.intent_checkpoint).structured);
  assert.equal(hashIntent(checkpoint),hashIntent(reconfirmed));
  assert.deepEqual(normalizeCheckpointForms(checkpoint),normalizeCheckpointForms(reconfirmed));
  assert.deepEqual(buildReviewQuestionPlan({...bundle,intent_checkpoint:reconfirmed},opts).questions,full.questions);

  const invalid = structuredClone(bundle);
  invalid.intent_checkpoint.lens_selection.include.push("custom:unconfigured");
  invalid.intent_checkpoint.lens_selection.custom.definitions[0].questions.push(
    {...draft,key:"outside-file",source_refs:[{path:"not-in-manifest.ts"}]},
    {...draft,key:"outside-line",source_refs:[{path:"a.ts",start_line:99}]},
  );
  const partial = buildReviewQuestionPlan(invalid,opts);
  assert.equal(partial.questions.length,1);
  assert.equal(partial.lens_decisions.find(row=>row.lens==="custom:unconfigured").decision,"not_applicable");
  assert.match(partial.omissions.find(row=>row.surface_id==="custom:unconfigured").reason,/No definition/);
  assert.match(partial.omissions.find(row=>row.surface_id===lens+":outside-file").reason,/not-in-manifest\.ts/);
  assert.match(partial.omissions.find(row=>row.surface_id===lens+":outside-line").reason,/Anchor line 99 exceeds/);

  const programmatic = structuredClone(bundle);
  delete programmatic.intent_checkpoint.lens_selection.custom;
  const originalAPI = buildReviewQuestionPlan(programmatic,{
    snapshotId:"frozen",declaredQuestions:[{...draft,lens,kind:"invariant"}],
  });
  assert.equal(originalAPI.questions.length,1);
  assert.equal(originalAPI.omissions.some(({surface_id})=>surface_id===lens),false);
});

test("a file-level call does not attach an exact metric to an unrelated entry operation", async () => {
  const { buildReviewQuestionPlan } = await load("audit/orchestrator/questionPlanning.js");
  const paths = ["src/entry.js", "src/helpers.js"];
  const hash = "8".repeat(64);
  const bundle = {
    scope: { mode: "full" },
    intent_checkpoint: { lens_selection: { include: ["architecture"] } },
    repo_manifest: { files: paths.map(path => ({ path, hash })) },
    file_disposition: { files: paths.map(path => ({ path, status: "included" })) },
    surface_manifest: { surfaces: [{ id: "entry", kind: "interface", entrypoint: "src/entry.js", exposure: "local" }] },
    critical_flows: { flows: [{ id: "entry-flow", name: "Entry workflow", entrypoints: ["src/entry.js:2-6"], paths, concerns: [] }] },
    graph_bundle: { graphs: { calls: [{ from: paths[0], to: paths[1], kind: "ts-call" }] } },
    design_assessment: { findings: [{
      id: "helper-complexity", title: "High complexity: src/helpers.js", lens: "architecture",
      category: "complexity_hotspot", summary: "Complex routine separate from other functions in the file.",
      affected_files: [{ path: paths[1], line_start: 30, line_end: 41 }],
    }] },
  };
  const plan = buildReviewQuestionPlan(bundle, { snapshotId: "s1" });
  const metric = plan.questions.find(q => q.requested_parts.some(part => part.part_id === "design-lead:helper-complexity"));
  assert.ok(metric);
  assert.match(metric.expected_outcome, /High complexity: src\/helpers\.js/);
  assert.match(metric.expected_outcome, /file-level edge is not proof/);
  assert.doesNotMatch(metric.expected_outcome, /Entry workflow/);
  assert.deepEqual(metric.source_dependencies.filter(dep => dep.kind === "source").map(dep => dep.key), [paths[1]]);
});
