import { nonempty, onlyFields, requireValue } from './evidence.mjs';

// Operator input can settle a premise, never coverage. Group identical
// questions on the same assignment without revealing one account to another.
export function clarifications() {
  const records = new Map();
  const byWork = new WeakMap();

  function ask(work, phase, reply) {
    onlyFields(reply, ['requestId', 'ask', 'usage']);
    requireValue(nonempty(reply.ask), 'Expected a question for the user');
    const question = reply.ask.trim();
    const items = byWork.get(work) ?? [];
    const prior = items.find(item => item.question === question);
    requireValue(!prior?.roles.includes(phase), 'Question already asked in this role');
    return () => {
      if (prior) {
        prior.roles.push(phase);
        prior.origins.push(reply.requestId);
      } else {
        const row = { requestId: reply.requestId, focus: work.focus, question,
          roles: [phase], origins: [reply.requestId], answer: '' };
        items.push(row);
        records.set(reply.requestId, row);
        byWork.set(work, items);
      }
    };
  }

  function prepareAnswer(value) {
    onlyFields(value, ['requestId', 'answer']);
    const row = records.get(value.requestId);
    requireValue(row && !row.answer, 'Unknown or already answered user question');
    requireValue(nonempty(value.answer), 'Expected a user answer');
    return () => { row.answer = value.answer.trim(); };
  }

  function waiting(work, phase) {
    return byWork.get(work)?.some(row => !row.answer && row.roles.includes(phase));
  }

  function context(work, phase) {
    const answers = (byWork.get(work) ?? []).filter(row => row.answer &&
      (phase === 'assess' || row.roles.includes(phase)));
    return answers.length ? { clarifications: answers.map(({ question, answer }) => ({ question, answer })) } : {};
  }

  const history = () => [...records.values()];
  return { ask, prepareAnswer, waiting, context, history, pending: () => history().filter(row => !row.answer) };
}
