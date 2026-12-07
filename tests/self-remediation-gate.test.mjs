import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { runRemediationGateSmoke } from "../scripts/remediate/smoke-remediate-gate.mjs";
import { assertTrackedRootExit } from "./support/tracked-root-exit.mjs";
import { buildVerificationReport } from "../dist/remediate/phases/close.js";
import { detectBootstrapRefreshReason } from "../wrapper/remediate-code-wrapper-install-hosts.mjs";

test("remediation's own final gate uses the replacement suite and refuses its failure", async (t) => {
  await assertTrackedRootExit();
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "remediation-cancel-smoke-"));
  t.after(async () => {
    const path = await realpath(root);
    assert.equal(dirname(path), temp);
    assert.ok(basename(path).startsWith("remediation-cancel-smoke-"));
    await rm(path, { recursive: true, force: true });
  });
  const cli = resolve("dist/remediate/index.js");
  const manifestDir=join(root,".remediate-code","install");
  await mkdir(manifestDir,{recursive:true});
  await writeFile(join(manifestDir,"manifest.json"),JSON.stringify({
    contract_version:"remediate-code-install/v1alpha1",repo_root:temp,
  }));
  assert.equal(await detectBootstrapRefreshReason(root,"gemini"),"stale_install_manifest_root");
  const emptyPlan={items:{}};
  const reportOnly={action:"none",status:"skipped",commands:[]};
  const noSuite={ran:false,passed:true,output:""};
  assert.equal(buildVerificationReport(emptyPlan,{},reportOnly,noSuite).overall_status,"failed",
    "skipping all checks must not yield green verification");
  assert.equal(buildVerificationReport(emptyPlan,{},reportOnly,noSuite,undefined,undefined,undefined,true).overall_status,"passed",
    "an actual passing floor counts without an optional combined suite");
  const artifacts = join(root, ".audit-tools", "remediation");
  await mkdir(artifacts, { recursive: true });
  const state = join(artifacts, "state.json");
  const prior = '{"status":"pending"}';
  await writeFile(state, prior);
  const dispatch = async verb => JSON.parse((await promisify(execFile)(process.execPath,
    [cli, verb, "--root", root, "--artifacts-dir", artifacts], { cwd: root, windowsHide: true })).stdout);
  assert.equal((await dispatch("cancel")).step_kind, "operator_cancelled");
  const halted = await dispatch("next-step");
  assert.equal(halted.step_kind, "operator_cancelled");
  assert.deepEqual(halted.allowed_commands, []);
  assert.equal(await readFile(state, "utf8"), prior, "the cancelled run keeps its existing state");
  const { failed } = await runRemediationGateSmoke();
  assert.equal(failed, 0, "the built gate smoke must pass every fixture check");
});
