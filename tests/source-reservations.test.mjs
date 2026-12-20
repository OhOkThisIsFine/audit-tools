import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openSession } from '../src/coordinator/session.mjs';

const files = ['a.py', 'b.py'].map(path => ({ path, text: 'one = 1' }));
const question = 'What value does b.py expose?';
const lead = { cases: [question], paths: ['b.py'] };
const reading = ({ requestId, focus }) => ({ requestId, text: 'Reading `one` => 1. [' + focus + ':1]' });

async function awaitingAssessment(t, { version = undefined, readerLead = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'source reservations '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'journal');
  let session = await openSession(dir, { task: 'Check the two constants.', files });
  if (version) {
    const path = join(dir, 'snapshot.json');
    const { frozen } = JSON.parse(readFileSync(path, 'utf8'));
    frozen.version = version;
    const hash = createHash('sha256').update(JSON.stringify(frozen)).digest('hex');
    writeFileSync(path, JSON.stringify({ frozen, hash }));
    session = await openSession(dir);
  }
  const first = reading(session.next());
  session.submit(readerLead ? { ...first, leads: [lead] } : first);
  session.submit(reading(session.next()));
  return { dir, session };
}

function decide(session, { requestId, lines, checklist, raised } = session.next()) {
  session.submit({
    requestId, leads: raised ? [] : [lead],
    facts: [{ read: 0, check: 0, lines, slots: [[0, checklist.count - 1]],
      conclusion: 'Importing the first module => its binding is 1.' }],
  });
}

test('a single reservation protects both source roles even after its marker retires', async t => {
  const { dir, session } = await awaitingAssessment(t);
  const [assessor, reader] = session.claim(2).requests;
  decide(session, assessor);
  assert.deepEqual(session.next(reader.requestId), reader);
  const resumed = await openSession(dir);
  assert.deepEqual(resumed.next(reader.requestId), reader);
  resumed.submit(reading(reader));
  // Recovery must remember that b.py was busy when a.py raised its question.
  const replay = await openSession(dir);
  assert.deepEqual(replay.report(), resumed.report());
  const [peer, first, second] = replay.claim(3).requests;
  assert.deepEqual([peer.focus, peer.phase, peer.question], ['b.py', 'check', '']);
  assert.deepEqual([first.question, second.question], [question, question]);
  assert.equal(replay.progress().pending, 2);
});

test('a stale assessor cannot attach a reader question to a newly reserved file', async t => {
  const { dir, session } = await awaitingAssessment(t, { readerLead: true });
  const stale = await openSession(dir);
  const [assessor, reader] = session.claim(2).requests;
  assert.deepEqual(assessor.raised, [question]);
  assert.throws(() => decide(stale), /reservations changed/);
  decide(session, assessor);
  const replay = await openSession(dir);
  assert.deepEqual(replay.next(reader.requestId), reader);
  assert.equal(replay.progress().pending, 2);
});

test('a combined assignment retires an unreserved preview and replays both new packets', async t => {
  const { dir, session } = await awaitingAssessment(t);
  const { requestId } = session.next();
  session.submit({ requestId, ask: 'Is this an import?' });
  const preview = session.next();
  assert.equal(preview.focus, 'b.py');
  session.answer({ requestId, answer: 'Private clarification for the first assessor.' });
  decide(session);
  assert.throws(() => session.submit(reading(preview)), /Stale/);
  const { requests } = session.claim(2);
  assert.deepEqual(requests.map(p => p.phase), ['read', 'check']);
  const replay = await openSession(dir);
  assert.throws(() => replay.next(preview.requestId), /Stale/);
  for (const packet of requests) {
    assert.equal(packet.focus, 'b.py');
    assert.equal(packet.alongside, true);
    assert.equal(packet.question, question);
    assert.ok(!('remaining' in packet));
    assert.doesNotMatch(JSON.stringify(packet), /Private clarification|Importing the first module/);
    assert.deepEqual(replay.next(packet.requestId), packet);
  }
});

for (const [action, attempt] of Object.entries({
  'asked for clarification': { ask: 'Is this public?' },
  'requested more source': { need: ['a.py'] },
  'failed': { error: 'Worker failed' },
  'submitted an account': { text: 'Reading `one` => 1. [b.py:1]' },
})) {
  test('the investigation stays separate if a source reader already ' + action, async t => {
    const { dir, session } = await awaitingAssessment(t);
    const [assessor, { requestId }] = session.claim(2).requests;
    session.submit({ requestId, ...attempt });
    if ('ask' in attempt) session.answer({ requestId, answer: 'Public binding.' });
    decide(session, assessor);
    const replay = await openSession(dir);
    assert.deepEqual(replay.report(), session.report());
    assert.equal(replay.progress().pending, 2);
    const [source, peer] = replay.claim(2).requests;
    assert.equal(source.focus, 'b.py');
    assert.equal(source.question, '');
    if ('ask' in attempt) {
      assert.equal(source.clarifications[0].answer, 'Public binding.');
      assert.ok(!('clarifications' in peer));
    }
    if ('need' in attempt) {
      assert.deepEqual(source.files.map(f => f.path), ['b.py', 'a.py']);
      assert.deepEqual(peer.files.map(f => f.path), ['b.py']);
    }
  });
}

test('v13 journals keep separate packets for an untouched file and a new investigation', async t => {
  const { dir, session } = await awaitingAssessment(t, { version: 13 });
  decide(session);
  const { requests } = session.claim(4);
  assert.deepEqual(requests.map(p => p.question), ['', '', question, question]);
  const replay = await openSession(dir);
  for (const packet of requests) assert.deepEqual(replay.next(packet.requestId), packet);
});
