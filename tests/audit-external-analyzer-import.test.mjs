import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../audit-code.mjs", import.meta.url));

test("external analyzer CLI rejects invalid report metadata without replacing existing results", async t => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "audit-external-import-"));
  t.after(async () => {
    const name = relative(temp, await realpath(root));
    assert.ok(name.startsWith("audit-external-import-") && !isAbsolute(name) && !name.includes(sep));
    await rm(root, { recursive: true, force: true });
  });
  const artifacts = join(root, ".audit-tools", "audit");
  const source = join(root, "report.json");
  const persisted = join(artifacts, "external_analyzer_results.json");
  await mkdir(artifacts, { recursive: true });
  await writeFile(join(artifacts, "repo_manifest.json"), JSON.stringify({
    repository: {}, generated_at: "fixture", files: [{ path: "a.ts" }],
  }));
  const run = async input => {
    await writeFile(source, JSON.stringify(input));
    return exec(process.execPath, [cli, "import-external-analyzer", "--root", root,
      "--artifacts-dir", artifacts, "--external-analyzer-results", source],
    { cwd: root, windowsHide: true, timeout: 15000 });
  };
  const inScope = {
    id: "a", category: "example", severity: "info", path: "a.ts", summary: "Synthetic lead",
    provenance: { analyzer_id: "fixture", path: "a.ts", snippet_hash: "sample", comparison_fingerprint: "ignored" },
  };
  const valid = {
    tool: "fixture", generated_at: "fixture time",
    graph_edges: [{ from: "a.ts", to: "a.ts" }],
    ownership_roots: [{ root: "sample", paths: ["a.ts"] }],
    tool_statuses: [{ ignored: true }],
    results: [inScope, { ...inScope, id: "other", path: "b.ts" }],
  };
  const outcome = JSON.parse((await run(valid)).stdout);
  assert.match(outcome.progress_summary, /Omitted 1 finding/);
  const baseline = await readFile(persisted, "utf8");
  assert.deepEqual(JSON.parse(baseline), [{
    tool: valid.tool, generated_at: valid.generated_at,
    graph_edges: valid.graph_edges, ownership_roots: valid.ownership_roots,
    results: [{ ...inScope, provenance: { analyzer_id: "fixture", path: "a.ts", snippet_hash: "sample" } }],
  }]);
  for (const [patch, diagnostic] of [
    [{ tool: 123 }, /metadata at tool:/],
    [{ generated_at: 123 }, /metadata at generated_at:/],
    [{ graph_edges: [{ from: "a.ts", to: 123 }] }, /metadata at graph_edges\.0\.to:/],
    [{ ownership_roots: [{ root: "sample", paths: [123] }] }, /metadata at ownership_roots\.0\.paths\.0:/],
    [{ results: [inScope, { ...inScope, summary: 123 }] }, /result at results\[1\]\.summary:/],
  ]) {
    await assert.rejects(run({ ...valid, ...patch }), { stderr: diagnostic });
    assert.equal(await readFile(persisted, "utf8"), baseline);
  }
});
