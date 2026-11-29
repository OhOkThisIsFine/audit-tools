import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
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
