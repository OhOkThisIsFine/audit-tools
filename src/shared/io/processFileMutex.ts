// sites-pinned: none - Test-suite reduction removed the bound test.
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, realpath, statfs, unlink } from "node:fs/promises";
import { userInfo, constants as osConstants } from "node:os";
import { basename, dirname, join, resolve, toNamespacedPath } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { FileLockTimeoutError } from "./fileLock.js";
import { resolveWithinRoot } from "./pathContainment.js";
import { hashContent } from "../hash.js";

const SUBDIR = ".audit-tools";
const GUARD_DIR = "authoritative-store-locks-v1";
export const LIFECYCLE_TIMEOUT_MS = 300_000;
type Mode = "shared" | "exclusive";
type Release = () => Promise<void>;
type TryLock = (path: string, mode: Mode) => Promise<Release | undefined>;
interface Backend {
  tryLock: TryLock;
  qualify(path: string): Promise<void>;
  qualifyPrivate?(path: string): void;
  parentIdentity(path: string): Promise<string>;
}
export class LifecycleLockTimeoutError extends Error {
  constructor(readonly waitMs: number) {
    super("Timed out waiting " + waitMs + " ms for audit lifecycle ownership (another root may be undergoing cleanup or rollover). Retry after the in-progress operation finishes.");
    this.name = "LifecycleLockTimeoutError";
  }
}

function nativeError(operation: string, path: string, code: number): Error {
  return new Error(operation + " failed for " + path + " (native error " + code + ")");
}
async function closePreserving<T>(body: () => Promise<T>, release: Release): Promise<T> {
  let failed = false;
  try { return await body(); }
  catch (error) { failed = true; throw error; }
  finally {
    try { await release(); }
    catch (error) {
      if (!failed) throw error;
      process.emitWarning(error instanceof Error ? error : String(error));
    }
  }
}
async function loadBackend(): Promise<Backend> {
  if (!["linux", "darwin", "win32"].includes(process.platform)) {
    throw new Error("Unsupported OS for authoritative JSON locks: " + process.platform);
  }
  const { default: koffi } = await import("koffi");
  if (process.platform !== "win32") {
    const library = koffi.load(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : null);
    const flock = library.func("int flock(int, int)");
    const { EAGAIN, EWOULDBLOCK, EINTR } = osConstants.errno;
    const filesystems = new Set([0xef53, 0x01021994, 0x58465342, 0x9123683e]); // ext, tmpfs, XFS, Btrfs
    const getattrlist = process.platform === "darwin"
      ? library.func("int getattrlist(const char *, void *, void *, size_t, unsigned long)") : undefined;
    return {
      async qualify(path) {
        if (getattrlist) {
          // <sys/attr.h>: ATTR_VOL_INFO | ATTR_VOL_MOUNTFLAGS; result is length + uint32.
          const request = Buffer.alloc(24);
          request.writeUInt16LE(5, 0); // ATTR_BIT_MAP_COUNT
          request.writeUInt32LE(0x80004000, 8);
          const response = Buffer.alloc(8);
          if (getattrlist(path, request, response, response.length, 0) !== 0) {
            throw nativeError("getattrlist", path, koffi.errno());
          }
          if (response.readUInt32LE(0) !== 8 || !(response.readUInt32LE(4) & 0x1000)) {
            throw new Error("Authoritative JSON requires a local Darwin mount: " + path);
          }
          return;
        }
        const type = (await statfs(path)).type >>> 0;
        if (!filesystems.has(type)) throw new Error("Unsupported filesystem for authoritative JSON locks: " + path + " (" + type.toString(16) + ")");
      },
      async parentIdentity(path) {
        const parent = await open(path, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
        return closePreserving(async () => {
          const { dev, ino } = await parent.stat({ bigint: true });
          if (ino === 0n) throw new Error("Missing native directory identity: " + path);
          return "posix:" + dev + ":" + ino;
        }, () => parent.close());
      },
      async tryLock(path, mode) {
        const file = await open(path, fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW, 0o600);
        const release = () => file.close();
        let keep = false;
        return closePreserving(async () => {
          const result = flock(file.fd, (mode === "exclusive" ? 2 : 1) | 4);
          if (result === 0) { keep = true; return release; }
          const code = koffi.errno();
          if (code === EAGAIN || code === EWOULDBLOCK || code === EINTR) return undefined;
          throw nativeError("flock", path, code);
        }, async () => { if (!keep) await release(); });
      },
    };
  }

  const kernel = koffi.load("kernel32.dll");
  const overlapped = koffi.struct({ internal: "uintptr_t", internalHigh: "uintptr_t", offset: "uint32_t", offsetHigh: "uint32_t", event: "void *" });
  const create = kernel.func("void * __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)");
  const close = kernel.func("int __stdcall CloseHandle(void *)");
  const lastError = kernel.func("uint32_t __stdcall GetLastError()");
  const lock = kernel.func("__stdcall", "LockFileEx", "int", ["void *", "uint32_t", "uint32_t", "uint32_t", "uint32_t", koffi.pointer(overlapped)]);
  const unlock = kernel.func("__stdcall", "UnlockFileEx", "int", ["void *", "uint32_t", "uint32_t", "uint32_t", koffi.pointer(overlapped)]);
  const volumePath = kernel.func("int __stdcall GetVolumePathNameW(str16, void *, uint32_t)");
  const driveType = kernel.func("uint32_t __stdcall GetDriveTypeW(str16)");
  const volumeInfo = kernel.func("int __stdcall GetVolumeInformationW(str16, void *, uint32_t, void *, void *, void *, void *, uint32_t)");
  const info = kernel.func("int __stdcall GetFileInformationByHandleEx(void *, int, void *, uint32_t)");
  const security = koffi.load("advapi32.dll");
  const ptrOut = koffi.out(koffi.pointer("void", 2));
  const currentProcess = kernel.func("void * __stdcall GetCurrentProcess()");
  const openToken = security.func("__stdcall", "OpenProcessToken", "int", ["void *", "uint32_t", ptrOut]);
  const tokenInfo = security.func("int __stdcall GetTokenInformation(void *, int, void *, uint32_t, void *)");
  const getSecurity = security.func("__stdcall", "GetNamedSecurityInfoW", "uint32_t",
    ["str16", "int", "uint32_t", ptrOut, "void *", ptrOut, "void *", ptrOut]);
  const equalSid = security.func("int __stdcall EqualSid(void *, void *)");
  const getAce = security.func("__stdcall", "GetAce", "int", ["void *", "uint32_t", ptrOut]);
  const freeDescriptor = kernel.func("void * __stdcall LocalFree(void *)");
  const systemSid = Buffer.from([1, 1, 0, 0, 0, 0, 0, 5, 18, 0, 0, 0]);
  const adminSid = Buffer.from([1, 2, 0, 0, 0, 0, 0, 5, 32, 0, 0, 0, 32, 2, 0, 0]);
  const modifyMask = 0x500d0156; // file/dir writes, delete, permissions/owner, generic write/all
  let accountToken: Buffer | undefined;
  function accountSid(path: string): unknown {
    if (!accountToken) {
      const result: unknown[] = [null];
      if (!openToken(currentProcess(), 8, result)) throw nativeError("OpenProcessToken", path, lastError());
      let primary: Error | undefined;
      try {
        const tokenUser = Buffer.alloc(512);
        const length = Buffer.alloc(4);
        if (!tokenInfo(result[0], 1, tokenUser, tokenUser.length, length)) {
          primary = nativeError("GetTokenInformation", path, lastError());
          throw primary;
        }
        accountToken = tokenUser;
      } finally {
        try { closeHandle(result[0], path); }
        catch (error) { if (!primary) throw error; process.emitWarning(String(error)); }
      }
    }
    return koffi.decode(accountToken, "void *");
  }
  function qualifyPrivate(path: string): void {
    const owner: unknown[] = [null], acl: unknown[] = [null], descriptor: unknown[] = [null];
    const status = getSecurity(toNamespacedPath(path), 1, 5, owner, null, acl, null, descriptor);
    if (status !== 0) throw nativeError("GetNamedSecurityInfoW", path, status);
    try {
      const account = accountSid(path);
      if (!owner[0] || !acl[0] || !equalSid(owner[0], account)) {
        throw new Error("Untrusted authoritative JSON owner or DACL: " + path);
      }
      const count = koffi.decode(acl[0], 4, "uint16_t") as number;
      for (let i = 0; i < count; i++) {
        const output: unknown[] = [null];
        if (!getAce(acl[0], i, output)) throw nativeError("GetAce", path, lastError());
        const ace = output[0];
        const type = koffi.decode(ace, 0, "uint8_t") as number;
        const flags = koffi.decode(ace, 1, "uint8_t") as number;
        if (flags & 8 || [1, 6, 10, 12].includes(type)) continue; // inherit-only or ACCESS_DENIED variant
        const mask = koffi.decode(ace, 4, "uint32_t") as number;
        if (!(mask & modifyMask)) continue;
        if (type === 0) {
          const size = koffi.decode(ace, 2, "uint16_t") as number;
          const sid = Buffer.from(koffi.view(ace, size)).subarray(8);
          if (equalSid(sid, account) || equalSid(sid, systemSid) || equalSid(sid, adminSid)) continue;
        }
        throw new Error("Authoritative JSON namespace permits another principal to modify " + path);
      }
    } finally { freeDescriptor(descriptor[0]); }
  }
  const invalidHandle = (1n << BigInt(8 * koffi.sizeof("uintptr_t"))) - 1n;
  const badHandle = (value: unknown) => value == null || koffi.address(value) === invalidHandle || koffi.address(value) === -1n;
  const closeHandle = (handle: unknown, path: string) => {
    if (!close(handle)) throw nativeError("CloseHandle", path, lastError());
  };
  return {
    qualifyPrivate,
    async qualify(path) {
      const root = Buffer.alloc(32768 * 2);
      if (!volumePath(toNamespacedPath(path), root, root.length / 2)) throw nativeError("GetVolumePathNameW", path, lastError());
      const mount = root.toString("utf16le").split("\0", 1)[0]!;
      if (driveType(mount) !== 3) throw new Error("Authoritative JSON requires a local fixed volume: " + path);
      const filesystem = Buffer.alloc(64);
      if (!volumeInfo(mount, null, 0, null, null, null, filesystem, filesystem.length / 2)) {
        throw nativeError("GetVolumeInformationW", path, lastError());
      }
      if (filesystem.toString("utf16le").split("\0", 1)[0] !== "NTFS") {
        throw new Error("Unqualified Windows filesystem for authoritative JSON: " + path);
      }
    },
    async parentIdentity(path) {
      const handle = create(toNamespacedPath(path), 0x80, 3, null, 3, 0x02000000, null); // READ_ATTRIBUTES, BACKUP_SEMANTICS
      const openError = lastError();
      if (badHandle(handle)) throw nativeError("Open directory", path, openError);
      return closePreserving(async () => {
        const id = Buffer.alloc(24); // FILE_ID_INFO: uint64 volume serial + FILE_ID_128
        if (!info(handle, 18, id, id.length)) throw nativeError("FileIdInfo", path, lastError());
        if (id.subarray(8).every(byte => byte === 0)) throw new Error("Missing native directory identity: " + path);
        return "windows:" + id.toString("hex");
      }, async () => closeHandle(handle, path));
    },
    async tryLock(path, mode) {
      // Synchronous, non-inheritable handle, cooperative read/write sharing, no delete sharing.
      const handle = create(toNamespacedPath(path), 0xc0000000, 3, null, 4, 0x00200080, null);
      const openError = lastError();
      if (badHandle(handle)) throw nativeError("CreateFileW", path, openError);
      const atZero = { internal: 0, internalHigh: 0, offset: 0, offsetHigh: 0, event: null };
      let keep = false;
      return closePreserving(async () => {
        if (!lock(handle, mode === "exclusive" ? 3 : 1, 0, 1, 0, atZero)) {
          const code = lastError();
          if (code === 33) return undefined; // ERROR_LOCK_VIOLATION
          throw nativeError("LockFileEx", path, code);
        }
        keep = true;
        return async () => closePreserving(async () => {
          if (!unlock(handle, 0, 1, 0, atZero)) throw nativeError("UnlockFileEx", path, lastError());
        }, async () => closeHandle(handle, path));
      }, async () => { if (!keep) closeHandle(handle, path); });
    },
  };
}
let backendPromise: Promise<Backend> | undefined;
const backend = () => backendPromise ??= loadBackend();

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}
async function existing(path: string) {
  try { return await lstat(path); }
  catch (error) { if (!missing(error)) throw error; }
}
async function nearestRealPath(input: string): Promise<{ existing: string; candidate: string }> {
  let path = resolve(input);
  const tail: string[] = [];
  while (!await existing(path)) {
    const parent = dirname(path);
    if (parent === path) throw new Error("Cannot resolve authoritative lock topology: " + input);
    tail.unshift(basename(path));
    path = parent;
  }
  const physical = await realpath(path);
  return { existing: physical, candidate: join(physical, ...tail) };
}
type StorageRole = "account-home guard" | "authoritative destination";
function qualificationFailure(role: StorageRole, path: string, error: unknown): Error {
  const action = role === "account-home guard"
    ? "Use supported backing storage for the account home or guard directory with account-owned, private guard components; changing HOME does not redirect the guard."
    : "Place the destination on supported backing storage.";
  const reason = error instanceof Error ? error.message : String(error);
  return new Error("Authoritative JSON " + role + " qualification failed at " + path + ": " + reason + ". " + action, { cause: error });
}
async function qualifyStorage(driver: Backend, path: string, role: StorageRole): Promise<void> {
  try { await driver.qualify(path); }
  catch (error) { throw qualificationFailure(role, path, error); }
}
async function guardPath(): Promise<string> {
  const home = userInfo().homedir;
  try { return join(await realpath(home), SUBDIR, GUARD_DIR); }
  catch (error) { throw qualificationFailure("account-home guard", home, error); }
}
export async function assertOutsideAuthoritativeGuards(path: string): Promise<void> {
  const guard = await guardPath();
  const { candidate, existing } = await nearestRealPath(path);
  if (resolveWithinRoot(candidate, guard) !== null || resolveWithinRoot(guard, candidate) !== null) {
    throw new Error("Audit target overlaps the authoritative JSON lock namespace: " + path);
  }
  const driver = await backend();
  await qualifyStorage(driver, existing, "authoritative destination");
  for (const directory of [dirname(guard), guard]) await verifyGuardDirectory(directory, guard, driver);
}
async function verifyGuardDirectory(path: string, guard: string, driver: Backend): Promise<boolean> {
  try {
    const entry = await existing(path);
    if (!entry) return false;
    if (!entry.isDirectory() || entry.isSymbolicLink() ||
        (process.platform !== "win32" && (entry.uid !== userInfo().uid || (entry.mode & (path === guard ? 0o077 : 0o022)) !== 0))) {
      throw new Error("Untrusted authoritative JSON lock directory");
    }
    driver.qualifyPrivate?.(path);
    return true;
  } catch (error) { throw qualificationFailure("account-home guard", path, error); }
}
async function prepareNamespace(): Promise<string> {
  const guard = await guardPath();
  const driver = await backend();
  // Inspect existing guard components before descending. If a component is
  // missing, qualify its actual parent mount before creating anything there.
  for (const path of [dirname(guard), guard]) {
    if (await verifyGuardDirectory(path, guard, driver)) continue;
    await qualifyStorage(driver, await realpath(dirname(path)), "account-home guard");
    try { await mkdir(path, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw qualificationFailure("account-home guard", path, error);
      }
    }
    await verifyGuardDirectory(path, guard, driver);
  }
  await qualifyStorage(driver, guard, "account-home guard");
  return guard;
}
async function trustedMarker(path: string, driver: Backend) {
  const entry = await existing(path);
  if (entry && (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1 ||
      (process.platform !== "win32" && (entry.uid !== userInfo().uid || (entry.mode & 0o077) !== 0)))) {
    throw new Error("Untrusted authoritative JSON lock file: " + path);
  }
  if (entry) driver.qualifyPrivate?.(path);
  return entry;
}
async function tryGuard(path: string, mode: Mode): Promise<Release | undefined> {
  const driver = await backend();
  await trustedMarker(path, driver);
  return driver.tryLock(path, mode);
}

interface LocalHold { mode: Mode; refs: number; release?: Release }
const local = new Map<string, LocalHold>();
async function acquire(path: string, mode: Mode, waitMs: number, timeout: () => Error): Promise<Release> {
  const deadline = performance.now() + waitMs;
  let backoff = 25;
  for (;;) {
    let hold = local.get(path);
    if (hold?.mode === "shared" && mode === "shared" && hold.release) {
      hold.refs++;
      return releaseLocal(path, hold);
    }
    if (!hold) {
      hold = { mode, refs: 1 };
      local.set(path, hold);
      try {
        hold.release = await tryGuard(path, mode);
        if (hold.release) return releaseLocal(path, hold);
      } finally {
        if (!hold.release) local.delete(path);
      }
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw timeout();
    await sleep(Math.min(backoff, remaining));
    if (performance.now() >= deadline) throw timeout();
    backoff = Math.min(250, backoff * 2);
  }
}
function releaseLocal(path: string, hold: LocalHold): Release {
  return async () => {
    if (--hold.refs !== 0) return;
    const release = hold.release!;
    hold.release = undefined;
    try { await release(); }
    finally { local.delete(path); }
  };
}

const scope = new AsyncLocalStorage<{ lifecycle: Mode; stores: ReadonlyMap<string, { active: boolean }>; active: boolean }>();
export interface ExclusiveLifecycleHold { readonly assertHeld: () => void }
const liveExclusive = new WeakSet<ExclusiveLifecycleHold>();
export function assertLifecycleHold(hold: ExclusiveLifecycleHold): void {
  if (!liveExclusive.has(hold)) throw new Error("Expected a current authoritative JSON lifecycle hold");
}
export async function acquireExclusiveLifecycle(waitMs = LIFECYCLE_TIMEOUT_MS): Promise<{
  hold: ExclusiveLifecycleHold;
  run: <T>(body: () => Promise<T>) => Promise<T>;
  release: Release;
}> {
  if (scope.getStore()?.active) throw new Error("Nested lifecycle acquisition or upgrade is not supported");
  const path = join(await prepareNamespace(), "lifecycle");
  const close = await acquire(path, "exclusive", waitMs, () => new LifecycleLockTimeoutError(waitMs));
  const hold: ExclusiveLifecycleHold = { assertHeld: () => assertLifecycleHold(hold) };
  const context = { lifecycle: "exclusive" as const, stores: new Map(), active: true };
  liveExclusive.add(hold);
  return {
    hold,
    run: async body => { assertLifecycleHold(hold); return scope.run(context, body); },
    async release() {
      assertLifecycleHold(hold);
      liveExclusive.delete(hold);
      context.active = false;
      await close();
    },
  };
}
export async function withExclusiveLifecycle<T>(body: (hold: ExclusiveLifecycleHold) => Promise<T>): Promise<T> {
  const lease = await acquireExclusiveLifecycle();
  return closePreserving(() => lease.run(() => body(lease.hold)), lease.release);
}

async function canonicalStore(destination: string): Promise<{ canonical: string; key: string }> {
  await assertOutsideAuthoritativeGuards(destination);
  const parent = dirname(resolve(destination));
  const driver = await backend();
  let existingParent = parent;
  while (!await existing(existingParent)) existingParent = dirname(existingParent);
  await qualifyStorage(driver, await realpath(existingParent), "authoritative destination");
  await mkdir(parent, { recursive: true });
  const realParent = await realpath(parent);
  await qualifyStorage(driver, realParent, "authoritative destination");
  const original = join(realParent, basename(resolve(destination)));
  if (process.platform === "win32" && /[. ]$|[:<>|?*"]/u.test(basename(original))) {
    throw new Error("Ambiguous Windows authoritative JSON filename: " + destination);
  }
  const entry = await existing(original);
  if (entry && (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1)) {
    throw new Error("Unsupported authoritative JSON link or special entry: " + destination);
  }
  const resolved = entry ? await realpath(original) : original;
  // Group all destinations in this opened directory (not by file spelling).
  const identity = await driver.parentIdentity(realParent);
  const key = parentKey(identity);
  return { canonical: resolved, key };
}
const parentKey = (identity: string) => "parent-v1-" + hashContent(identity);
const retirementBudget = new WeakMap<ExclusiveLifecycleHold, number>();

/** Best-effort marker retirement for an exact directory this operation owns. */
export async function withRetiredAuthoritativeParent<T>(
  path: string, hold: ExclusiveLifecycleHold, remove: () => Promise<T>,
): Promise<T> {
  assertLifecycleHold(hold);
  let marker: string | undefined;
  const remaining = retirementBudget.get(hold) ?? 16;
  if (remaining > 0) {
    retirementBudget.set(hold, remaining - 1);
    try {
      const entry = await existing(path);
      if (entry?.isDirectory() && !entry.isSymbolicLink()) {
        await assertOutsideAuthoritativeGuards(path);
        const physical = await realpath(path);
        const driver = await backend();
        marker = join(await guardPath(), parentKey(await driver.parentIdentity(physical)));
      }
    } catch { /* No unlink of an unproven marker. */ }
  }
  const result = await remove();
  if (marker) {
    try {
      assertLifecycleHold(hold);
      if (!await existing(path) && await trustedMarker(marker, await backend())) await unlink(marker);
    } catch { /* Retirement must not change the result of the owned deletion. */ }
  }
  return result;
}
export async function withAuthoritativeJsonLock<T>(
  destination: string, legacyLockPath: string, timeoutMs: number, body: (canonical: string) => Promise<T>,
): Promise<T> {
  const outer = scope.getStore();
  if (outer?.active && outer.lifecycle === "exclusive") throw new Error("Cannot acquire an authoritative store under exclusive audit lifecycle ownership");
  const guard = await prepareNamespace();
  const releaseShared = await acquire(join(guard, "lifecycle"), "shared", LIFECYCLE_TIMEOUT_MS,
    () => new LifecycleLockTimeoutError(LIFECYCLE_TIMEOUT_MS));
  return closePreserving(async () => {
    const { canonical, key } = await canonicalStore(destination);
    const stores = new Map(outer?.active ? outer.stores : undefined);
    if (stores.get(key)?.active) throw new Error("Recursive authoritative JSON parent-directory acquisition: " + destination);
    const releaseStore = await acquire(join(guard, key), "exclusive", timeoutMs, () => new FileLockTimeoutError(legacyLockPath));
    const marker = { active: true };
    stores.set(key, marker);
    const context = { lifecycle: "shared" as const, stores, active: true };
    return closePreserving(() => scope.run(context, () => body(canonical)), async () => {
      marker.active = false;
      context.active = false;
      await releaseStore();
    });
  }, releaseShared);
}
