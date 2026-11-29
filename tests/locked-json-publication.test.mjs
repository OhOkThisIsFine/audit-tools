import test from "node:test";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import { fstatSync, utimesSync, writeFileSync } from "node:fs";
import fs, { link, mkdir, mkdtemp, rm, readdir, realpath, rename, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os, { constants as osConstants, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, toNamespacedPath } from "node:path";
import { createHash } from "node:crypto";
import { fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { createLockedJsonStore, SKIP_WRITE } from "../dist/shared/io/lockedJsonStore.js";
import { acquireExclusiveLifecycle, assertOutsideAuthoritativeGuards, LifecycleLockTimeoutError, withAuthoritativeJsonLock } from "../dist/shared/io/processFileMutex.js";
import { cleanupStaleArtifactsDir } from "../dist/audit/cli/cleanup.js";
import { acquiringSnapshotPath, ensureRunSourceRoot, runSnapshotPath } from "../dist/audit/io/runSnapshot.js";
import { withArtifactTreeHold } from "../dist/shared/io/artifactTreeHold.js";
import { invalidateStepContracts, writeStepContract } from "../dist/shared/io/stepContractWriter.js";
import { markRunEnded, rollOverFinishedRun } from "../dist/audit/io/rollover.js";
import { buildTerminalStep } from "../dist/audit/cli/nextStepHelpers.js";
import { AUDIT_GATE_SUBMISSION_SCOPE } from "../dist/audit/cli/laneSubmissions.js";
import { auditFindingsPath, auditReportPath, hostScratchDir, promotedAuditReportPath } from "../dist/shared/index.js";

const store = path => createLockedJsonStore({ path, lockPath: path + ".lock", parse: value => value ?? 0 });
function inbox(c) {
  const queue = [];
  let listener;
  c.on("message", value => {
    if (listener) { const dispatch = listener; listener = undefined; dispatch(value); }
    else queue.push(value);
  });
  return async () => queue.length ? queue.shift() : new Promise((resolve, reject) => {
    if (c.exitCode !== null || c.signalCode !== null) return reject(Error("worker already exited"));
    const exit = (...args) => { listener = undefined; reject(Error("worker exited: " + args.join(", "))); };
    c.once("exit", exit);
    listener = value => { c.removeListener("exit", exit); resolve(value); };
  });
}
function worker(t, mode, location) {
  const c = fork(fileURLToPath(import.meta.url), [mode, location], {
    execArgv: [], env: { ...process.env, AUDIT_JSON_FIXTURE_CHILD: "1" },
  });
  const receive = inbox(c);
  t.after(async () => {
    if (c.exitCode !== null || c.signalCode !== null) return;
    const exited = once(c, "exit");
    c.kill();
    await exited;
  });
  return { c, receive };
}
const release = async ({ c, receive }) => {
  c.send("release");
  assert.deepEqual(await receive(), "committed");
};
const namespace = join(userInfo().homedir, ".audit-tools", "authoritative-store-locks-v1");
async function guardIdentity(path) {
  const { dev, ino, birthtimeNs } = await stat(path, { bigint: true });
  assert.notEqual(ino, 0n, "expected a native file identity");
  return [dev, ino, birthtimeNs];
}
async function fixtureParentMarker(parent) {
  let identity;
  if (process.platform === "win32") {
    const { default: koffi } = await import("koffi");
    const dll = koffi.load("kernel32.dll");
    const open = dll.func("void * __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)");
    const fileId = dll.func("int __stdcall GetFileInformationByHandleEx(void *, int, void *, uint32_t)");
    const close = dll.func("int __stdcall CloseHandle(void *)");
    const handle = open(toNamespacedPath(await realpath(parent)), 0x80, 7, null, 3, 0x02000000, null);
    const id = Buffer.alloc(24);
    try { assert.ok(fileId(handle, 18, id, id.length)); }
    finally { assert.ok(close(handle)); }
    identity = "windows:" + id.toString("hex");
  } else {
    const { dev, ino } = await stat(parent, { bigint: true });
    identity = "posix:" + dev + ":" + ino;
  }
  return join(namespace, "parent-v1-" + createHash("sha256").update(identity).digest("hex"));
}
// Observe the exact store marker in the replacement child, without changing native results.
async function observeReplaceLock(path, tell) {
  const { default: koffi } = await import("koffi");
  const marker = await fixtureParentMarker(dirname(path));
  const physical = join(await realpath(dirname(marker)), basename(marker));
  const windows = process.platform === "win32";
  const target = windows ? toNamespacedPath(physical) : await stat(physical, { bigint: true });
  const busy = windows ? [33] : [osConstants.errno.EAGAIN, osConstants.errno.EWOULDBLOCK];
  let handle;
  let pendingFailure = false;
  let reported = false;
  let acquired = false;
  const observeError = native => (...args) => {
    const code = native(...args);
    if (pendingFailure && !reported && busy.includes(code)) {
      reported = true;
      queueMicrotask(() => { void tell("store-lock-contended"); });
    }
    pendingFailure = false;
    return code;
  };
  if (!windows) test.mock.method(koffi, "errno", observeError(koffi.errno));
  const load = koffi.load;
  test.mock.method(koffi, "load", name => {
    const library = load(name);
    const lockLibrary = windows ? "kernel32.dll" : process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : null;
    if (name !== lockLibrary) return library;
    return { func(...args) {
      const native = library.func(...args);
      if (windows && args[0].includes("CreateFileW(")) return (opened, ...rest) => {
        const result = native(opened, ...rest);
        if (opened === target) handle = result;
        return result;
      };
      if (windows && args[0].includes("GetLastError(")) return observeError(native);
      if (windows && args[0].includes("CloseHandle(")) return closed => {
        if (closed === handle) handle = undefined;
        return native(closed);
      };
      if (!(windows ? args[1] === "LockFileEx" : args[0].includes(" flock("))) return native;
      return (file, flags, ...rest) => {
        let sameStore = false;
        if (windows) sameStore = flags === 3 && file === handle;
        else if (flags === 6) {
          const { dev, ino } = fstatSync(file, { bigint: true });
          sameStore = dev === target.dev && ino === target.ino;
        }
        const result = native(file, flags, ...rest);
        if (sameStore) {
          if (windows ? result !== 0 : result === 0) acquired = true;
          else pendingFailure = true;
        }
        return result;
      };
    } };
  });
  return () => acquired;
}
async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), "audit-json-owned-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
// Fault the native storage probe for one physical path in a child only.
async function refuseStorage(path) {
  if (process.platform === "linux") {
    const statfs = fs.statfs;
    test.mock.method(fs, "statfs", async checked =>
      checked === path ? { type: 0x794c7630 } : statfs(checked));
    syncBuiltinESMExports();
    return /Unsupported filesystem/;
  }
  const { default: koffi } = await import("koffi");
  const load = koffi.load;
  const probe = process.platform === "win32" ? "GetVolumePathNameW" : "getattrlist";
  const nativePath = process.platform === "win32" ? toNamespacedPath(path) : path;
  test.mock.method(koffi, "load", name => {
    const library = load(name);
    const func = library.func.bind(library);
    return { func(...args) {
      const native = func(...args);
      if (!args[0].includes(probe)) return native;
      return (checked, ...rest) => checked === nativePath
        ? (process.platform === "win32" ? 0 : -1) : native(checked, ...rest);
    } };
  });
  return new RegExp(probe + " failed");
}
async function qualificationFixture(mode, root) {
  const physical = await realpath(root);
  const home = join(physical, "account");
  const other = join(physical, "ignored-home");
  const destinationParent = join(physical, "artifacts");
  const destination = join(destinationParent, "new", "state.json");
  const account = userInfo();
  await Promise.all([home, other, destinationParent].map(path => mkdir(path, { mode: 0o700 })));
  process.env.HOME = other;
  process.env.USERPROFILE = other;
  const guardRefused = mode === "qualification-guard";
  if (guardRefused) {
    test.mock.method(os, "userInfo", () => ({ ...account, homedir: home }));
    syncBuiltinESMExports();
  }
  const finalParent = mode === "qualification-final-parent";
  const checked = guardRefused ? home : finalParent ? join(destinationParent, "new") : destinationParent;
  const reason = await refuseStorage(checked);
  assert.equal(await store(destination).read(), 0);
  await assert.rejects(store(destination).mutate(() => assert.fail("entered mutation")), error => {
    assert.ok(error.message.includes(checked), error.message);
    assert.match(error.message, reason);
    assert.match(error.message, /supported backing storage/);
    assert.match(error.message, guardRefused ? /account-home guard.*HOME does not redirect/ : /authoritative destination/);
    assert.match(error.cause.message, reason);
    return true;
  });
  if (finalParent) assert.deepEqual(await readdir(checked), []);
  else assert.deepEqual(await readdir(destinationParent), []);
  assert.deepEqual(await readdir(other), []);
  if (guardRefused) assert.deepEqual(await readdir(home), []);
  assert.equal(await store(destination).read(), 0);
}
if (process.env.AUDIT_JSON_FIXTURE_CHILD === "1") {
  const [mode, path] = process.argv.slice(2);
  const tell = message => new Promise((resolve, reject) => process.send(message, e => e ? reject(e) : resolve()));
  try {
    if (mode === "increment" || mode === "announce-increment") {
      if (mode === "announce-increment") await tell("started");
      await store(path).mutate(async current => {
        await tell({ entered: current });
        await once(process, "message");
        return current + 1;
      });
    } else if (mode.startsWith("qualification-")) {
      await qualificationFixture(mode, path);
    } else if (mode === "replace") {
      const acquired = await observeReplaceLock(path, tell);
      const checkpoint = () => { void tell({ acquired: acquired() }); };
      process.once("message", checkpoint);
      try {
        await store(path).replace(4);
        assert.equal(acquired(), true, "replacement never acquired the exact store lock");
      } finally { process.removeListener("message", checkpoint); }
    } else if (mode === "cleanup") {
      await tell("started");
      await tell(await cleanupStaleArtifactsDir(path));
    } else if (mode === "lifecycle") {
      const lease = await acquireExclusiveLifecycle();
      try { await tell("held"); await once(process, "message"); }
      finally { await lease.release(); }
    }
    await tell("committed");
  } catch (error) {
    await tell({ error: error.name, message: error.message });
    process.exitCode = 1;
  } finally { process.disconnect(); }
} else {
  test("cross-process mutate and replace serialize to whole values", { timeout: 10_000 }, async t => {
    const dir = await temp(t);
    const dest = join(dir, "missing", "state.json");
    const a = worker(t, "increment", dest);
    assert.deepEqual(await a.receive(), { entered: 0 });
    const b = worker(t, "replace", dest);
    assert.equal(await b.receive(), "store-lock-contended");
    assert.equal(await store(dest).read(), 0);
    await assert.rejects(stat(dest), { code: "ENOENT" });
    b.c.send("check-before-release");
    assert.deepEqual(await b.receive(), { acquired: false });
    await release(a);
    assert.equal(await b.receive(), "committed");
    assert.equal(await store(dest).read(), 4);
  });

  for (const role of ["guard", "destination", "final-parent"]) {
    test("qualification refuses unsupported " + role + " before publication", async t => {
      const dir = await temp(t);
      assert.equal(await worker(t, "qualification-" + role, dir).receive(), "committed");
    });
  }

  test("local nesting, alias, timeout, no-op and exception release", { timeout: 10_000 }, async t => {
    const dir = await temp(t);
    const dest = join(dir, "Same", "State.json");
    const alias = process.platform === "win32" ? join(dir, "same", "state.json") : dest;
    await store(dest).mutate(async () => {
      await assert.rejects(store(alias).mutate(() => 7), /Recursive authoritative/);
      await store(join(dir, "different.json")).replace(5);
      return 1;
    });
    await assert.rejects(store(dest).mutate(() => { throw Error("callback failed"); }), /callback failed/);
    assert.equal(await store(dest).mutate(() => SKIP_WRITE), 1);
    const held = worker(t, "increment", dest);
    assert.deepEqual(await held.receive(), { entered: 1 });
    await assert.rejects(withAuthoritativeJsonLock(alias, alias + ".lock", 90, async () => assert.fail("entered")), { name: "FileLockTimeoutError" });
    await release(held);
    assert.equal(await store(dest).read(), 2);
    await assert.rejects(store(join(dir, "different.json", "not-a-directory.json")).replace(1), error => ["ENOTDIR", "EEXIST"].includes(error.code));
  });

  test("lifecycle contention is separate and topology rejects the protected namespace", { timeout: 10_000 }, async t => {
    const dir = await temp(t);
    await assert.rejects(assertOutsideAuthoritativeGuards(userInfo().homedir), /overlaps/);
    const held = worker(t, "lifecycle", dir);
    assert.equal(await held.receive(), "held");
    await assert.rejects(acquireExclusiveLifecycle(90), LifecycleLockTimeoutError);
    await release(held);
    await store(join(dir, "repo-b", "state.json")).replace(1);
  });

  test("cleanup completes final rmdir without a leftover directory handle and recreation succeeds", { timeout: 10_000 }, async t => {
    const dir = await temp(t);
    const artifacts = join(dir, "artifacts");
    const dest = join(artifacts, "state.json");
    await store(dest).replace(1);
    const guard = join(namespace, "lifecycle");
    const before = await guardIdentity(guard);
    const beforeParent = await guardIdentity(artifacts);
    const retired = await fixtureParentMarker(artifacts);
    await stat(retired);
    assert.deepEqual(await readdir(artifacts), ["state.json"]);
    assert.equal((await cleanupStaleArtifactsDir(artifacts, { force: true })).action, "deleted");
    await assert.rejects(stat(artifacts), { code: "ENOENT" });
    await assert.rejects(stat(retired), { code: "ENOENT" });
    await store(dest).replace(2);
    assert.equal(await store(dest).read(), 2);
    assert.deepEqual(await guardIdentity(guard), before);
    if (process.platform === "win32") assert.notDeepEqual(await guardIdentity(artifacts), beforeParent);
  });

  test("explicit default cleanup is a no-op after completing the same command", { timeout: 15_000 }, async t => {
    const parent = await realpath(await temp(t));
    const repo = join(parent, "repo");
    const shared = join(repo, ".audit-tools");
    const artifacts = join(shared, "audit");
    const run = (extra = [], root = repo) => {
      const cli = fileURLToPath(new URL("../dist/audit/cli.js", import.meta.url));
      const result = spawnSync(process.execPath, [cli, "cleanup", "--root", root, ...extra], {
        cwd: parent, encoding: "utf8", timeout: 4_000,
      });
      assert.ifError(result.error);
      return [result.status, JSON.parse(result.stdout).action];
    };
    const cleanup = (options = {}, root = repo) =>
      cleanupStaleArtifactsDir(join(root, ".audit-tools", "audit"), {
        ...options, requireAuditMarker: true, explicitTarget: { root, custom: false },
      });

    await mkdir(artifacts, { recursive: true });
    await writeFile(join(artifacts, "audit_state.json"), '{"status":"not_started"}');
    // Resolve fixture identities while all four directories still exist.
    const markers = await Promise.all([artifacts, shared, repo, parent].map(fixtureParentMarker));
    const markerIdentities = () => Promise.all(markers.map(path => guardIdentity(path).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    })));
    assert.deepEqual(run(), [0, "deleted"]);
    await assert.rejects(stat(artifacts), { code: "ENOENT" });
    const markersAfterDelete = await markerIdentities();
    assert.deepEqual(run(), [0, "already-complete"]);
    assert.deepEqual(await readdir(shared), []);
    assert.deepEqual(await markerIdentities(), markersAfterDelete);
    assert.equal((await cleanupStaleArtifactsDir(artifacts, { repositoryRoot: repo, terminalOnly: true })).action, "skipped");
    assert.deepEqual(run(["--force"]), [1, "skipped"]);
    assert.deepEqual(run(["--artifacts-dir", join(repo, "missing")]), [1, "skipped"]);

    await fs.rmdir(shared);
    const markersBeforeMissingShared = await markerIdentities();
    assert.equal((await cleanup()).action, "already-complete");
    assert.deepEqual(await readdir(repo), []);
    assert.deepEqual(await markerIdentities(), markersBeforeMissingShared);
    const foreign = join(parent, "foreign");
    await mkdir(foreign);
    if (process.platform !== "win32") {
      await symlink(foreign, shared, "dir");
      await assert.rejects(cleanup(), /unsafe directory topology/);
      await fs.unlink(shared);
      const rootAlias = join(parent, "aliased");
      await symlink(parent, rootAlias, "dir");
      await assert.rejects(cleanup({}, join(rootAlias, "repo")), /unsafe directory topology/);
    }
    await writeFile(shared, "not a directory");
    await assert.rejects(cleanup(), /unsafe directory topology/);
    await rm(shared);
    await mkdir(shared);
    if (process.platform !== "win32") {
      await symlink(foreign, artifacts, "dir");
      await assert.rejects(cleanup(), /unsafe directory topology/);
      await fs.unlink(artifacts);
    }
    await writeFile(artifacts, "not a directory");
    await assert.rejects(cleanup(), /unsafe directory topology/);
    await rm(artifacts);
    await mkdir(artifacts);
    await writeFile(join(artifacts, "keep"), "unverified");
    assert.equal((await cleanup()).action, "skipped");
    assert.equal((await cleanup({ force: true })).action, "skipped");
    assert.deepEqual(await readdir(artifacts), ["keep"]);
    assert.deepEqual(await readdir(foreign), []);

    const lstat = fs.lstat;
    let alias;
    t.mock.method(fs, "lstat", async (path, ...args) => {
      if (path === artifacts && !alias) throw Object.assign(new Error("fixture denied"), { code: "EACCES" });
      const entry = await lstat(path, ...args);
      if (path === alias) entry.isSymbolicLink = () => true;
      return entry;
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(cleanup(), { code: "EACCES" });
      // Model the native lstat result for a junction where CI cannot create one.
      if (process.platform === "win32") {
        alias = artifacts;
        await assert.rejects(cleanup(), /unsafe directory topology/);
        await rm(join(artifacts, "keep"));
        await fs.rmdir(artifacts);
        for (const entry of [shared, repo, parent]) {
          alias = entry;
          await assert.rejects(cleanup(), /unsafe directory topology/);
        }
        assert.deepEqual(await readdir(shared), []);
      }
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });

  test("cleanup waits for shared ownership and re-reads changed live state", { timeout: 10_000 }, async t => {
    const dir = await temp(t);
    const artifacts = join(dir, "custom");
    const marker = store(join(artifacts, "audit_state.json"));
    await marker.replace({ status: "not_started" });
    await writeFile(join(artifacts, "keep.txt"), "retained");
    let cleanup;
    await marker.mutate(async () => {
      // Start cleanup outside this store callback\'s logical async scope.
      ({ cleanup } = await publishCleanup());
      return { status: "active" };
    });
    async function publishCleanup() {
      const c = worker(t, "cleanup", artifacts);
      assert.equal(await c.receive(), "started");
      for (let n = 0; n < 100; n++) {
        if (await stat(join(artifacts, "artifact-tree.lock")).then(() => true, () => false)) break;
        if (n === 99) assert.fail("cleanup did not acquire its tree lease");
        await sleep(20);
      }
      return { cleanup: c.receive() };
    }
    const result = await cleanup;
    assert.equal(result.action, "skipped");
    assert.equal(result.status, "active");
    assert.deepEqual((await readdir(artifacts)).sort(), ["audit_state.json", "keep.txt"]);
    const guardInventory = await readdir(namespace);
    assert.equal((await cleanupStaleArtifactsDir(artifacts, { dryRun: true, force: true })).action, "dry-run");
    assert.deepEqual(await readdir(namespace), guardInventory);
  });

  test("read-only cleanup decisions do not queue behind an unrelated repository writer", { timeout: 10_000 }, async t => {
    const parent = await temp(t);
    const repo = join(parent, "repo-a");
    const artifacts = join(repo, ".audit-tools", "audit");
    await mkdir(artifacts, { recursive: true });
    const state = join(artifacts, "audit_state.json");
    const pending = join(artifacts, ".fold-receipt.json");
    await writeFile(state, '{"status":"active"}');
    const other = worker(t, "increment", join(parent, "repo-b", "state.json"));
    assert.deepEqual(await other.receive(), { entered: 0 });
    const decisions = async () => {
      assert.equal((await cleanupStaleArtifactsDir(artifacts, { repositoryRoot: repo })).status, "active");
      await writeFile(pending, "{}");
      const fold = await cleanupStaleArtifactsDir(artifacts, { repositoryRoot: repo });
      assert.equal(fold.action, "skipped");
      assert.match(fold.reason, /incomplete fold receipt/);
      await rm(pending);
      await writeFile(state, "{");
      const invalid = await cleanupStaleArtifactsDir(artifacts, { explicitTarget: { root: repo, custom: false } });
      assert.equal(invalid.action, "skipped");
      assert.match(invalid.reason, /malformed JSON/);
      await rm(state);
      assert.equal((await cleanupStaleArtifactsDir(artifacts, { repositoryRoot: repo })).action, "already-complete");
      return "done";
    };
    const checked = decisions();
    try { assert.equal(await Promise.race([checked, sleep(1_500, "queued")]), "done"); }
    finally {
      await release(other);
      await checked;
    }
  });

  test("ordinary emission retires only proven abandoned interrupted slots", { timeout: 10_000 }, async t => {
    const repoRoot = await temp(t);
    const artifactsDir = join(repoRoot, "artifacts");
    const steps = join(artifactsDir, "steps");
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const ts = old.getTime().toString(36);
    const fixtures = [
      ["dead with owner", 900001, {}],
      ["dead without owner", 900002, { absent: true }],
      ["young", 900003, { young: true }],
      ["arbitrary suffix", 900004, { suffix: "arbitrary" }],
      ["noncanonical PID", 900005, { leadingZeroPid: true }],
      ["noncanonical timestamp", 900006, { leadingZeroTime: true }],
      ["PID disagreement", 900007, { owner: 900017 }],
      ["corrupt", 900008, { corrupt: true }],
      ["hard-linked owner", 900009, { alias: true }],
      ["unreadable owner", 900010, { unreadable: true }],
      ["alive", 900011, { probe: "live" }],
      ["EPERM", 900012, { probe: "EPERM" }],
      ["uncertain", 900013, { probe: "EINVAL" }],
      ["owner reappears", 900014, { absent: true, later: "owner.json" }],
      ["committed marker reappears", 900015, { later: "current-step.json" }],
      ["PID liveness changes", 900016, { secondProbe: "EPERM" }],
      ["marker is not a file", 900018, { markerDirectory: true }],
      ["directory alias", 900019, { directoryAlias: true }],
    ];
    const cases = new Map();
    for (const [label, pid, config] of fixtures) {
      const slot = join(steps, "a-" + (config.leadingZeroPid ? "0" : "") + pid + "-" +
        (config.leadingZeroTime ? "0" : "") + ts + "-" + (config.suffix ?? "abcdef"));
      const nativeAlias = config.directoryAlias && process.platform !== "win32";
      const dir = nativeAlias ? join(repoRoot, "external") : slot;
      await mkdir(dir, { recursive: true });
      const owner = join(dir, "owner.json");
      if (!config.absent) await writeFile(owner, config.corrupt ? "{" : JSON.stringify({ pid: config.owner ?? pid }));
      if (config.alias) await link(owner, join(repoRoot, "linked-owner"));
      if (config.markerDirectory) await mkdir(join(dir, "current-step.json"));
      if (!config.young) await utimes(dir, old, old);
      if (nativeAlias) await symlink(dir, slot, "dir");
      cases.set(pid, { label, config, slot, owner, probes: 0 });
    }
    const kill = process.kill;
    t.mock.method(process, "kill", (pid, signal) => {
      const fixture = cases.get(pid);
      if (!fixture) return kill(pid, signal);
      assert.equal(signal, 0);
      const { slot, config } = fixture;
      fixture.probes++;
      if (fixture.probes === 1 && config.later) {
        writeFileSync(join(slot, config.later), JSON.stringify({ pid: pid + 1 }));
        // Ignore the directory mtime change: authority, not age, decides the recheck.
        utimesSync(slot, old, old);
      }
      return probe(fixture);
    });
    function probe({ config, probes }) {
      const code = probes > 1 && config.secondProbe ? config.secondProbe : config.probe ?? "ESRCH";
      if (code === "live") return true;
      throw Object.assign(new Error("synthetic liveness"), { code });
    }
    if (process.platform === "win32") {
      const lstat = fs.lstat;
      const junction = cases.get(900019).slot;
      t.mock.method(fs, "lstat", async (path, ...args) => {
        const entry = await lstat(path, ...args);
        if (path === junction) entry.isSymbolicLink = () => true;
        return entry;
      });
    }
    const open = fs.open;
    const unreadable = cases.get(900010).owner;
    t.mock.method(fs, "open", async (path, ...args) => {
      if (path === unreadable) throw Object.assign(new Error("fixture denied"), { code: "EACCES" });
      return open(path, ...args);
    });
    syncBuiltinESMExports();
    try {
      await writeStepContract({
        contractVersion: "test", stepKind: "test", status: "test", runId: null,
        allowedCommands: [], stopCondition: "stop", repoRoot, artifactsDir, prompt: "fixture",
      });
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }

    for (const [pid, { label, slot, probes }] of cases) {
      if (pid === 900001 || pid === 900002) {
        await assert.rejects(stat(slot), { code: "ENOENT" }, label);
        assert.equal(probes, 2, label);
      } else {
        assert.ok((await stat(slot)).isDirectory(), label);
        assert.equal(probes, [900011, 900012, 900013, 900016].includes(pid) ? 2 :
          [900014, 900015].includes(pid) ? 1 : 0, label);
      }
    }
  });

  test("step invalidation waits for a custom slot writer and retains unrelated data", { timeout: 10_000 }, async t => {
    const root = await temp(t);
    const artifacts = join(root, "artifacts");
    const steps = join(artifacts, "steps");
    const slot = join(steps, "managed-slot");
    await mkdir(slot, { recursive: true });
    const mirror = ["current-prompt.md", "current-step.json"].map(name => join(steps, name));
    for (const path of mirror) await writeFile(path, "old shared publication");
    const accepted = store(join(artifacts, "state.json"));
    await accepted.replace(7);
    const kept = join(steps, "keep.txt");
    await writeFile(kept, "outside the slot");
    const writer = worker(t, "increment", join(slot, "custom.json"));
    assert.deepEqual(await writer.receive(), { entered: 0 });
    const retired = invalidateStepContracts(artifacts);
    assert.equal(await Promise.race([retired, sleep(250, "waiting")]), "waiting");
    await stat(slot);
    for (const path of mirror) await stat(path);
    await release(writer);
    await retired;
    await assert.rejects(stat(slot), { code: "ENOENT" });
    for (const path of mirror) await assert.rejects(stat(path), { code: "ENOENT" });
    await stat(kept);
    assert.equal(await accepted.read(), 7);
  });

  test("native parent aliases converge before the destination exists", async t => {
    const dir = await temp(t);
    const real = join(dir, "real");
    const alias = join(dir, process.platform === "win32" ? "REAL" : "alias");
    await mkdir(real);
    if (process.platform !== "win32") await symlink(real, alias, "dir");
    const a = join(real, "new", "state.json");
    const b = join(alias, "new", "state.json");
    await store(a).mutate(async () => {
      assert.equal(await store(b).read(), 0);
      await assert.rejects(store(b).replace(1), /Recursive authoritative/);
      return 2;
    });
    assert.equal(await store(b).read(), 2);
    if (process.platform === "win32") {
      const unicode = join(real, "RÉPERTOIRE-Δ", "Café-δ.json");
      const spelling = join(alias, "répertoire-δ", "CAFÉ-Δ.JSON");
      const distinct = join(alias, "répertoire-δ", "CAFE\u0301-Δ.JSON");
      await store(unicode).mutate(async () => {
        assert.equal(await store(spelling).read(), 0);
        await assert.rejects(store(spelling).replace(4), /Recursive authoritative/);
        await assert.rejects(store(distinct).replace(3), /Recursive authoritative JSON parent-directory/);
        return 5;
      });
      assert.equal(await store(spelling).read(), 5);
      await store(distinct).replace(3); // Files remain distinct; authority is shared.
      assert.equal(await store(distinct).read(), 3);
      await store(spelling).mutate(async value => {
        assert.equal(value, 5);
        await assert.rejects(store(unicode).replace(4), /Recursive authoritative/);
        return 6;
      });
      assert.equal(await store(unicode).read(), 6);
    }
  });

  test("shared parents serialize across processes while independent parents and aliases stay parallel", { timeout: 10_000 }, async t => {
    const root = await temp(t);
    const real = join(root, "real");
    const second = join(root, "second");
    const alias = join(root, process.platform === "win32" ? "REAL" : "alias");
    const independentAlias = join(root, process.platform === "win32" ? "SECOND" : "independentAlias");
    await mkdir(real);
    await mkdir(second);
    if (process.platform !== "win32") {
      await symlink(real, alias, "dir");
      await symlink(second, independentAlias, "dir");
    }
    const a = worker(t, "increment", join(real, "a.json"));
    assert.deepEqual(await a.receive(), { entered: 0 });
    const b = worker(t, "announce-increment", join(alias, "b.json"));
    assert.equal(await b.receive(), "started");
    const enterB = b.receive();
    assert.equal(await Promise.race([enterB, sleep(150, "waiting")]), "waiting");
    const c = worker(t, "increment", join(independentAlias, "b.json"));
    assert.deepEqual(await c.receive(), { entered: 0 });
    await release(c);
    assert.equal(await Promise.race([enterB, sleep(100, "waiting")]), "waiting");
    await release(a);
    assert.deepEqual(await enterB, { entered: 0 });
    await release(b);
    assert.equal(await store(join(real, "a.json")).read(), 1);
    assert.equal(await store(join(real, "b.json")).read(), 1);
    assert.equal(await store(join(second, "b.json")).read(), 1);
    await store(join(alias, "a.json")).mutate(async () => {
      await assert.rejects(store(join(real, "b.json")).replace(2), /Recursive authoritative JSON parent-directory/);
      await store(join(independentAlias, "b.json")).replace(2);
      return SKIP_WRITE;
    });
    assert.equal(await store(join(second, "b.json")).read(), 2);
  });

  test("rollover waits for live shared ownership before removing working payload", { timeout: 10_000 }, async t => {
    const dir = await temp(t);
    const artifacts = join(dir, "artifacts");
    await mkdir(artifacts);
    await writeFile(join(artifacts, "working.txt"), "working report input");
    const report = "# Completed legacy report\n";
    await writeFile(auditReportPath(artifacts), report);
    await writeFile(promotedAuditReportPath(artifacts), report);
    await markRunEnded(artifacts);
    const a = worker(t, "increment", join(dir, "store.json"));
    assert.deepEqual(await a.receive(), { entered: 0 });
    const rollover = rollOverFinishedRun(artifacts);
    assert.equal(await Promise.race([rollover, sleep(250, "waiting")]), "waiting");
    await stat(join(artifacts, "working.txt"));
    await release(a);
    assert.equal(await rollover, true);
    await assert.rejects(stat(join(artifacts, "working.txt")), { code: "ENOENT" });
  });

  test("interrupted snapshot recovery waits under the same account lifecycle hold", { timeout: 15_000 }, async t => {
    const dir = await temp(t);
    const oldState = process.env.AUDIT_CODE_STATE_DIR;
    process.env.AUDIT_CODE_STATE_DIR = join(dir, "account-fixture");
    t.after(() => { if (oldState === undefined) delete process.env.AUDIT_CODE_STATE_DIR; else process.env.AUDIT_CODE_STATE_DIR = oldState; });
    const root = join(dir, "repo");
    const artifacts = join(dir, "artifacts");
    await mkdir(root);
    await writeFile(join(root, "ordinary.txt"), "ordinary snapshot asset");
    const snapshot = () => withArtifactTreeHold(artifacts, undefined, () => ensureRunSourceRoot(root, artifacts));
    const frozen = await snapshot();
    await rename(runSnapshotPath(artifacts), acquiringSnapshotPath(artifacts));
    const a = worker(t, "increment", join(dir, "store.json"));
    assert.deepEqual(await a.receive(), { entered: 0 });
    const recovery = snapshot();
    assert.equal(await Promise.race([recovery, sleep(250, "waiting")]), "waiting");
    await stat(acquiringSnapshotPath(artifacts));
    await stat(join(frozen, "ordinary.txt"));
    await release(a);
    assert.equal(await recovery, frozen);
    await assert.rejects(stat(acquiringSnapshotPath(artifacts)), { code: "ENOENT" });
    await stat(runSnapshotPath(artifacts));
  });

  test("terminal next-step promotion retains scratch while lifecycle ownership is shared", { timeout: 12_000 }, async t => {
    const dir = await temp(t);
    const artifacts = join(dir, "artifacts");
    const scratch = hostScratchDir(artifacts, AUDIT_GATE_SUBMISSION_SCOPE);
    await mkdir(scratch, { recursive: true });
    await writeFile(join(scratch, "owned.txt"), "in-progress fixture");
    const report = "# Completed report\n";
    await writeFile(auditReportPath(artifacts), report);
    await writeFile(auditFindingsPath(artifacts), "{}\n");
    const a = worker(t, "increment", join(dir, "store.json"));
    assert.deepEqual(await a.receive(), { entered: 0 });
    const promotion = buildTerminalStep({ root: dir, artifactsDir: artifacts }, { audit_report: report }, { status: "complete", obligations: [] }, "fixture");
    for (let n = 0; n < 100; n++) {
      if (await stat(promotedAuditReportPath(artifacts)).then(() => true, () => false)) break;
      if (n === 99) assert.fail("terminal report was not prepared under the tree lease");
      await sleep(20);
    }
    assert.equal(await Promise.race([promotion, sleep(250, "waiting")]), "waiting");
    await stat(join(scratch, "owned.txt"));
    await release(a);
    const result = await promotion;
    assert.equal(result.kind, "complete");
    await stat(join(artifacts, "run-ended.json"));
    await assert.rejects(stat(scratch), { code: "ENOENT" });
  });

  // Not registered in the default focused suite.
  if (process.env.AUDIT_JSON_LONG_ACCEPTANCE === "1") {
    for (const forced of [false, true]) {
      test("long live owner excludes a queued peer before " + (forced ? "forced exit" : "ordinary release"), { timeout: 55_000 }, async t => {
        const dir = await temp(t);
        const dest = join(dir, "state.json");
        const anchor = join(namespace, "lifecycle");
        await store(dest).replace(10);
        const ownedPaths = [anchor, await fixtureParentMarker(dir)];
        const identities = await Promise.all(ownedPaths.map(guardIdentity));
        const first = worker(t, "increment", dest);
        assert.deepEqual(await first.receive(), { entered: 10 });
        const liveSince = performance.now();
        await sleep(25_000);
        const second = worker(t, "announce-increment", dest);
        assert.equal(await second.receive(), "started");
        const next = second.receive();
        assert.equal(await Promise.race([next, sleep(Math.max(1, 35_500 - (performance.now() - liveSince)), "waiting")]), "waiting");
        assert.equal(await store(dest).read(), 10);
        if (forced) {
          const exited = once(first.c, "exit");
          first.c.kill();
          await exited;
        } else {
          await release(first);
        }
        assert.deepEqual(await next, { entered: forced ? 10 : 11 });
        await release(second);
        const lifecycle = await acquireExclusiveLifecycle(1_000);
        await lifecycle.release();
        assert.deepEqual(await Promise.all(ownedPaths.map(guardIdentity)), identities);
        assert.equal(await store(dest).read(), forced ? 11 : 12);
      });
    }
  }
}
