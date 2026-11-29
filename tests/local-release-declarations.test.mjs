import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = async path =>
  (await readFile(new URL(`../${path}`, import.meta.url), "utf8")).replace(/\r\n/g, "\n");

test("the checked-in track pin exempts native deliverables from the managed ignores", async () => {
  assert.equal((await read(".audit-tools-visibility")).trim(), "track");
  const managed = (await read(".gitignore")).match(
    /^# >>> audit-tools managed ignores >>>\n([\s\S]*?)^# <<< audit-tools managed ignores <<</m,
  );
  assert.ok(managed, "managed block is present");
  const rules = managed[1].trimEnd().split("\n");
  const defaultIgnore = rules.indexOf(".audit-tools/*");
  assert.notEqual(defaultIgnore, -1);
  for (const name of [
    "audit-findings.json", "audit-report.md",
    "remediation-outcomes.json", "remediation-report.md",
  ]) {
    assert.ok(rules.indexOf(`!.audit-tools/${name}`) > defaultIgnore, name);
  }
  assert.ok(rules.includes(".audit-tools/*/*"), "intermediate artifacts remain ignored");
});

test("the tracked Git wrappers preserve their declared routing without running Git hooks", async () => {
  const body = async event => (await read(`.githooks/${event}`))
    .split("\n").map(line => line.trim()).filter(line => line && !line.startsWith("#"));
  for (const event of ["pre-commit", "pre-merge-commit", "pre-applypatch"]) {
    assert.deepEqual(await body(event), [
      `exec node "$(dirname "$0")/../.claude/hooks/commit-gate.mjs" ${event} "$@"`,
    ]);
  }
  assert.deepEqual(await body("pre-push"), [
    'local="$(git rev-parse --git-common-dir)/hooks/pre-push"',
    'if [ -x "$local" ]; then',
    'exec "$local" "$@"',
    "fi",
    "exit 0",
  ]);
});
