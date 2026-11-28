import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEPENDENCY_MAP_DOC,
  SPEC_MIRROR_DOCS,
  SPEC_MIRROR_SOURCE_FILES,
} from "../scripts/shared/spec-mirror-data.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const script = "scripts/shared/generate-spec-mirrors.mjs";

test("spec mirror generator CLI accepts only its exact write, check, and help forms", async (t) => {
  // Keep the copied script under node_modules so it resolves the installed TypeScript
  // without a second installation. All generator inputs and outputs are copied.
  const fixture = mkdtempSync(join(repo, "node_modules", ".spec-mirror-cli-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  for (const file of [
    script,
    "scripts/shared/generatedArtifacts.mjs",
    "scripts/shared/spec-mirror-data.mjs",
    "scripts/shared/tsAstHelpers.mjs",
    ...SPEC_MIRROR_SOURCE_FILES,
    ...SPEC_MIRROR_DOCS,
  ]) {
    const target = join(fixture, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(repo, file), target);
  }

  const run = (...args) => {
    const child = spawnSync(process.execPath, [script, ...args], { cwd: fixture, encoding: "utf8" });
    assert.ifError(child.error);
    return child;
  };
  const mirrors = () => SPEC_MIRROR_DOCS.map((file) => readFileSync(join(fixture, file)));
  const fresh = mirrors();
  appendFileSync(join(fixture, DEPENDENCY_MAP_DOC), "\nSTALE FIXTURE\n");
  const stale = mirrors();

  const invalid = [
    ["--chek"],
    ["positional"],
    ["--"],
    ["--check", "--check"],
    ["--check", "positional"],
    ["--help", "--check"],
    ["--check", "--help"],
    ["-h", "--help"],
  ];
  for (const args of invalid) {
    await t.test(`rejects ${args.join(" ")}`, () => {
      const { status, stdout, stderr } = run(...args);
      assert.equal(status, 2, stderr);
      assert.equal(stdout, "");
      assert.match(stderr, /^Invalid arguments\.\r?\nUsage: [^\r\n]+\r?\n$/);
      assert.deepEqual(mirrors(), stale);
    });
  }

  for (const flag of ["--help", "-h"]) {
    await t.test(`prints ${flag} without writing`, () => {
      const { status, stdout, stderr } = run(flag);
      assert.equal(status, 0, stderr);
      assert.equal(stderr, "");
      assert.match(stdout, /^Usage: [^\r\n]+\r?\n$/);
      assert.deepEqual(mirrors(), stale);
    });
  }

  await t.test("exact --check reports stale mirrors without writing", () => {
    const { status, stderr } = run("--check");
    assert.equal(status, 1, stderr);
    assert.match(stderr, /Generated spec-mirror region\(s\) are STALE/);
    assert.deepEqual(mirrors(), stale);
  });

  await t.test("no arguments regenerate; exact --check then passes without writing", () => {
    const write = run();
    assert.equal(write.status, 0, write.stderr);
    assert.match(write.stdout, /wrote spec\/audit\/dependency-map\.generated\.md/);
    assert.deepEqual(mirrors(), fresh);
    const check = run("--check");
    assert.equal(check.status, 0, check.stderr);
    assert.deepEqual(mirrors(), fresh);
  });
});
