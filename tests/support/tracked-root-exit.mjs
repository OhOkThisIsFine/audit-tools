import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { runTrackedAsync } from "../../dist/shared/tooling/exec.js";

export async function assertTrackedRootExit() {
  const argv = [process.execPath, "-e", "process.exit(7)"];
  const ordinary = await runTrackedAsync(argv, { timeout: 10_000 });
  assert.equal(ordinary.error, undefined);
  assert.equal(ordinary.status, 7);

  if (process.platform !== "win32") return;

  // Isolate the fault injection from the shared build; only the subprocess
  // helper is synthetic. The production runner still receives actual IPC.
  const fixture = await mkdtemp(join(tmpdir(), "audit-tools-helper-exit-"));
  try {
    await writeFile(join(fixture, "package.json"), '{"type":"module"}');
    for (const name of ["paths.js", ...["exec", "ownedProcessLifecycle", "resolveExecutable", "windowsOwnedJob"].map((name) => `tooling/${name}.js`)]) {
      const destination = join(fixture, "src/shared", name);
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(new URL(`../../dist/shared/${name}`, import.meta.url), destination);
    }
    const helper = join(fixture, "dist/shared/tooling/windowsOwnedJob.js");
    await mkdir(dirname(helper), { recursive: true });
    await writeFile(helper, `
process.on("message", () => {
  process.send({ type: "started", pid: process.pid }, () => process.exit(0));
});
process.send({ type: "ready" });
`);
    const { runTrackedAsync: runWithBrokenHelper } = await import(pathToFileURL(join(fixture, "src/shared/tooling/exec.js")).href);
    const result = await runWithBrokenHelper(argv, { timeout: 10_000 });
    assert.equal(result.started, true);
    assert.equal(result.status, null);
    assert.equal(result.signal, null);
    assert.match(result.error?.message ?? "", /without reporting the command exit/);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
}
