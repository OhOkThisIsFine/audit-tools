import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

const here = resolve(import.meta.dirname, "..");
const readPackage = () => JSON.parse(readFileSync(join(here, "package.json"), "utf8"));
const guard = "scripts/shared/guard-no-suite-running.mjs";
const runner = "scripts/shared/run-contract-tests.mjs";
const compiler = "node_modules/typescript/bin/tsc";
const npmCli = [
  process.env.npm_execpath,
  join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"),
  join(dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js"),
  "/usr/share/nodejs/npm/bin/npm-cli.js",
].find(path => path?.endsWith("npm-cli.js") && existsSync(path));

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "audit-tools-admission-"));
  const put = (path, body) => {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
  };
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts/shared"), { recursive: true });
  for (const script of [guard, runner, "scripts/shared/primitives.mjs"]) {
    copyFileSync(join(here, script), join(root, script));
  }
  const { scripts } = readPackage();
  assert.equal(scripts.build, "node scripts/shared/guard-no-suite-running.mjs");
  assert.equal(scripts.test, "npm run build && npm run test:built");
  assert.equal(scripts["test:built"], "node scripts/shared/run-contract-tests.mjs");
  put("package.json", JSON.stringify({
    name: "synthetic-admission", type: "module",
    scripts: { build: scripts.build, test: scripts.test, "test:built": scripts["test:built"] },
  }));
  put("scripts/shared/worktree-tree.mjs", 'export const worktreeTrees = () => ({tree: "synthetic"});');
  put("scripts/shared/suiteGreenStamp.mjs", 'export const writeSuiteGreenStamp = () => true;');
  const cleanStage = 'import { appendFileSync, rmSync } from "node:fs"; appendFileSync("order", "clean\\n");';
  const emitStage = 'require("node:fs").appendFileSync("order", "emit\\n");';
  put("scripts/shared/clean-dist.mjs", cleanStage + 'rmSync("dist", {recursive:true, force:true});');
  put("node_modules/typescript/package.json", '{"type":"commonjs"}');
  put(compiler, emitStage + 'require("node:assert/strict").deepEqual(process.argv.slice(2), ["-p","tsconfig.json"]);');
  put("tests/marker.test.mjs", 'import test from "node:test"; import {appendFileSync} from "node:fs"; test("marker",()=>appendFileSync("order","suite\\n"));');
  const localTemp = join(root, "tmp");
  mkdirSync(localTemp);
  const env = {
    ...process.env, TMP: localTemp, TEMP: localTemp, TMPDIR: localTemp, AUDIT_TOOLS_SUITE_OWNED_BUILD: "1", npm_config_offline: "true",
    npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false",
    npm_config_cache: join(root, ".npm-cache"), npm_config_userconfig: join(root, "empty.npmrc"),
    npm_config_globalconfig: join(root, "empty-global.npmrc"),
  };
  delete env.NODE_TEST_CONTEXT;
  const run = (...args) => spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8", timeout: 20_000, windowsHide: true });
  const probe = run(guard, "--print-lock-dir");
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(existsSync(join(root, "order")), false);
  const lockDir = probe.stdout;
  // Verify the registry stays inside this fixture and is absent after probing.
  assert.equal(dirname(lockDir).toLowerCase(), localTemp.toLowerCase());
  assert.match(lockDir.slice(dirname(lockDir).length + 1), /^audit-tools-vitest-[0-9a-f]{12}\.holders$/);
  assert.equal(existsSync(lockDir), false);
  const record = () => existsSync(join(root, "order")) ? readFileSync(join(root, "order"), "utf8") : "";
  const holders = () => existsSync(lockDir) ? readdirSync(lockDir) : [];
  const npmTest = () => {
    assert.ok(npmCli, "An installed npm JavaScript CLI is required for the synthetic npm composition");
    return run(npmCli, "test");
  };
  return { root, env, put, run, record, holders, lockDir, cleanStage, emitStage, npmTest };
}

function failed(result, expected) {
  assert.ifError(result.error);
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, expected);
}

test("ordinary npm test still cleans, emits and runs its suite once with the old environment setting inherited", t => {
  const fixture = setup(t);
  fixture.put("dist/old", "stale");
  const result = fixture.npmTest();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(fixture.record(), "clean\nemit\nsuite\n");
  assert.equal(existsSync(join(fixture.root, "dist/old")), false);
  assert.deepEqual(fixture.holders(), []);
});

for (const mode of ["clean", "clean signal", "emit", "emit signal", "emit unspawnable", "missing"]) {
  test("the npm composition stops before its suite after " + mode, t => {
    const fixture = setup(t);
    fixture.put("dist/old", "stale");
    const failure = mode.endsWith("signal") ? 'process.kill(process.pid, "SIGTERM");' : 'process.exit(37);';
    if (mode.startsWith("clean")) fixture.put("scripts/shared/clean-dist.mjs", fixture.cleanStage + failure);
    else if (mode === "missing") rmSync(join(fixture.root, compiler));
    else if (mode === "emit unspawnable") {
      fixture.put("spawn-failure.mjs", 'import cp from "node:child_process"; import {syncBuiltinESMExports} from "node:module"; const original=cp.spawnSync; cp.spawnSync=(file,args,opts)=>original(args?.[0]?.endsWith("tsc") ? "missing-fixture-executable" : file,args,opts); syncBuiltinESMExports();');
      fixture.env.NODE_OPTIONS = "--import=./spawn-failure.mjs";
    } else fixture.put(compiler, fixture.emitStage + failure);
    const result = fixture.npmTest();
    failed(result, mode.startsWith("clean") ? /clean-dist failed/ : /TypeScript emit failed|Cannot find module/);
    assert.equal(fixture.record(), mode.startsWith("clean") || ["missing", "emit unspawnable"].includes(mode) ? "clean\n" : "clean\nemit\n");
    assert.deepEqual(fixture.holders(), []);
  });
}

async function startHeld(fixture, args, name) {
  const child = spawn(process.execPath, args, { cwd: fixture.root, env: fixture.env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const closed = once(child, "close");
  const release = () => fixture.put(name + ".release", "");
  try {
    for (let i = 0; i < 400 && !existsSync(join(fixture.root, name + ".ready")); i++) {
      assert.equal(child.exitCode, null, stderr);
      assert.equal(child.signalCode, null, stderr);
      await delay(25);
    }
    assert.equal(existsSync(join(fixture.root, name + ".ready")), true, stderr);
  } catch (error) {
    release();
    await closed;
    throw error;
  }
  return async () => {
    release();
    const [status] = await closed;
    assert.equal(status, 0, stderr);
  };
}

const barrier = name => 'writeFileSync("' + name + '.ready", ""); for (let i=0; !existsSync("' + name + '.release"); i++) { if(i>=600) throw Error("barrier timeout"); await new Promise(r=>setTimeout(r,25)); }';

test("parallel suites publish complete holders; they block build cleanup; later builds run", async t => {
  const fixture = setup(t);
  // Pause the first runner immediately after atomic publication and the
  // second after admission, before either starts its controlled test child.
  fixture.put("register-first.mjs", `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (!from.endsWith(".json.pending")) return;
      fs.writeFileSync("first.ready", "");
      const wait = new Int32Array(new SharedArrayBuffer(4));
      for (let i = 0; !fs.existsSync("first.release"); i++) {
        if (i >= 800) throw Error("first barrier timeout");
        Atomics.wait(wait, 0, 0, 25);
      }
    };
    syncBuiltinESMExports();
  `);
  fixture.put("scripts/shared/worktree-tree.mjs", `
    import { existsSync, writeFileSync } from "node:fs";
    export function worktreeTrees() {
      if (process.env.SECOND_FIXTURE_SUITE) {
        writeFileSync("second.ready", "");
        const wait = new Int32Array(new SharedArrayBuffer(4));
        for (let i = 0; !existsSync("second.release"); i++) {
          if (i >= 800) throw Error("second barrier timeout");
          Atomics.wait(wait, 0, 0, 25);
        }
      }
      return { tree: "synthetic" };
    }
  `);
  const stopFirst = await startHeld(fixture, ["--import", "./register-first.mjs", runner], "first");
  try {
    fixture.env.SECOND_FIXTURE_SUITE = "1";
    const stopSecond = await startHeld(fixture, [runner], "second");
    delete fixture.env.SECOND_FIXTURE_SUITE;
    try {
      assert.equal(fixture.holders().length, 2);
      for (const holder of fixture.holders()) {
        assert.match(holder, /\.json$/);
        assert.ok(JSON.parse(readFileSync(join(fixture.lockDir, holder), "utf8")).pid > 0);
      }
      fixture.put("dist/old", "stale");
      failed(fixture.run(guard), /Refusing to start build/);
      failed(fixture.npmTest(), /Refusing to start build/);
      assert.equal(fixture.record(), "");
      assert.equal(existsSync(join(fixture.root, "dist/old")), true);
    } catch (error) {
      await stopSecond().catch(() => {});
      throw error;
    }
    await stopSecond();
  } catch (error) {
    await stopFirst().catch(() => {});
    throw error;
  }
  await stopFirst();
  assert.deepEqual(fixture.holders(), []);
  const built = fixture.run(guard);
  assert.equal(built.status, 0, built.stderr);
  assert.equal(fixture.record(), "suite\nsuite\nclean\nemit\n");
});

test("a build owner blocks suite and build admission until its children finish", async t => {
  const fixture = setup(t);
  fixture.put("scripts/shared/clean-dist.mjs", 'import {existsSync,writeFileSync} from "node:fs";' + barrier("clean"));
  const stop = await startHeld(fixture, [guard], "clean");
  try {
    const [holder] = fixture.holders();
    assert.match(holder, /^build-.*\.json$/);
    assert.ok(JSON.parse(readFileSync(join(fixture.lockDir, holder), "utf8")).pid > 0);
    failed(fixture.run(runner), /Refusing to start suite/);
    failed(fixture.run(guard), /Refusing to start build/);
    assert.equal(fixture.run(runner, "--check").status, 0);
    assert.equal(fixture.record(), "");
  } finally { await stop(); }
  assert.deepEqual(fixture.holders(), []);
  assert.equal(fixture.record(), "emit\n");
  fixture.put("tests/marker.test.mjs", 'throw Error("synthetic suite failure");');
  failed(fixture.run(runner), /Contract tests exited/);
  assert.deepEqual(fixture.holders(), []);
});

test("unreadable final holder is preserved; a pending file is invisible and a confirmed dead holder is swept", t => {
  const fixture = setup(t);
  assert.equal(fixture.run(guard).status, 0);
  const malformed = join(fixture.lockDir, "malformed.json");
  writeFileSync(malformed, "{");
  failed(fixture.run(guard), /Cannot verify dist owner/);
  assert.equal(readFileSync(malformed, "utf8"), "{");
  rmSync(malformed);
  const exited = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(exited.status, 0, exited.stderr);
  writeFileSync(join(fixture.lockDir, "dead.json"), JSON.stringify({pid: exited.pid, startedAt: "old"}));
  writeFileSync(join(fixture.lockDir, "writing.json.pending"), "{");
  assert.equal(fixture.run(guard).status, 0);
  assert.deepEqual(fixture.holders(), ["writing.json.pending"]);
});

test("native close matches the actual source declarations and rejects altered scripts or lifecycle hooks", async t => {
  const { register } = await import("tsx/esm/api");
  const unregister = register();
  t.after(unregister);
  const { nativeCloseContractScripts } = await import("../src/remediate/steps/gateCommands.ts");
  assert.equal(nativeCloseContractScripts(here), true);
  const root = mkdtempSync(join(tmpdir(), "audit-tools-close-match-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const marker of ["src/shared", "src/audit", "src/remediate", "scripts/shared"]) mkdirSync(join(root, marker), { recursive: true });
  for (const marker of ["audit-code.mjs", "remediate-code.mjs", runner]) writeFileSync(join(root, marker), "");
  const pkg = readPackage();
  const matches = changed => {
    writeFileSync(join(root, "package.json"), JSON.stringify(changed));
    return nativeCloseContractScripts(root);
  };
  assert.equal(matches(pkg), true);
  for (const [name, body] of [
    ["build", pkg.scripts.build + " --print-lock-dir"], ["test", "npm run test:built"],
    ["test:built", pkg.scripts["test:built"] + " --check"], ["prebuild", ""], ["postbuild", ""],
    ["pretest", ""], ["posttest:built", ""], ["postcheck", ""], ["precheck:tests", ""],
  ]) assert.equal(matches({...pkg, scripts:{...pkg.scripts, [name]: body}}), false, name);
  assert.equal(matches({...pkg, name:"other"}), false);
  assert.equal(matches({...pkg, workspaces:[]}), false);
  rmSync(join(root, runner));
  assert.equal(matches(pkg), false);
});
