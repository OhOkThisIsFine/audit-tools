import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { reconcilePinObligations } from "../scripts/shared/derived-file-preflight.mjs";

const docGate = fileURLToPath(new URL("../scripts/check-doc-links.mjs", import.meta.url));
const pinGate = new URL("../scripts/check-pin-obligations.mjs", import.meta.url);
const pathReader = new URL("../scripts/shared/tracked-repository-paths.mjs", import.meta.url);
const preflight = new URL("../scripts/shared/derived-file-preflight.mjs", import.meta.url);

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "audit-tracked-paths-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const options = { cwd: root, encoding: "utf8", windowsHide: true };
  const git = (...args) => execFileSync("git", args, options);
  git("init", "--quiet");
  const write = (path, content = "") => {
    const destination = join(root, path);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, content);
  };
  const run = (...args) => {
    const result = spawnSync(process.execPath, args, options);
    assert.ifError(result.error);
    return result;
  };
  return { root, git, write, run };
}

test("relative links distinguish exact tracked files and directories from local worktree artifacts", (t) => {
  const { root, git, write, run } = fixture(t);
  write(".gitignore", "Generated/\n");
  write("Docs/README.md", [
    "[root](../)",
    "[directory](../Keep/Sub/)",
    "[file](../Keep/Sub/caf%C3%A9.txt#anchor)",
    "[ignored directory](../Generated/)",
    "[ignored output](../Generated/report.txt)",
  ].join("\n"));
  write("Keep/Sub/café.txt");
  write("Keep/Sub/Absent.txt");
  write("Keep/Sub/Swapped.txt");
  write("SwappedDir/index.txt");
  git("add", "--", ".gitignore", "Docs", "Keep", "SwappedDir");

  const absent = run(docGate, root);
  assert.equal(absent.status, 0, absent.stderr);
  write("Generated/report.txt");
  const present = run(docGate, root);
  assert.equal(present.status, 0, present.stderr);

  write("Local/notes.txt");
  mkdirSync(join(root, "Empty"));
  rmSync(join(root, "Keep/Sub/Absent.txt"));
  rmSync(join(root, "Keep/Sub/Swapped.txt"));
  mkdirSync(join(root, "Keep/Sub/Swapped.txt"));
  rmSync(join(root, "SwappedDir/index.txt"));
  rmdirSync(join(root, "SwappedDir"));
  write("SwappedDir");
  write("Docs/README.md", [
    "[untracked file](../Local/notes.txt)",
    "[untracked nonempty directory](../Local/)",
    "[untracked empty directory](../Empty/)",
    "[untracked inside tracked directory](../Keep/Sub/notes.txt)",
    "[missing tracked file](../Keep/Sub/Absent.txt)",
    "[directory replacing indexed file](../Keep/Sub/Swapped.txt)",
    "[file replacing indexed directory](../SwappedDir/)",
    "[wrong ancestor case](../keep/Sub/caf%C3%A9.txt)",
    "[wrong leaf case](../Keep/Sub/Caf%C3%A9.txt)",
    "[line citation](../Keep/Sub/caf%C3%A9.txt:12-14)",
  ].join("\n"));
  write("Keep/Sub/notes.txt");
  const rejected = run(docGate, root);
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.deepEqual(
    [...rejected.stderr.matchAll(/\[(missing|case-mismatch|line-suffixed)\] (\S+)/g)].map((m) => m.slice(1)),
    [
      ["missing", "../Local/notes.txt"],
      ["missing", "../Local/"],
      ["missing", "../Empty/"],
      ["missing", "../Keep/Sub/notes.txt"],
      ["missing", "../Keep/Sub/Absent.txt"],
      ["missing", "../Keep/Sub/Swapped.txt"],
      ["missing", "../SwappedDir/"],
      ["case-mismatch", "../keep/Sub/caf%C3%A9.txt"],
      ["case-mismatch", "../Keep/Sub/Caf%C3%A9.txt"],
      ["line-suffixed", "../Keep/Sub/caf%C3%A9.txt:12-14"],
    ],
  );
});

test("the pin CLI reconciles literal Git-index paths through the real preflight", (t) => {
  const { root, git, write, run } = fixture(t);
  const exactSubject = " café.mjs";
  const exactTest = "tests/témoin.test.mjs";
  write(exactSubject);
  write(exactTest, "import test from 'node:test';\n");
  write("ordinary.mjs");
  write("tests/ordinary.test.mjs");
  write("tests/built.test.mjs", "import { example } from 'audit-tools/shared';\n");
  git("add", "--", exactSubject, exactTest, "ordinary.mjs", "tests");

  const renderedTest = git("-c", "core.quotePath=true", "ls-files", "--", exactTest).trimEnd();
  assert.match(renderedTest, /^".*\\[0-7]{3}.*"$/);
  assert.notEqual(renderedTest, exactTest);
  write("local.mjs");
  write("tests/local.test.mjs");

  const entry = join(root, "scripts/check-pin-obligations.mjs");
  function check(pins) {
    // Inject only the fixture graph: keep the production CLI, path reader,
    // exact membership checks and build-free import checks in the execution.
    write("scripts/shared/derived-file-preflight.mjs", `
      import { reconcilePinObligations as reconcile } from ${JSON.stringify(preflight.href)};
      export const reconcilePinObligations = (paths, read) =>
        reconcile(paths, read, new Map(${JSON.stringify(pins)}));
    `);
    copyFileSync(pinGate, entry);
    copyFileSync(pathReader, join(root, "scripts/shared/tracked-repository-paths.mjs"));
    return run(entry);
  }
  const accepted = check([[exactSubject, [exactTest]], ["ordinary.mjs", ["tests/ordinary.test.mjs"]]]);
  assert.equal(accepted.status, 0, accepted.stderr);

  const rejected = check([
    [exactSubject.trim(), [exactTest]],
    [exactSubject, [renderedTest, "tests/local.test.mjs", "tests/built.test.mjs"]],
    ["local.mjs", [exactTest]],
  ]);
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.ok(rejected.stderr.includes("the subject café.mjs, which is NOT a tracked file"));
  assert.ok(rejected.stderr.includes(`to ${renderedTest}, which is NOT a tracked file`));
  assert.ok(rejected.stderr.includes("to tests/local.test.mjs, which is NOT a tracked file"));
  assert.ok(rejected.stderr.includes("the subject local.mjs, which is NOT a tracked file"));
  assert.ok(rejected.stderr.includes("to tests/built.test.mjs, but that test imports the BUILT package"));
});

test("pin membership distinguishes literal POSIX backslashes from directory separators", () => {
  // POSIX Git can track these literal names, but Windows cannot create them.
  const subject = "subject\\name.mjs";
  const testPath = "tests\\witness.test.mjs";
  const tracked = [subject, testPath];
  const read = (path) => {
    assert.equal(path, testPath);
    return "import test from 'node:test';";
  };
  assert.deepEqual(reconcilePinObligations(tracked, read, new Map([[subject, [testPath]]])), []);

  const errors = reconcilePinObligations(
    tracked, read, new Map([["subject/name.mjs", [testPath]], [subject, ["tests/witness.test.mjs"]]]),
  );
  assert.equal(errors.length, 2);
  assert.match(errors[0], /the subject subject\/name\.mjs, which is NOT a tracked file/);
  assert.match(errors[1], /to tests\/witness\.test\.mjs, which is NOT a tracked file/);
});
