// sites-pinned: none - Test-suite reduction removed the bound test.
import { createReadStream } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { hashContent, hashContentStream, toPosixPath } from "audit-tools/shared";
import { join, relative, resolve } from "node:path";
import type { RepoManifest } from "../types.js";
import { ambiguousLanguageHint, buildRepoManifest, type InventoryInputFile } from "./fileInventory.js";
import { hashTextIdentity } from "../../shared/hash.js";
import { isBinaryArtifact, normalizeExtractorPath } from "./pathPatterns.js";

export interface IntakeOptions {
  root: string;
  /**
   * The manifest's name. A run reads a frozen snapshot whose directory name is
   * not the repository's, so the caller names the manifest after the LIVE root;
   * defaults to the basename of `root`.
   */
  name?: string;
  ignore?: string[];
  hash_files?: boolean;
  /** Maximum buffered hashing size; larger files are stream-hashed. */
  max_file_size_bytes?: number;
}

const DEFAULT_IGNORES = [
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".artifacts",
  ".audit-tools",
  ".audit-code/install",
  ".agent",
  ".claude",
  "coverage",
];

/**
 * True when intake skips `relativePath` — its default set plus `extra` (the
 * repository's `.auditorignore` rules). The one rule a frozen copy of a non-git
 * root (`runSnapshot.ts`) uses to decide what it links instead of copying, so
 * the copy and the walk can never disagree about what intake reads.
 */
export function isIntakeIgnored(relativePath: string, extra: readonly string[] = []): boolean {
  return shouldIgnore(relativePath, posixIgnores(extra));
}

/** The default ignores plus `extra`, each in posix form (the form `shouldIgnore` reads). */
function posixIgnores(extra: readonly string[]): string[] {
  return [...DEFAULT_IGNORES, ...extra].map(toPosixPath);
}

/** `ignores` must be in posix form already (see {@link posixIgnores}). */
function shouldIgnore(relativePath: string, ignores: string[]): boolean {
  const normalized = toPosixPath(relativePath);
  return ignores.some((value) => {
    return (
      normalized === value ||
      normalized.startsWith(`${value}/`) ||
      normalized.includes(`/${value}/`) ||
      normalized.endsWith(`/${value}`)
    );
  });
}

interface WalkContext {
  root: string;
  ignores: string[];
  hashFiles: boolean;
  maxFileSizeBytes: number;
}

// sites-pinned: none - Test-suite reduction removed the bound test.
async function readLanguageHint(path: string, absolutePath: string, buffered?: Buffer) {
  if (!/\.(?:php|rs)$/iu.test(path)) return undefined;
  const limit = 2048;
  if (buffered) return ambiguousLanguageHint(path, buffered.subarray(0, limit));
  const handle = await open(absolutePath, "r").catch(() => undefined);
  if (!handle) return undefined;
  try {
    const head = Buffer.alloc(limit);
    const { bytesRead } = await handle.read(head, 0, limit, 0);
    return ambiguousLanguageHint(path, head.subarray(0, bytesRead));
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

async function walk(
  ctx: WalkContext,
  current: string,
  results: InventoryInputFile[],
): Promise<void> {
  let entries;
  try {
    entries = await readdir(current, { withFileTypes: true });
  } catch (err) {
    console.warn(
      `[fsIntake] skipping unreadable directory: ${current} (${(err as Error).message})`,
    );
    return;
  }

  for (const entry of entries) {
    const absolutePath = join(current, entry.name);
    const relativePath = toPosixPath(relative(ctx.root, absolutePath));
    if (!relativePath || shouldIgnore(relativePath, ctx.ignores)) {
      continue;
    }

    if (entry.isDirectory()) {
      await walk(ctx, absolutePath, results);
      continue;
    }

    if (!entry.isFile()) {
      continue;
    }

    let info;
    try {
      info = await stat(absolutePath);
    } catch (err) {
      console.warn(
        `[fsIntake] skipping unreadable file: ${relativePath} (${(err as Error).message})`,
      );
      continue;
    }

    // sites-pinned: none - Test-suite reduction removed the bound test.
    let fingerprints: Pick<InventoryInputFile, "hash" | "normalized_hash"> = {};
    let buffered: Buffer | undefined;
    if (ctx.hashFiles) {
      const source = info.size <= ctx.maxFileSizeBytes
        ? await readFile(absolutePath) : createReadStream(absolutePath);
      buffered = Buffer.isBuffer(source) ? source : undefined;
      const binary = isBinaryArtifact(normalizeExtractorPath(relativePath));
      fingerprints = binary
        ? { hash: Buffer.isBuffer(source) ? hashContent(source) : await hashContentStream(source) }
        : await hashTextIdentity(source);
    }
    const language_hint = await readLanguageHint(relativePath, absolutePath, buffered);
    results.push({ path: relativePath, size_bytes: info.size, ...fingerprints, language_hint });
  }
}

export async function buildRepoManifestFromFs(
  options: IntakeOptions,
): Promise<RepoManifest> {
  const root = resolve(options.root);
  const files: InventoryInputFile[] = [];

  const ctx: WalkContext = {
    root,
    ignores: posixIgnores(options.ignore ?? []),
    hashFiles: options.hash_files ?? false,
    maxFileSizeBytes: options.max_file_size_bytes ?? 1024 * 1024,
  };
  await walk(ctx, root, files);
  return buildRepoManifest(options.name ?? root.split(/[\\/]/).pop() ?? "repo", files);
}
