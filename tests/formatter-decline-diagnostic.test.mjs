import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("auto-fix reports a recorded formatter decline separately from a missing formatter", async (t) => {
  // Run the source and its tsconfig aliases, even in the plain Node inventory.
  const { register } = await import("tsx/esm/api");
  const unregister = register();
  t.after(unregister);
  const { updateRunConsentUnlocked } = await import("../src/shared/analyzerRunConsent.ts");
  const { runAutoFixExecutor } = await import("../src/audit/orchestrator/autoFixExecutor.ts");

  const dir = await mkdtemp(join(tmpdir(), "formatter-decline-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repositoryRoot = join(dir, "live");
  const snapshot = join(dir, "snapshot");
  const artifactsDir = join(dir, "artifacts");
  const emptyPath = join(dir, "empty-path");
  const bin = join(snapshot, "node_modules", "prettier", "bin");
  for (const folder of [repositoryRoot, artifactsDir, emptyPath, bin]) {
    await mkdir(folder, { recursive: true });
  }

  // Prevent the absent case from probing any real system formatter.
  const originalPath = process.env.PATH;
  process.env.PATH = emptyPath;
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  });

  const source = "const x=1;\n";
  const snapshotFile = join(snapshot, "sample.js");
  const liveFile = join(repositoryRoot, "sample.js");
  const formatter = join(bin, "prettier.cjs");
  await writeFile(join(snapshot, ".prettierrc"), "{}");
  await writeFile(snapshotFile, source);
  await writeFile(liveFile, source);
  await writeFile(formatter, 'require("node:fs").writeFileSync("sample.js", "formatter was invoked");');
  await writeFile(join(snapshot, "sample.go"), "package main\n");
  const bundle = {
    file_disposition: { files: ["sample.js", "sample.go"].map(path => ({ path, status: "included" })) },
  };
  const options = { repositoryRoot, artifactsDir, autoFix: { enabled: true } };
  const { decisions } = await updateRunConsentUnlocked(repositoryRoot, artifactsDir, { prettier: "declined" }, true);

  const declined = await runAutoFixExecutor(bundle, snapshot, { ...options, analyzerConsent: decisions });
  const denied = declined.updated.auto_fixes_applied;
  assert.match(declined.progress_summary, /Formatters executed: None\. Formatters declined: prettier \(consent declined by the operator.*recorded decision/);
  assert.doesNotMatch(declined.progress_summary, /gofmt|Formatters failed/);
  assert.deepEqual(denied.declined_tools, [{ tool: "prettier", reason: "consent declined by the operator for this analyzer (recorded decision)" }]);
  for (const key of ["executed_tools", "failed_tools", "tool_timings", "proposals"]) {
    assert.deepEqual(denied[key], []);
  }
  assert.equal(await readFile(snapshotFile, "utf8"), source);
  assert.equal(await readFile(liveFile, "utf8"), source);

  await unlink(formatter);
  const { decisions: clearedDecisions } = await updateRunConsentUnlocked(repositoryRoot, artifactsDir, { prettier: "granted_existing" });
  const absent = await runAutoFixExecutor(bundle, snapshot, { ...options, analyzerConsent: clearedDecisions });
  assert.match(absent.progress_summary, /Formatters executed: None\./);
  assert.doesNotMatch(absent.progress_summary, /Formatters declined|Formatters failed/);
  assert.equal(absent.updated.auto_fixes_applied.declined_tools, undefined);
  assert.equal(await readFile(snapshotFile, "utf8"), source);
});
