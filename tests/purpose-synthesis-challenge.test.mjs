import assert from 'node:assert/strict';
import test from 'node:test';
import { PurposeSynthesisSchema, synthesisCheckId, validatePurposeSynthesis } from '../dist/audit/orchestrator/purposeSynthesis.js';

const claim = { answer_id: 'lead-answer', finding_id: 'first' };
const location = { path: 'format.js', start_line: 1, end_line: 1 };
const evidence = [{ source: location, establishes: 'An explicit option leaves the value unchanged.' }];
const request = { kind: 'claim_challenge', members: [claim],
  question: 'Does an explicit option leave the value unchanged?', regions: [location] };
const checkId = synthesisCheckId(request);
const decision = { relationships: [], disputes: [], checks: [], unresolved: [] };
const base = {
  submissions: [{ submission_id: claim.answer_id, answer: { findings: [{ finding_id: claim.finding_id,
    kind: 'confirmed_defect', source_refs: [location] }] } }],
  leadAnswerIds: [claim.answer_id], issuedDisputes: [], followupHolds: [], receipts: [],
  sources: { 'format.js': 'return explicit ? value : format(value);\n' },
};
const validate = (proposal, extra = {}) => validatePurposeSynthesis({
  ...base, ...extra, decision: PurposeSynthesisSchema.parse(proposal),
});
const resolve = (disposition, check_ids = [checkId], citations = evidence) => ({
  ...decision, disputes: [{ claim, disposition, evidence: citations, check_ids, rationale: 'The option decides the behavior.' }],
});
const result = (outcome, claim_disposition, items = evidence) => ({ id: checkId, request,
  answer: { answer: 'The option is decisive.', outcome, claim_disposition, evidence: items, inspected: [location] } });

test('a new claim contradiction must be checked independently and cannot be issued twice', () => {
  assert.deepEqual(validate({ ...decision, checks: [request] }).findingHolds, []);
  assert.throws(() => validate(resolve('rejected')), /does not name an issued dispute/);
  assert.throws(() => validate({ ...decision, checks: [request] }, { issuedDisputes: [claim] }), /undisputed/);
  assert.throws(() => validate({ ...decision, checks: [request] }, { leadAnswerIds: [] }), /one lead claim/);
  assert.throws(() => validate({ ...decision, checks: [request, { ...request, question: 'A second wording?' }] }), /already challenged/);
});

test('the exact checked contradiction controls the hold and cannot be silently omitted', () => {
  const receipts = [result('established', 'reject')];
  assert.throws(() => validate(decision, { receipts }), /must disposition/);
  assert.throws(() => validate(resolve('confirmed'), { receipts }), /must match its exact independent check/);
  assert.throws(() => validate(resolve('rejected', []), { receipts }), /must match its exact independent check/);
  assert.throws(() => validate(resolve('rejected', [checkId], []), { receipts }), /insufficient check/);
  assert.throws(() => validate(resolve('rejected'), { receipts: [result('established', 'reject', [])] }), /independently inspected evidence/);
  assert.deepEqual(validate(resolve('rejected'), { receipts }).findingHolds,
    [{ ...claim, disposition: 'rejected', reason: `The option decides the behavior. (independent synthesis check ${checkId})` }]);
  assert.deepEqual(validate(resolve('confirmed'), { receipts: [result('refuted', 'retain')] }).findingHolds, []);
  assert.equal(validate(resolve('unresolved', [checkId], []), {
    receipts: [result('inconclusive', 'unresolved', [])],
  }).findingHolds[0].disposition, 'unresolved');
});

test('an explicitly reopened inconclusive claim admits a distinct check, not a repeat', () => {
  const previous = result('inconclusive', 'unresolved', []);
  const fresh = { ...request, question: 'Which caller reaches the formatting branch?' };
  const proposal = { ...resolve('unresolved', [previous.id], []), checks: [fresh] };
  assert.throws(() => validate(proposal, { receipts: [previous] }), /already challenged/);
  assert.doesNotThrow(() => validate(proposal, { receipts: [previous], reopenedClaims: [claim] }));
  assert.throws(() => validate({ ...proposal, checks: [request] }, { receipts: [previous], reopenedClaims: [claim] }), /already issued/);
  const latest = { ...result('established', 'reject'), id: synthesisCheckId(fresh), request: fresh };
  assert.equal(validate(resolve('rejected', [latest.id]), { receipts: [previous, latest], reopenedClaims: [claim] }).findingHolds[0].disposition, 'rejected');
});

test('source-question polarity never decides the original claim', () => {
  assert.deepEqual(validate(resolve('confirmed'), { receipts: [result('established', 'retain')] }).findingHolds, []);
  assert.equal(validate(resolve('rejected'), { receipts: [result('refuted', 'reject')] }).findingHolds[0].disposition, 'rejected');
  assert.throws(() => validate(resolve('rejected'), { receipts: [result('established')] }), /explicit claim disposition/);
  assert.throws(() => validate(resolve('rejected'), { receipts: [result('inconclusive', 'reject')] }), /leaves the claim unresolved/);
});
