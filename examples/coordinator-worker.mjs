// Public, scripted demonstration of transport and reconciliation. Deliberately
// refuse unfamiliar inputs. Never use this transcript to measure a model.
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

const example = JSON.parse(readFileSync(new URL('./coordinator.json', import.meta.url), 'utf8'));
const [{ path, text }] = example.files;
const expectedFiles = [{ index: 0, path, lines: 3, spans: [[1, 3, text]] }];
const job = JSON.parse(readFileSync(0, 'utf8'));
const question = 'What happens when a positive count exceeds the number of entries?';
const claim = 'Requesting zero entries from a nonempty array returns the entire array.';

function respond() {
  const { phase, task, files, settings } = job;
  if (!isDeepStrictEqual({ task, files, settings }, { ...example, files: expectedFiles })) {
    return { error: 'Only examples/coordinator.json is supported' };
  }
  if (job.question === question) {
    if (phase === 'read') return { caseParagraphs: [0], text: 'Two items, count 3 => `slice(-count)` clamps the start to 0 and returns both. [recent.js:1-3]' };
    if (phase === 'check') return { caseParagraphs: [0], text: 'A `slice` start before the array => all available items in order. [recent.js:2]' };
    return { facts: [{
      read: 0, check: 0, answers: true, impact: 'holds',
      conclusion: 'Oversized positive counts => the expected full array. The zero-count issue still stands.',
    }], leads: [] };
  }
  if (phase === 'read') return {
    text: 'For [1, 2] with count 1 => `items.slice(-count)` copies [2]. With zero, -0 starts at 0 and copies both. [recent.js:1-3]',
  };
  if (phase === 'check') return {
    text: 'Zero requires an empty array => `slice(-count)` instead copies the full input from index zero. Positive counts select the trailing items. [recent.js:1-3]',
  };
  return {
    facts: [{
      read: 0, check: 0, lines: [[1, 3]], slots: [[0, job.checklist.count - 1]],
      conclusion: 'Negating count for slice => a suffix for positive counts and the entire array at zero.',
      finding: claim,
    }],
    leads: [{ cases: [question] }],
  };
}

process.stdout.write(JSON.stringify({
  requestId: job.requestId, ...respond(), usage: { inputTokens: 0, outputTokens: 0 },
}));
