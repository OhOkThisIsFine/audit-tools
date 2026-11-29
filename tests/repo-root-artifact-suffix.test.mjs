import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import test from "node:test";
import { resolveRepoRoot } from "../dist/shared/io/repoRoot.js";

const nativeRoots = [parse(resolve(".")).root];
if (process.platform === "win32") nativeRoots.push("\\\\example\\share\\", "\\\\example\\.AUDIT-Tools\\");

for (const root of nativeRoots) {
  test("artifact suffix preserves absolute root " + JSON.stringify(root), () => {
    const resolved = resolveRepoRoot(join(root, ".audit-tools", "audit"));
    assert.equal(resolved, root);
    assert.ok(isAbsolute(resolved));
    assert.equal(resolveRepoRoot(root), root);
    const mixed = join(root, ".AUDIT-Tools", "audit", ".audit-tools", "run");
    assert.equal(resolveRepoRoot(mixed), process.platform === "win32" ? root : join(root, ".AUDIT-Tools", "audit"));
    const lookalike = join(root, ".AUDIT-TOOLS.backup", "audit");
    assert.equal(resolveRepoRoot(lookalike), lookalike);
  });
}

test("nested exact segments truncate at the outermost one", () => {
  const project = resolve("workspace", "project");
  assert.equal(
    resolveRepoRoot(project + sep + ".audit-tools" + sep + "run" + sep + ".." +
      sep + ".audit-tools" + sep + "nested"),
    project,
  );
});

test("an explicit subproject and substring-only names are left alone", () => {
  for (const explicit of [
    resolve("workspace", "project"),
    resolve("workspace", "old.audit-tools", ".audit-tools.backup"),
  ]) {
    assert.equal(resolveRepoRoot(explicit), explicit);
  }
});


test("both wrappers ensure only the explicit root and preserve install, skip, and force receipts", async () => {
  const linkedSmoke = await readFile(new URL("../scripts/remediate/smoke-linked-remediate-code.mjs", import.meta.url), "utf8");
  assert.match(linkedSmoke, /run\("ensure", "--root", nextStepTmp, "--quiet"\)[\s\S]*?finally \{\s*if \(nextStepTmp\) rmSync\(nextStepTmp/);
  assert.doesNotMatch(linkedSmoke, /run\("ensure", "--quiet"\)/);
  const temp = await realpath(tmpdir());
  for (const tool of ["audit-code", "remediate-code"]) {
    const { ensureBootstrap } = await import(`../wrapper/${tool}-wrapper-install-hosts.mjs`);
    const root = await mkdtemp(join(temp, "ensure-fixture-"));
    try {
      const args = ["--root", root, "--quiet"];
      const installed = await ensureBootstrap(args);
      const manifestPath = join(root, `.${tool}`, "install", "manifest.json");
      assert.deepEqual(
        [installed.status, installed.action, installed.host, installed.repo_root, installed.install_manifest_path],
        ["ok", "installed", "all", root, manifestPath],
      );
      assert.ok(installed.reason.startsWith("missing_"));
      assert.ok(installed.host_count > 0 && installed.file_count > 0);
      assert.equal(JSON.parse(await readFile(manifestPath, "utf8")).repo_root, root);
      assert.deepEqual(await ensureBootstrap(args), {
        status: "ok", action: "skipped", reason: null, host: "all", repo_root: root, install_manifest_path: manifestPath,
      });
      const forced = await ensureBootstrap([...args, "--force", "--host=VSCODE"]);
      assert.deepEqual(
        [forced.status, forced.action, forced.reason, forced.host, forced.repo_root, forced.install_manifest_path],
        ["ok", "installed", "forced", "vscode", root, manifestPath],
      );
    } finally {
      const target = await realpath(root);
      assert.equal(target, root);
      assert.equal(dirname(target), temp);
      await rm(target, { recursive: true, force: true });
    }
  }
});
