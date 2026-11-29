import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { validateArtifactBundle } from "../dist/audit/validation/artifacts.js";

test("bundle consistency validation keeps valid siblings and records shape diagnostics first", () => {
  const issues = validateArtifactBundle({
    repo_manifest: { files: [{ path: "b.ts" }, { path: "a.ts" }] },
    external_analyzer_results: 42,
    unit_manifest: { units: [null, { unit_id: "needs-files", files: [], required_lenses: ["behavior"] }] },
    coverage_matrix: { files: [] },
    runtime_validation_report: { results: [{ task_id: "absent" }] },
    audit_tasks: [{ task_id: "bad-range", line_ranges: [null] }],
  });
  assert.deepEqual(issues.map(({ path, severity }) => [path, severity]), [
    ["repo_manifest", "error"],
    ["repo_manifest", "error"],
    ["external_analyzer_results", "error"],
    ["unit_manifest.units.0", "error"],
    ["audit_tasks.0.line_ranges.0", "error"],
    ["coverage_matrix", "error"],
    ["coverage_matrix", "error"],
    ["unit_manifest:needs-files", "error"],
    ["runtime_validation_report:absent", "error"],
  ]);
  assert.deepEqual(issues.slice(5, 7).map(({ message }) => message),
    ["Missing coverage entry for b.ts", "Missing coverage entry for a.ts"]);
});

test("validate accepts a partial bundle and returns JSON diagnostics for a malformed optional artifact", async t => {
  const exec = promisify(execFile);
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "audit-validation-"));
  t.after(async () => {
    const name = relative(temp, await realpath(root));
    assert.ok(name.startsWith("audit-validation-") && !isAbsolute(name) && !name.includes(sep));
    await rm(root, { recursive: true, force: true });
  });
  const artifacts = join(root, ".audit-tools", "audit");
  await mkdir(artifacts, { recursive: true });
  const write = (name, data) => writeFile(join(artifacts, name + ".json"), JSON.stringify(data));
  const cli = fileURLToPath(new URL("../audit-code.mjs", import.meta.url));
  const validate = () => exec(process.execPath, [cli, "validate", "--root", root], {
    cwd: root, windowsHide: true, timeout: 15000,
  });
  await write("repo_manifest", { repository: {}, generated_at: "fixture", files: [{ path: "a.ts" }] });
  assert.equal(JSON.parse((await validate()).stdout).issue_count, 0);
  await write("unit_manifest", { units: [null, { unit_id: "needs-files", files: [], required_lenses: ["behavior"] }] });
  await assert.rejects(validate, error => {
    assert.equal(error.code, 1);
    const report = JSON.parse(error.stdout);
    assert.equal(report.issue_count, 2);
    assert.deepEqual(report.issues.map(issue => issue.path), ["unit_manifest.units.0", "unit_manifest:needs-files"]);
    assert.match(error.stderr, /artifact-bundle validation\] 2 issue\(s\)/);
    return true;
  });
});
