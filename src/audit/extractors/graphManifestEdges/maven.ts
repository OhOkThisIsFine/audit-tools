// sites-pinned: tests/audit/graph-manifest-edges.test.ts, tests/audit/graph-edge-cache.test.ts
import { posix } from "node:path";
import type { GraphEdge } from "audit-tools/shared";
import { graphEdge, normalizeGraphPath, resolveManifestRelativeTarget, isMavenPomPath } from "../graphPathUtils.js";

export const MAVEN_MODULE_EDGE_CONFIDENCE = 0.87;

function stripXmlComments(content: string): string {
  return content.replace(/<!--[\s\S]*?-->/g, "");
}

const XML_NAMED_REFERENCES = new Map([
  ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"], ["amp", "&"],
]);

function isXmlCharacter(code: number): boolean {
  return code === 0x9 || code === 0xA || code === 0xD ||
    (code >= 0x20 && code <= 0xD7FF) ||
    (code >= 0xE000 && code <= 0xFFFD) ||
    (code >= 0x10000 && code <= 0x10FFFF);
}

function decodeXmlText(value: string): string | undefined {
  let invalid = false;
  // Match bare ampersands too, so malformed references cannot resolve as paths.
  // Replacement text is never scanned, preserving literal double-encoded text.
  const decoded = value.replace(/&(?:(#x[0-9A-Fa-f]+|#[0-9]+|[A-Za-z]+);)?/g, (match, reference?: string) => {
    if (reference?.startsWith("#")) {
      const hex = reference.startsWith("#x");
      const code = Number.parseInt(reference.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (isXmlCharacter(code)) return String.fromCodePoint(code);
    } else if (reference !== undefined) {
      const named = XML_NAMED_REFERENCES.get(reference);
      if (named !== undefined) return named;
    }
    invalid = true;
    return match;
  });
  return invalid ? undefined : decoded;
}

function mavenModuleSpecifiers(content: string): string[] {
  const specifiers: string[] = [];
  const withoutComments = stripXmlComments(content);
  const modulesPattern = /<modules(?:\s[^>]*)?>([\s\S]*?)<\/modules>/gi;
  let modulesMatch: RegExpExecArray | null;

  while ((modulesMatch = modulesPattern.exec(withoutComments))) {
    const body = modulesMatch[1] ?? "";
    const modulePattern = /<module(?:\s[^>]*)?>([\s\S]*?)<\/module>/gi;
    let moduleMatch: RegExpExecArray | null;
    while ((moduleMatch = modulePattern.exec(body))) {
      const specifier = decodeXmlText(moduleMatch[1] ?? "")?.trim();
      if (specifier) {
        specifiers.push(specifier);
      }
    }
  }

  return specifiers;
}

function resolveMavenModuleReference(
  fromPath: string,
  specifier: string,
  pathLookup: Map<string, string>,
): string | undefined {
  const target = resolveManifestRelativeTarget(fromPath, specifier);
  if (target === undefined) return undefined;
  const normalizedTarget = normalizeGraphPath(target);
  if (normalizedTarget === ".." || normalizedTarget.startsWith("../")) {
    return undefined;
  }

  const direct = pathLookup.get(normalizedTarget.toLowerCase());
  if (direct && isMavenPomPath(direct)) {
    return direct;
  }

  return pathLookup.get(posix.join(normalizedTarget, "pom.xml").toLowerCase());
}

export function extractMavenModuleEdges(
  fromPath: string,
  content: string,
  pathLookup: Map<string, string>,
): GraphEdge[] {
  if (!isMavenPomPath(fromPath)) {
    return [];
  }

  const edges: GraphEdge[] = [];
  for (const specifier of mavenModuleSpecifiers(content)) {
    const target = resolveMavenModuleReference(fromPath, specifier, pathLookup);
    if (!target || target === fromPath) {
      continue;
    }
    edges.push(
      graphEdge({
        from: fromPath,
        to: target,
        kind: "maven-module-link",
        confidence: MAVEN_MODULE_EDGE_CONFIDENCE,
        reason: `Maven module '${specifier}' resolves to module manifest '${target}'.`,
      }),
    );
  }
  return edges;
}
