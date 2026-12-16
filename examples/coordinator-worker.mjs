// Public, scripted demonstration of transport and reconciliation. Deliberately
// refuse unfamiliar inputs. Never use this transcript to measure a model.
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

const example = JSON.parse(readFileSync(new URL('./coordinator.json', import.meta.url), 'utf8'));
const job = JSON.parse(readFileSync(0, 'utf8'));
const question = 'What happens when a positive count exceeds the number of entries?';
const claim = 'Requesting zero entries from a nonempty array returns the entire array.';

function respond() {
  const { phase, task, files, settings } = job;
  if (!isDeepStrictEqual({ task, files, settings }, example)) return { error: 'Only examples/coordinator.json is supported' };
  if (job.question === question) {
    if (phase === 'read') return { text: 'For two items and count 3 the negative start clamps to 0, returning both. [recent.js:1-3]' };
    if (phase === 'check') return { text: 'A start before the array selects all available items in order. [recent.js:2]' };
    return { facts: [{ read: 0, check: 0, answers: true, conclusion: 'Oversized positive counts preserve all items.' }], leads: [] };
  }
  if (phase === 'read') return {
    text: 'The sole export returns a suffix without changing the array. With [1, 2], count 1 returns [2], but -0 starts at 0 and returns both items. [recent.js:1-3]',
  };
  if (phase === 'check') return {
    text: 'Zero requires an empty array. The exported function passes negative zero to slice, which copies the full input in order. A positive count selects the trailing items. [recent.js:1-3]',
  };
  return {
    facts: [{
      read: 0, check: 0, lines: [[1, 3]], ids: job.units.map(([id]) => id),
      conclusion: 'The only export passes the negated count to slice and returns its result directly. Zero becomes a start of zero.',
      finding: claim,
    }],
    leads: [{ question }],
  };
}

process.stdout.write(JSON.stringify({
  requestId: job.requestId, ...respond(), usage: { inputTokens: 0, outputTokens: 0 },
}));
