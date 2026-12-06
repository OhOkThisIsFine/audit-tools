import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { runRemediationGateSmoke } from "../scripts/remediate/smoke-remediate-gate.mjs";
import { assertTrackedRootExit } from "./support/tracked-root-exit.mjs";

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
