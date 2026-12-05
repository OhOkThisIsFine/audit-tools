// sites-pinned: none - Test-suite reduction removed the bound test.
// Pre-render readiness checks for the end-of-sprint hand-back — ONE definition,
// two consumers: `scripts/render-closeout.mjs` refuses to render while any is
// outstanding, and `.claude/hooks/closeout-challenge-gate.mjs` keeps them as its
// Stop-time backstop.
//
// WHY THE RENDERER GOT THEM TOO. The challenge is a Stop hook, so it can only
// speak AFTER a report exists. The observed loop was therefore: render → gate
// challenges on mechanical evidence → agent fixes it → RE-render. The second
// render is pure waste, and the first report is a document that was wrong when
// it was written. Moving the deterministic half of the evidence in front of the
// render collapses that loop: the agent fixes first and renders once.
//
// WHAT LIVES HERE, AND WHAT DELIBERATELY DOES NOT. Only checks that are pure
// functions of the tree, so the renderer — which has no session registry and no
// dirt baseline — can evaluate them identically to the gate. Uncommitted work
// and unpushed commits stay gate-only ON PURPOSE: distinguishing this session's
// dirt from a concurrent session's needs the baseline captured at SessionStart,
// and refusing to render over a sibling's untracked file would be a false red —
// the corrosive kind, because the fix is to touch work that is not yours.

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hostMemoryDir } from './hostMemoryDir.mjs';
import { readSuiteGreenStamp, suiteQualificationVerdict } from './suiteGreenStamp.mjs';
import { worktreeTrees } from './worktree-tree.mjs';

/**
 * Deterministic, session-independent reasons a hand-back is not ready.
 *
 * Every check FAILS OPEN: a missing generator, an absent memory store, or a
 * spawn fault yields no finding. A readiness check that cannot see its evidence
 * must not assert a problem — a false red here blocks a correct hand-back.
 *
 * @param {string} root repository root
 * @returns {string[]} human-readable findings; empty means ready
 */
export function closeoutReadinessFindings(root) {
  const findings = [];

  // The generator checks both the generated roadmap and hand-written HANDOFF
  // content. Only a completed failure can supply a blocking diagnosis.
  try {
    const script = join(root, 'scripts', 'shared', 'generate-handoff-roadmap.mjs');
    if (existsSync(script)) {
      const r = spawnSync(process.execPath, [script, '--check'], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15_000,
        windowsHide: true,
      });
      if (!r.error && !r.signal && typeof r.status === 'number' && r.status !== 0) {
        const diagnostic = r.stderr.trim() || r.stdout.trim();
        findings.push(
          'generate-handoff-roadmap --check failed: ' +
            (diagnostic.length > 2_000 ? `${diagnostic.slice(0, 2_000)}…`
              : diagnostic || `exit status ${r.status}`),
        );
      }
    }
  } catch {
    /* spawn fault → fail open */
  }

  // The full-suite green must bind to the tree being handed off. This check
  // used to live only in the Stop gate (P48, `15e45d76`), which could speak
  // only AFTER a render existed — the double-generation loop this module's
  // header describes. It is a pure function of the tree, so it belongs here:
  // a stale stamp refuses the FIRST render, and the gate keeps it as backstop.
  try {
    // Evidence-bound: with no worktree tree identity (not a repository, no
    // commits, git fault) neither half can assert anything — fail open, per
    // this module's rule. With an identity, a MISSING stamp is itself the
    // meaningful absence.
    const current = worktreeTrees(root);
    if (current?.tree) {
      // The verdict is the single-sourced one, so this check and the CLI named
      // in .claude/green-mechanism.json cannot disagree — including on the
      // release-bump delta, which is admitted here for the same reason the push
      // gate admits it: the release script rewrites two version values after a
      // green run, and that is the whole difference being handed off.
      const verdict = suiteQualificationVerdict(root, current, { concernsBlock: true });
      if (!verdict.ok) {
        findings.push(
          /no full-suite green stamp exists/.test(verdict.reason)
            ? 'no full-suite green on record for this repo — `npm test` has not passed since the stamp ' +
              'was last cleared. The closeout requires green on the FINAL tree, so run it after your ' +
              'last edit, not before.'
            : `the last full-suite green ran on different content than the tree being handed off ` +
              `(${verdict.reason}, ${readSuiteGreenStamp(root)?.ran_at ?? 'unknown time'}). An edit ` +
              'after a green run is not evidence for the tree you are pushing — re-run `npm test`.',
        );
      }
    }
  } catch {
    /* stamp or tree unreadable → fail open */
  }

  // A memory file that never reached MEMORY.md is invisible to the next
  // session: the index is what loads, not the directory.
  //
  // The store path comes from the ONE derivation (scripts/shared/hostMemoryDir.mjs).
  // This function formerly spelled the slug itself — `replace(/[:\\/]/g, '-')`
  // against check-memory-citations' `replace(/[^a-zA-Z0-9]/g, '-')`. The two
  // agreed on this repository's path (a colon and backslashes are all it carries)
  // and diverged on any path with other punctuation, where the derived directory
  // simply does not exist and the check reads as a clean skip.
  try {
    const memDir = hostMemoryDir({ projectRoot: root });
    const index = readFileSync(join(memDir, 'MEMORY.md'), 'utf8');
    const orphans = readdirSync(memDir)
      .filter((n) => n.endsWith('.md') && n !== 'MEMORY.md')
      .filter((n) => !index.includes(n));
    if (orphans.length > 0) {
      findings.push(
        `${orphans.length} memory file(s) are NOT linked from MEMORY.md — the index is what loads ` +
          `next session, so these are invisible:\n` +
          orphans.slice(0, 8).map((n) => `      ${n}`).join('\n'),
      );
    }
  } catch {
    /* memory store absent on this box → fail open */
  }

  return findings;
}
