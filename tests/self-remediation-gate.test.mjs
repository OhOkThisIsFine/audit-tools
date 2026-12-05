import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { runRemediationGateSmoke } from "../scripts/remediate/smoke-remediate-gate.mjs";

test("remediation's own final gate uses the replacement suite and refuses its failure", async () => {
  const { failed } = await runRemediationGateSmoke();
  assert.equal(failed, 0, "the built gate smoke must pass every fixture check");
});

test("dispatch preview lists exact issued test commands before delegation without running them", async t => {
  const { renderImplementDispatchPrompt } = await import("../dist/remediate/steps/nextStep.js");
  const { writeCurrentStep } = await import("../dist/remediate/steps/stepWriter.js");
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "dispatch-prereq-preview-"));
  t.after(async () => {
    assert.match(relative(temp, await realpath(root)), /^dispatch-prereq-preview-[a-zA-Z0-9]+$/);
    await rm(root, { recursive: true, force: true });
  });
  const artifactsDir = join(root, ".audit-tools", "remediation");
  const workload_path = join(artifactsDir, "workload.json");
  const work_items = [
    { id: "isolated-fixture", required_tests: ['node verify.mjs --fixture "temporary data"', "npm run fixture-check"] },
    { id: "lexical-decoy", required_tests: ['node verify.mjs --label "PostgreSQL"'] },
    { id: "docs-only", required_tests: [] },
  ];
  const handoff = { workload_path, workload: { work_items } };
  const state = { plan: { test_command_source: "explicit", test_command: "npm test" } };
  const ingested = { issues: [], work_item_outcomes: new Map() };
  await writeFile(join(root, "package.json"), JSON.stringify({
    scripts: { test: "node verify.mjs --all", "fixture-check": "node verify.mjs --fixture local" },
  }));
  await writeFile(join(root, "verify.mjs"), 'import {writeFileSync} from "node:fs"; writeFileSync("payload-ran", "unexpected");');
  await writeFile(join(root, "fixture.md"), "The fixture-check script requires Node and disposable local data; never use a live service.");

  for (const skipFinalGate of [false, true]) {
    const step = await writeCurrentStep({
      stepKind: "dispatch_implement",
      status: "ready",
      runId: "dispatch-preview-fixture",
      repoRoot: root,
      artifactsDir,
      prompt: renderImplementDispatchPrompt(root, state, { skipFinalGate }, handoff, ingested),
      stopCondition: "Preview only",
    });
    const prompt = await readFile(step.prompt_path, "utf8");
    const floor = prompt.indexOf("## Repository verification prerequisites");
    const preview = prompt.indexOf("## Issued work-item test prerequisites");
    const delegation = prompt.indexOf("The file lists the issued wave. Only dispatch unstarted items.");
    assert.ok(preview >= 0 && delegation > preview, prompt);
    if (skipFinalGate) {
      assert.equal(floor, -1, prompt);
    } else {
      assert.ok(floor >= 0 && floor < preview, prompt);
      assert.match(prompt.slice(floor, preview), /unit: npm test/);
    }
    const itemPreview = prompt.slice(preview, delegation);
    assert.ok(itemPreview.includes(work_items.map(({ id, required_tests }) => [
      "- `" + id + "`" + (required_tests.length ? " (required_tests):" : ": no required tests declared."),
      ...required_tests.map(command => "  - `" + command + "`"),
    ].join("\n")).join("\n")), itemPreview);
    assert.match(itemPreview, /exact declared command/);
    assert.match(itemPreview, /runtimes and dependencies/);
    assert.match(itemPreview, /isolated fixtures.*startup, readiness checks, and teardown/);
    assert.match(itemPreview, /report missing, unverified, or separately authorized prerequisites as blockers/i);
    assert.doesNotMatch(itemPreview, /unit: npm test|(?:start|install) PostgreSQL/i);
  }
  await assert.rejects(readFile(join(root, "payload-ran")), { code: "ENOENT" });
});
