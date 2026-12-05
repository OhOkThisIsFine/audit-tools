// sites-pinned: none - Test-suite reduction removed the bound test.
import type { RepoManifest } from "../types.js";
import type { FileDisposition, GraphBundle, SurfaceManifest, SurfaceRecord } from "audit-tools/shared";
import { buildBrowserExtensionSurfacesFromGraph } from "./browserExtension.js";
import { buildDispositionMap, isAuditExcludedStatus } from "./disposition.js";
import {
  EXTRACTOR_HEURISTIC_NOTE,
  isBackgroundSurfacePath,
  isNetworkSurfacePath,
  isSurfacePath,
  isTestPath,
  normalizeExtractorPath,
} from "./pathPatterns.js";

/**
 * Detects likely execution surfaces from file paths using the shared extractor
 * heuristics, primarily to seed later audit planning.
 */
export function buildSurfaceManifest(
  repoManifest: RepoManifest,
  disposition?: FileDisposition,
  options: { graphBundle?: GraphBundle } = {},
): SurfaceManifest {
  const surfaces: SurfaceRecord[] = [];
  const seen = new Set<string>();
  const dispositionMap = buildDispositionMap(disposition);

  function addSurface(surface: SurfaceRecord): void {
    const key = `${surface.kind}:${surface.entrypoint}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    surfaces.push(surface);
  }

  for (const file of repoManifest.files) {
    const status = dispositionMap.get(file.path);
    if (status && isAuditExcludedStatus(status)) {
      continue;
    }

    const normalized = normalizeExtractorPath(file.path);
    // A test file exercises a surface; it is never one. Its name carries the
    // surface's tokens (`audit-cli-correctness.test.ts`), so the keyword match
    // alone would make it an entrypoint — and every surface becomes a flow.
    if (isTestPath(normalized)) continue;
    if (isSurfacePath(normalized)) {
      const network = isNetworkSurfacePath(normalized);
      addSurface({
        id: `surface:${file.path}`,
        kind: isBackgroundSurfacePath(normalized) ? "background" : "interface",
        entrypoint: file.path,
        exposure: network ? "network" : "local",
        methods: network ? ["GET", "POST"] : undefined,
        notes: [EXTRACTOR_HEURISTIC_NOTE],
      });
    }
  }

  for (const surface of buildBrowserExtensionSurfacesFromGraph(
    options.graphBundle,
    disposition,
  )) {
    addSurface(surface);
  }

  return { surfaces };
}
