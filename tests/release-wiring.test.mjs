import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import test from "node:test";
import YAML from "yaml";
import { REACH } from "../scripts/guard-reach-data.mjs";
import { catalogCommands } from "../scripts/shared/verify-steps.mjs";
import { DOC_MANIFEST } from "../scripts/doc-manifest-data.mjs";
import { PINS, legCommand } from "../scripts/shared/derived-file-preflight.mjs";

const root = new URL("../", import.meta.url);
const read = name => readFileSync(new URL(name, root), "utf8");
test("CI, publishing and development use the replacement without dropping the release checks", () => {
  const { scripts } = JSON.parse(read("package.json"));
  assert.match(scripts.test, /npm run build && npm run test:built/);
  assert.equal(scripts["test:built"], "node scripts/shared/run-contract-tests.mjs");
  const workflow = name => YAML.parse(read(".github/workflows/" + name + ".yml")).jobs;
  const ci = workflow("audit-code-test-suite");
  const publish = workflow("publish-package");
  for (const job of [ci["orchestration-tests"], publish.test]) {
    assert.ok(job.steps.some(step => step.run === "npm test"));
    assert.ok(job.steps.every(step => !step.run?.includes("vitest")));
  }
  assert.deepEqual(publish.publish.needs, ["validate-source", "gate", "test"]);
  assert.ok(publish.gate.steps.some(step => step.run?.includes("npm run verify:checks")));
  assert.ok(publish.publish.steps.some(step => step.with?.["artifact-ids"] === "${{ needs.gate.outputs.artifact_id }}"));
  const checks = catalogCommands("checks");
  const release = catalogCommands("release");
  assert.ok(checks.some(command => command.label === "check:generated-artifacts"));
  assert.ok(release.some(command => command.args.includes("scripts/shared/run-contract-tests.mjs")));
});
test("staged release metadata has a build-free witness and rejects stray runner filters", () => {
  assert.deepEqual(PINS.get("scripts/guard-reach-data.mjs"), ["tests/release-wiring.test.mjs"]);
  assert.equal(legCommand({script:"test", testPath:"tests/release-wiring.test.mjs"}).command, "node --test tests/release-wiring.test.mjs");
  assert.ok(DOC_MANIFEST.find(row=>row.type==="ops / usage").files.includes("tests/README.md"));
  const result = spawnSync(process.execPath, ["scripts/shared/run-contract-tests.mjs", "untrusted-filter"], {cwd:root, encoding:"utf8", windowsHide:true});
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not support filters/);
});

test("qualifying push checks never depend on a release-looking subject; prepared artifact still requires protected verified push", () => {
  const workflow = YAML.parse(read(".github/workflows/ci.yml"));
  assert.deepEqual(workflow.on.push.branches, ["main"]);
  assert.ok(workflow.on.push.paths.includes("package.json"));
  assert.deepEqual(workflow.on.pull_request, { branches: ["main"] });
  const { checks } = workflow.jobs;
  assert.equal(checks.if, undefined);
  const candidate = checks.steps.find(step => step.id === "candidate");
  assert.match(candidate.if, /github.event_name == 'push' && github.ref_protected && github.ref == format/);
  assert.equal(candidate.run, "node scripts/shared/qualified-ci-tarball.mjs --candidate");
  const verify = checks.steps.findIndex(step => step.run?.includes("\n  npm run verify:checks") || step.run?.includes("\nnpm run verify:checks"));
  const artifact = checks.steps.findIndex(step => step.id === "ci-tarball");
  assert.ok(verify >= 0 && artifact > verify);
  assert.equal(checks.steps[artifact].if, "steps.candidate.outputs.candidate == 'true'");
  assert.match(checks.steps[artifact].run, /smoke-tarball.mjs --verify-release/);
  assert.ok(checks.steps.slice(artifact + 1).some(step => step.if === "steps.ci-tarball.outputs.name != ''"));
  const matrix = YAML.parse(read(".github/workflows/audit-code-test-suite.yml"));
  assert.deepEqual(Object.keys(matrix.on).sort(), ["pull_request", "push"]);
  assert.ok(matrix.jobs["orchestration-tests"].strategy.matrix.node.length > 1);
});

test("packaged reach claims only what the two real smokes exercise", () => {
  const { scripts } = JSON.parse(read("package.json"));
  const row = REACH.find(entry => entry.area === "launcher entrypoints + packaging manifest");
  assert.deepEqual(row.files, ["package.json", "audit-code.mjs", "remediate-code.mjs"]);
  for (const cli of ["audit-code", "remediate-code"]) {
    const smoke = "smoke:packaged-" + cli;
    assert.ok(row.guardedBy.includes(smoke));
    assert.equal(scripts[smoke], "node scripts/" + cli.split("-")[0] + "/smoke-packaged-" + cli + ".mjs");
    assert.ok(catalogCommands("checks").some(command => command.label === smoke));
  }
  assert.doesNotMatch(row.note, /closure|walk/);
  const paths = YAML.parse(read(".github/workflows/ci.yml")).on.push.paths;
  assert.ok(!paths.includes("scripts/shared/shipCoverage.mjs"));
});
