import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs, { mkdir, mkdtemp, readFile, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
test("saved question replies resume through fresh CLI invocations and both audit reports agree on completion", async t => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "audit-contract-discovery-"));
  t.after(async () => {
    const sub = relative(temp, await realpath(root));
    assert.ok(sub.startsWith("audit-contract-discovery-") && !isAbsolute(sub) && !sub.includes(sep));
    await rm(root, {recursive:true,force:true});
  });
  const checkout = resolve(process.env.AUDIT_TOOLS_TRIAL_CHECKOUT ?? process.cwd());
  const load = p => import(pathToFileURL(join(checkout, "dist", p)).href);
  const bin = join(checkout,"audit-code.mjs");
  const toolPath = [dirname(process.execPath), ...(process.env.SystemRoot ? [join(process.env.SystemRoot, "System32")] : [])].join(delimiter);
  const env = {...process.env, PATH:toolPath, AUDIT_CODE_STATE_DIR:join(root,"state")};
  delete env.AUDIT_TOOLS_CBM_BIN;
  const freshCli = async (...args) => JSON.parse((await promisify(execFile)(process.execPath,
    [bin,...args,"--root",root],{cwd:root,env,windowsHide:true,timeout:15000})).stdout);
  // Node runs this test file in its own process. Keep the synthetic tool
  // environment for direct command calls as well as the two real CLI starts.
  for (const key of ["PATH", "AUDIT_CODE_STATE_DIR", "AUDIT_TOOLS_CBM_BIN"]) {
    const original = process.env[key];
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
    if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
  }
  const {cmdNextStep} = await load("audit/cli/nextStepCommand.js");
  const {cmdStatus} = await load("audit/cli/statusCommand.js");
  const {cmdPrepareReview} = await load("audit/cli/prepareReviewCommand.js");
  const runCommand = async (command, name, ...args) => {
    let stdout = "";
    const capture = t.mock.method(process.stdout, "write", chunk => {
      stdout += String(chunk);
      return true;
    });
    // Like execFile, do not turn expected fixture diagnostics into TAP noise.
    const diagnostics = t.mock.method(process.stderr, "write", () => true);
    try {
      await command([process.execPath, bin, name, ...args, "--root", root]);
      return JSON.parse(stdout);
    } finally {
      diagnostics.mock.restore();
      capture.mock.restore();
    }
  };
  let resumeInFreshProcess = false;
  const next = () => {
    if (!resumeInFreshProcess) return runCommand(cmdNextStep, "next-step");
    resumeInFreshProcess = false;
    return freshCli("next-step");
  };
  const fullStatus = () => runCommand(cmdStatus, "status");
  const status = async () => (await fullStatus()).question_review_handoff;
  await mkdir(join(root,"src"));
  await writeFile(join(root,"src/value.ts"),"export function total(a: number,b: number) { return a+b; }\n");
  await writeFile(join(root,"src/app.ts"),"import {total} from './value.js';\nexport const price=total(2,3);\n");
  const {persistAnalyzerSettings} = await load("shared/analyzerPolicy.js");
  const {EXTERNAL_ANALYZER_CANDIDATES} = await load("shared/analyzers/candidates.js");
  await persistAnalyzerSettings(root,Object.fromEntries([...EXTERNAL_ANALYZER_CANDIDATES.map(x=>x.id),"typescript","python","css","html","sql"].map(id=>[id,"skip"])));
  const one = await freshCli("next-step");
  assert.equal(one.step_kind,"functional_preflight");
  await writeFile(one.artifact_paths.functional_preflight,JSON.stringify({
    contract_version:"audit-functional-preflight/v1",run_id:one.run_id,repository_root:root,
    source_inspection:{available:true,evidence:(await readFile(join(root,"src/value.ts"),"utf8")).trim()},
    relationship_inspection:{available:true,evidence:(await readFile(join(root,"src/app.ts"),"utf8")).split("\n")[0]},
    decision:"ready",
  }));
  const put = async (p,v) => {
    if (!p) throw new Error("Missing host output path");
    await mkdir(dirname(p),{recursive:true});
    await writeFile(p,JSON.stringify(v));
  };
  let expectedAnswerIds;
  for(let i=0;i<12;i++){
    const step = await next();
    const prompt = await readFile(step.prompt_path,"utf8");
    assert.notEqual(step.status,"blocked",step.progress?.summary);
    if(step.step_kind==="analyzer_selection"){
      const id=prompt.match(/"input_sha256": "([0-9a-f]{64})"/)?.[1];
      if(!id) throw new Error("Analyzer selection did not include a digest");
      await put(step.artifact_paths.analyzer_selection,{input_sha256:id,decisions:[],
        additional_checks:[{tool:"fixture supplemental",scope:"src/*.ts",reason:"Verify same calibration boundary"}],gaps:[]});
    }else if(step.step_kind==="analyzer_calibration"){
      const id=prompt.match(/"input_sha256": "([0-9a-f]{64})"/)?.[1];
      if(!id) throw new Error("Analyzer calibration did not include a digest");
      const selection=JSON.parse(await readFile(step.artifact_paths.analyzer_selection,"utf8"));
      const acquisition=JSON.parse(await readFile(step.artifact_paths.analyzer_acquisition,"utf8"));
      const {analyzerCalibrationRequest,currentAnalyzerCalibration}=await load("audit/orchestrator/analyzerCalibration.js");
      // The real prompt carries both rows even when nobody installed a tool.
      assert.match(prompt,/fixture supplemental/);
      assert.match(prompt,/codebase-memory-mcp/);
      assert.equal(acquisition.codebase_memory.status,"not_resolved");
      const request=analyzerCalibrationRequest({external_analyzer_acquisition:acquisition},selection);
      const row=(tool)=>({tool,action:"limited",reason:"No installed fixture runtime",
        coverage:"src/*.ts not scanned",recovery:{failure:"complete",disposition:"exhausted",detail:"Fixture PATH checked"}});
      const decisions=["fixture supplemental","codebase-memory-mcp"].map(row);
      const answer={input_sha256:id,decisions,unresolved:[]};
      assert.equal(currentAnalyzerCalibration({...answer,input_sha256:request.input_sha256,
        decisions:decisions.slice(0,1)},request),undefined);
      const retry={tool:decisions[0].tool,action:"retry",reason:"Changed configuration",coverage:"src/*.ts",
        change:{kind:"configuration",detail:"Use fixture config 1"}};
      assert.ok(currentAnalyzerCalibration({...answer,input_sha256:request.input_sha256,
        decisions:[retry,decisions[1]]},request));
      const retried=analyzerCalibrationRequest({external_analyzer_acquisition:{...acquisition,calibration_retries:[{
        input_sha256:request.input_sha256,at:"2026-01-01",tools:[retry],
      }]}},selection);
      assert.equal(currentAnalyzerCalibration({...answer,input_sha256:retried.input_sha256,
        decisions:[retry,decisions[1]]},retried),undefined);
      assert.ok(currentAnalyzerCalibration({...answer,input_sha256:retried.input_sha256,
        decisions:[{...retry,change:{...retry.change,detail:"Use fixture config 2"}},decisions[1]]},retried));
      const host = request.tools.find(tool => tool.tool === retry.tool);
      const hostAccepted = { tool: retry.tool, action: "accept", reason: "Fixture complete",
        coverage: "src/*.ts", measurement: { outcome: "complete", evidence: "Exact synthetic invocation output.",
          attempt_sha256: host.measurementAttempt } };
      assert.ok(currentAnalyzerCalibration({...answer,input_sha256:request.input_sha256,decisions:[hostAccepted,decisions[1]]},request));
      assert.equal(currentAnalyzerCalibration({...answer,input_sha256:retried.input_sha256,decisions:[hostAccepted,decisions[1]]},retried),undefined);
      // Normal end-to-end smoke completes after both explicit blockers.
      await put(step.artifact_paths.analyzer_calibration,answer);
    }else if(step.step_kind==="critical_flow_fallback"){
      await put(step.artifact_paths.critical_flow_fallback_results,{flows:[
        {id:"price",name:"Price",entrypoints:["src/app.ts:2"],paths:["src/app.ts","src/value.ts"],concerns:[]},
        {id:"total",name:"Total",entrypoints:["src/value.ts:1"],paths:["src/value.ts"],concerns:[]},
      ]});
    }else if(step.step_kind==="design_review_parallel"){
      for(const lane of ["contract","conceptual"]){
        const packet=await readFile(step.artifact_paths[lane+"_prompt"],"utf8");
        const digest=packet.match(/"prompt_sha256": "([0-9a-f]{64})"/)?.[1];
        if(!digest) throw new Error("Design review prompt did not publish its binding");
        await put(step.artifact_paths[lane+"_results"],{
          contract_version:"review-submission/v1",prompt_sha256:digest,
          review:{mode:"independent",reason:"Synthetic independent answer fixture; no external reviewer invoked."},
          result:{findings:[]}
        });
      }
    }else if(step.step_kind==="dispatch_review"){
      assert.equal(expectedAnswerIds,undefined,"Saved fixture replies should not be reissued");
      const {work_items}=JSON.parse(await readFile(step.artifact_paths.host_workload,"utf8"));
      assert.ok(work_items.length>=2,"Expected multiple fixture review assignments");
      const custom = work_items.filter(({binding}) => binding.question.lens === "custom:calculation");
      assert.equal(custom.length, 1, "Only the fully bound custom question should be issued");
      assert.deepEqual(custom[0].binding.question.requested_parts.map(({part_id}) => part_id), ["arithmetic", "caller"]);
      assert.deepEqual(custom[0].binding.assignment.suggested_sources[0], {
        path:"src/value.ts",start_line:1,end_line:1,
      });
      const issued = custom[0].binding;
      const [packet] = (await runCommand(cmdPrepareReview, "prepare-review", "--work-items", issued.assignment.assignment_id,
        "--workload-sha256", basename(dirname(step.artifact_paths.host_workload)))).outcomes;
      assert.equal(packet.status, "ready");
      const packetText = await readFile(packet.packet.prompt_path, "utf8");
      const envelope = JSON.parse(packetText.slice(packetText.indexOf("\n{") + 1));
      assert.deepEqual(
        [envelope.question_id, envelope.revision_id, envelope.snapshot_id, envelope.assignment_id],
        [issued.question.question_id, issued.question.revision_id, issued.question.snapshot_id, issued.assignment.assignment_id],
      );
      assert.deepEqual(envelope.requested_parts, issued.question.requested_parts);
      assert.deepEqual(envelope.suggested_sources, issued.assignment.suggested_sources);
      assert.deepEqual(envelope.authorized_scope, issued.assignment.authorized_scope);
      assert.equal(envelope.source_index, packet.packet.read_paths.source_index);
      assert.equal(envelope.result_path, join(root, custom[0].result_path).replaceAll(sep, "/"));
      assert.doesNotMatch(packetText, /"(?:binding|dependencies|source_dependencies|evidence_dependencies|available_evidence_ids|inventory_item_ids)":/);
      const answerFor = ({binding:{question,assignment}},i) => {
        const sources = assignment.suggested_sources.map(ref=>({start_line:1,...ref}));
        return {
          schema_version:"audit-tools/question-review/v1",submission_id:"contract-suite-answer-"+i,
          question_id:question.question_id,assignment_id:assignment.assignment_id,
          revision_id:question.revision_id,snapshot_id:question.snapshot_id,
          inspected_sources:sources,evidence_ids:[],limitations:[],
          answer:{outcome:"clean",parts:question.requested_parts.map((p,i)=>({part_id:p.part_id,outcome:"clean",observation_ids:["observation-"+i]})),
            observations:question.requested_parts.map((p,i)=>({
              schema_version:"audit-tools/question-review/v1",question_id:question.question_id,revision_id:question.revision_id,
              snapshot_id:question.snapshot_id,observation_id:"observation-"+i,part_id:p.part_id,kind:"source_confirmed",
              statement:"The fixture has a single caller and a stateless arithmetic helper.",
              source_refs:sources,evidence_refs:[]
            })),findings:[]}
        };
      };
      const answers = work_items.map(answerFor);
      expectedAnswerIds = answers.map(answer=>answer.submission_id);
      const [first, second] = work_items.map(({result_path}) => join(root,result_path));
      const artifactsDir = step.artifacts_dir;
      const boundary = { root, artifactsDir, runId:step.run_id };
      const {readAuditQuestionLedger, submitAuditQuestionResult} = await load("audit/cli/dispatch/hostHandoff.js");
      const check = async (action, saved, missing, unavailable) => {
        const result = await status();
        assert.equal(result.state,"current");
        assert.equal(result.action,action);
        assert.deepEqual([result.saved_answers,result.missing_answers,result.unavailable_answers], [saved,missing,unavailable]);
        assert.equal(result.pending_answers,saved+missing+unavailable);
        return result;
      };
      const extra = work_items.length - 2;
      await check("await_results",0,2+extra,0);
      await put(first,{}); // A saved file need not be a valid submission.
      await check("await_results",1,1+extra,0);
      await mkdir(second);
      const unusable = await check("await_results",1,extra,1);
      assert.match(unusable.summary,/Check the issued answer destinations/);
      await rmdir(second);
      // Inject a platform-independent lookup denial at just the same absent
      // destination. Unlike confirmed ENOENT, EACCES never counts as missing.
      let lookupAttempts = 0;
      const lstat = fs.lstat;
      const statusWithDeniedLookup = async () => {
        const deny = t.mock.method(fs, "lstat", async (path, ...args) => {
          if (path !== second) return lstat(path, ...args);
          lookupAttempts++;
          throw Object.assign(new Error("Fixture access denied"), {code:"EACCES"});
        });
        syncBuiltinESMExports();
        try { return await status(); }
        finally {
          deny.mock.restore();
          syncBuiltinESMExports();
        }
      };
      const denied = await statusWithDeniedLookup();
      assert.deepEqual([denied.saved_answers,denied.missing_answers,denied.unavailable_answers],[1,extra,1]);
      assert.match(denied.summary,/Check the issued answer destinations/);
      assert.equal(lookupAttempts,1);
      const currentStepPath = join(artifactsDir,"steps","current-step.json");
      const ordinaryStep = await readFile(currentStepPath);
      // A stale step can still point to the authoritative workload. Its
      // mismatched issued count must prevent even metadata inspection.
      const staleStep = JSON.parse(ordinaryStep);
      staleStep.progress.pending_tasks++;
      await put(currentStepPath,staleStep);
      assert.deepEqual(await statusWithDeniedLookup(),{state:"stale"});
      assert.equal(lookupAttempts,1);
      await writeFile(currentStepPath,ordinaryStep);
      await put(second,{});
      for (let i=2;i<work_items.length;i++) await put(join(root,work_items[i].result_path),answers[i]);
      assert.match((await check("continue",2+extra,0,0)).summary,/Run next-step.*diagnose/);
      assert.deepEqual((await readAuditQuestionLedger(boundary)).answers,[]);
      // Bind a synthetic systemic round alongside those saved ordinary files.
      // Its own missing/ready advice must not use their readiness.
      const { loadArtifactBundle } = await load("audit/io/artifacts.js");
      const { systemicPremiseToken, systemicReviewInputRevision } = await load("audit/orchestrator/systemicChallengeExecutor.js");
      const { AUDIT_GATE_SUBMISSION_SCOPE, laneSubmissionId, laneSubmissionPath, systemicChallengeLane } =
        await load("audit/cli/laneSubmissions.js");
      const { publishAuditReviewBindings } = await load("audit/cli/auditReviewBindings.js");
      const { hashContent } = await load("shared/hash.js");
      const systemicPath = join(artifactsDir,"systemic_challenge.json");
      const priorSystemic = await readFile(systemicPath);
      const bundle = await loadArtifactBundle(artifactsDir,{});
      const systemicRegister = { ceiling:"deep", rounds:[], converged:false, findings:[], validation_issues:[],
        round_token:systemicPremiseToken(bundle) };
      await put(systemicPath,systemicRegister);
      const lane = systemicChallengeLane(systemicRegister.rounds);
      const systemicResults = laneSubmissionPath(artifactsDir,lane);
      const systemicPrompt = join(artifactsDir,"fixture-systemic-prompt.md");
      const promptBytes = "Fixture systemic prompt.";
      const promptHash = hashContent(promptBytes);
      await writeFile(systemicPrompt,promptBytes);
      await publishAuditReviewBindings(artifactsDir,new Map([[lane,{
        requirement:"independent",promptSha256:promptHash,promptContentSha256:promptHash,promptPath:systemicPrompt,
        semanticInputRevision:systemicReviewInputRevision({...bundle,systemic_challenge:systemicRegister}),
        runId:AUDIT_GATE_SUBMISSION_SCOPE,submissionId:laneSubmissionId(lane,AUDIT_GATE_SUBMISSION_SCOPE),inputs:[],
      }]]));
      await put(currentStepPath,{...step,step_kind:"systemic_challenge",artifact_paths:{...step.artifact_paths,
        systemic_challenge_results:systemicResults,systemic_challenge_prompt:systemicPrompt}});
      assert.equal((await fullStatus()).systemic_challenge_continuation.state,"await_result");
      await check("await_results",2+extra,0,0);
      const systemicEnvelope = {contract_version:"review-submission/v1",prompt_sha256:promptHash,
        review:{mode:"independent",reason:"Synthetic local fixture."}};
      await put(systemicResults,{...systemicEnvelope,result:{findings:[]}});
      assert.equal((await fullStatus()).systemic_challenge_continuation.state,"unavailable");
      await put(systemicResults,{...systemicEnvelope,
        result:{phase:"discover",discovery_summary:"No open design decisions.",agenda:[],findings:[]}});
      await rm(second);
      const combined = await fullStatus();
      assert.equal(combined.question_review_handoff.missing_answers,1);
      assert.equal(combined.systemic_challenge_continuation.action,"continue");
      assert.match(combined.systemic_challenge_continuation.summary,/without waiting for ordinary answers/);
      await rm(systemicResults);
      await writeFile(systemicPath,priorSystemic);
      await writeFile(currentStepPath,ordinaryStep);
      // A normal next-step, not status, diagnoses the saved invalid answer.
      const refused = await next();
      assert.equal(refused.step_kind,"dispatch_review");
      assert.equal(refused.progress.rejected_tasks,1);
      const previousStep = await readFile(join(artifactsDir,"steps","current-step.json"),"utf8");
      const accepted = await submitAuditQuestionResult({...boundary,assignmentId:work_items[0].binding.assignment.assignment_id,
        source:JSON.stringify(answers[0])});
      assert.equal(accepted.kind,"accepted");
      await rm(first);
      await mkdir(first); // A pending-only probe must ignore this accepted assignment.
      await put(second,answers[1]);
      const historical = await check("continue",1,0,0);
      assert.equal(historical.previous_publication_rejections,1);
      assert.doesNotMatch(historical.summary,/correct/);
      assert.equal(await readFile(join(artifactsDir,"steps","current-step.json"),"utf8"),previousStep);
      assert.deepEqual((await readAuditQuestionLedger(boundary)).answers.map(({submission})=>submission.submission_id),
        [...expectedAnswerIds.slice(2),expectedAnswerIds[0]]);
      await rmdir(first);
      resumeInFreshProcess = true;
    }else if(step.step_kind==="synthesis_narrative"){
      await put(step.artifact_paths.synthesis_narrative_results,{themes:[],top_risks:[],executive_summary:"Fixture source was reviewed."});
    }else if(step.step_kind==="confirm_intent"){
      const confirmedAt = new Date().toISOString();
      assert.match(prompt, /lens_selection\.custom/);
      const question = (key, source_refs) => ({
        key,title:"Inspect the calculation boundary",expectation:"Verify what input reaches the total function.",
        source_refs,parts:[
          {part_id:"arithmetic",expectation:"Identify the arithmetic performed."},
          {part_id:"caller",expectation:"Identify an observed consumer."},
        ],
      });
      const checkpoint = {
        schema_version:"intent-checkpoint/v1",confirmed_at:confirmedAt,confirmed_by:"host",scope_summary:"Two source fixture files",intent_summary:"full-audit",
        lens_selection:{
          include:["behavior","security","architecture","performance","operability","config_deployment","tests","custom:calculation"],
          custom:{answered_at:confirmedAt,definitions:[{lens:"custom:calculation",questions:[
            question("valid",[{path:"src/value.ts",start_line:1,end_line:1}]),
          ]}]},
        },
      };
      const invalid = structuredClone(checkpoint);
      invalid.lens_selection.custom.definitions[0].questions[0].source_refs[0].path = "../outside.ts";
      await put(step.artifact_paths.intent_checkpoint, invalid);
      await assert.rejects(next, /Correct the custom lens definition.*lens_selection\.custom\.definitions\.0\.questions\.0\.source_refs\.0\.path/s);
      await put(step.artifact_paths.intent_checkpoint, checkpoint);
      // Model resuming a pre-handoff run whose legacy charter frontier already settled.
      // Fresh runs are tested through the wrapper in purpose-handoff-entry.test.mjs.
      const {runAuditStep} = await load("audit/cli/auditStep.js");
      await runAuditStep({root,artifactsDir:step.artifacts_dir,preferredExecutor:"charter_extraction_executor"});
    }else if(step.step_kind==="present_report"){
      assert.equal(step.status,"complete");
      assert.ok(expectedAnswerIds);
      const machine=JSON.parse(await readFile(join(root,".audit-tools","audit-findings.json"),"utf8"));
      assert.equal(machine.contract_version,"audit-tools/audit-findings/v2");
      assert.equal(machine.question_review.completion,"complete");
      assert.deepEqual(machine.question_review.accepted.map(({submission})=>submission.submission_id).sort(),[...expectedAnswerIds].sort());
      const { lens_decisions, questions } = machine.question_review;
      assert.equal(lens_decisions.find(({lens}) => lens === "custom:calculation")?.decision, "selected");
      assert.equal(questions.filter(({lens}) => lens === "custom:calculation").length, 1);
      const markdown=await readFile(step.artifact_paths.final_report,"utf8");
      assert.match(markdown,/Coverage: \*\*complete\*\*/);
      assert.ok(markdown.includes(machine.question_review.snapshot_id));
      return;
    }else{
      throw new Error("Unexpected fixture step: "+step.step_kind);
    }
  }
  assert.fail("Synthetic workflow did not reach its report");
});
