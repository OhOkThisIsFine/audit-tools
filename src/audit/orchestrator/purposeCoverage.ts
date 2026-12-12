// sites-pinned: tests/review-replay.test.mjs, tests/purpose-handoff-entry.test.mjs
import { compareCodeUnits } from "../../shared/compareCodeUnits.js";

/** Inclusive, one-based source coordinates in the frozen snapshot. */
export interface SourceRegion {
  path: string;
  start_line: number;
  end_line: number;
}

/** All admitted source, including code the purpose mapper could not place. */
export type SourceInventory = Record<string, string>;

export interface PurposeCoverageClaim {
  owner: string;
  regions: readonly SourceRegion[];
}

export interface PurposeCoverage {
  total_lines: number;
  covered_lines: number;
  total_bytes: number;
  covered_bytes: number;
  uncovered: SourceRegion[];
  multiply_owned: Array<SourceRegion & { owners: string[] }>;
  owner_bytes: Record<string, number>;
}

interface OwnerChange {
  owner: string;
  delta: 1 | -1;
}

/** Extra owner claims beyond the source union. Multiple inspections by
 * one owner count once. This cannot estimate model input or spend. */
export function repeatedOwnerBytes(inspection: Pick<PurposeCoverage, "owner_bytes" | "covered_bytes" | "total_bytes">): number {
  const owners = Object.values(inspection.owner_bytes);
  const claimed = owners.reduce((sum, size) => sum + size, 0);
  const covered = inspection.covered_bytes;
  if (!Number.isSafeInteger(claimed) || claimed < covered || covered > inspection.total_bytes ||
      owners.some(size => size > covered)) throw new Error("Inconsistent inspection totals");
  return claimed - covered;
}

function sourceLineOffsets(source: string): number[] {
  const offsets = [0];
  let start = 0;
  for (let newline = source.indexOf("\n"); newline >= 0; newline = source.indexOf("\n", start)) {
    offsets.push(offsets.at(-1)! + Buffer.byteLength(source.slice(start, newline + 1)));
    start = newline + 1;
  }
  if (start < source.length) offsets.push(offsets.at(-1)! + Buffer.byteLength(source.slice(start)));
  return offsets;
}

/**
 * Count the union of primary spans, or of reported inspection spans when
 * called with inspection claims. This is accounting, not a judgment that a
 * reviewer understood the code. CRLF and LF yield identical UTF-8 byte
 * estimates. Newlines belong to the lines they terminate.
 */
export function measurePurposeCoverage(
  sources: SourceInventory,
  claims: readonly PurposeCoverageClaim[],
): PurposeCoverage {
  const files = new Map(Object.entries(sources).map(([path, source]) => [path, {
    offsets: sourceLineOffsets(source.replaceAll("\r\n", "\n")),
    events: new Map<number, OwnerChange[]>(),
  }]));
  const ownerBytes = new Map<string, number>();
  for (const { owner, regions } of claims) {
    if (!owner.trim()) throw new Error("Purpose coverage requires a nonempty owner");
    if (!ownerBytes.has(owner)) ownerBytes.set(owner, 0);
    for (const { path, start_line: start, end_line: end } of regions) {
      const file = files.get(path);
      if (!file) throw new Error(`Purpose coverage region references unknown source: ${JSON.stringify(path)}`);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
          start < 1 || end < start || end >= file.offsets.length) {
        throw new Error(`Invalid purpose coverage range for ${JSON.stringify(path)}: ${start}-${end}`);
      }
      for (const [line, delta] of [[start, 1], [end + 1, -1]] as const) {
        const changes = file.events.get(line);
        if (changes) changes.push({ owner, delta });
        else file.events.set(line, [{ owner, delta }]);
      }
    }
  }

  const result: PurposeCoverage = {
    total_lines: 0, covered_lines: 0, total_bytes: 0, covered_bytes: 0,
    uncovered: [], multiply_owned: [], owner_bytes: {},
  };
  for (const path of [...files.keys()].sort(compareCodeUnits)) {
    const { offsets, events } = files.get(path)!;
    result.total_lines += offsets.length - 1;
    result.total_bytes += offsets.at(-1)!;
    const boundaries = [...new Set([1, ...events.keys(), offsets.length])].sort((a, b) => a - b);
    const active = new Map<string, number>();
    for (let i = 0; i + 1 < boundaries.length; i++) {
      const start_line = boundaries[i];
      const end_line = boundaries[i + 1] - 1;
      for (const { owner, delta } of events.get(start_line) ?? []) {
        const count = (active.get(owner) ?? 0) + delta;
        if (count) active.set(owner, count);
        else active.delete(owner);
      }
      if (active.size === 0) {
        result.uncovered.push({ path, start_line, end_line });
        continue;
      }
      const bytes = offsets[end_line] - offsets[start_line - 1];
      result.covered_lines += end_line - start_line + 1;
      result.covered_bytes += bytes;
      for (const owner of active.keys()) ownerBytes.set(owner, ownerBytes.get(owner)! + bytes);
      if (active.size > 1) {
        const owners = [...active.keys()].sort(compareCodeUnits);
        const previous = result.multiply_owned.at(-1);
        if (previous?.path === path && previous.end_line + 1 === start_line &&
            previous.owners.length === owners.length &&
            previous.owners.every((owner, index) => owner === owners[index])) {
          previous.end_line = end_line;
        } else {
          result.multiply_owned.push({ path, start_line, end_line, owners });
        }
      }
    }
  }
  result.owner_bytes = Object.fromEntries([...ownerBytes.keys()].sort(compareCodeUnits)
    .map(owner => [owner, ownerBytes.get(owner)!]));
  return result;
}
