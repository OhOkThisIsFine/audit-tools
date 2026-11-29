import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { findRetiredMentions } from "../scripts/check-retired-infrastructure.mjs";
import { createRunCommand, platformCommand } from "../scripts/shared/smoke-process.mjs";

test("only a complete, registered retirement ID with a reason exempts the mention", () => {
  const mention = "Use 127.0.0.1:8791.";
  const marker = (body) => `<!-- retired-infrastructure-exempt: ${body} -->`;
  assert.deepEqual(findRetiredMentions(mention, marker("llm-relay — replaced by agent-dispatch")), []);
  assert.deepEqual(findRetiredMentions(mention, marker("llm-relay-typo — another service"))
    .map(({ id }) => id), ["llm-relay", "llm-relay-typo"]);
  for (const malformed of ["llm-relay", "llm-relay — ", "llm-relay —reason", "llm-relay—reason"]) {
    assert.ok(findRetiredMentions(mention, marker(malformed)).some(({ id }) => id === "llm-relay"), malformed);
  }
});

test("an interrupted linked smoke uses and cleans only its disposable npm prefix", async () => {
  const tempRoot = await realpath(tmpdir());
  const root = await mkdtemp(join(tempRoot, "linked smoke test "));
  try {
    const bin = join(root, platformCommand("isolated-shim"));
    const isWindows = process.platform === "win32";
    await writeFile(bin, isWindows ? "@echo off\r\necho %~1\r\n" : '#!/bin/sh\nprintf "%s\\n" "$1"\n',
      { mode: 0o755 });
    const runShim = createRunCommand({ smokeLabel: "linked-smoke-fixture", defaultCwd: root });
    assert.equal((await runShim(bin, ["one argument"])).stdout.trim(), "one argument");
    const caller = join(root, "caller-prefix");
    const fake = join(root, "fake-npm.mjs");
    const argsLog = join(root, "calls.jsonl");
    const sentinel = join(caller, "preexisting-audit-tools");
    await mkdir(caller);
    await writeFile(sentinel, "owner install");
    await writeFile(fake, `
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const prefix = process.env.NPM_CONFIG_PREFIX;
appendFileSync(process.env.LINK_SMOKE_CALLS, JSON.stringify({prefix, args: process.argv.slice(2)}) + "\\n");
writeFileSync(join(prefix, "partially-installed-link"), "synthetic");
process.exit(23);
`);
    if (isWindows) {
      await writeFile(join(root, "npm.cmd"), `@echo off\r\n"${process.execPath}" "${fake}" %*\r\n`);
    } else {
      await writeFile(join(root, "npm"), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
    }
    const pathEntry = Object.entries(process.env).find(([name]) => name.toLowerCase() === "path")?.[1];
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !["path", "npm_config_prefix"].includes(key.toLowerCase())));
    Object.assign(env, {
      PATH: pathEntry ? root + delimiter + pathEntry : root,
      NPM_CONFIG_PREFIX: caller,
      LINK_SMOKE_CALLS: argsLog,
    });
    const repo = join(import.meta.dirname, "..");
    const result = spawnSync(process.execPath, ["scripts/audit/smoke-linked-audit-code.mjs"], {
      cwd: repo, env, encoding: "utf8", windowsHide: true,
    });
    assert.match(result.stderr, /npm link failed with exit code 23/);
    const calls = (await readFile(argsLog, "utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(calls.length, 1, "failure must not spawn npm uninstall");
    assert.equal(calls[0].args[0], "link");
    assert.equal(dirname(calls[0].prefix), tempRoot);
    assert.notEqual(calls[0].prefix, caller);
    await assert.rejects(lstat(calls[0].prefix), { code: "ENOENT" });
    assert.equal(await readFile(sentinel, "utf8"), "owner install");
  } finally {
    const target = await realpath(root);
    assert.equal(target, root);
    assert.equal(dirname(target), tempRoot);
    await rm(target, { recursive: true, force: true });
  }
});
