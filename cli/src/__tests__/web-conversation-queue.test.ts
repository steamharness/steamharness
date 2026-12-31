// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { ConversationQueue } from '../web/ui/conversation-queue';
import { ConversationTimeline } from '../web/ui/conversation-timeline';
import type { ConversationSession, Project } from '../web/workflow-types';

afterEach(() => { document.body.replaceChildren(); });

function session(id = 'first'): ConversationSession {
  return { id, title: id, messages: [], createdAt: 1, updatedAt: 1, queuedInputs: ['one', 'two'].map(id => ({ id, text: id, params: {}, attachments: [], createdAt: 1 })) };
}

function fixture(durable = true) {
  const root = document.createElement('div');
  document.body.append(root);
  const action = vi.fn(), edit = vi.fn(), reorder = vi.fn(), resume = vi.fn();
  const view = new ConversationQueue(root, { action, edit, reorder, resume });
  const current = session();
  const state = { projectUri: 'project', project: undefined as Project | undefined, session: current, sessions: [current], durable, ready: true, canExecute: true, pendingIds: new Set<string>() };
  const update = (patch: Partial<typeof state> = {}) => { Object.assign(state, patch); view.update(state); };
  const row = (id = 'one') => {
    const element = root.querySelector<HTMLElement>('[data-id="' + id + '"]')!;
    const find = (selector: string) => element.querySelector<HTMLButtonElement>(selector)!;
    const menu = element.querySelector<HTMLElement>('[role=menu]')!;
    menu.showPopover = () => {}; menu.hidePopover = () => {};
    const [edit, up, down] = menu.querySelectorAll('button');
    return { root: element, label: find('.queued-input-label'), metadata: find('.queued-input-metadata'),
      model: find('.queued-input-model'), effort: find('.queued-input-effort'), handle: find('.queued-input-handle'), edit, up, down,
      more: find('[aria-haspopup=menu]'), send: find('.queue-send'), remove: find('.queue-remove'),
      error: find('.queued-input-error'), errorText: find('.queued-input-error > span'), retry: find('.queued-input-error > button') };
  };
  const ids = () => Array.from(root.querySelectorAll<HTMLElement>('.queued-input'), row => row.dataset.id);
  const resumeButton = root.querySelector<HTMLButtonElement>('.queue-heading button')!;
  update();
  return { view, root, state, ids, resumeButton, action, edit, reorder, resume, update, row };
}

it('keeps send and withdrawal available without a spinner while a queued message is being saved', () => {
  const f = fixture(); f.update({ pendingIds: new Set(['two']) });
  const row = f.row('two'), glyph = row.send.firstElementChild!;
  expect(row.send.disabled).toBe(false); expect(row.remove.disabled).toBe(false);
  expect(row.send.hidden).toBe(false); expect(row.remove.hidden).toBe(false);
  expect(row.root.querySelector('.codicon-loading')).toBeNull(); expect(glyph.className).toContain('codicon-newline');
  row.remove.focus();
  for (let index = 0; index < 5; index++) {
    const next = structuredClone(f.state.session); next.updatedAt = (next.updatedAt ?? 0) + 1;
    f.update({ session: next, sessions: [next] });
    expect(f.row('two').root).toBe(row.root); expect(f.row('two').send.firstElementChild).toBe(glyph);
    expect(document.activeElement).toBe(row.remove);
  }
  f.update({ pendingIds: new Set() });
  expect(row.send.disabled).toBe(false); expect(row.root.querySelector('.codicon-loading')).toBeNull();
  expect(row.send.firstElementChild).toBe(glyph); expect(glyph.className).toContain('codicon-newline');
});

it.each([false, true].flatMap(durable => ['queue-promote', 'queue-remove'].map(type => ({ durable, type }))))(
  'gives immediate per-message feedback and suppresses duplicate $type actions (durable=$durable)', ({ durable, type }) => {
    const f = fixture(durable), row = f.row();
    const button = type === 'queue-promote' ? row.send : row.remove;
    button.click();
    expect(f.action).toHaveBeenCalledOnce();
    const request = f.action.mock.calls[0][0];
    expect(request).toMatchObject({ type, id: 'one', projectUri: 'project', sessionId: 'first' });
    expect(f.ids()).toEqual(['two']);
    expect(button.firstElementChild!.className).not.toContain('codicon-loading');
    expect(f.row('two').send.disabled).toBe(false); expect(f.row('two').remove.disabled).toBe(false);
    button.dispatchEvent(new Event('click')); f.update(); expect(f.action).toHaveBeenCalledOnce();
    const receipt = { ...request, type: 'queue-updated' };
    expect(f.view.receive({ ...receipt, sessionId: 'other' })).toBe(false);
    expect(f.view.receive({ ...receipt, projectUri: 'other' })).toBe(false);
    expect(f.view.receive({ ...receipt, id: 'two' })).toBe(false);
    expect(f.view.receive(receipt)).toBe(true);
    f.update(); expect(f.ids()).toEqual(['two']);
    f.state.session.queuedInputs = f.state.session.queuedInputs!.filter(input => input.id !== 'one');
    f.update(); expect(f.ids()).toEqual(['two']);
  },
);

it('remembers withdrawal of an unconfirmed submission and dispatches it once to its original conversation after navigation', () => {
  const f = fixture(); f.update({ pendingIds: new Set(['one']) });
  f.row().remove.click();
  expect(f.ids()).toEqual(['two']); expect(f.action).not.toHaveBeenCalled();
  const second = session('second');
  f.update({ session: second, sessions: [f.state.session, second], ready: false });
  f.update({ pendingIds: new Set() }); expect(f.action).not.toHaveBeenCalled();
  f.update({ ready: true });
  expect(f.action).toHaveBeenCalledOnce(); expect(f.action.mock.calls[0][0]).toMatchObject({ type: 'queue-remove', sessionId: 'first', id: 'one' });
  f.view.receive({ ...f.action.mock.calls[0][0], type: 'queue-updated' });
  expect(f.row().remove.disabled).toBe(false); expect(f.row().root.querySelector('.codicon-loading')).toBeNull();
  f.update(); expect(f.action).toHaveBeenCalledOnce();
});

it('keeps a promoted row hidden while stale queued snapshots arrive before consumption', () => {
  const f = fixture(), row = f.row(); row.send.click();
  const request = f.action.mock.calls[0][0];
  f.view.receive({ ...request, type: 'queue-updated' });
  for (let index = 0; index < 3; index++) {
    f.update({ session: structuredClone(f.state.session) });
    expect(f.ids()).toEqual(['two']);
  }
  expect(f.action).toHaveBeenCalledOnce();
});

it('keeps model and effort labels with each input across reordering, edits and restored defaults', () => {
  const f = fixture();
  const [one, two] = f.state.session.queuedInputs!;
  expect(f.row().metadata.hidden).toBe(true);
  const project = { fields: [
    { name: 'model', type: 'string', userSetting: { key: 'agent.model', mode: 'default' }, userSettingValue: 'a',
      options: [{ value: 'a', label: 'Default model' }, { value: 'b', label: 'Another model' }] },
    { name: 'effort', flag: '--effort', type: 'string', control: 'select', defaultValue: 'high', options: [{ value: 'high' }] },
  ], entrypoints: [] } as unknown as Project;
  one.params = { model: '', effort: 'off' };
  two.params = { model: 'b', effort: 'xhigh' };
  two.states = { model: { resolvedOptions: [{ value: 'b', label: 'Resolved model' }] } };
  f.update({ project });
  expect(f.row().metadata.title).toBe('Default model · High');
  expect(f.row('two').model.textContent).toBe('Resolved model');
  expect(f.row('two').effort.textContent).toBe('Extra high');
  const saved = f.row('two').root;
  f.state.session.queuedInputs = [two, one];
  f.update();
  expect(f.ids()).toEqual(['two', 'one']);
  expect(f.row('two').root).toBe(saved);
  expect(f.row('two').metadata.title).toBe('Resolved model · Extra high');
  two.states = { effort: { resolvedOptions: [{ value: 'max', label: 'Deep work' }] } };
  two.params = { model: 'a', effort: 'max' };
  f.update();
  expect(f.row('two').metadata.title).toBe('Default model · Deep work');
  two.text = '/compact';
  f.update();
  expect(f.row('two').model.textContent).toBe('Default model');
  expect(f.row('two').effort.hidden).toBe(true);
  expect(f.row('two').metadata.title).toBe('Default model');
});

it('labels Trace compaction with the target Agent model or the preceding queued selection', () => {
  const f = fixture(), session = f.state.session;
  const [one, two] = session.queuedInputs!;
  one.text = '/compact'; one.compactControl = {};
  two.params = { model: 'Next model', effort: 'medium' };
  session.agentConversationId = 2;
  session.agent = { conversationId: 1, configuration: { model: 'Parent' }, foreground: false, conversations: [],
    contexts: [{ conversationId: 2, configuration: { model: 'Child' } }], tasks: [], turns: [] } as unknown as NonNullable<ConversationSession['agent']>;
  f.update();
  expect(f.row().metadata.title).toBe('Child');
  expect(f.row('two').metadata.title).toBe('Next model · Medium');
  session.queuedInputs = [two, one];
  f.update();
  expect(f.row().metadata.title).toBe('Next model');
});

it('keeps manual compaction in order and lets users withdraw it without interrupting a reply', () => {
  const f = fixture(), session = f.state.session;
  session.queuedInputs![0].text = '/compact';
  session.activeRunId = 'reply';
  f.update();
  expect(f.row().label.textContent).toContain('/compact');
  expect(f.row().send.disabled).toBe(true);
  expect(f.row().remove.disabled).toBe(false);
  session.agent = { conversationId: 1, foreground: false, contexts: [], conversations: [],
    tasks: [{ id: 7, conversationId: 1, kind: 'pi.compaction' }], turns: [] } as unknown as NonNullable<ConversationSession['agent']>;
  session.queuedInputs!.shift(); f.update();
  expect(f.row('two').send.disabled).toBe(true);
  session.agent.tasks = []; f.update();
  expect(f.row('two').send.disabled).toBe(false);
});

it('finishes a promoted summary on its task receipt without waiting for a chat reply', () => {
  const f = fixture(), session = f.state.session;
  session.queuedInputs![0].text = '/summarize'; f.update();
  f.row().send.click();
  expect(new ConversationTimeline().project('project:first', session, f.view.promotedInputs('project', session.id))).toEqual([]);
  f.view.receive({ ...f.action.mock.calls[0][0], type: 'queue-updated' });
  session.queuedInputs!.shift();
  session.agent = { conversationId: 1, receipts: [{ requestId: 'one', conversationId: 1, status: 'accepted', taskId: 4 }] } as NonNullable<ConversationSession['agent']>;
  f.view.reconcilePromotions('project', [session]);
  expect(f.view.promotedInputs('project', session.id)).toEqual([]);
  expect(f.view.promoting('project', session)).toBe(false);
});

it('places an older queued input after the current reply when Send now is clicked', () => {
  const f = fixture(), sentAt = Date.now();
  f.state.session.messages = [{ id: 'reply', role: 'assistant', content: 'Current work', status: 'running', createdAt: 40 }];
  f.row().send.click();
  const inputs = f.view.promotedInputs('project', f.state.session.id);
  expect(inputs[0].createdAt).toBeGreaterThanOrEqual(sentAt);
  expect(f.state.session.queuedInputs![0].createdAt).toBe(1);
  const rows = new ConversationTimeline().project('project:first', f.state.session, inputs);
  expect(rows.map(row => row.id)).toEqual(['reply', 'promotion:one:user', 'promotion:one:assistant']);
  expect(rows[0].previous).toBeUndefined();
});

it.each(['queue-promote', 'queue-remove'])('retains a failed %s with its error and retries the same request only when connected', type => {
  const f = fixture(), original = f.row();
  (type === 'queue-promote' ? original.send : original.remove).click();
  const request = f.action.mock.calls[0][0];
  expect(f.view.receive({ ...request, type: 'error', requestType: 'send', message: 'Wrong operation' })).toBe(false);
  f.state.session.queuedInputs!.shift(); f.update();
  f.view.receive({ ...request, type: 'error', requestType: type, message: '<failure> Keep this input token=private-value' });
  const row = f.row();
  expect(row.label.textContent).toBe('one');
  expect(row.error.hidden).toBe(false); expect(row.errorText.textContent).toBe('<failure> Keep this input token=[redacted]');
  expect(row.root.getAttribute('aria-busy')).toBe('false'); expect(row.root.querySelector('.codicon-loading')).toBeNull();
  f.update({ ready: false }); row.retry.click(); expect(f.action).toHaveBeenCalledOnce(); expect(row.retry.disabled).toBe(true);
  f.update({ ready: true }); row.retry.click();
  expect(f.action).toHaveBeenCalledTimes(2); expect(f.action.mock.calls[1][0]).toEqual(request);
  expect(f.ids()).toEqual(['two']);
});

it('leaves requested steering inputs in the transcript instead of showing a Send requested queue row', () => {
  const f = fixture();
  f.state.session.agent = { version: 1, ownerId: 'owner', revision: 1, conversationId: 1, foreground: true, backgroundCount: 0, epoch: 0,
    configuration: { version: 0, provider: 'fixture', model: 'fixture', effort: 'off' }, prompt: { hash: 'test', version: 1 }, plan: { version: 0, items: [] },
    tasks: [], history: [], receipts: [], records: [], usage: [], contexts: [], conversations: [{ id: 1, title: 'Main', background: false }],
    turns: [{ requestId: 'one', conversationId: 1, prompt: 'one', mode: 'steer', status: 'queued', epoch: 0, items: [] }] };
  f.update();
  expect(f.ids()).toEqual(['two']);
  f.state.session.agent.foreground = false; f.state.session.agent.revision++;
  f.update();
  expect(f.row().root.querySelector('.codicon-loading')).toBeNull(); expect(f.row().send.disabled).toBe(false);
  f.row().send.click();
  expect(f.action).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'queue-promote', id: 'one' }));
});

it('shows queue resume for a paused Bot after its owner has stopped', () => {
  const f = fixture(true);
  f.state.session.queuePaused = true; f.update();
  const resume = f.resumeButton;
  expect(resume.hidden).toBe(false); resume.click(); expect(f.resume).toHaveBeenCalledOnce();
  f.state.session.queuePaused = false; f.update(); expect(resume.hidden).toBe(true);
});

it('retains editing, reordering, dragging and queue resume for ordinary conversations', () => {
  const f = fixture(false), first = f.row(), second = f.row('two');
  first.more.click(); expect(first.edit.hidden).toBe(false); expect(first.up.hidden).toBe(true);
  first.edit.click(); expect(f.edit).toHaveBeenCalledWith('one');
  second.more.click(); expect(second.up.hidden).toBe(false); second.up.click(); expect(f.reorder).toHaveBeenLastCalledWith(['two', 'one']);
  const transfer = { types: ['application/x-studio-queue'], getData: () => 'two', setData: vi.fn() };
  second.handle.dispatchEvent(Object.assign(new Event('dragstart'), { dataTransfer: transfer }));
  expect(transfer.setData).toHaveBeenCalledWith('application/x-studio-queue', 'two');
  first.root.dispatchEvent(Object.assign(new MouseEvent('drop', { clientY: -1, cancelable: true }), { dataTransfer: transfer }));
  expect(f.reorder).toHaveBeenCalledTimes(2);
  expect(f.reorder).toHaveBeenLastCalledWith(['two', 'one']);
  const resume = f.resumeButton; resume.click(); expect(f.resume).toHaveBeenCalledOnce();
  f.state.session.activeRunId = 'active'; f.update(); expect(resume.hidden).toBe(true);
  f.update({ durable: true }); expect(first.more.hidden).toBe(true); expect(first.handle.draggable).toBe(false);
});

it('blocks queue execution during Server setup while retaining edits and withdrawal', () => {
  const f = fixture(false), first = f.row(), second = f.row('two');
  first.send.click(); const request = f.action.mock.calls[0][0];
  f.view.receive({ ...request, type: 'error', requestType: 'queue-promote', message: 'Complete Server setup' });
  const restored = f.row();
  f.update({ canExecute: false });
  const resume = f.resumeButton;
  expect(restored.send.disabled).toBe(true); expect(restored.retry.disabled).toBe(true); expect(resume.disabled).toBe(true);
  restored.send.click(); restored.retry.click(); resume.click();
  expect(f.action).toHaveBeenCalledOnce(); expect(f.resume).not.toHaveBeenCalled();
  restored.more.click(); restored.edit.click(); second.more.click(); second.up.click(); second.remove.click();
  expect(f.edit).toHaveBeenCalledWith('one'); expect(f.reorder).toHaveBeenCalledWith(['two', 'one']);
  expect(f.action).toHaveBeenCalledTimes(2); expect(f.action.mock.calls[1][0].type).toBe('queue-remove');
  f.update({ canExecute: true });
  expect(restored.retry.disabled).toBe(false); expect(resume.disabled).toBe(false); expect(f.action).toHaveBeenCalledTimes(2);
  restored.retry.click(); expect(f.action).toHaveBeenCalledTimes(3); expect(f.action.mock.calls[2][0]).toEqual(request);
});

it.each(['queue-promote', 'queue-remove'] as const)('resolves an unconfirmed edited input by request identity for %s', type => {
  const f = fixture(); f.update({ pendingIds: new Set(['one']) });
  (type === 'queue-promote' ? f.row().send : f.row().remove).click();
  expect(f.action).not.toHaveBeenCalled();
  const edited = { ...f.state.session.queuedInputs![0], id: 'old-row', requestId: 'one' };
  f.state.session.queuedInputs![0] = edited;
  f.update({ pendingIds: new Set() });
  expect(f.action).toHaveBeenCalledOnce();
  expect(f.ids()).toEqual(['two']);
  const request = f.action.mock.calls[0][0];
  f.view.receive({ ...request, type: 'error', requestType: type, message: 'Try again' });
  expect(f.row('old-row').errorText.textContent).toBe('Try again');
  f.row('old-row').retry.click();
  expect(f.action).toHaveBeenCalledTimes(2); expect(f.action.mock.calls[1][0]).toEqual(request);
  expect(f.ids()).toEqual(['two']);
});
