import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { getFlag } from "../dist/audit/cli/args.js";
import { auditHelpRequested, NEXT_STEP_ARGUMENTS, validateAuditArguments } from "../dist/audit/cli/argumentContract.js";

test("audit argument help scans options, not values or tokens after the separator", () => {
  for (const { args, help, value, error } of [
    { args: ["--help"], help: true },
    { args: ["--guidance", "-h"], help: false, value: "-h" },
    { args: ["--guidance=--help"], help: false, value: "--help" },
    { args: ["--guidance", "--help"], help: false, error: /--guidance requires a value/ },
    { args: ["--guidance="], help: false, error: /--guidance requires a value/ },
    { args: ["--dry-run=yes"], help: false, error: /--dry-run does not take a value/ },
    { args: ["--", "--help"], help: false, error: /unexpected positional argument --help/ },
    { args: ["--unknown"], help: false, error: /unsupported argument --unknown/ },
  ]) {
    assert.equal(auditHelpRequested(args, NEXT_STEP_ARGUMENTS), help, args.join(" "));
    const validate = () => validateAuditArguments("next-step", args, NEXT_STEP_ARGUMENTS);
    if (error) assert.throws(validate, error);
    else {
      assert.deepEqual(validate(), []);
      assert.equal(getFlag(args, "--guidance"), value);
    }
  }
});

test("public audit CLI prints usage for help but rejects missing guidance", () => {
  const bin = fileURLToPath(new URL("../audit-code.mjs", import.meta.url));
  const run = (...args) => {
    const child = spawnSync(process.execPath, [bin, "next-step", ...args], {
      encoding: "utf8", timeout: 15000, windowsHide: true,
    });
    assert.ifError(child.error);
    return child;
  };
  const help = run("--help");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: audit-code next-step/);
  assert.match(help.stdout, /Options: .*--guidance/);
  const operand = run("--guidance", "--help");
  assert.equal(operand.status, 1, operand.stderr);
  assert.equal(operand.stdout, "");
  assert.match(operand.stderr, /--guidance requires a value/);
});

test("the normal audit entry point accepts a trailing option terminator with default paths", t => {
  const temp = realpathSync(tmpdir());
  const root = mkdtempSync(join(temp, "audit-argv-"));
  t.after(() => {
    assert.equal(dirname(realpathSync(root)), temp);
    rmSync(root, { recursive: true, force: true });
  });
  const bin = fileURLToPath(new URL("../audit-code.mjs", import.meta.url));
  const artifacts = join(root, ".audit-tools", "audit");
  mkdirSync(artifacts, { recursive: true });
  writeFileSync(join(artifacts, "audit_state.json"), '{"status":"not_started"}');
  for (const args of [["--"], ["--root", root, "--"]]) {
    const result = spawnSync(process.execPath, [bin, "status", ...args], {
      cwd: root, encoding: "utf8", timeout: 15000, windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).status, "not_started");
  }
});
