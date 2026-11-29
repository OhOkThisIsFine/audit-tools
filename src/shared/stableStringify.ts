/**
 * The single deterministic JSON serializer for content hashing across the
 * codebase (INV-CK-2 / content-key-seam-fail-2). Object keys are sorted, so two
 * structurally-equal values with differently-ordered keys serialize identically.
 * Top-level `undefined`, array holes, and undefined array items become `null`;
 * undefined object values are omitted.
 *
 * There must be exactly ONE such serializer — never write a second. Both the
 * artifact-freshness metadata hash (`src/shared/artifactFreshness.ts`,
 * which re-exports this) and the content-key seam (`src/shared/contentKey.ts`)
 * route through this function.
 */
import { compareCodeUnits } from "./compareCodeUnits.js";

export function stableStringify(value: unknown): string {
  if (value === undefined) {
    return "null";
  }
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const slots = Array.from({ length: value.length }, (_, index) => stableStringify(value[index] ?? null));
    return `[${slots.join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => compareCodeUnits(a, b));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
}
