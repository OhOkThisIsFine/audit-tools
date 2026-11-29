import { execFileSync } from "node:child_process";

/** Exact repository-relative index names, without Git quoting or whitespace trimming. */
export function trackedRepositoryPaths(root) {
  return execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  }).split("\0").filter(Boolean);
}
