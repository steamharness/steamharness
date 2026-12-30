// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import type { ConversationSession, Project } from '../web/workflow-types';

const host = vi.hoisted(() => ({ postMessage: vi.fn(), getState: vi.fn(), setState: vi.fn() }));
vi.mock('../web/ui/host', () => ({ acquireProjectHost: () => host }));
const listeners: { target: EventTarget; type: string; listener: EventListenerOrEventListenerObject; options?: boolean | AddEventListenerOptions }[] = [];
afterEach(() => {
  window.dispatchEvent(new Event('pagehide'));
  for (const { target, type, listener, options } of listeners.splice(0)) target.removeEventListener(type, listener, options);
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); document.body.replaceChildren();
  for (const method of ['showModal', 'close']) Reflect.deleteProperty(HTMLDialogElement.prototype, method);
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
});

async function fixture(access?: { readOnly: boolean; reason?: 'opened' | 'running' | 'host' | 'pending'; canTakeOver?: true }, url?: string) {
  vi.resetModules(); vi.useFakeTimers(); host.postMessage.mockReset(); host.getState.mockReturnValue(undefined); host.setState.mockReset();
  if (url !== undefined) history.replaceState(null, '', url);
  for (const target of [window, document]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, 'addEventListener').mockImplementation((type, listener, options) => {
      if (listener) listeners.push({ target, type, listener, options }); add(type, listener, options);
    });
  }
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }));
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new Event('close')); } });
  const matches = Element.prototype.matches;
  vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector) { return selector === ':popover-open' ? false : matches.call(this, selector); });
  const frames = new Map<number, FrameRequestCallback>(); let frameId = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++frameId, callback); return frameId; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  const frame = () => { const callbacks = [...frames.values()]; frames.clear(); for (const callback of callbacks) callback(0); };
  document.body.innerHTML = '<div id="app"></div>'; await import('../web/ui/main');
  const project: Project = { id: 'fork-ui', uri: 'file:///fork-ui', folderPath: '/fork-ui', entryId: 'main', aggregateName: 'Fork', defaultEntry: 'main', entryRoot: '/fork-ui',
    entries: [{ entryId: 'main', name: 'Main', type: 'bot', root: '.', entry: 'index.ts' }], name: 'Fork', projectType: 'bot', fields: [], entrypoints: [], conversation: { durable: { enabled: true } } };
  const sessions: ConversationSession[] = [
    { id: 'source', title: 'Source', messages: [{ id: 'answer', role: 'assistant', content: 'Selected answer', entryId: 42, status: 'success' }] },
    { id: 'fork', title: 'Fork', agentOwnerId: 'source', agentConversationId: 17, forkSource: { sessionId: 'source', entryId: 42 }, messages: [] },
  ];
  const emit = (message: object) => { window.dispatchEvent(new MessageEvent('message', { data: message })); frame(); };
  const state = { type: 'state', project, sessions, activeId: 'source', running: access?.reason === 'running', serverInstanceId: 'instance', conversationAccess: access };
  emit(state);
  if (!access) {
    document.querySelector<HTMLButtonElement>('.fork-message')!.click();
    document.querySelector<HTMLFormElement>('.action-dialog form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.advanceTimersByTimeAsync(1);
  }
  const sent = () => host.postMessage.mock.calls.map(([message]) => message);
  const request = sent().find(message => message.command?.type === 'fork');
  const dialog = () => document.querySelector<HTMLDialogElement>('.conversation-fork-dialog');
  const navigations = () => host.postMessage.mock.calls.map(([message]) => message).filter(message => message.type === 'navigate');
  return { project, sessions, state, emit, request, dialog, navigations, sent };
}

it('lets the reply be exported again after a failed request', async () => {
  const f = await fixture({ readOnly: false });
  const button = document.querySelector<HTMLButtonElement>('.export-message')!;
  button.click();
  expect(button.disabled).toBe(true);
  expect(f.sent().at(-1)).toMatchObject({ type: 'export-message', sessionId: 'source', messageId: 'answer' });
  f.emit({ type: 'error', requestType: 'export-message', sessionId: 'fork', messageId: 'answer', message: 'Different conversation' });
  expect(button.disabled).toBe(true);
  f.emit({ type: 'error', requestType: 'export-message', sessionId: 'source', messageId: 'answer', message: 'Export unavailable' });
  expect(button.disabled).toBe(false);
  button.click();
  f.emit({ type: 'exported', sessionId: 'source', messageId: 'answer' });
  expect(button.disabled).toBe(false);
});

it('resumes the remembered conversation even when another window owns it', async () => {
  const fallback = crypto.randomUUID();
  try {
    const f = await fixture({ readOnly: false }, `?projectView=${fallback}&conversationId=${fallback}&createConversation=1&resumeConversation=fork`);
    const selection = f.navigations().at(-1);
    expect(selection).toMatchObject({ id: 'fork', updates: [] });
    const owned = { readOnly: true, reason: 'opened' };
    f.emit({ type: 'navigated', requestId: selection.requestId, activeId: 'fork',
      serverInstanceId: f.state.serverInstanceId, stateRevision: 2, conversationAccess: owned });
    f.emit({ ...f.state, activeId: 'fork', stateRevision: 2, conversationAccess: owned });
    expect(f.navigations()).toHaveLength(1);
    expect(document.querySelector('#session-list [data-session-id="fork"].active')).not.toBeNull();
  } finally { history.replaceState(null, '', '/'); }
});

it('creates a different conversation if the remembered one was deleted', async () => {
  const fallback = crypto.randomUUID(), missing = crypto.randomUUID();
  try {
    const f = await fixture({ readOnly: false }, `?projectView=${fallback}&conversationId=${fallback}&createConversation=1&resumeConversation=${missing}`);
    expect(f.navigations().at(-1)).toMatchObject({ id: fallback, updates: [{ id: fallback, create: true }] });
  } finally { history.replaceState(null, '', '/'); }
});

it('keeps launchpad navigation external, follows another writer and flushes through the original conversation page', async () => {
  const parent = { postMessage: vi.fn() };
  vi.stubGlobal('parent', parent);
  try {
    const { sent, navigations } = await fixture({ readOnly: true, reason: 'running', canTakeOver: true }, '?projectView=launchpad&studioBotChats=1&conversationId=source&studioConversation=source');
    expect(document.querySelector<HTMLButtonElement>('#menu-toggle')!.hidden).toBe(true);
    expect(document.querySelector('#app')!.classList.contains('menu-open')).toBe(false);
    expect(document.querySelector<HTMLButtonElement>('.conversation-takeover')!.hidden).toBe(false);
    const command = (botChat: object) => window.dispatchEvent(new MessageEvent('message', { source: window.parent, data: { type: 'workflow-host', botChat } }));
    command({ action: 'flush', requestId: 'flush' });
    expect(parent.postMessage).toHaveBeenCalledWith(expect.objectContaining({ id: 'source', flushed: 'flush' }), '*');
    command({ action: 'open', id: 'fork' });
    expect(navigations().at(-1)?.id).toBe('fork');
    expect(sent().some(message => message.type === 'conversation-takeover')).toBe(false);
  } finally { history.replaceState(null, '', '/'); }
});

it('opens a newly created workbench conversation when the retained Bot page receives its next snapshot', async () => {
  vi.stubGlobal('parent', { postMessage: vi.fn() });
  try {
    const f = await fixture({ readOnly: false }, '?projectView=launchpad&studioBotChats=1');
    const first = crypto.randomUUID(), id = crypto.randomUUID();
    for (const target of [first, id]) {
      window.dispatchEvent(new MessageEvent('message', { source: window.parent, data: {
        type: 'workflow-host', botChat: { action: 'open', id: target },
      } }));
    }
    expect(f.navigations()).toHaveLength(0);
    const entries = [first, id].map(id => ({ id, title: 'Pilot', messages: [] }));
    f.emit({ ...f.state, sessions: [...f.sessions, ...entries] });
    expect(f.navigations()).toMatchObject([{ id, updates: [{ id: 'source', create: false }] }]);
  } finally { history.replaceState(null, '', '/'); }
});

it('starts a new conversation on implicit open when the default conversation is occupied, but keeps explicit clicks on occupied conversations', async () => {
  try {
    // 1. Implicit project/browser open starts with pending then learns conversation is occupied -> switches to a brand-new blank conversation.
    const f = await fixture({ readOnly: true, reason: 'pending' }, '/');
    expect(f.navigations()).toHaveLength(0);
    f.emit({ ...f.state, conversationAccess: { readOnly: true, reason: 'opened', canTakeOver: true } });
    const created = f.navigations().at(-1);
    expect(created).toMatchObject({ updates: [{ create: true, draft: { text: '', attachments: [] } }] });
    expect(created.id).not.toBe('source');
    expect(document.querySelector<HTMLElement>('.conversation-access')!.hidden).toBe(true);
    expect(document.querySelector<HTMLTextAreaElement>('#message')!.disabled).toBe(false);
    f.emit({ type: 'navigated', requestId: created.requestId, activeId: created.id });
    f.emit({ ...f.state, activeId: created.id, sessions: [...f.sessions, { id: created.id, title: 'New conversation', messages: [] }], conversationAccess: { readOnly: false } });

    // 2. Directly clicking the occupied conversation in the conversation list keeps it open with the takeover/fork banner.
    document.querySelector<HTMLButtonElement>('[data-session-id="source"]')!.click();
    const explicitNav = f.navigations().at(-1);
    expect(explicitNav.id).toBe('source');
    f.emit({ type: 'navigated', requestId: explicitNav.requestId, activeId: 'source' });
    f.emit({ ...f.state, activeId: 'source', conversationAccess: { readOnly: true, reason: 'opened', canTakeOver: true } });
    expect(f.navigations()).toHaveLength(2);
    expect(document.querySelector<HTMLElement>('.conversation-access')!.hidden).toBe(false);
    expect(document.querySelector<HTMLButtonElement>('.conversation-takeover')!.hidden).toBe(false);
  } finally { history.replaceState(null, '', '/'); }
});

it('keeps an already-open conversation when another window takes over later, and honors Launchpad avoid-occupied requests', async () => {
  const parent = { postMessage: vi.fn() };
  vi.stubGlobal('parent', parent);
  try {
    const f = await fixture({ readOnly: false }, '?projectView=launchpad&studioBotChats=1');
    expect(f.navigations()).toHaveLength(0);
    // Another window takes over while this conversation is already open -> stay on it and show notice.
    f.emit({ ...f.state, conversationAccess: { readOnly: true, reason: 'opened', canTakeOver: true } });
    expect(f.navigations()).toHaveLength(0);
    expect(document.querySelector<HTMLElement>('.conversation-access')!.hidden).toBe(false);
    // Re-opening the Bot project (not clicking the conversation) triggers avoid-occupied -> switches to a new blank conversation.
    window.dispatchEvent(new MessageEvent('message', { source: window.parent, data: { type: 'workflow-host', botChat: { action: 'avoid-occupied' } } }));
    const created = f.navigations().at(-1);
    expect(created).toMatchObject({ updates: [{ create: true, draft: { text: '', attachments: [] } }] });
    expect(created.id).not.toBe('source');
    expect(document.querySelector<HTMLElement>('.conversation-access')!.hidden).toBe(true);
  } finally { history.replaceState(null, '', '/'); }
});

it('reports Bot activity on flush even when the catalogue has not seen the run yet', async () => {
  const parent = { postMessage: vi.fn() };
  vi.stubGlobal('parent', parent);
  history.replaceState(null, '', '?projectView=launchpad&studioBotChats=1');
  try {
    const f = await fixture({ readOnly: false });
    const running = { ...f.sessions[0], activeRunId: 'private-run-id' };
    f.emit({ ...f.state, running: true, sessions: [running, f.sessions[1]] });
    window.dispatchEvent(new MessageEvent('message', { source: window.parent, data: {
      type: 'workflow-host', botChat: { action: 'flush', requestId: 'receipt' },
    } }));
    expect(parent.postMessage).toHaveBeenCalledWith({ type: 'workflow-bot-chat', version: 1, id: 'source', busy: true, flushed: 'receipt' }, '*');
    parent.postMessage.mockClear();
    f.emit(f.state);
    expect(parent.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'workflow-bot-chat', busy: false }), '*');
  } finally { history.replaceState(null, '', '/'); }
});

it('applies explicit launchpad pins to the target history and keeps IM actions read-only', async () => {
  const parent = { postMessage: vi.fn() };
  vi.stubGlobal('parent', parent);
  history.replaceState(null, '', '?projectView=launchpad&studioBotChats=1');
  try {
    const f = await fixture({ readOnly: false });
    const command = (action: string, id: string, pinned?: boolean) => window.dispatchEvent(new MessageEvent('message', {
      source: window.parent, data: { type: 'workflow-host', botChat: { action, id, pinned } },
    }));
    const actions = () => f.sent().filter(m => m.type === 'session-action');
    command('pin', 'fork', true);
    expect(actions().at(-1)).toMatchObject({ id: 'fork', action: 'pin', pinned: true });
    const im = { id: 'im', title: 'IM', origin: 'host', messages: [] };
    f.emit({ ...f.state, sessions: [...f.sessions, im] });
    parent.postMessage.mockClear();
    f.emit({ ...f.state, sessions: [f.sessions[0], { ...f.sessions[1], pinnedAt: 456 }, im] });
    expect(parent.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'workflow-bot-chat', id: 'source' }), '*');
    command('pin', 'fork', true);
    command('pin', 'fork', false);
    command('pin', 'im', true); command('delete', 'im'); command('rename', 'im'); command('export', 'im');
    expect(actions().map(m => [m.id, m.action, m.pinned])).toEqual([
      ['fork', 'pin', true], ['fork', 'pin', true], ['fork', 'pin', false], ['im', 'export', undefined],
    ]);
    expect(f.navigations()).toHaveLength(0);
  } finally { history.replaceState(null, '', '/'); }
});

it('forks from the read-only notice while the other window runs and opens the independent branch', async () => {
  try {
    const f = await fixture({ readOnly: true, reason: 'running' }, '?projectView=test&conversationId=source&studioConversation=source');
    const button = document.querySelector<HTMLButtonElement>('.conversation-access .conversation-fork')!;
    expect(button.hidden).toBe(false);
    expect(button.disabled).toBe(false);
    expect(document.querySelector<HTMLTextAreaElement>('#message')!.disabled).toBe(true);
    button.click();
    const request = f.sent().find(message => message.type === 'conversation-fork');
    expect(request).toMatchObject({ projectUri: f.project.uri, sessionId: 'source', requestId: expect.any(String) });
    expect(f.dialog()?.textContent).toContain('Copying the saved history');
    f.emit({ ...request, type: 'conversation-forked', requestId: 'different-request', forkSessionId: 'fork' });
    expect(f.navigations()).toHaveLength(0);
    const fork: ConversationSession = { id: 'fork', title: 'Fork', forkSource: { sessionId: 'source' }, messages: [] };
    f.emit({ ...f.state, sessions: [f.sessions[0], fork] });
    f.emit({ ...request, type: 'conversation-forked', forkSessionId: 'fork' });
    const navigation = f.navigations().at(-1);
    expect(navigation).toMatchObject({ id: 'fork' });
    f.emit({ type: 'navigated', requestId: navigation.requestId, activeId: 'fork' });
    f.emit({ ...f.state, activeId: 'fork', running: false, conversationAccess: { readOnly: false }, sessions: [f.sessions[0], fork] });
    expect(f.dialog()).toBeNull();
    expect(button.hidden).toBe(true);
    expect(document.querySelector<HTMLTextAreaElement>('#message')!.disabled).toBe(false);
  } finally { history.replaceState(null, '', '/'); }
});

it('shows the fork next to takeover for an open conversation and hides it for IM history', async () => {
  try {
    const f = await fixture({ readOnly: true, reason: 'opened', canTakeOver: true }, '?projectView=test&conversationId=source&studioConversation=source');
    const button = document.querySelector<HTMLButtonElement>('.conversation-fork')!;
    expect(button.hidden).toBe(false);
    expect(document.querySelector<HTMLButtonElement>('.conversation-takeover')!.hidden).toBe(false);
    f.emit({ ...f.state, conversationAccess: { readOnly: true, reason: 'host' } });
    expect(button.hidden).toBe(true);
  } finally { history.replaceState(null, '', '/'); }
});

it('shows creation progress immediately, opens the successful branch and closes after navigation is confirmed', async () => {
  const f = await fixture();
  expect(f.request.requestId).toBe(f.request.command.requestId);
  expect(f.dialog()?.open).toBe(true); expect(f.dialog()?.getAttribute('aria-busy')).toBe('true');
  expect(f.dialog()?.textContent).toContain('Copying the history'); expect(f.dialog()?.querySelector('progress')?.hidden).toBe(false);
  f.emit({ type: 'agent-receipt', projectUri: f.project.uri, sessionId: 'source', requestId: 'another-request', forkSessionId: 'fork' });
  expect(f.navigations()).toHaveLength(0);
  f.emit({ type: 'agent-receipt', projectUri: f.project.uri, sessionId: 'source', requestId: f.request.requestId, forkSessionId: 'fork' });
  expect(f.dialog()?.textContent).toContain('Conversation fork created');
  expect(f.navigations().at(-1)).toMatchObject({ id: 'fork' });
  f.emit({ type: 'agent-receipt', projectUri: f.project.uri, sessionId: 'source', requestId: f.request.requestId, forkSessionId: 'fork' });
  f.emit({ ...f.request, type: 'error', message: 'Late creation error' });
  expect(f.navigations()).toHaveLength(1); expect(f.dialog()?.textContent).toContain('Conversation fork created');
  f.emit({ type: 'navigated', requestId: f.navigations().at(-1).requestId, activeId: 'fork' });
  expect(f.dialog()).toBeNull();
});

it('keeps a failed creation in the dialog with its reason and ignores unrelated errors', async () => {
  const f = await fixture();
  f.emit({ ...f.request, type: 'error', requestId: 'other-request', message: 'Unrelated failure' });
  expect(f.dialog()?.dataset.status).toBe('pending');
  f.emit({ ...f.request, type: 'error', requestType: 'agent-command', message: 'The selected history entry no longer exists.' });
  expect(f.dialog()?.dataset.status).toBe('failed'); expect(f.dialog()?.textContent).toContain('The selected history entry no longer exists.');
  expect(f.dialog()?.querySelector('progress')?.hidden).toBe(true); expect(f.navigations()).toHaveLength(0);
  f.dialog()!.querySelector<HTMLButtonElement>('button')!.click(); expect(f.dialog()).toBeNull();
});

it('distinguishes a saved fork from a navigation failure and bounds unconfirmed creation', async () => {
  const f = await fixture();
  await vi.advanceTimersByTimeAsync(35_000);
  expect(f.dialog()?.dataset.status).toBe('failed'); expect(f.dialog()?.textContent).toContain('Fork creation was not confirmed');
  f.emit({ type: 'agent-receipt', projectUri: f.project.uri, sessionId: 'source', requestId: f.request.requestId, forkSessionId: 'fork' });
  const navigation = f.navigations().at(-1);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(f.dialog()?.textContent).toContain('Conversation created; could not open it');
  expect(f.dialog()?.textContent).toContain('opening it was not confirmed');
  f.emit({ type: 'error', requestType: 'navigate', requestId: navigation.requestId, projectUri: f.project.uri, sessionId: 'fork', message: 'Connection interrupted.' });
  expect(f.dialog()?.textContent).toContain('Conversation created; could not open it');
  expect(f.dialog()?.textContent).toContain('Connection interrupted.');
});

it('reports that the fork was saved if the new conversation is missing from page state', async () => {
  const f = await fixture();
  f.emit({ type: 'state', project: f.project, sessions: f.sessions.filter(session => session.id === 'source'), activeId: 'source', running: false, serverInstanceId: 'instance' });
  f.emit({ type: 'agent-receipt', projectUri: f.project.uri, sessionId: 'source', requestId: f.request.requestId, forkSessionId: 'fork' });
  expect(f.dialog()?.dataset.status).toBe('failed');
  expect(f.dialog()?.textContent).toContain('Conversation created; could not open it');
  expect(f.navigations()).toHaveLength(0);
});

it('blocks Escape while creating and ignores a late result after failed feedback is dismissed', async () => {
  const f = await fixture();
  const cancel = new Event('cancel', { cancelable: true });
  f.dialog()!.dispatchEvent(cancel);
  expect(cancel.defaultPrevented).toBe(true); expect(f.dialog()).not.toBeNull();
  await vi.advanceTimersByTimeAsync(35_000);
  expect(f.dialog()?.dataset.status).toBe('failed');
  f.dialog()!.dispatchEvent(new Event('cancel', { cancelable: true }));
  expect(f.dialog()).toBeNull();
  f.emit({ type: 'agent-receipt', projectUri: f.project.uri, sessionId: 'source', requestId: f.request.requestId, forkSessionId: 'fork' });
  expect(f.navigations()).toHaveLength(0);
});

it('renders the last Launchpad target before drafts, sends or stale navigations settle', async () => {
  const parent = { postMessage: vi.fn() };
  vi.stubGlobal('parent', parent);
  try {
    const f = await fixture({ readOnly: false }, '?projectView=launchpad&studioBotChats=1');
    f.emit({ ...f.state, conversationSyncVersion: 2, stateRevision: 1 });
    const input = document.querySelector<HTMLTextAreaElement>('#message')!;
    const edit = (text: string) => { input.value = text; input.dispatchEvent(new Event('input', { bubbles: true })); };
    const command = (action: string, requestId: string, id?: string) =>
      window.dispatchEvent(new MessageEvent('message', { source: window.parent, data: { type: 'workflow-host', botChat: { action, id, requestId } } }));
    const saves = () => f.sent().filter(message => message.type === 'conversation-draft');
    const selected = () => parent.postMessage.mock.calls.map(([message]) => message).filter(message => message.type === 'workflow-bot-chat').at(-1);
    edit('Keep in source');
    command('open', 'first', 'fork');
    expect(input.value).toBe('');
    expect(saves()).toMatchObject([{ sessionId: 'source', draft: { text: 'Keep in source' } }]);
    expect(f.navigations()).toMatchObject([{ id: 'fork', selectionOnly: true, updates: [] }]);
    expect(selected()).toMatchObject({ id: 'fork', selectionRequestId: 'first', unsaved: true });
    edit('Second draft');
    command('open', 'second', 'source');
    expect(input.value).toBe('Keep in source');
    expect(saves()).toHaveLength(2);
    const [first, second] = f.navigations();
    expect(second).toMatchObject({ id: 'source', selectionOnly: true, updates: [] });
    const receipt = (request: any, revision: number) => f.emit({ type: 'navigated', activeId: request.id, requestId: request.requestId,
      serverInstanceId: 'instance', conversationAccess: { readOnly: false }, stateRevision: revision });
    receipt(second, 3); receipt(first, 2);
    f.emit({ ...f.state, conversationSyncVersion: 2, activeId: 'fork', stateRevision: 2 });
    expect(selected()).toMatchObject({ id: 'source', selectionRequestId: 'second' });
    expect(f.navigations()).toHaveLength(2);
    edit('Newer edit');
    f.emit({ ...saves()[0], type: 'draft-saved' });
    expect(host.setState.mock.calls.at(-1)![0].navigation.updates).toContainEqual(expect.objectContaining({ id: 'source', draft: expect.objectContaining({ text: 'Newer edit' }) }));
    await vi.advanceTimersByTimeAsync(310);
    expect(saves()[2]).toMatchObject({ sessionId: 'source', draft: { text: 'Newer edit' } });
    f.emit({ ...saves()[1], type: 'draft-saved', deferred: true });
    f.emit({ ...saves()[2], type: 'draft-saved' });
    command('flush', 'park');
    expect(selected().flushed).toBeUndefined();
    expect(host.setState.mock.calls.at(-1)![0].navigation.updates).toMatchObject([{ id: 'fork', draft: { text: 'Second draft' } }]);
    document.querySelector<HTMLButtonElement>('#send')!.click();
    expect(f.sent().filter(message => message.type === 'send')).toHaveLength(1);
    command('open', 'third', 'fork');
    expect(selected()).toMatchObject({ id: 'fork', selectionRequestId: 'third', unsaved: true });
    expect(input.value).toBe('Second draft');
    expect(f.sent().filter(message => message.type === 'send')).toHaveLength(1);
  } finally { history.replaceState(null, '', '/'); }
});

it('retries a failed draft in its own session and never reopens that session on completion', async () => {
  const parent = { postMessage: vi.fn() }; vi.stubGlobal('parent', parent);
  try {
    const f = await fixture({ readOnly: false }, '?projectView=launchpad&studioBotChats=1');
    f.emit({ ...f.state, conversationSyncVersion: 2 });
    const input = document.querySelector<HTMLTextAreaElement>('#message')!;
    const saves = () => f.sent().filter(message => message.type === 'conversation-draft');
    const command = (botChat: object) => window.dispatchEvent(new MessageEvent('message', { source: window.parent, data: { type: 'workflow-host', botChat } }));
    input.value = 'Not lost'; input.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(300);
    const original = saves()[0];
    f.emit({ ...original, type: 'error', requestType: 'conversation-draft', message: 'Configuration is busy. Try again.' });
    expect(document.querySelector<HTMLElement>('.composer-area [role=status]:not([hidden])')?.textContent).toContain('Retrying');
    command({ action: 'open', id: 'fork', requestId: 'open' });
    expect(f.navigations()).toMatchObject([{ id: 'fork', updates: [] }]);
    f.emit({ type: 'navigated', activeId: 'fork', requestId: f.navigations()[0].requestId });
    command({ action: 'flush', requestId: 'saved' });
    await vi.advanceTimersByTimeAsync(999);
    expect(saves()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(saves()[1]).toMatchObject({ sessionId: 'source', draft: original.draft });
    f.emit({ ...original, type: 'draft-saved' });
    expect(host.setState.mock.calls.at(-1)![0].navigation.updates).toHaveLength(1);
    f.emit({ ...saves()[1], type: 'draft-saved' });
    expect(parent.postMessage).toHaveBeenCalledWith(expect.objectContaining({ id: 'fork', flushed: 'saved' }), '*');
    expect(f.navigations()).toHaveLength(1);
    expect(input.value).toBe('');
    command({ action: 'new', requestId: 'new' });
    expect(f.navigations()[1].updates).toMatchObject([{ create: true, draft: { text: '' } }]);
    command({ action: 'new', requestId: 'new' });
    expect(f.navigations()).toHaveLength(2);
    expect(saves()).toHaveLength(2);
  } finally { history.replaceState(null, '', '/'); }
});

it('saves a new offline draft after leaving it without selecting or sending it on reconnect', async () => {
  const parent = { postMessage: vi.fn() }; vi.stubGlobal('parent', parent);
  try {
    const f = await fixture({ readOnly: false }, '?projectView=launchpad&studioBotChats=1');
    f.emit({ ...f.state, conversationSyncVersion: 2 });
    const command = (botChat: object) => window.dispatchEvent(new MessageEvent('message', { source: window.parent, data: { type: 'workflow-host', botChat } }));
    f.emit({ type: 'connection', status: 'disconnected' });
    command({ action: 'new', requestId: 'new' });
    const input = document.querySelector<HTMLTextAreaElement>('#message')!;
    input.value = 'Offline draft'; input.dispatchEvent(new Event('input', { bubbles: true }));
    const newId = host.setState.mock.calls.at(-1)![0].navigation.activeId;
    command({ action: 'open', id: 'source', requestId: 'return' });
    expect(input.value).toBe('');
    f.emit({ type: 'connection', status: 'connected' });
    const saved = f.sent().find(message => message.type === 'conversation-draft');
    expect(saved).toMatchObject({ sessionId: newId, create: true, draft: { text: 'Offline draft' } });
    f.emit({ ...saved, type: 'draft-saved' });
    expect(f.navigations()).toEqual([]);
    expect(f.sent().some(message => message.type === 'send')).toBe(false);
    expect(host.setState.mock.calls.at(-1)![0].navigation).toMatchObject({ activeId: 'source', updates: [] });
    expect(parent.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'source', selectionRequestId: 'return' }), '*');
  } finally { history.replaceState(null, '', '/'); }
});
