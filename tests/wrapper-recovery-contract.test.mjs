import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createRunCommand } from '../scripts/shared/smoke-process.mjs';

const repo = join(import.meta.dirname, '..');
function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), 'audit-wrapper-recovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function run(cwd, ...args) {
  const env = { ...process.env, npm_config_offline: 'true', npm_config_audit: 'false', npm_config_fund: 'false' };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8', timeout: 20000, windowsHide: true });
  assert.ifError(result.error);
  return result;
}

test('cold audit wrapper help works; both wrappers rebuild instead of executing failed emitted output', t => {
  const root = scratch(t);
  const put = (name, contents) => {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  };
  for (const path of ['audit-code.mjs', 'remediate-code.mjs', 'wrapper']) {
    cpSync(join(repo, path), join(root, path), { recursive: true });
  }
  mkdirSync(join(root, 'scripts/shared'), { recursive: true });
  for (const file of ['guard-no-suite-running.mjs', 'clean-dist.mjs', 'primitives.mjs']) {
    cpSync(join(repo, 'scripts/shared', file), join(root, 'scripts/shared', file));
  }
  put('package.json', JSON.stringify({
    type: 'module',
    scripts: { build: 'node scripts/shared/guard-no-suite-running.mjs' },
  }));
  put('src/shared/index.ts', '');
  put('tsconfig.json', '{}');
  put('node_modules/typescript/package.json', '{"type":"commonjs"}');
  put('node_modules/typescript/bin/tsc', [
    'const fs = require("node:fs"); const complete = fs.existsSync("allow-success");',
    'for (const unit of ["audit","remediate"]) {',
    '  fs.mkdirSync("dist/" + unit, { recursive: true });',
    '  fs.writeFileSync("dist/" + unit + "/index.js", "console.log(" + JSON.stringify(complete ? "GOOD-OUTPUT" : "INCOMPLETE-OUTPUT") + ")");',
    '}',
    'if (complete) { fs.mkdirSync("dist/shared", { recursive: true }); fs.writeFileSync("dist/shared/index.js", ""); }',
    String.raw`fs.appendFileSync("attempts", "build\n");`,
    'if (!complete) process.exitCode = 37;',
  ].join('\n'));

  const help = run(root, 'audit-code.mjs', '--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /audit-code/);
  assert.equal(existsSync(join(root, 'attempts')), false);
  for (const bin of ['audit-code.mjs', 'remediate-code.mjs', 'audit-code.mjs']) {
    const failure = run(root, bin, 'status', '--root', root);
    assert.notEqual(failure.status, 0, failure.stdout);
    assert.match(failure.stderr, /TypeScript emit failed/);
    assert.doesNotMatch(failure.stdout, /INCOMPLETE-OUTPUT/);
    assert.equal(existsSync(join(root, '.audit-tools-build-incomplete')), true);
  }
  assert.equal(readFileSync(join(root, 'attempts'), 'utf8'), 'build\nbuild\nbuild\n');
  put('allow-success', '');
  for (const bin of ['remediate-code.mjs', 'audit-code.mjs']) {
    const good = run(root, bin, 'status', '--root', root);
    assert.equal(good.status, 0, good.stderr);
    assert.equal(good.stdout.trim(), 'GOOD-OUTPUT');
    assert.equal(existsSync(join(root, '.audit-tools-build-incomplete')), false);
  }
  assert.equal(readFileSync(join(root, 'attempts'), 'utf8'), 'build\nbuild\nbuild\nbuild\n');
  rmSync(join(root, 'dist', 'shared', 'index.js'));
  const sharedRecovery = run(root, 'audit-code.mjs', 'status', '--root', root);
  assert.equal(sharedRecovery.status, 0, sharedRecovery.stderr);
  assert.equal(sharedRecovery.stdout.trim(), 'GOOD-OUTPUT');
  assert.equal(existsSync(join(root, 'dist', 'shared', 'index.js')), true);
  assert.equal(readFileSync(join(root, 'attempts'), 'utf8'), 'build\nbuild\nbuild\nbuild\nbuild\n');
  // Model the real install bootstrap import boundary in this disposable fixture.
  put('wrapper/remediate-code-wrapper-install-hosts.mjs',
    'import "../dist/shared/index.js"; export async function installBootstrap() {}');
  rmSync(join(root, 'dist', 'shared', 'index.js'));
  const installed = run(root, 'remediate-code.mjs', 'install', '--root', root);
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(existsSync(join(root, 'dist', 'shared', 'index.js')), true);
});

test('copied audit manifest is stale and Antigravity command must be present and current', t => {
  const sandbox = scratch(t);
  const original = join(sandbox, 'original');
  const copied = join(sandbox, 'copied');
  const installerFixture = join(sandbox, 'installer');
  mkdirSync(original);
  mkdirSync(join(installerFixture, 'dist', 'shared'), { recursive: true });
  for (const folder of ['wrapper', 'skills/audit-code', 'scripts/shared']) {
    cpSync(join(repo, folder), join(installerFixture, folder), { recursive: true });
  }
  writeFileSync(join(installerFixture, 'package.json'), JSON.stringify({
    name: 'audit-tools', type: 'module', exports: { './shared': './dist/shared/index.js' },
  }));
  writeFileSync(join(installerFixture, 'dist', 'shared', 'index.js'),
    stripTypeScriptTypes(readFileSync(join(repo, 'src/shared/hostAssets.ts'), 'utf8')));
  function hostCall(method, root) {
    return run(installerFixture, '--input-type=module', '-e', [
      `import { ${method} } from "./wrapper/audit-code-wrapper-install-hosts.mjs";`,
      method === 'detectBootstrapRefreshReason'
        ? `console.log(await ${method}(process.argv[1], "antigravity"));`
        : `await ${method}(["--root", process.argv[1], "--host", "antigravity"]);`,
    ].join(' '), root);
  }
  let result = hostCall('installBootstrap', original);
  assert.equal(result.status, 0, result.stderr);
  result = hostCall('verifyInstalledBootstrap', original);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  cpSync(original, copied, { recursive: true });
  result = hostCall('verifyInstalledBootstrap', copied);
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /belongs to a different checkout/);
  assert.equal(hostCall('detectBootstrapRefreshReason', copied).stdout.trim(), 'stale_install_manifest_root');

  const command = join(original, '.gemini', 'commands', 'audit-code.toml');
  rmSync(command);
  for (const label of ['missing', 'stale']) {
    if (label === 'stale') writeFileSync(command, '# old');
    result = hostCall('verifyInstalledBootstrap', original);
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stdout, /"id": "gemini_command",\s*"status": "error"/);
  }
});

test('smoke runner waits for stream closure after exit and decodes split UTF-8', async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const runCommand = createRunCommand({ smokeLabel: 'fixture', defaultCwd: repo, spawnChild: () => child });
  const result = runCommand(process.execPath, ['--version']);
  const message = Buffer.from('{"value":"🧪"}');
  child.stdout.write(message.subarray(0, 12));
  child.emit('exit', 0);
  child.stdout.end(message.subarray(12));
  child.stderr.end('captured after exit');
  child.emit('close', 0);
  const { stdout, stderr } = await result;
  assert.deepEqual(JSON.parse(stdout), { value: '🧪' });
  assert.equal(stderr, 'captured after exit');
});
