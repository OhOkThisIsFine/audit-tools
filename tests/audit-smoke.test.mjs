import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
test("mechanical calibration and custom intent resume into the single purpose workflow through fresh CLI invocations", async t => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "audit-contract-discovery-"));
  t.after(async () => {
    const sub = relative(temp, await realpath(root));
    assert.ok(sub.startsWith("audit-contract-discovery-") && !isAbsolute(sub) && !sub.includes(sep));
    await rm(root, {recursive:true,force:true});
  });
  const checkout = resolve(process.env.AUDIT_TOOLS_TRIAL_CHECKOUT ?? process.cwd());
  const load = p => import(pathToFileURL(join(checkout, "dist", p)).href);
  const bin = join(checkout,"dist","audit","index.js");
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
  const next = () => runCommand(cmdNextStep, "next-step");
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
        assert.ok(digest);
        await put(step.artifact_paths[lane+"_results"],{
          contract_version:"review-submission/v1",prompt_sha256:digest,
          review:{mode:"independent",reason:"Synthetic independent answer fixture; no external reviewer invoked."},
          result:{findings:[]},
        });
      }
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
    }else if(step.step_kind==="purpose_review"){
      const mapper = Object.keys(step.artifact_paths).find(key=>key.startsWith("purpose_mapper_") && key.endsWith("_prompt"));
      assert.ok(mapper, "Accepted calibration and custom intent should lead to purpose mapping");
      const resumed = await freshCli("next-step");
      assert.equal(resumed.run_id,step.run_id);
      assert.equal(resumed.step_kind,"purpose_review");
      assert.equal(resumed.artifact_paths[mapper],step.artifact_paths[mapper]);
      assert.equal(await readFile(resumed.artifact_paths[mapper],"utf8"),await readFile(step.artifact_paths[mapper],"utf8"));
      return;
    }else{
      throw new Error("Unexpected fixture step: "+step.step_kind);
    }
  }
  assert.fail("Synthetic workflow did not reach purpose mapping");
});

test("next-step rejects an explicit invalid timeout before preflight or artifact mutation", async t => {
  const root = await mkdtemp(join(tmpdir(), "audit-invalid-timeout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = resolve(process.env.AUDIT_TOOLS_TRIAL_CHECKOUT ?? process.cwd());
  const bin = join(checkout, "dist", "audit", "index.js");
  for (const timeout of ["0", "-1", "1.5", "banana", "2147483648"]) {
    await assert.rejects(promisify(execFile)(process.execPath, [bin, "next-step", "--root", root, `--timeout=${timeout}`],
      { cwd: root, windowsHide: true, timeout: 5000 }), error => /--timeout must be a positive integer/.test(error.stderr));
  }
  await assert.rejects(readFile(join(root, ".audit-tools", "audit", "audit_state.json")), { code: "ENOENT" });
});
