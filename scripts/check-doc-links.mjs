#!/usr/bin/env node
// Relative-link resolution gate for tracked markdown.
//
// A dead relative link is the one doc defect that is fully mechanical: the target
// either resolves on disk or it does not, with no judgment involved. It had
// recurred on three separate dates before this gate existed, and three of the
// links in the last occurrence were created by that same run's own doc moves —
// a mover fixes the file it moved and cannot see the inbound links elsewhere.
//
// Enumerates GIT-TRACKED files, exactly like check-doc-manifest.mjs: an untracked
// scratch file is not a project doc, and a fresh CI clone must see the same set a
// local run does.
//
// That "local must equal CI" rule binds the link TARGETS too, and it did not at
// first: `existsSync` answers about the machine running the gate, so a link into
// a GITIGNORED path (`.audit-code/install/…`, written by the installer) resolved
// on a developer box that had run the install and 404'd in CI's bare clone —
// green locally, red on main, which is the exact failure this gate exists to stop.
// An ignored target is a build/install artifact by construction: it can never be
// in a clone, so flagging it is guaranteed noise, and skipping it cannot hide a
// real break because a real repo doc is tracked and therefore never ignored.
//
// Three defect classes, reported separately because their fixes differ:
//   missing        — no tracked target resolves at that worktree path
//   line-suffixed  — `path/file.ts:1946`; the FILE exists but a line suffix can
//                    never resolve as a path. Line numbers drift, so the standing
//                    citation policy is to point at a symbol instead.
//   case-mismatch  — resolves only case-insensitively. Green on Windows/macOS,
//                    dead on a case-sensitive Linux CI checkout.

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve, relative, sep } from "node:path";
import { isGeneratedRender } from "./shared/generated-renders.mjs";
import { trackedRepositoryPaths } from "./shared/tracked-repository-paths.mjs";
import { markdownFenceFilter } from "./shared/markdownFenceFilter.mjs";
import { compareCodeUnits, isScriptEntry, resolveWithinRoot } from './shared/primitives.mjs';

const root = resolve(process.argv[2] ?? process.cwd());

/** Exact index names and the directories implied by their prefixes. */
function linkIndex() {
  const files = new Set(trackedRepositoryPaths(root));
  const dirs = new Set([""]);
  for (const file of files) {
    let dir = file;
    while (dir.includes("/")) {
      dir = dir.slice(0, dir.lastIndexOf("/"));
      if (dirs.has(dir)) break;
      dirs.add(dir);
    }
  }
  const folded = new Map();
  for (const paths of [files, dirs]) {
    for (const path of paths) folded.set(path.toLowerCase(), path);
  }
  const markdown = [...files].filter((file) => file.endsWith(".md") && !isGeneratedRender(file));
  return { files, dirs, folded, markdown };
}

function repoPath(absolute) {
  return resolveWithinRoot(root, absolute) === null ? null : relative(root, absolute).split(sep).join("/");
}

// Inline links `[text](target)` and reference definitions `[label]: target`.
// The target group deliberately stops at whitespace so a `(path "title")` form
// yields the path alone.
const INLINE_LINK = /\[[^\]]*\]\(\s*<?([^)<>\s]+)>?(?:\s+"[^"]*")?\s*\)/g;
const REFERENCE_DEF = /^[ \t]{0,3}\[[^\]]+\]:[ \t]+<?([^\s<>]+)>?/gm;

/**
 * Blank out code — fenced blocks and inline spans — before links are extracted.
 *
 * A `[text](path)` written inside backticks is a SYNTAX EXAMPLE, not a link.
 * Docs here explain markdown link checking often enough that this matters, and
 * the failure is pure noise: the gate reports a broken link at a line that
 * contains no link, which is the false-RED that teaches a reader to distrust a
 * gate whose whole value is being objective.
 *
 * Replacement preserves BOTH length and newlines, so byte offsets — and the
 * line numbers `lineAt` derives from them — stay exact.
 */
export function maskCode(source) {
  const blank = (m) => m.replace(/[^\n]/g, " ");
  const isFenceLine = markdownFenceFilter({ allowIndented: false });
  return source.split(/(\r?\n)/)
    .map((line, index) => index % 2 === 0 && isFenceLine(line) ? blank(line) : line)
    .join("")
    .replace(/(`+)(?:[^`]|(?!\1)`)*\1/g, blank); // inline spans, incl. ``a ` b``
}

/** Targets that are not repo-relative paths and cannot be resolved on disk. */
function isExternal(target) {
  return (
    /^[a-z][a-z0-9+.-]*:/i.test(target) || // http:, https:, mailto:, ftp:, …
    target.startsWith("//") ||
    target.startsWith("#")
  );
}

/** Byte offset → 1-indexed line, so a finding is clickable. */
function lineAt(source, index) {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i += 1) {
    if (source[i] === "\n") line += 1;
  }
  return line;
}

/**
 * First inexact component of an otherwise resolvable path. Walk the actual
 * spelling from the root so a mismatched ancestor works on case-sensitive
 * filesystems too. Prefer an exact entry if two siblings differ only by case.
 */
function caseMismatch(path) {
  let dir = root;
  const segments = path.split("/").filter(Boolean);
  let mismatch = null;
  try {
    for (const segment of segments) {
      const names = readdirSync(dir);
      const actual = names.includes(segment) ? segment
        : names.find((name) => name.toLowerCase() === segment.toLowerCase());
      if (actual === undefined) return null;
      if (actual !== segment) mismatch ??= actual;
      dir = join(dir, actual);
    }
    return mismatch;
  } catch {
    return null;
  }
}

/** A tracked file or symlink cannot be replaced by an untracked directory. */
function fileOnDisk(path) {
  return existsSync(path) && lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === false;
}

function classify(sourceFile, target, { files, dirs, folded }) {
  // Strip a fragment, but keep `#` inside an encoded path.
  const hash = target.indexOf("#");
  const pathPart = hash >= 0 ? target.slice(0, hash) : target;
  if (!pathPart) return null; // pure `#anchor`

  let decoded;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    decoded = pathPart;
  }

  const fromDir = dirname(join(root, sourceFile));
  const absolute = resolve(fromDir, decoded);

  const path = repoPath(absolute);
  if (path !== null && (files.has(path) || dirs.has(path))) {
    const actual = caseMismatch(path);
    if (actual) {
      return { kind: "case-mismatch", target, detail: `on-disk name is \`${actual}\`` };
    }
    const present = dirs.has(path)
      ? existsSync(absolute) && statSync(absolute, { throwIfNoEntry: false })?.isDirectory()
      : fileOnDisk(absolute);
    if (present) {
      return null;
    }
    return { kind: "missing", target, detail: "no such file or directory" };
  }

  // `path/file.ts:1946` / `:120-140` — the file resolves, the suffix does not.
  const lineSuffix = decoded.match(/^(.*?):(\d+(?:-\d+)?)$/);
  if (lineSuffix) {
    const bare = resolve(fromDir, lineSuffix[1]);
    const barePath = repoPath(bare);
    if (barePath !== null && files.has(barePath) && fileOnDisk(bare)) {
      return {
        kind: "line-suffixed",
        target,
        detail: `\`${barePath}\` exists, but \`:${lineSuffix[2]}\` cannot resolve as a path — cite a symbol, not a line`,
      };
    }
  }

  const actual = path === null ? undefined : folded.get(path.toLowerCase());
  if (actual !== undefined) {
    return { kind: "case-mismatch", target, detail: `did you mean \`${actual}\`?` };
  }

  // Explicit directory slashes also match directory-only ignore rules when absent.
  const ignorePath = path && decoded.endsWith("/") ? path + "/" : path;
  const detail = path === null ? "no such file or directory" : "no tracked file or directory";
  return { kind: "missing", target, detail, ignorePath };
}

/**
 * Repo-relative paths that git ignores, resolved in ONE batched call — a
 * per-link spawn would cost a process per finding.
 *
 * `git check-ignore` exits 1 when nothing matches, which is a normal answer
 * here, not a failure; and any other fault degrades to "nothing is ignored" so
 * a missing/odd git can never turn this gate green by accident.
 */
function gitIgnored(relatives) {
  if (relatives.length === 0) return new Set();
  try {
    const out = execFileSync("git", ["check-ignore", "-z", "--stdin"], {
      cwd: root,
      input: `${relatives.join("\0")}\0`,
      encoding: "utf8",
      windowsHide: true,
    });
    return new Set(out.split("\0").filter(Boolean));
  } catch (err) {
    // Exit 1 = "none of them are ignored" and carries empty stdout; any other
    // fault also lands here and yields an empty set, i.e. the strict reading.
    const out = typeof /** @type {any} */ (err)?.stdout === "string" ? /** @type {any} */ (err).stdout : "";
    return new Set(out.split("\0").filter(Boolean));
  }
}

/** @param {string[]} [files] */
export function findDeadLinks(files) {
  return scanDeadLinks(linkIndex(), files);
}

function scanDeadLinks(index, files = index.markdown) {
  let findings = [];
  for (const file of files) {
    const absolute = join(root, file);
    if (!existsSync(absolute)) continue; // staged-delete race
    // Offsets are preserved by the mask, so findings still report real lines.
    const source = maskCode(readFileSync(absolute, "utf8"));

    for (const re of [INLINE_LINK, REFERENCE_DEF]) {
      re.lastIndex = 0;
      let match;
      while ((match = re.exec(source))) {
        const target = match[1];
        if (isExternal(target)) continue;
        const verdict = classify(file, target, index);
        if (verdict) {
          findings.push({
            file: file.replace(/\\/g, "/"),
            line: lineAt(source, match.index),
            ...verdict,
          });
        }
      }
    }
  }
  // Only unmatched repository paths can be ignored, whether on disk or not.
  const ignored = gitIgnored(findings.flatMap((f) => f.ignorePath ? [f.ignorePath] : []));
  findings = findings.filter((f) => !f.ignorePath || !ignored.has(f.ignorePath));
  for (const f of findings) delete f.ignorePath; // internal only - never rendered

  findings.sort((a, b) => compareCodeUnits(a.file, b.file) || a.line - b.line);
  return findings;
}

function main() {
  const index = linkIndex();
  const findings = scanDeadLinks(index);
  if (findings.length === 0) {
    const count = index.markdown.length;
    console.log(`✓ doc-links: every relative link in ${count} tracked markdown files resolves`);
    return;
  }

  const byKind = new Map();
  for (const f of findings) byKind.set(f.kind, (byKind.get(f.kind) ?? 0) + 1);
  const summary = [...byKind].map(([k, n]) => `${n} ${k}`).join(", ");

  console.error(`\n✗ doc-links: ${findings.length} unresolvable relative link(s) — ${summary}\n`);
  for (const f of findings) {
    console.error(`  ${f.file}:${f.line}`);
    console.error(`    [${f.kind}] ${f.target}`);
    console.error(`    ${f.detail}`);
  }
  console.error(
    `\nA relative link resolves or it does not — there is no judgment here, which is why this is a gate.\n` +
      `⚠ A GENERATED doc (docs/HANDOFF.md, docs/backlog.md) copies link text from its SOURCE; a link\n` +
      `  correct in docs/backlog/*.md breaks when lifted one directory up. Fix the generator, never the\n` +
      `  generated file — the next regeneration overwrites it.\n`,
  );
  process.exitCode = 1;
}

// sites-pinned: none - Test-suite reduction removed the bound test.
if (isScriptEntry(import.meta.url, process.argv)) {
  main();
}
