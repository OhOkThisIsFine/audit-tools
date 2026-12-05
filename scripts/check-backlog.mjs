#!/usr/bin/env node
// sites-pinned: none - Test-suite reduction removed the bound test.
// One corpus load and grammar, independent refusal policies. Standalone
// diagnostic/baseline CLIs retain their existing APIs; release/commit use this draw.
import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { trackedRepositoryPaths } from './shared/tracked-repository-paths.mjs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { guardArgv } from './shared/argvGuard.mjs';
import { parseBacklogDocument, findEntryBoundaryDamage, renderEntryBoundaryDamage } from './shared/backlog-entry-grammar.mjs';
import { evaluateBacklog, normalizeBaseline, headText } from './check-backlog-budget.mjs';
import { findStatusMarkers, formatStatusMarkerViolation } from './check-backlog-status-tokens.mjs';
import { findLineNumberCitations, formatLineCitationViolation } from './check-backlog-line-numbers.mjs';

/** Read each Markdown source exactly once; IO errors must propagate. */
export function loadBacklogCorpus(root, readText = (path) => readFileSync(path, 'utf8')) {
  const directory = join(root, 'docs', 'backlog');
  return readdirSync(directory).filter((name) => name.endsWith('.md')).sort().map((file) => {
    const text = readText(join(directory, file));
    return { file, text, document: parseBacklogDocument(text) };
  });
}

/** Keep full-text status/citation policies separate from entry-based policies. */
export function evaluateBacklogCorpus(files, baseline, { writeTime = false } = {}) {
  const corpus = files.map((source) => ({ ...source, document: source.document ?? parseBacklogDocument(source.text) }));
  const diagnostics = [];
  if (!writeTime) {
    const budget = evaluateBacklog(corpus, baseline);
    for (const message of budget.violations) diagnostics.push({ check: 'budget/property', message });
    for (const source of corpus) {
      const document = source.document;
      const damaged = findEntryBoundaryDamage(source.text, document.lines);
      if (damaged.length) diagnostics.push({ check: 'entry-boundary', message: renderEntryBoundaryDamage(damaged, `docs/backlog/${source.file}`) });
      for (const hit of findStatusMarkers(source.text, document.lines)) diagnostics.push({
        check: 'status', message: formatStatusMarkerViolation(source.file, hit),
      });
    }
  }
  for (const source of corpus) {
    for (const hit of findLineNumberCitations(source.text, source.document.lines)) diagnostics.push({
      check: 'line-citation', message: formatLineCitationViolation(source.file, hit),
    });
  }
  return { diagnostics, files: files.length };
}

export function runBacklogCheck(root, { writeTime = false } = {}) {
  if (writeTime) return evaluateBacklogCorpus(loadBacklogCorpus(root), normalizeBaseline(null), { writeTime });
  // Commit-time diagnostics describe the same index the staged gate certified.
  const indexed = new Set(trackedRepositoryPaths(root));
  const fromIndex = (path) => execFileSync('git', ['show', ':' + path], {
    cwd: root, encoding: 'utf8', windowsHide: true,
  });
  const prefix = 'docs/backlog/';
  const files = [...indexed].filter((path) => /^docs\/backlog\/[^/]+\.md$/u.test(path)).sort().map((path) => {
    const file = path.slice(prefix.length);
    return { file, text: fromIndex(path), previousText: headText(file, root) };
  });
  const baselinePath = prefix + '.size-baseline.json';
  const baseline = normalizeBaseline(indexed.has(baselinePath) ? JSON.parse(fromIndex(baselinePath)) : null);
  return evaluateBacklogCorpus(files, baseline);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = guardArgv(process.argv.slice(2), {
    name: 'check-backlog', usage: 'node scripts/check-backlog.mjs [--root <path>] [--write-time]',
    values: ['--root'], flags: ['--write-time'],
  });
  const root = resolve(args.get('--root') ?? join(import.meta.dirname, '..'));
  try {
    const result = runBacklogCheck(root, { writeTime: args.has('--write-time') });
    if (args.has('--write-time')) console.log('[backlog:budget/property] deferred to commit; the baseline is unchanged');
    if (result.diagnostics.length) {
      console.error(result.diagnostics.map(({ check, message }) => `[backlog:${check}] ${message}`).join('\n\n'));
      process.exitCode = 1;
    } else console.log(`✓ backlog: ${result.files} file(s) satisfy ${args.has('--write-time') ? 'line' : 'budget/property, entry-boundary, status and line'} checks`);
  } catch (error) {
    console.error(`[backlog:source] ${/** @type {Error} */ (error).message}`);
    process.exitCode = 1;
  }
}
