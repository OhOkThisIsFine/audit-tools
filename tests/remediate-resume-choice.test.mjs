import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildPreIntakeObligations } from "../dist/remediate/steps/nextStep.js";

test("remediation distinguishes resume acknowledgement from a separate run", async () => {
  const root = await mkdtemp(join(tmpdir(), "remediate-resume-"));
  try {
    const artifactsDir = join(root, ".audit-tools", "remediation");
    const entryState = { status: "implementing" };
    const snapshot = { entryState, rejectedCheckpointFields: [], suppliedInputUnchanged: false };
    const make = (inputResolution, resumeAck) => {
      const ctx = { root, artifactsDir, inputResolution, countStep: async () => {} };
      return [ctx, buildPreIntakeObligations(ctx, { ...snapshot, resumeAck })];
    };
    const bare = { supplied: false, checked: [] };
    const [ctx, gates] = make(bare);
    const ack = gates.find(gate => gate.id === "confirm_resume");
    assert.equal(ack.derive(entryState), "missing");
    const { step } = await ack.execute(entryState, ctx);
    assert.equal(step.step_kind, "confirm_resume");
    const prompt = await readFile(step.prompt_path, "utf8");
    assert.match(prompt, /"choice": "resume"/);
    assert.doesNotMatch(prompt, /"choice": "restart"|delete the existing/i);
    assert.match(step.allowed_commands[1], /--artifacts-dir .*unused-run-folder.\/remediation.* --input /);
    assert.equal(make(bare, { choice: "resume" })[1].find(gate => gate.id === "confirm_resume").derive(entryState), "satisfied");
    const [newCtx, newGates] = make({ supplied: true, checked: [join(root, "new.json")] }, { choice: "resume" });
    const conflict = newGates.find(gate => gate.id === "input_conflict");
    assert.equal(conflict.derive(entryState), "missing");
    const { step: blocked } = await conflict.execute(entryState, newCtx);
    assert.equal(blocked.step_kind, "input_conflict");
    assert.equal(blocked.allowed_commands[1], step.allowed_commands[1]);
    assert.equal(blocked.artifact_paths.confirm_resume_ack, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
