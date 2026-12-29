import { expect, it } from 'vitest';
import type { AgentSessionSnapshot, AgentSessionTurn } from 'steamharness/agent';
import { ConversationTimeline } from '../web/ui/conversation-timeline';
import type { ConversationMessage, ConversationSession, OutputItem, ResolvedInput } from '../web/workflow-types';

const text = (position: number, content: string): OutputItem => ({ id: `agent-session-task-${position}-0`, content, contentType: 'markdown' });
function fixture() {
  const turns: AgentSessionTurn[] = [
    { requestId: 'task', conversationId: 1, prompt: 'Task', mode: 'followUp', status: 'placed', entryId: 1, epoch: 0, items: [] },
    { requestId: 'correction', conversationId: 1, prompt: 'Correction', mode: 'steer', status: 'placed', entryId: 3, startedAt: 20, epoch: 0, items: [] },
  ];
  const agent: AgentSessionSnapshot = { version: 1, ownerId: 'owner', revision: 1, conversationId: 1, foreground: true, backgroundCount: 0, epoch: 0,
    configuration: { version: 0, provider: 'fixture', model: 'fixture', effort: 'off' }, prompt: { hash: 'test', version: 1 }, plan: { version: 0, items: [] },
    tasks: [], history: [], receipts: [], records: [], usage: [], contexts: [], turns, conversations: [{ id: 1, title: 'Main', background: false }] };
  const answer: ConversationMessage = { id: 'answer', role: 'assistant', content: 'Before\nAfter', createdAt: 10, status: 'running',
    sessionRequestId: 'task', items: [text(2, 'Before'), text(4, 'After')] };
  const correction: ConversationMessage = { id: 'steer:correction', role: 'user', status: 'steer', sessionRequestId: 'correction', content: 'Correction', createdAt: 20 };
  const session: ConversationSession = { id: 'chat', title: 'Chat', agent, messages: [{ id: 'input', role: 'user', content: 'Task', createdAt: 10 }, correction, answer] };
  return { session, answer, correction, turns };
}

it('keeps the compaction activity after a steering message on replay', () => {
  const { session, answer } = fixture();
  const compact: OutputItem = { id: 'agent-session-task-4-compaction', content: { type: 'compaction' }, collapsed: true };
  answer.items = [text(2, 'Before'), compact, text(5, 'After')];
  const rows = new ConversationTimeline().project('session', session);
  expect(rows[1].message.items).toEqual([text(2, 'Before')]);
  expect(rows[3].message.items).toEqual([compact, text(5, 'After')]);
  expect(rows[3].message.content).toBe('After');
});

function decision(requestId: string, approved: boolean, instructions: string, precedingOutputItemIds: string[]): ResolvedInput {
  return { requestId, nodeName: 'plan-approval', submittedAt: new Date(100).toISOString(), precedingOutputItemIds,
    values: { decision: approved ? 'approve' : 'decline', instructions },
    request: { requestId, nodeName: 'plan-approval', title: 'Review', metadata: { type: 'agent-plan-approval' }, params: [] } };
}

it('keeps each proposal and its user message separate when execution stops or receipts replay out of order', () => {
  const { session, answer, turns } = fixture();
  session.messages.splice(1, 1);
  const usage = (totalTokens: number) => ({ inputTokens: 0, outputTokens: totalTokens, totalTokens, reasoningTokens: 0,
    cachedInputTokens: 0, cacheCreationTokens: 0, calls: 1, updatedAt: new Date().toISOString() });
  const initial = { ...turns[0], status: 'done' as const, startedAt: 10, endedAt: 30, usage: usage(20) };
  turns.splice(0, 2, initial, { ...initial, requestId: 'task:plan:first', startedAt: 130, endedAt: 150, usage: usage(40) },
    { ...initial, requestId: 'task:plan:second', startedAt: 200, endedAt: 3200, status: 'unanswered', reason: 'aborted', usage: usage(10) });
  const first = decision('first', false, 'Make it shorter.\nKeep the tests.', ['initial']);
  const second = decision('second', true, 'Only edit src.', ['initial', 'revision']);
  answer.runId = 'task'; answer.status = 'aborted'; answer.error = 'Stopped'; answer.durationMs = 3190;
  answer.tokenUsage = { enabled: true, display: true, run: usage(70) };
  answer.items = ['initial', 'revision'].map(id => ({ id, content: id, metadata: { plan: true } }));
  answer.resolvedInputs = [second, first, structuredClone(second)];
  const saved = structuredClone(session);
  const rows = new ConversationTimeline().project('chat', session);
  expect(rows.map(row => row.message.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
  expect(rows.filter(row => row.message.role === 'user').map(row => row.message.content))
    .toEqual(['Task', 'Make it shorter.\nKeep the tests.', 'Please implement the plan.\n\nOnly edit src.']);
  expect(rows.filter(row => row.planHistory).map(row => row.message.items?.map(item => item.content))).toEqual([['initial'], ['revision']]);
  expect(rows.filter(row => row.message.role === 'assistant').map(({message}) => [message.status, message.durationMs, message.tokenUsage?.run.totalTokens]))
    .toEqual([['success', 20, 20], ['success', 20, 40], ['aborted', 3000, 10]]);
  expect(rows.at(-1)?.message).toMatchObject({ id: 'answer', error: 'Stopped', items: [], resolvedInputs: [] });
  expect(new Set(rows.map(row => row.id)).size).toBe(rows.length);
  expect(session).toEqual(saved);
});

it('restores an unanswered plan on submission failure and keeps ordinary question receipts with their own reply', () => {
  const { session, answer } = fixture(); session.messages.splice(1, 1); delete session.agent;
  const question: ResolvedInput = { requestId: 'q', nodeName: 'ask-user', values: { question_1: 'One' }, submittedAt: new Date(1).toISOString() };
  const sent = decision('first', false, 'Try again', ['plan']);
  answer.items = [{id: 'plan', content: 'Original', metadata: { plan: true }}]; answer.resolvedInputs = [question];
  answer.pendingInput = sent.request; answer.submittingInput = sent;
  const timeline = new ConversationTimeline();
  const sending = timeline.project('chat', session);
  expect(sending[1].message.resolvedInputs).toEqual([question]);
  expect(sending[2].message.content).toBe('Try again');
  delete answer.submittingInput; answer.error = 'Not delivered'; answer.status = 'waiting_for_input';
  const failed = timeline.project('chat', session);
  expect(failed).toHaveLength(2); expect(failed[1].message).toBe(answer);
  delete answer.pendingInput; delete answer.error; answer.status = 'running';
  answer.resolvedInputs.push(sent);
  expect(timeline.project('chat', session).map(row => row.id)).toEqual(sending.map(row => row.id));
});

it('splits a consumed correction at its ledger position during streaming and history replay', () => {
  const { session, answer } = fixture();
  const original = structuredClone(session);
  for (const status of ['running', 'success', 'failed', 'aborted']) {
    answer.status = status;
    const rows = new ConversationTimeline().project('project:chat', session);
    expect(rows.map(row => row.id)).toEqual(['input', 'answer', 'steer:correction', 'answer:after:correction']);
    expect(rows[1]).toMatchObject({ previous: true, message: { content: 'Before', status: 'interrupted', items: [text(2, 'Before')] } });
    expect(rows[3]).toMatchObject({ previous: false, message: { id: 'answer', content: 'After', status, items: [text(4, 'After')] } });
  }
  expect(session.messages.map(message => message.id)).toEqual(original.messages.map(message => message.id));
  expect(answer.items).toEqual(original.messages.at(-1)!.items);
});

it('keeps an independent Send now preview until the new turn is materialized', () => {
  const { session, answer, turns } = fixture();
  session.messages.splice(1, 1); turns.splice(1); answer.items = [text(2, 'Before')];
  const timeline = new ConversationTimeline();
  const promoted = { id: 'older-queue-row', requestId: 'correction', text: 'Correction', createdAt: 20, params: {}, attachments: [] };
  const ids = ['input', 'answer', 'promotion:correction:user', 'promotion:correction:assistant'];
  for (const status of ['running', 'aborted']) {
    answer.status = status;
    const rows = timeline.project('project:chat', session, [promoted]);
    expect(rows.map(row => row.id)).toEqual(ids);
    expect(rows[1]).toMatchObject({ message: { status } });
    expect(rows[1].previous).toBeUndefined();
    expect(rows[3]).toMatchObject({ message: { status: 'sending', content: '' } });
  }
  session.messages.push({ id: 'session:1:correction:input', role: 'user', content: 'Correction' },
    { id: 'new-reply', role: 'assistant', sessionRequestId: 'correction', status: 'running', content: '' });
  const confirmed = timeline.project('project:chat', session, [promoted]);
  expect(confirmed.map(row => row.id)).toEqual(['input', 'answer', 'session:1:correction:input', 'new-reply']);
  expect(confirmed.slice(2).map(row => row.replaces)).toEqual(ids.slice(2));
});

it('reconciles queued and consumed steering snapshots at the existing reply boundary', () => {
  const { session, answer, turns } = fixture();
  session.messages.splice(1, 1); turns.splice(1); answer.items = [text(2, 'Before')];
  const timeline = new ConversationTimeline();
  const promoted = { id: 'correction', text: 'Correction', createdAt: 20, params: {}, attachments: [] };
  turns.push({ requestId: 'correction', conversationId: 1, prompt: 'Correction', mode: 'steer', status: 'queued', epoch: 0, items: [] });
  session.queuedInputs = [promoted];
  const queued = timeline.project('project:chat', structuredClone(session));
  expect(queued.map(row => row.id)).toEqual(['input', 'answer', 'steer:correction', 'answer:after:correction']);
  expect(queued[1].previous).toBe(true);
  turns[1] = { ...turns[1], status: 'placed', entryId: 3, startedAt: 20 };
  session.queuedInputs = [];
  session.messages.splice(1, 0, { id: 'steer:correction', role: 'user', status: 'steer', sessionRequestId: 'correction', content: 'Correction', createdAt: 20 });
  answer.items.push(text(4, 'After'));
  const consumed = timeline.project('project:chat', session);
  expect(consumed.map(row => row.id)).toEqual(queued.map(row => row.id));
  expect(consumed.at(-1)!.message.content).toBe('After');
  expect(new ConversationTimeline().project('project:chat', session)).toEqual(consumed);
});

it('keeps multiple corrections in separate sections and preserves ordinary and hidden follow-up replies', () => {
  const { session, answer, turns } = fixture();
  turns.push({ requestId: 'second', conversationId: 1, prompt: 'Second correction', mode: 'steer', status: 'done', entryId: 5, startedAt: 30, epoch: 0, items: [] });
  session.messages.splice(1, 0, { id: 'steer:second', role: 'user', status: 'steer', sessionRequestId: 'second', content: 'Second correction', createdAt: 30 });
  answer.items!.push(text(6, 'Last'));
  session.messages.push({ id: 'notification', role: 'assistant', content: 'Background result', createdAt: 40, status: 'success' });
  const rows = new ConversationTimeline().project('project:chat', session);
  expect(rows.map(row => row.id)).toEqual(['input', 'answer', 'steer:correction', 'answer:after:correction', 'steer:second', 'answer:after:second', 'notification']);
  expect(rows.filter(row => row.previous).map(row => row.message.content)).toEqual(['Before', 'After']);
  expect(rows.at(-2)?.message.content).toBe('Last');
  expect(rows.at(-1)?.message.content).toBe('Background result');
});

it('uses a live cut for unstructured output and restores the original reply when a queued steer is removed', () => {
  const { session, answer, turns } = fixture();
  session.messages.splice(1, 1); answer.items = undefined; answer.content = 'Before';
  turns[1] = { ...turns[1], status: 'queued', entryId: undefined };
  const timeline = new ConversationTimeline();
  timeline.project('project:chat', session);
  answer.content += ' After';
  const rows = timeline.project('project:chat', session);
  expect(rows[1].message.content).toBe('Before'); expect(rows.at(-1)?.message.content).toBe(' After');
  expect(timeline.project('another:chat', session)[1].message.content).toBe('Before After');
  turns.pop();
  expect(timeline.project('project:chat', session).map(row => row.message)).toEqual(session.messages);
});
