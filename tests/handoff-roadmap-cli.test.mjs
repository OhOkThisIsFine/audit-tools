import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import test from "node:test";
import { findDeadLinks, maskCode } from "../scripts/check-doc-links.mjs";
import { END_MARKER } from "../scripts/shared/generate-handoff-roadmap.mjs";
import { markdownFenceFilter } from "../scripts/shared/markdownFenceFilter.mjs";

test("roadmap CLI only regenerates on an empty argument list", t => {
  const prefix = resolve(tmpdir(), "audit-handoff-cli-");
  const root = mkdtempSync(prefix);
  t.after(() => {
    assert.ok(root.startsWith(prefix) && root.length > prefix.length);
    rmSync(root, { recursive: true, force: true });
  });
  const scripts = join(root, "scripts/shared");
  mkdirSync(scripts, { recursive: true });
  const entry = "generate-handoff-roadmap.mjs";
  for (const script of [entry, "argvGuard.mjs", "backlog-entry-grammar.mjs", "generatedArtifacts.mjs", "rebase-relative-links.mjs"]) {
    copyFileSync(new URL(`../scripts/shared/${script}`, import.meta.url), join(scripts, script));
  }
  cpSync(new URL("../docs/backlog", import.meta.url), join(root, "docs/backlog"), { recursive: true });
  const target = join(root, "docs/HANDOFF.md");
  const original = readFileSync(new URL("../docs/HANDOFF.md", import.meta.url), "utf8");
  const stale = original.replace(END_MARKER, `stale fixture content\n${END_MARKER}`);
  assert.notEqual(stale, original);
  const staleBytes = Buffer.from(stale);
  writeFileSync(target, staleBytes);

  function run(args, status, output) {
    const result = spawnSync(process.execPath, [join(scripts, entry), ...args], { cwd: root, encoding: "utf8", windowsHide: true });
    if (result.error) throw result.error;
    assert.equal(result.status, status, `${args.join(" ")}: ${result.stderr}`);
    if (output) assert.match(result.stdout + result.stderr, output);
  }
  for (const args of [["--chek"], ["file"], ["--"], ["--check", "--check"], ["--check", "file"], ["--help", "--check"]]) {
    run(args, 2, /usage:/);
    assert.deepEqual(readFileSync(target), staleBytes);
  }
  for (const help of ["--help", "-h"]) {
    run([help], 0, /usage:/);
    assert.deepEqual(readFileSync(target), staleBytes);
  }
  run(["--check"], 1, /STALE/);
  assert.deepEqual(readFileSync(target), staleBytes);
  run([], 0, /wrote/);
  const regenerated = readFileSync(target);
  assert.notDeepEqual(regenerated, staleBytes);
  run(["--check"], 0, /matches its sources/);
  assert.deepEqual(readFileSync(target), regenerated);
});

test("doc links ignore fenced examples without moving a real broken link", t => {
  const source = [
    " \t ~~~~md",
    "[example](./missing-example.md)",
    "~~~",
    "[shorter](./missing-shorter.md)",
    "`````",
    "[different](./missing-different.md)",
    "~~~~~md",
    "[info string](./missing-info.md)",
    "    ~~~~~",
    "[too indented](./missing-indented.md)",
    "  ~~~~~ \t",
    "``[inline](./missing-inline.md)``",
    "[real](./missing-real.md)",
    "",
  ].join("\r\n");
  const masked = maskCode(source);
  assert.equal(masked.length, source.length);
  assert.deepEqual(Array.from(masked.matchAll(/\r\n/g), m => m.index),
    Array.from(source.matchAll(/\r\n/g), m => m.index));
  assert.equal(masked.indexOf("[real]"), source.indexOf("[real]"));

  const root = mkdtempSync(join(tmpdir(), "audit-doc-links-"));
  const file = join(root, "fixture.md");
  t.after(() => {
    rmSync(file, { force: true });
    rmSync(root, { recursive: true });
  });
  writeFileSync(file, source);
  const path = relative(process.cwd(), file).replaceAll("\\", "/");
  assert.deepEqual(findDeadLinks([path]), [{
    file: path, line: 13, kind: "missing", target: "./missing-real.md", detail: "no such file or directory",
  }]);

  const backlogFence = markdownFenceFilter();
  assert.deepEqual(["    ~~~md", "example", "    ~~~~", "outside"].map(backlogFence),
    [true, true, true, false]);
});
