import assert from "node:assert/strict";
import { isAbsolute, join, parse, resolve, sep } from "node:path";
import test from "node:test";
import { resolveRepoRoot } from "../dist/shared/io/repoRoot.js";

const nativeRoots = [parse(resolve(".")).root];
if (process.platform === "win32") nativeRoots.push("\\\\example\\share\\", "\\\\example\\.audit-tools\\");

for (const root of nativeRoots) {
  test("artifact suffix preserves absolute root " + JSON.stringify(root), () => {
    const resolved = resolveRepoRoot(join(root, ".audit-tools", "audit"));
    assert.equal(resolved, root);
    assert.ok(isAbsolute(resolved));
    assert.equal(resolveRepoRoot(root), root);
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
