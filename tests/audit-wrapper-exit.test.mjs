import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";

const checkout = resolve(import.meta.dirname, "..");

test("audit-code distinguishes a signaled child from an ordinary nonzero exit", async t => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "audit-wrapper-exit-"));
  t.after(async () => {
    const name = relative(temp, await realpath(root));
    assert.ok(name.startsWith("audit-wrapper-exit-") && !isAbsolute(name) && !name.includes(sep));
    await rm(root, { recursive: true, force: true });
  });

  // Stand in for an installed package. No source directory means the wrapper
  // runs the fixture backend instead of trying to build the real project.
  const backend = join(root, "dist", "audit");
  await mkdir(backend, { recursive: true });
  await Promise.all([
    cp(join(checkout, "audit-code.mjs"), join(root, "audit-code.mjs")),
    cp(join(checkout, "wrapper"), join(root, "wrapper"), { recursive: true }),
    cp(join(checkout, "scripts", "shared", "primitives.mjs"), join(root, "scripts", "shared", "primitives.mjs")),
    cp(join(checkout, "node_modules", "smol-toml"), join(root, "node_modules", "smol-toml"), { recursive: true, dereference: true }),
    writeFile(join(root, "package.json"), JSON.stringify({
      name: "audit-tools", version: "0.0.0", type: "module", exports: { "./shared": "./shared.mjs" },
    })),
    writeFile(join(root, "shared.mjs"), "export function renderHostAsset() { throw new Error('unexpected installer call'); }"),
    writeFile(join(backend, "index.js"), `
      const mode = process.argv[2];
      if (mode === "terminate") process.kill(process.pid, "SIGTERM");
      else if (mode === "fail") process.exitCode = 7;
      else if (mode === "succeed") process.stdout.write('{"ok":true}');
      else if (mode === "status") process.stdout.write(JSON.stringify(process.argv.slice(3)));
      else throw new Error("unexpected fixture command");
    `),
  ]);

  const env = { ...process.env };
  delete env.AUDIT_CODE_INVOCATION;
  const run = (mode, preload = [], args = []) => {
    const result = spawnSync(process.execPath, [...preload, join(root, "audit-code.mjs"), mode, ...args], {
      cwd: root, encoding: "utf8", env, timeout: 10000, windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return result;
  };

  const success = run("succeed");
  assert.equal(success.status, 0);
  assert.equal(success.stdout, '{"ok":true}');
  assert.equal(success.stderr, "");

  const help = run("install", [], ["--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: node audit-code\.mjs install/i);
  const missing = run("status", [], ["--root", "--"]);
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /--root requires a value/);

  const trailing = run("status", [], ["--"]);
  assert.equal(trailing.status, 0, trailing.stderr);
  assert.deepEqual(JSON.parse(trailing.stdout), ["--root", root, "--artifacts-dir", join(root, ".audit-tools", "audit"), "--"]);
  const positional = run("status", [], ["--", "--root", "not-an-option"]);
  assert.deepEqual(JSON.parse(positional.stdout), ["--root", root, "--artifacts-dir", join(root, ".audit-tools", "audit"), "--", "--root", "not-an-option"]);

  const failure = run("fail");
  assert.equal(failure.status, 1);
  assert.equal(failure.stdout, "");
  assert.equal(failure.stderr.trim(), "Command failed with exit code 7.");

  let preload = [];
  if (process.platform === "win32") {
    // Windows can report a native terminate as an exit code. Deliver Node's
    // documented signal-exit event in the fixture process to cover this case.
    const signalFixture = join(root, "signal-fixture.mjs");
    await writeFile(signalFixture, `
      import childProcess from "node:child_process";
      import { EventEmitter } from "node:events";
      import { syncBuiltinESMExports } from "node:module";
      childProcess.spawn = (command, args) => {
        if (command !== process.execPath || args[1] !== "terminate") throw new Error("unexpected fixture spawn");
        const child = new EventEmitter();
        queueMicrotask(() => child.emit("exit", null, "SIGTERM"));
        return child;
      };
      syncBuiltinESMExports();
    `);
    preload = ["--import", "./signal-fixture.mjs"];
  }
  const termination = run("terminate", preload);
  assert.equal(termination.status, 1);
  assert.equal(termination.stdout, "");
  assert.equal(termination.stderr.trim(), "Command terminated by signal SIGTERM.");
});
