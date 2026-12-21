import { citationPairs } from './pairing.mjs';
import { connectionAnchors } from './anchors.mjs';
import { onlyFields, requireValue } from './evidence.mjs';
import { reviewerView, reviewGuide } from './view.mjs';
import { compileReply } from './compile.mjs';

// The upper quartile of the 365 pending test inventories in the December
// agent-dispatch measurement. A larger file always keeps its own assignment.
const groupSize = 1765;
const isTest = path => /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[^/]+$/.test(path);

// Only intact initial assignments participate. One common implementation
// must witness the entire group. A chain of pairwise links is insufficient.
export function testGroups(untouched) {
  const choices = new Map();
  for (const work of untouched) {
    if (!isTest(work.focus) || work.units.length >= groupSize) continue;
    const targets = new Set(work.units.filter(u => u.kind === 'interaction' && !isTest(u.target))
      .map(u => u.target));
    for (const target of targets) {
      if (!choices.has(target)) choices.set(target, []);
      choices.get(target).push(work);
    }
  }
  const groups = new WeakMap();
  const bySize = (a, b) => a.units.length - b.units.length;
  // Prefer the most widely shared targets, breaking ties in inventory order.
  for (const files of [...choices.values()].sort((a, b) => b.length - a.length)) {
    let group = [], size = 0;
    function finish() {
      if (group.length < 2) return;
      for (const work of group) {
        groups.set(work, group);
        // A later follow-up must never replace one member behind a live ID.
        untouched.delete(work);
      }
    }
    for (const work of files.sort(bySize)) {
      if (!untouched.has(work)) continue;
      if (size + work.units.length > groupSize) {
        finish();
        group = [];
        size = 0;
      }
      group.push(work);
      size += work.units.length;
    }
    finish();
  }
  return groups;
}

// Share only the source display and lookup channel of one role. Keep local
// paragraph and slot numbers, questions and supplemental inventories separate.
export function testPacket(requestId, members, dependencies) {
  const tests = [];
  const sources = new Map();
  for (const member of members) {
    const { files, task, settings, phase, instructions, catalog, excerpts, ...part } = member;
    for (const file of files) sources.set(file.path, file);
    if (phase === 'assess') part.pairs = citationPairs(member);
    else part.anchors = connectionAnchors(member, dependencies);
    tests.push(part);
  }
  const { phase, focus, task, settings, catalog, instructions } = members[0];
  const comparing = phase === 'assess';
  // Ask the existing window planner for the union of all account citations
  // and mandatory files. No shared file is inserted twice.
  const packet = reviewerView({ requestId, task, settings, phase, focus, instructions,
    files: [...sources.values()],
    excerpts: members.flatMap(m => m.excerpts).filter(e => !sources.has(e.path)),
    ...(comparing ? { read: tests.flatMap(t => t.read), check: tests.flatMap(t => t.check),
      assigned: tests.map(t => t.focus), raisedPaths: tests.flatMap(t => t.raisedPaths ?? []) } : { catalog }),
  });
  if (comparing) {
    packet.read = [];
    packet.check = [];
    delete packet.assigned;
    delete packet.raisedPaths;
  }
  packet.tests = tests;
  packet.instructions += '\nReview every test file separately. Respond once with {requestId,tests:[{focus,...},...]} in the given order. Each item uses its own paragraph and slot numbers and exact focus path. Use the shared file indexes for citations. Ask for clarification at the top level.';
  packet.guide = reviewGuide(packet);
  return packet;
}

export function compileDraft(packet, draft) {
  if (!packet.tests || draft?.tests === undefined &&
      (draft?.ask !== undefined || draft?.need !== undefined || draft?.error !== undefined)) {
    return compileReply(packet, draft);
  }
  onlyFields(draft, ['requestId', 'tests', 'usage']);
  requireValue(Array.isArray(draft.tests) && draft.tests.length === packet.tests.length,
    'Expected one reply per test file');
  const tests = packet.tests.map(({ focus }, index) => {
    const row = draft.tests[index];
    requireValue(row?.focus === focus && !('requestId' in row || 'usage' in row || 'ask' in row || 'need' in row),
      'Expected test reply for ' + focus + ' without per-file requestId, usage, ask or need');
    const { focus: path, ...fields } = row;
    const compiled = compileReply(packet, { ...fields, requestId: packet.requestId });
    delete compiled.requestId;
    return { focus: path, ...compiled };
  });
  return { ...draft, tests };
}

// Use the same per-test shape for local previews and the trusted host.
export function previewTests(packet, draft, inspect) {
  if (!draft.tests) return inspect(packet, draft, 0);
  const tests = [];
  for (const [i, part] of packet.tests.entries()) {
    const remaining = inspect({ ...part, files: packet.files, phase: packet.phase, excerpts: [] }, draft.tests[i], i);
    if (remaining) tests.push({ focus: part.focus, ...remaining });
  }
  if (tests.length) return { tests };
}
