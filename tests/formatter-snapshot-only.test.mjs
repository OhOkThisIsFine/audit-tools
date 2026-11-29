import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { archiveRunDiagnostics } from "../dist/audit/io/artifacts.js";
import { runAutoFixExecutor } from "../dist/audit/orchestrator/autoFixExecutor.js";

test("audit formatters publish snapshot proposals, never live writes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "audit-formatter-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const live = join(dir, "live");
  const snapshot = join(dir, "frozen");
  const bin = join(snapshot, "node_modules", "prettier", "bin");
  await mkdir(live);
  await mkdir(bin, { recursive: true });
  await writeFile(join(snapshot, ".prettierrc"), "{}");
  const source = "const x=1;\r\n";
  const formatted = "const x = 1;\r\n";
  await writeFile(join(live, "source.js"), source);
  await writeFile(join(snapshot, "source.js"), source);
  const bundle = { file_disposition: { files: [{ path: "source.js", status: "included" }] } };
  const options = { repositoryRoot: live, autoFix: { enabled: true } };
  const fake = `require("node:fs").writeFileSync("source.js", ${JSON.stringify(formatted)});`;
  await writeFile(join(bin, "prettier.cjs"), fake);
  const hash = input => createHash("sha256").update(input).digest("hex");

  // A bare invocation must not spawn a formatter at all.
  const noSnapshot = await runAutoFixExecutor(bundle, snapshot, { autoFix: options.autoFix });
  assert.match(noSnapshot.progress_summary, /no separate audit snapshot/);
  assert.equal(await readFile(join(snapshot, "source.js"), "utf8"), source);

  const result = await runAutoFixExecutor(bundle, snapshot, options);
  assert.deepEqual(result.updated.auto_fixes_applied.executed_tools, ["prettier"]);
  assert.deepEqual(result.updated.auto_fixes_applied.proposals, [{
    path: "source.js",
    before_sha256: hash(source),
    formatted_sha256: hash(formatted),
    formatted_content_base64: Buffer.from(formatted).toString("base64"),
  }]);
  assert.equal(await readFile(join(live, "source.js"), "utf8"), source);

  // Promotion/rollover use the same archive walk; verify that cleanup can
  // consult the archived bytes, independent of the frozen working files.
  const output = join(dir, ".audit-tools");
  const artifacts = join(output, "audit");
  await mkdir(artifacts, { recursive: true });
  const formattedResult = JSON.stringify(result.updated.auto_fixes_applied);
  await writeFile(join(artifacts, "auto_fixes_applied.json"), formattedResult);
  assert.deepEqual((await archiveRunDiagnostics({ artifactsDir: artifacts })).lost, []);
  const archive = join(output, "archive");
  const [run] = await readdir(archive);
  assert.equal(await readFile(join(archive, run, "formatting-proposals.json"), "utf8"), formattedResult);
  assert.deepEqual((await archiveRunDiagnostics({ artifactsDir: artifacts }, { verifyOnly: true })).lost, []);
  assert.equal(await readFile(join(output, "audit-findings.json"), "utf8").catch(e => e.code), "ENOENT");

  // A formatter may modify its inputs before failing. No incomplete proposals escape.
  await writeFile(join(bin, "prettier.cjs"), fake + "process.exitCode = 1;");
  await writeFile(join(snapshot, "source.js"), source);
  const failed = await runAutoFixExecutor(bundle, snapshot, options);
  assert.deepEqual(failed.updated.auto_fixes_applied.failed_tools, ["prettier"]);
  assert.deepEqual(failed.updated.auto_fixes_applied.proposals, []);
  assert.equal(await readFile(join(snapshot, "source.js"), "utf8"), formatted);
  assert.equal(await readFile(join(live, "source.js"), "utf8"), source);
});
