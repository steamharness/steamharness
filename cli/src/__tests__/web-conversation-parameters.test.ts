// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { projectParamArgs, projectWithUserSettings, type ConversationSession, type ParamState, type Project } from '../web/workflow-types';
import { AGENT_MODELS_CONFIGURATION_FIELD, AGENT_MODELS_CONFIGURATION_KEY, createConfigurationState, applyConfigurationAction, type ProjectConfigurationState } from '@steamharness/project-configuration';

const host = vi.hoisted(() => ({ postMessage: vi.fn(), getState: vi.fn(), setState: vi.fn() }));
vi.mock('../web/ui/host', () => ({ acquireProjectHost: () => host }));
const listeners: { target: EventTarget; type: string; listener: EventListenerOrEventListenerObject; options?: boolean | AddEventListenerOptions }[] = [];

afterEach(() => {
  window.dispatchEvent(new Event('pagehide'));
  for (const { target, type, listener, options } of listeners.splice(0)) target.removeEventListener(type, listener, options);
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); document.body.replaceChildren();
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
});

async function fixture({ dynamic = true, resolveOnInput = false, running = false, requiredModel = false, savedState }: {
  dynamic?: boolean; resolveOnInput?: boolean; running?: boolean; requiredModel?: boolean; savedState?: object;
} = {}) {
  vi.resetModules(); vi.useFakeTimers(); host.postMessage.mockReset(); host.getState.mockReturnValue(savedState); host.setState.mockReset();
  for (const target of [window, document]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, 'addEventListener').mockImplementation((type, listener, options) => {
      if (listener) listeners.push({ target, type, listener, options });
      add(type, listener, options);
    });
  }
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }));
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new Event('close')); } });
  const matches = Element.prototype.matches;
  vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector) {
    return selector === ':popover-open' ? false : matches.call(this, selector);
  });
  const frames = new Map<number, FrameRequestCallback>(); let frameId = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++frameId, callback); return frameId; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  const frame = () => { const callbacks = [...frames.values()]; frames.clear(); for (const callback of callbacks) callback(0); };
  document.body.innerHTML = '<div id="app"></div>';
  await import('../web/ui/main');
  const project: Project = {entryId:"main",aggregateName:"Test aggregate",defaultEntry:"main",entryRoot:'/parameters',entries:[{entryId:"main",name:"Main",type:'bot',root:".",entry:"index.ts"}], id: 'parameters', uri: 'file:///parameters', folderPath: '/parameters', name: 'Parameters', projectType: 'bot',
    fields: [
      { name: 'model', type: 'string', control: 'select', panel: 'auxiliary', resolveOnInput, required: requiredModel,
        options: requiredModel ? [] : [{ value: 'alpha', label: 'Alpha' }, { value: 'beta', label: 'Beta' }], defaultValue: requiredModel ? undefined : 'alpha' },
      { name: 'note', type: 'string', panel: 'auxiliary' },
      { name: 'mode', type: 'string', panel: 'mode', options: [{ value: 'build' }, { value: 'plan' }], defaultValue: 'build' },
    ],
    paramResolver: dynamic ? { enabled: true } : undefined,
    paramLayout: { actions: [
      { kind: 'quick', id: 'ai', label: 'Model', params: ['model'], summary: ['model'] },
      { kind: 'auxiliary', id: 'advanced', label: 'Advanced', params: ['note'] },
      { kind: 'mode', name: 'mode' }, { kind: 'slash', name: 'mode' },
    ] }, entrypoints: [], conversation: { inputQueue: { enabled: true } },
  };
  const sessions: ConversationSession[] = ['first', 'second'].map(id => ({ id, title: id, messages: [], createdAt: 1, updatedAt: 1 }));
  let state = { type: 'state', project, sessions, activeId: 'first', running, authenticationRevision: 1, parameterRevision: 1, serverInstanceId: 'instance', configurations: undefined as ProjectConfigurationState | undefined };
  const emit = (message: object) => window.dispatchEvent(new MessageEvent('message', { data: message }));
  host.postMessage.mockImplementation(message => {
    if (message.type === 'navigate') queueMicrotask(() => emit({ ...message, type: 'navigated', activeId: message.id }));
  });
  const receive = (patch: Partial<typeof state> = {}, render = true) => {
    state = { ...state, ...patch };
    if (patch.running !== undefined || running) {
      const session = state.sessions.find(session => session.id === state.activeId)!;
      session.activeRunId = state.running ? 'run' : undefined;
      session.messages = state.running ? [{ id: 'run', role: 'assistant', content: 'Working', status: 'running' }]
        : session.messages.map(message => message.status === 'running' ? { ...message, status: 'success' } : message);
    }
    emit(state); if (render) frame();
  };
  const requests = () => host.postMessage.mock.calls.map(([message]) => message).filter(message => message.type === 'resolve');
  const reply = (params: Record<string, ParamState> = {}, request = requests().at(-1)!) => emit({ ...request, type: 'params', params });
  const input = document.querySelector<HTMLTextAreaElement>('#message')!;
  const type = (text: string) => { input.value = text; input.dispatchEvent(new Event('input', { bubbles: true })); };
  const loading = () => !document.querySelector<HTMLElement>('#parameter-status')!.hidden;
  const action = (id: string) => document.querySelector<HTMLButtonElement>(`[data-action-id="${id}"]`)!;
  receive();
  return { project, sessions, emit, receive, requests, reply, input, type, loading, action };
}

function refreshOption() {
  return document.querySelector<HTMLButtonElement>('#slash-menu [data-command="refresh"]');
}

it('offers compaction during a reply, keeps other commands disabled and preserves the surrounding draft', async () => {
  const f = await fixture({ dynamic: false, running: true });
  f.project.conversation!.commands = [
    { command: 'compact', label: 'Compact', action: { kind: 'prompt', text: '/compact' } },
    { command: 'brief', label: 'Shorten', action: { kind: 'prompt', text: '/summarize' } },
    { command: 'export', label: 'Export', action: { kind: 'export' } },
    { command: 'summarize', label: 'Other', action: { kind: 'prompt', text: 'Summarize a file' } },
  ];
  f.receive();
  f.input.focus(); f.type('Keep this /');
  const action = (id: string) => document.querySelector<HTMLButtonElement>(`#slash-menu [data-command="${id}"]`)!;
  expect(action('compact').disabled).toBe(false);
  expect(action('brief').disabled).toBe(false);
  expect(action('summarize').disabled).toBe(true);
  expect(action('export').disabled).toBe(true);
  action('compact').click();
  const sent = host.postMessage.mock.calls.map(([msg]) => msg).find(msg => msg.type === 'command');
  expect(sent).toMatchObject({ command: 'compact', requestId: expect.any(String), sessionId: 'first' });
  expect(f.input.value).toBe('Keep this ');
  f.sessions[0].queuedInputs = [{ id: sent.requestId, text: '/compact', params: {}, attachments: [], createdAt: 1 }];
  f.receive();
  f.emit({ ...sent, type: 'command-executed' });
  expect(document.querySelector('#input-queue .queued-input-label')?.textContent).toContain('Compact context');
  expect(f.input.value).toBe('Keep this ');
  expect(host.postMessage.mock.calls.some(([msg]) => msg.type === 'stop')).toBe(false);
});

it('renders static parameters without a worker or loading state while typing and receiving run updates', async () => {
  const f = await fixture({ dynamic: false });
  expect(f.requests()).toHaveLength(0); expect(f.loading()).toBe(false);
  f.input.focus(); f.type('/');
  expect(refreshOption()).toBeNull();
  f.type('hello'); await vi.advanceTimersByTimeAsync(1000);
  f.receive({ running: true }); f.type('next turn'); await vi.advanceTimersByTimeAsync(1000);
  f.receive({ running: false });
  expect(f.requests()).toHaveLength(0); expect(f.loading()).toBe(false);
  expect(f.input.value).toBe('next turn');
});

it.each(['legacy', 'independent'])('opens a %s fork only for the current view request and exposes its source conversation', async kind => {
  const f = await fixture({ dynamic: false });
  f.project.conversation!.durable = { enabled: true };
  f.sessions[0].messages = [{ id: 'answer', role: 'assistant', content: 'Finished', status: 'success', entryId: 459 }];
  f.receive();
  const navigations = () => host.postMessage.mock.calls.map(([message]) => message).filter(message => message.type === 'navigate');
  const reply = { type: 'agent-receipt', projectUri: f.project.uri, sessionId: 'first', forkSessionId: 'fork', receipt: { status: 'accepted' } };
  f.emit({ ...reply, requestId: 'other-view' });
  f.emit({ type: 'agent-opened', projectUri: f.project.uri, sourceSessionId: 'first', sessionId: 'fork', requestId: 'other-open' });
  expect(navigations()).toEqual([]);
  document.querySelector<HTMLButtonElement>('.fork-message')!.click();
  document.querySelector<HTMLFormElement>('.action-dialog form')!.dispatchEvent(new Event('submit', { cancelable: true }));
  await vi.advanceTimersByTimeAsync(1);
  const request = host.postMessage.mock.calls.map(([message]) => message).find(message => message.command?.type === 'fork')!;
  expect(request).toMatchObject({ sessionId: 'first', command: { entryId: 459 } });
  f.emit({ ...reply, requestId: 'unrelated' }); expect(navigations()).toEqual([]);
  f.sessions.push({ id: 'fork', title: 'Fork of first', messages: [], ...(kind === 'legacy' ? { agentOwnerId: 'first', agentConversationId: 679 } : {}),
    forkSource: { sessionId: 'first', entryId: 459, ...(kind === 'independent' ? { agentOwnerId: 'first', agentConversationId: 679 } : {}) } });
  // The transport delivers state before the receipt, while rendering is deferred.
  f.receive({}, false);
  f.emit({ ...reply, requestId: request.command.requestId });
  await vi.advanceTimersByTimeAsync(1);
  expect(navigations().at(-1)).toMatchObject({ id: 'fork' });
  const source = document.querySelector<HTMLButtonElement>('#conversation-source')!;
  expect(source.hidden).toBe(false); expect(source.textContent).toBe('Fork · first');
  source.click(); await vi.advanceTimersByTimeAsync(1);
  expect(navigations().at(-1)).toMatchObject({ id: 'first' }); expect(source.hidden).toBe(true);
  const count = navigations().length;
  f.emit({ ...reply, requestId: request.command.requestId }); expect(navigations()).toHaveLength(count);
});

it('does not follow a late fork receipt after the user has left its source conversation', async () => {
  const f = await fixture({ dynamic: false });
  f.project.conversation!.durable = { enabled: true };
  f.sessions[0].messages = [{ id: 'answer', role: 'assistant', content: 'Finished', status: 'success', entryId: 459 }];
  f.sessions.push({ id: 'fork', title: 'Fork', messages: [], agentOwnerId: 'first', agentConversationId: 679 }); f.receive();
  document.querySelector<HTMLButtonElement>('.fork-message')!.click();
  document.querySelector<HTMLFormElement>('.action-dialog form')!.dispatchEvent(new Event('submit', { cancelable: true }));
  await vi.advanceTimersByTimeAsync(1);
  const request = host.postMessage.mock.calls.map(([message]) => message).find(message => message.command?.type === 'fork')!;
  document.querySelector<HTMLButtonElement>('[data-session-id="second"]')!.click(); await vi.advanceTimersByTimeAsync(1);
  f.emit({ type: 'agent-receipt', projectUri: f.project.uri, sessionId: 'first', requestId: request.command.requestId, forkSessionId: 'fork' });
  const navigations = host.postMessage.mock.calls.map(([message]) => message).filter(message => message.type === 'navigate');
  expect(navigations.at(-1)).toMatchObject({ id: 'second' });
  expect(document.querySelector<HTMLButtonElement>('#conversation-source')!.hidden).toBe(true);
});

it('does not navigate on a late success after the matching fork request failed', async () => {
  const f = await fixture({ dynamic: false }); f.project.conversation!.durable = { enabled: true };
  f.sessions[0].messages = [{ id: 'answer', role: 'assistant', content: 'Finished', status: 'success', entryId: 459 }];
  f.sessions.push({ id: 'fork', title: 'Fork', messages: [], agentOwnerId: 'first', agentConversationId: 679 }); f.receive();
  document.querySelector<HTMLButtonElement>('.fork-message')!.click();
  document.querySelector<HTMLFormElement>('.action-dialog form')!.dispatchEvent(new Event('submit', { cancelable: true }));
  await vi.advanceTimersByTimeAsync(1);
  const request = host.postMessage.mock.calls.map(([message]) => message).find(message => message.command?.type === 'fork')!;
  const context = { projectUri: f.project.uri, sessionId: 'first', requestId: request.requestId };
  f.emit({ ...context, type: 'error', requestType: 'agent-command', errorScope: 'fork', message: 'Could not fork' });
  f.emit({ ...context, type: 'agent-receipt', forkSessionId: 'fork' });
  await vi.advanceTimersByTimeAsync(1);
  expect(host.postMessage.mock.calls.some(([message]) => message.type === 'navigate')).toBe(false);
});

it('correlates child navigation with its request and source conversation', async () => {
  const f = await fixture({ dynamic: false }); f.project.conversation!.durable = { enabled: true };
  f.sessions[0].messages = [{ id: 'answer', role: 'assistant', content: 'Finished', status: 'success' }];
  f.sessions[0].agent = { version: 1, ownerId: 'owner', revision: 1, conversationId: 1, foreground: false, backgroundCount: 0, epoch: 0,
    configuration: { version: 0, provider: 'fixture', model: 'model', effort: 'high' }, prompt: { hash: 'prompt', version: 1 }, plan: { version: 0, items: [] },
    conversations: [{ id: 1, title: 'Main', background: false }, { id: 2, parentId: 1, title: 'Child', background: false }], contexts: [],
    tasks: [], history: [{ id: 42, conversationId: 1, childConversationId: 2, kind: 'project.delegation', label: 'Research', status: 'completed',
      background: false, stopping: false, blockedOn: [] }], turns: [], receipts: [], records: [], usage: [] };
  f.sessions.push({ id: 'child', title: 'Research', messages: [], agentOwnerId: 'first', agentConversationId: 2 }); f.receive();
  document.querySelector<HTMLButtonElement>('.subagents-button')!.click();
  document.querySelector<HTMLButtonElement>('.subagent-open')!.click();
  const request = host.postMessage.mock.calls.map(([message]) => message).find(message => message.type === 'agent-open')!;
  expect(request).toMatchObject({ sessionId: 'first', conversationId: 2, agentOwner: 'owner', requestId: expect.any(String) });
  f.emit({ type: 'agent-opened', requestId: 'other', sourceSessionId: 'first', projectUri: f.project.uri, sessionId: 'child' });
  expect(host.postMessage.mock.calls.some(([message]) => message.type === 'navigate')).toBe(false);
  f.emit({ type: 'agent-opened', requestId: request.requestId, sourceSessionId: 'first', projectUri: f.project.uri, sessionId: 'child' });
  await vi.advanceTimersByTimeAsync(1);
  expect(host.postMessage.mock.calls.map(([message]) => message).filter(message => message.type === 'navigate').at(-1)).toMatchObject({ id: 'child' });
  expect(document.querySelector<HTMLButtonElement>('#conversation-source')!.textContent).toBe('Subagent · first');
});

it('keeps file selection and response retry available while typing saves the current draft', async () => {
  const f = await fixture(); f.reply();
  f.sessions[0].messages = [{ id: 'answer', role: 'assistant', content: 'Finished answer', status: 'success' }];
  f.receive(); f.input.focus();
  host.postMessage.mockImplementation(() => undefined);
  const attach = document.querySelector<HTMLButtonElement>('#attach')!;
  const retry = document.querySelector<HTMLButtonElement>('.retry-message')!;
  const icons = [attach.firstElementChild, retry.firstElementChild];
  for (const text of ['h', 'hello', 'hello 中文']) {
    f.type(text); await vi.advanceTimersByTimeAsync(300);
    const request = host.postMessage.mock.calls.map(([message]) => message).filter(message => message.type === 'navigate').at(-1)!;
    expect(request.updates[0].draft.text).toBe(text);
    expect([attach.disabled, retry.disabled]).toEqual([false, false]);
    expect([attach.firstElementChild, retry.firstElementChild]).toEqual(icons);
    expect(document.activeElement).toBe(f.input); expect(f.input.value).toBe(text);
    f.emit({ type: 'navigated', requestId: request.requestId, activeId: request.id });
    expect([attach.disabled, retry.disabled]).toEqual([false, false]);
  }
  expect(f.requests()).toHaveLength(1); expect(f.loading()).toBe(false);
});

it('keeps waiting for an in-flight conversation switch when returning to the server conversation', async () => {
  const f = await fixture({ dynamic: false });
  for (const session of f.sessions) session.messages = [{ id: `answer-${session.id}`, role: 'assistant', content: 'Finished answer', status: 'success' }];
  f.receive(); host.postMessage.mockImplementation(() => undefined);
  const controls = () => [document.querySelector<HTMLButtonElement>('#attach')!.disabled,
    document.querySelector<HTMLButtonElement>('.retry-message')!.disabled];
  const navigation = () => host.postMessage.mock.calls.map(([message]) => message).filter(message => message.type === 'navigate').at(-1)!;
  document.querySelector<HTMLButtonElement>('[data-session-id="second"]')!.click();
  const second = navigation(); expect(controls()).toEqual([true, true]);
  document.querySelector<HTMLButtonElement>('[data-session-id="first"]')!.click();
  expect(controls()).toEqual([true, true]);
  f.emit({ type: 'navigated', requestId: second.requestId, activeId: second.id });
  const first = navigation(); expect(first.id).toBe('first'); expect(controls()).toEqual([true, true]);
  f.emit({ type: 'navigated', requestId: first.requestId, activeId: first.id });
  expect(controls()).toEqual([false, false]);
});

it('sends consecutive inputs immediately while earlier submissions are still unconfirmed', async () => {
  const f = await fixture({ dynamic: false });
  const send = document.querySelector<HTMLButtonElement>('#send')!;
  for (const text of ['First request', 'Second request', 'Third request']) {
    f.type(text);
    expect(send.disabled).toBe(false); expect(send.querySelector('.codicon-loading')).toBeNull();
    expect(f.action('ai').disabled).toBe(false);
    send.click(); expect(f.input.value).toBe('');
  }
  const sent = host.postMessage.mock.calls.map(([message]) => message).filter(message => message.type === 'send');
  expect(sent.map(message => message.text)).toEqual(['First request', 'Second request', 'Third request']);
  expect(new Set(sent.map(message => message.requestId)).size).toBe(3);
  expect(document.querySelectorAll('#input-queue .queued-input')).toHaveLength(2);
  expect(document.querySelector('#input-queue .codicon-loading')).toBeNull();
  await vi.advanceTimersByTimeAsync(0);
  expect(document.querySelector<HTMLButtonElement>('#attach')!.disabled).toBe(false);
});

it('sends a new stopped-conversation input directly and leaves the old paused queue intact', async () => {
  const f = await fixture({ dynamic: false });
  f.sessions[0].queuePaused = true;
  f.sessions[0].messages = [{ id: 'stopped', role: 'assistant', content: '', status: 'aborted' }];
  f.sessions[0].queuedInputs = [{ id: 'old', text: 'Wait for success', params: {}, attachments: [], createdAt: 1 }];
  f.receive(); f.type('New request'); document.querySelector<HTMLButtonElement>('#send')!.click();
  const calls = host.postMessage.mock.calls.map(([message]) => message);
  expect(calls.filter(message => message.type === 'send').map(message => message.text)).toEqual(['New request']);
  expect(calls.some(message => message.type === 'queue-run' || message.type === 'queue-promote')).toBe(false);
  expect(Array.from(document.querySelectorAll('#input-queue .queued-input')).map(row => (row as HTMLElement).dataset.id)).toEqual(['old']);
  expect(document.querySelector('#transcript .message.user')?.textContent).toContain('New request');
});

it.each(['queue-promote', 'queue-remove'] as const)('responds immediately to %s, restores errors and retries the same identity', async type => {
  const f = await fixture({ dynamic: false });
  f.sessions[0].queuePaused = true;
  f.sessions[0].queuedInputs = [{ id: 'queued', text: 'Queued input', params: {}, attachments: [], createdAt: 1 }];
  f.receive();
  const selector = type === 'queue-promote' ? '[aria-label="Send now"]' : '[aria-label="Withdraw input"]';
  document.querySelector<HTMLButtonElement>(`#input-queue ${selector}`)!.click();
  expect(document.querySelector('#input-queue .queued-input')).toBeNull();
  const request = host.postMessage.mock.calls.map(([message]) => message).find(message => message.type === type);
  expect(request).toMatchObject({ id: 'queued', sessionId: 'first' });
  f.receive(); expect(document.querySelector('#input-queue .queued-input')).toBeNull();
  f.emit({ ...request, type: 'error', requestType: type, message: 'Temporary failure' });
  expect(document.querySelector('#input-queue .queued-input-error')?.textContent).toBe('Temporary failure');
  document.querySelector<HTMLButtonElement>('#input-queue [aria-label="Retry"]')!.click();
  expect(document.querySelector('#input-queue .queued-input')).toBeNull();
  expect(host.postMessage.mock.calls.map(([message]) => message).filter(message => message.type === type)).toEqual([request, request]);
});

it.each(['queue-promote', 'queue-remove'] as const)('handles unsent local %s while a new conversation is being created', async type => {
  const f = await fixture({ dynamic: false });
  f.project.conversation!.durable = { enabled: true };
  for (const session of f.sessions) session.messages = [{ role: 'user', content: 'Previous request' }];
  f.receive(); host.postMessage.mockImplementation(() => undefined);
  document.querySelector<HTMLButtonElement>('#new')!.click();
  const navigation = host.postMessage.mock.calls.map(([message]) => message).filter(message => message.type === 'navigate').at(-1)!;
  f.type('First local'); document.querySelector<HTMLButtonElement>('#send')!.click();
  f.type('Second local'); document.querySelector<HTMLButtonElement>('#send')!.click();
  const row = document.querySelector<HTMLElement>('#input-queue .queued-input')!;
  expect(row).not.toBeNull();
  row.querySelector<HTMLButtonElement>(type === 'queue-promote' ? '[aria-label="Send now"]' : '[aria-label="Withdraw input"]')!.click();
  expect(document.querySelector('#input-queue .queued-input')).toBeNull();
  await Promise.resolve();
  f.emit({ type: 'navigated', requestId: navigation.requestId, activeId: navigation.id });
  const sends = host.postMessage.mock.calls.map(([message]) => message).filter(message => message.type === 'send');
  expect(sends.map(message => message.text)).toEqual(type === 'queue-remove' ? ['First local'] : ['First local', 'Second local']);
  expect(host.postMessage.mock.calls.map(([message]) => message).filter(message => message.type === type)).toEqual([]);
  if (type === 'queue-promote') {
    expect(sends[1].mode).toBe('followUp');
    f.emit({ type: 'sent', requestId: sends[1].requestId, sessionId: navigation.id, projectUri: f.project.uri });
    expect(host.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type, id: sends[1].requestId, sessionId: navigation.id }));
  }
});

it('does not stop or send on empty Enter while a Bot has queued work', async () => {
  const f = await fixture({ dynamic: false, running: true });
  f.sessions[0].queuedInputs = [{ id: 'queued', text: 'Wait for the current reply', params: {}, attachments: [], createdAt: 1 }];
  f.receive();
  const enter = (options: KeyboardEventInit = {}) => new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options });
  const send = document.querySelector<HTMLButtonElement>('#send')!;
  const operations = () => host.postMessage.mock.calls.map(([message]) => message)
    .filter(message => ['send', 'stop', 'queue-promote', 'queue-run'].includes(message.type) || message.command?.type === 'cancel');
  for (const draft of ['', ' \t\n ']) {
    f.type(draft);
    const event = enter(); f.input.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(f.input.value).toBe(draft);
    expect(operations()).toEqual([]);
    expect(send.ariaLabel).toBe('Stop');
    expect(document.querySelector('#input-queue .queued-input-label')?.textContent).toBe('Wait for the current reply');
  }
  f.type('Follow-up');
  for (const event of [enter({ shiftKey: true }), enter({ isComposing: true })]) {
    f.input.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(operations()).toEqual([]);
  }
  f.input.dispatchEvent(enter());
  expect(operations()).toEqual([expect.objectContaining({ type: 'send', mode: 'followUp', text: 'Follow-up' })]);
  expect(f.input.value).toBe('');
  send.click();
  expect(operations()[1]).toMatchObject({ type: 'stop', runId: 'run' });
});

it('keeps ordinary Send now intent until admission so the host can interrupt the current run', async () => {
  const f = await fixture({ dynamic: false, running: true });
  f.type('Interrupt with this'); document.querySelector<HTMLButtonElement>('#send')!.click();
  const send = host.postMessage.mock.calls.map(([message]) => message).find(message => message.type === 'send');
  document.querySelector<HTMLButtonElement>('#input-queue [aria-label="Send now"]')!.click();
  expect(document.querySelector('#input-queue .queued-input')).toBeNull();
  expect(host.postMessage.mock.calls.some(([message]) => message.type === 'queue-promote')).toBe(false);
  f.emit({ type: 'sent', requestId: send.requestId, sessionId: 'first', projectUri: f.project.uri });
  expect(host.postMessage.mock.calls.map(([message]) => message).find(message => message.type === 'queue-promote')).toMatchObject({ id: send.requestId });
  expect(send.mode).toBe('followUp');
});

it('restores an optimistically withdrawn row when the host rejects message transport', async () => {
  const f = await fixture({ dynamic: false });
  f.sessions[0].queuedInputs = [{ id: 'retained', text: 'Retain this', params: {}, attachments: [], createdAt: 1 }];
  f.receive(); host.postMessage.mockImplementation(message => message.type === 'queue-remove' ? false : undefined);
  document.querySelector<HTMLButtonElement>('#input-queue [aria-label="Withdraw input"]')!.click();
  expect(document.querySelector('#input-queue .queued-input')).toBeNull();
  await vi.advanceTimersByTimeAsync(0);
  expect(document.querySelector('#input-queue .queued-input-label')?.textContent).toBe('Retain this');
  expect(document.querySelector('#input-queue .queued-input-error')?.textContent).toContain('Message delivery was not confirmed');
});

it('resolves the queued model label for Send now even if the current composer selects another model', async () => {
  const f = await fixture({ dynamic: false, running: true });
  f.project.fields[0].options = [{ value: 'alpha', label: 'Alpha' }, { value: 'system_queued', label: 'Queued model' }];
  f.sessions[0].queuedInputs = [{ id: 'queued', text: 'Queued input', params: { model: 'system_queued' }, attachments: [], createdAt: 1 }];
  f.receive();
  document.querySelector<HTMLButtonElement>('#input-queue [aria-label="Send now"]')!.click();
  await Promise.resolve();
  const preview = document.querySelector('[data-message-id="promotion:queued:assistant"] .message-metadata');
  expect(preview?.textContent).toContain('Queued model');
  expect(preview?.textContent).not.toContain('system_queued');
});

it('shows the configured model name in the immediate reply and the persisted answer without reloading options', async () => {
  const f = await fixture();
  const id = '11111111-2222-4333-8444-555555555555';
  f.reply({ model: { value: id, resolvedOptions: [{ value: id, label: 'Configured AI model' }] } });
  f.type('Hello');
  document.querySelector<HTMLButtonElement>('#send')!.click();
  const sent = host.postMessage.mock.calls.map(([message]) => message).find(message => message.type === 'send');
  expect(sent.params.model).toBe(id);
  expect(document.querySelector('.message.assistant .message-metadata')?.textContent).toContain('Configured AI model');
  expect(document.querySelector('.message.assistant .message-metadata')?.textContent).not.toContain(id);
  f.sessions[0].messages = [
    { role: 'user', content: 'Hello' },
    { id: sent.requestId, role: 'assistant', content: 'Hi', status: 'success', model: 'Configured AI model' },
  ];
  f.receive({ sessions: [...f.sessions] });
  expect(document.querySelector('.message.assistant .message-metadata')?.textContent).toBe('Configured AI model');
  expect(f.requests()).toHaveLength(1);
});

it('keeps historical prose and model names visible after replacing the configured models and sending another turn', async () => {
  const f = await fixture(); f.reply({ model: { value: 'old', resolvedOptions: [{ value: 'old', label: 'Original model' }] } });
  const configurations = createConfigurationState([AGENT_MODELS_CONFIGURATION_FIELD], () => 'current');
  const original = { id: 'old-reply', role: 'assistant' as const, content: 'Original model response', status: 'success', model: 'Original model',
    items: [{ id: 'old-output', content: 'Original model response', contentType: 'markdown', collapsed: false }] };
  f.sessions[0].messages = [{ role: 'user', content: 'First input' }, original];
  f.receive({ configurations, sessions: [...f.sessions] });
  const updated = applyConfigurationAction(configurations, { action: 'save', revision: configurations.revision, id: 'current', values: {
    [AGENT_MODELS_CONFIGURATION_KEY]: [{ id: 'new', name: 'New model', source: 'system', credentialId: 'subscription', model: 'new-model' }],
  } }, () => crypto.randomUUID());
  f.receive({ configurations: updated, parameterRevision: 2 });
  f.reply({ model: { value: 'new', resolvedOptions: [{ value: 'new', label: 'New model' }] } });
  f.type('Next input'); document.querySelector<HTMLButtonElement>('#send')!.click();
  const sent = host.postMessage.mock.calls.map(([message]) => message).find(message => message.type === 'send');
  expect(sent.params.model).toBe('new');
  const messages = Array.from(document.querySelectorAll('.message.assistant'));
  expect(messages).toHaveLength(2);
  expect(messages[0].querySelector('.message-metadata')?.textContent).toBe('Original model');
  const prose = messages[0].querySelector('.message-output')!;
  expect(prose.textContent).toContain('Original model response'); expect(prose.querySelector('.conversation-process')).toBeNull();
  expect(messages[1].querySelector('.message-metadata')?.textContent).toContain('New model');
});

it('guides an empty Agent model list to the active configuration and preserves the message draft', async () => {
  const f=await fixture();f.reply({model:{value:null,resolvedOptions:[]}});
  const configurations=createConfigurationState([AGENT_MODELS_CONFIGURATION_FIELD],()=> 'current');
  f.sessions[0]={...f.sessions[0],messages:[{id:'failed',role:'assistant',content:'',status:'failed',error:'Add a model in Project configurations before running the Agent.'}]};
  f.receive({configurations,sessions:[...f.sessions]});f.type('Keep my message');
  expect(f.action('ai').textContent).toContain('Configure model');expect(f.action('ai').disabled).toBe(false);
  const errorAction=document.querySelector<HTMLButtonElement>('.configure-model-message')!;
  expect(errorAction.hidden).toBe(false);
  const feedback=errorAction.closest<HTMLElement>('.message-feedback')!;
  expect(feedback.hidden).toBe(false);expect(feedback.classList.contains('model-configuration-required')).toBe(true);
  expect(feedback.querySelector('.message-error')?.textContent).toBe(f.sessions[0].messages[0].error);
  expect(errorAction.closest('.message-actions')).toBeNull();
  expect(errorAction.getAttribute('aria-haspopup')).toBe('dialog');expect(errorAction.getAttribute('aria-controls')).toBe('project-information-dialog');
  f.action('ai').focus();f.action('ai').click();
  const request=host.postMessage.mock.calls.map(([message])=>message).find(message=>message.type==='project-configuration'&&message.call.action==='get');
  f.emit({type:'project-configuration-result',requestId:request.requestId,value:configurations});await Promise.resolve();
  const dialog=document.querySelector<HTMLDialogElement>('.project-information-dialog')!;
  expect(dialog.open).toBe(true);expect(document.querySelector<HTMLElement>('.configuration-body')!.hidden).toBe(false);
  expect(document.activeElement?.textContent).toBe('Add model');expect(f.input.value).toBe('Keep my message');
  dialog.close();expect(document.activeElement).toBe(f.action('ai'));
  errorAction.focus();errorAction.click();
  const errorRequest=host.postMessage.mock.calls.map(([message])=>message).filter(message=>message.type==='project-configuration'&&message.call.action==='get').at(-1)!;
  f.emit({type:'project-configuration-result',requestId:errorRequest.requestId,value:configurations});await Promise.resolve();
  expect(dialog.open).toBe(true);expect(document.activeElement?.textContent).toBe('Add model');expect(f.input.value).toBe('Keep my message');
  dialog.close();expect(document.activeElement).toBe(errorAction);
  const saved=applyConfigurationAction(configurations,{action:'save',id:'current',revision:configurations.revision,values:{[AGENT_MODELS_CONFIGURATION_KEY]:[
    {id:'saved',name:'Saved model',model:'example',source:'third-party',apiKind:'openai-completions',baseUrl:'https://models.example/v1',apiKey:'test-only-key'},
  ]}}, () => crypto.randomUUID());
  f.receive({configurations:saved,parameterRevision:2});f.reply({model:{value:'saved',resolvedOptions:[{value:'saved',label:'Saved model'}]}});
  expect(f.action('ai').textContent).toContain('Saved model');expect(errorAction.hidden).toBe(true);expect(f.input.value).toBe('Keep my message');
  expect(feedback.classList.contains('model-configuration-required')).toBe(false);
  expect(feedback.querySelector('.message-error')?.textContent).toBe(f.sessions[0].messages[0].error);
  f.sessions[0].messages=[{id:'failed',role:'assistant',content:'',status:'running',error:'Previous model error'}];
  f.receive({sessions:[...f.sessions]});
  expect(feedback.hidden).toBe(true);expect(errorAction.hidden).toBe(true);
});

it('opens user model settings directly for an empty list and keeps the draft when configured choices arrive', async () => {
  const f = await fixture({ requiredModel: true });
  const project = { ...f.project, fields: f.project.fields.map(field => field.name === 'model'
    ? { ...field, userSetting: { key: 'agent.model' as const, mode: 'default' as const }, userSettingValue: '' } : field) };
  f.receive({ project, parameterRevision: 2 });
  f.reply({ model: { resolvedOptions: [], disabled: true } });
  f.type('Keep my model setup draft');
  expect(f.action('ai').textContent).toContain('Configure model');
  expect(f.action('ai').title).toContain('No available models. Open Settings to add a model.');
  f.action('ai').click();
  expect(host.postMessage).toHaveBeenCalledWith({ type: 'open-user-setting', key: 'agent.model' });
  expect(document.querySelector<HTMLElement>('#parameter-popover')!.hidden).toBe(true);
  expect(f.input.value).toBe('Keep my model setup draft');
  f.receive({ project: { ...project, fields: project.fields.map(field => field.name === 'model' ? { ...field, userSettingValue: 'saved' } : field) }, parameterRevision: 3 });
  f.reply({ model: { resolvedOptions: [{ value: 'saved', label: 'Saved user model' }], disabled: false } });
  f.action('ai').click();
  expect(document.querySelector('[role=option]')?.textContent).toContain('Saved user model');
  expect(host.postMessage.mock.calls.filter(([message]) => message.type === 'open-user-setting')).toHaveLength(1);
  expect(f.input.value).toBe('Keep my model setup draft');
});

const modelOption = (id: string) => document.querySelector<HTMLButtonElement>(`#parameter-popover [data-focus-key="option:${id}"]`)!;
const switchNotice = () => document.querySelector<HTMLElement>('.model-switch-notice');
const compaction = (status: string, summary?: string, auto = false) => ({
  id: 'compact', content: { type: 'compaction', auto, status, summary },
  metadata: { kind: 'agent-part', partType: 'compaction', status },
});

it.each([false, true])('compacts once from the switch prompt with the current selection and preserves the draft (running=%s)', async running => {
  const f = await fixture({ dynamic: false });
  f.project.conversation!.commands = [
    { command: 'compact', label: 'Unrelated', action: { kind: 'prompt', text: 'Shorten a file' } },
    { command: 'brief', label: 'Summarize', action: { kind: 'prompt', text: '/summarize' } },
  ];
  f.project.fields.push({ name: 'effort', type: 'string', control: 'select', options: [{ value: 'high' }], defaultValue: 'high' });
  f.sessions[0].messages = [{ id: 'answer', role: 'assistant', content: 'Done', status: 'success' }];
  f.receive({ running });
  f.type('Keep this draft');
  f.action('ai').click();
  modelOption('beta').click();
  const compact = switchNotice()!.querySelector<HTMLButtonElement>('.model-switch-compact')!;
  expect(compact.hidden || compact.disabled).toBe(false);
  expect(compact.title).toBe(running ? 'Queue context compaction before later messages.' : 'Compact context');
  const confirm = switchNotice()!.querySelector<HTMLButtonElement>('.primary')!;
  compact.click(); compact.click(); confirm.click();
  expect(switchNotice()).toBeNull();
  expect(document.querySelector<HTMLElement>('#parameter-popover')!.hidden).toBe(true);
  const commands = host.postMessage.mock.calls.map(([message]) => message).filter(message => message.type === 'command');
  expect(commands).toEqual([expect.objectContaining({ command: 'brief', sessionId: 'first', requestId: expect.any(String),
    params: expect.objectContaining({ model: 'alpha', effort: 'high' }) })]);
  expect(host.postMessage.mock.calls.some(([message]) => ['stop', 'send'].includes(message.type))).toBe(false);
  expect(f.action('ai').textContent).toContain('Alpha');
  expect(f.input.value).toBe('Keep this draft');
  if (running) {
    f.sessions[0].queuedInputs = [{ id: commands[0].requestId, text: '/summarize', params: commands[0].params, attachments: [], createdAt: 1 }];
    f.receive();
  }
  f.emit({ ...commands[0], type: 'command-executed' });
  if (running) {
    f.action('ai').click();
    modelOption('beta').click();
    expect(switchNotice()).not.toBeNull();
    modelOption('beta').click();
    expect(f.action('ai').textContent).toContain('Beta');
    expect(document.querySelector('.queued-input-model')?.textContent).toBe('Alpha');
    expect(document.querySelector<HTMLElement>('.queued-input-effort')?.hidden).toBe(true);
  }
  expect(f.input.value).toBe('Keep this draft');
});

it.each(['click', 'enter'])('saves an edited compaction in place via %s, using its queued settings', async via => {
  const f = await fixture({ dynamic: false });
  f.project.conversation!.commands = [{ command: 'compact', label: 'Summarize', action: { kind: 'prompt', text: '/compact' } }];
  f.receive({ running: true });
  f.action('ai').click();
  modelOption('beta').click(); modelOption('beta').click();
  const session = f.sessions[0];
  session.queuedInputs = [{ id: 'summary', text: '/compact', params: { model: 'alpha' }, attachments: [], createdAt: 1, hostQueued: true }];
  session.draft = { text: '/compact', attachments: [], editingQueueId: 'summary' };
  session.parameterValues = { '': { model: 'alpha' } };
  f.receive({ sessions: structuredClone(f.sessions) });
  expect(f.input.value).toBe('/compact');
  if (via === 'enter') {
    f.input.focus(); f.input.setSelectionRange(8, 8);
    f.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  } else document.querySelector<HTMLButtonElement>('#send')!.click();
  const requests = host.postMessage.mock.calls.map(([message]) => message).filter(message => ['command', 'send', 'stop'].includes(message.type));
  expect(requests).toEqual([expect.objectContaining({ type: 'send', text: '/compact', editingQueueId: 'summary',
    params: expect.objectContaining({ model: 'alpha' }) })]);
});

it('does not treat a custom command named compact as a summary action', async () => {
  const f = await fixture({ dynamic: false });
  f.project.conversation!.commands = [{ command: 'compact', label: 'Other', action: { kind: 'prompt', text: 'Shorten a file' } }];
  f.sessions[0].messages = [{ role: 'assistant', content: 'Finished' }];
  f.receive();
  f.action('ai').click(); modelOption('beta').click();
  const button = switchNotice()!.querySelector<HTMLButtonElement>('.model-switch-compact')!;
  expect(button.hidden).toBe(true);
  button.click();
  expect(host.postMessage.mock.calls.some(([message]) => message.type === 'command')).toBe(false);
});

it('uses the current durable conversation for native compaction when no slash command is declared', async () => {
  const f = await fixture({ dynamic: false });
  f.project.conversation!.durable = { enabled: true };
  const session = f.sessions[0];
  session.agentConversationId = 2;
  session.agent = { version: 1, ownerId: 'owner', revision: 1, conversationId: 1, foreground: false, backgroundCount: 0, epoch: 0,
    configuration: { version: 0, provider: 'fixture', model: 'alpha', effort: 'high' }, prompt: { hash: 'prompt', version: 1 }, plan: { version: 0, items: [] },
    conversations: [{ id: 1, title: 'Main', background: false }, { id: 2, parentId: 1, title: 'Child', background: false }], contexts: [],
    tasks: [], history: [], turns: [], receipts: [], records: [], usage: [] };
  session.messages = [{ role: 'assistant', content: 'Done', status: 'success' }];
  f.receive();
  f.action('ai').click(); modelOption('beta').click();
  const compact = switchNotice()!.querySelector<HTMLButtonElement>('.model-switch-compact')!;
  expect(compact.hidden).toBe(false);
  compact.click(); compact.click();
  const requests = host.postMessage.mock.calls.map(([msg]) => msg).filter(msg => msg.type === 'agent-command');
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ sessionId: 'first', agentOwner: 'owner',
    command: { type: 'compact', targetId: 2, requestId: requests[0].requestId } });
  expect(f.action('ai').textContent).toContain('Alpha');
});

it('dismisses a pending warning on successful compaction and lets the user pick a model in one click', async () => {
  const f = await fixture({ dynamic: false });
  const session = f.sessions[0];
  session.messages = [{ id: 'answer', role: 'assistant', status: 'success', content: 'Done', items: [compaction('running')] }];
  f.receive();
  f.type('Keep this draft');
  f.action('ai').click();
  modelOption('beta').click();
  const stale = switchNotice()!.querySelector<HTMLButtonElement>('.primary')!;
  session.messages[0].items = [
    { content: 'Done' }, compaction('success', 'Saved decision'),
    { id: 'usage', display: { type: 'ring', placement: 'composer-right' }, content: { value: 10, total: 200 } },
    { metadata: { kind: 'entry-card' }, content: {} },
  ];
  f.receive({ sessions: structuredClone(f.sessions) });
  expect(switchNotice()).toBeNull();
  expect(modelOption('beta').dataset.pendingSwitch).toBeUndefined();
  stale.click();
  expect(f.action('ai').textContent).toContain('Alpha');
  modelOption('beta').click();
  expect(switchNotice()).toBeNull();
  expect(f.action('ai').textContent).toContain('Beta');
  expect(f.input.value).toBe('Keep this draft');
});

it('keeps the exemption in the compacted conversation until a queued follow-up starts, preserving direct return', async () => {
  const f = await fixture({ dynamic: false });
  f.project.fields[0].options!.push({ value: 'gamma', label: 'Gamma' });
  const [first, second] = f.sessions;
  first.messages = [{ id: 'answer', role: 'assistant', content: 'Done', items: [compaction('success', 'Summary')] }];
  first.queuedInputs = [{ id: 'next', text: 'Continue', params: {}, attachments: [], createdAt: 1 }];
  second.messages = [{ id: 'other', role: 'assistant', content: 'Other' }];
  f.receive({ activeId: 'second' });
  f.action('ai').click();
  modelOption('beta').click();
  expect(switchNotice()).not.toBeNull();
  f.receive({ activeId: 'first' });
  f.action('ai').click();
  modelOption('beta').click();
  expect(f.action('ai').textContent).toContain('Beta');
  first.queuedInputs = [];
  first.messages.push({ id: 'next', role: 'user', content: 'Continue' }, { id: 'reply', role: 'assistant', content: '', status: 'running' });
  f.receive();
  f.action('ai').click();
  modelOption('gamma').click();
  expect(switchNotice()?.textContent).toContain('Switch to Gamma?');
  modelOption('alpha').click();
  expect(switchNotice()).toBeNull();
  expect(f.action('ai').textContent).toContain('Alpha');
});

it('requires a real summary as the last model activity, including for automatic compaction', async () => {
  const f = await fixture({ dynamic: false });
  const compacted = compaction('success', 'Saved context', true);
  for (const items of [
    [compaction('failed')], [compaction('aborted')], [compaction('success', '  ')],
    [compacted, { content: 'Answer after automatic compaction' }],
  ]) {
    f.sessions[0].messages = [{ id: 'reply', role: 'assistant', content: '', status: 'success', items }];
    f.receive();
    f.action('ai').click();
    modelOption('beta').click();
    expect(switchNotice()?.textContent).toContain('Switch to Beta?');
    modelOption('alpha').click();
  }
  f.sessions[0].messages[0].items = [compacted];
  f.receive();
  f.action('ai').click();
  modelOption('beta').click();
  expect(switchNotice()).toBeNull();
  expect(f.action('ai').textContent).toContain('Beta');
});

it('holds a model switch until confirmation, even across a streaming update, without affecting the draft', async () => {
  const f = await fixture({ dynamic: false });
  f.receive({ running: true });
  f.type('Keep this draft');
  f.action('ai').click();
  const beta = modelOption('beta');
  beta.click();
  expect(switchNotice()?.textContent).toContain('Switch to Beta?');
  expect(switchNotice()?.textContent).toContain('context cache');
  expect(modelOption('alpha').getAttribute('aria-selected')).toBe('true');
  expect(f.action('ai').textContent).toContain('Alpha');
  f.receive({ sessions: structuredClone(f.sessions) });
  expect(modelOption('beta')).toBe(beta);
  switchNotice()!.querySelector<HTMLButtonElement>('.primary')!.click();
  expect(switchNotice()).toBeNull();
  expect(document.querySelector<HTMLElement>('#parameter-popover')!.hidden).toBe(true);
  expect(f.action('ai').textContent).toContain('Beta');
  expect(f.input.value).toBe('Keep this draft');
  expect(host.postMessage.mock.calls.some(([message]) => message.type === 'command')).toBe(false);
  f.action('ai').click();
  modelOption('alpha').click();
  expect(switchNotice()).toBeNull();
  expect(f.action('ai').textContent).toContain('Alpha');
});

it('only a repeated click on the pending model switches, and only the previous selection can switch back directly', async () => {
  const f = await fixture({ dynamic: false });
  f.sessions[0].messages = [{ id: 'answer', role: 'assistant', content: 'Finished', status: 'success' }];
  const project: Project = { ...f.project, fields: f.project.fields.map(field => field.name === 'model' ? {
    ...field, userSetting: { key: 'agent.model', mode: 'default' }, userSettingValue: 'alpha', defaultValue: '',
    options: [...field.options!, { value: 'gamma', label: 'Gamma' }],
    userModelSources: { alpha: 'system', beta: 'system', gamma: 'third-party' },
  } : field) };
  f.receive({ project });
  f.action('ai').click();
  modelOption('beta').click();
  const confirm = switchNotice()!.querySelector<HTMLButtonElement>('.primary')!;
  modelOption('gamma').click();
  confirm.click();
  expect(switchNotice()?.textContent).toContain('Switch to Gamma?');
  expect(document.querySelectorAll('.model-switch-notice')).toHaveLength(1);
  expect(modelOption('beta').dataset.pendingSwitch).toBeUndefined();
  expect(modelOption('gamma').dataset.pendingSwitch).toBe('true');
  expect(f.action('ai').textContent).toContain('Alpha');
  modelOption('gamma').click();
  expect(f.action('ai').textContent).toContain('Gamma');
  expect(switchNotice()).toBeNull();
  f.action('ai').click();
  modelOption('beta').click();
  expect(switchNotice()?.textContent).toContain('Switch to Beta?');
  expect(f.action('ai').textContent).toContain('Gamma');
  modelOption('alpha').click();
  expect(switchNotice()).toBeNull();
  expect(f.action('ai').textContent).toContain('Alpha');
});

it('Close cancels a pending model, even when the next click is on the same model', async () => {
  const f = await fixture({ dynamic: false });
  f.sessions[0].messages = [{ id: 'answer', role: 'assistant', content: 'Done' }];
  f.receive();
  f.action('ai').click();
  modelOption('beta').click();
  switchNotice()!.querySelector<HTMLButtonElement>('button:not(.primary)')!.click();
  expect(switchNotice()).toBeNull();
  expect(document.activeElement).toBe(modelOption('beta'));
  modelOption('beta').click();
  expect(switchNotice()?.textContent).toContain('Switch to Beta?');
  expect(f.action('ai').textContent).toContain('Alpha');
});

it('keeps the previous model scoped to its conversation across navigation', async () => {
  const f = await fixture({ dynamic: false });
  for (const session of f.sessions) session.messages = [{ id: 'answer', role: 'assistant', content: 'Done' }];
  f.sessions[1].parameterValues = { '': { model: 'beta' } };
  f.receive();
  f.action('ai').click();
  modelOption('beta').click();
  modelOption('beta').click();
  f.receive({ activeId: 'second' });
  expect(f.action('ai').textContent).toContain('Beta');
  f.action('ai').click();
  modelOption('alpha').click();
  expect(switchNotice()?.textContent).toContain('Switch to Alpha?');
  f.receive({ activeId: 'first' });
  f.action('ai').click();
  modelOption('alpha').click();
  expect(switchNotice()).toBeNull();
  expect(f.action('ai').textContent).toContain('Alpha');
});

it('never carries a pending switch into another conversation or warns for a draft alone', async () => {
  const f = await fixture({ dynamic: false });
  f.sessions[0].messages = [{ id: 'message', role: 'user', content: 'First' }];
  f.receive();
  f.action('ai').click();
  modelOption('alpha').click();
  expect(switchNotice()).toBeNull();
  f.action('ai').click();
  modelOption('beta').click();
  const stale = switchNotice()!.querySelector<HTMLButtonElement>('.primary')!;
  f.receive({ activeId: 'second' });
  stale.click();
  expect(f.action('ai').textContent).toContain('Alpha');
  f.type('Unsent draft');
  f.action('ai').click();
  modelOption('beta').click();
  expect(switchNotice()).toBeNull();
  expect(f.action('ai').textContent).toContain('Beta');
});

it('warns before switching via a model configuration shortcut, and Escape dismisses only the warning', async () => {
  const f = await fixture({ dynamic: false });
  f.sessions[0].messages = [{ id: 'answer', role: 'assistant', content: 'Finished', status: 'success' }];
  f.project.fields.push({ name: 'effort', type: 'string', control: 'select', options: [{ value: 'high' }], defaultValue: 'high' });
  f.project.paramLayout!.actions.push({ kind: 'quick', id: 'effort', label: 'Effort', params: ['effort'], summary: ['effort'] });
  f.receive();
  f.action('ai').click();
  const beta = modelOption('beta');
  beta.focus();
  beta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  expect(switchNotice()).not.toBeNull();
  expect(f.action('ai').textContent).toContain('Alpha');
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  expect(switchNotice()).toBeNull();
  expect(document.activeElement).toBe(beta);
  document.querySelector<HTMLButtonElement>('[data-model-config="beta"]')!.click();
  expect(f.action('ai').textContent).toContain('Alpha');
  expect(switchNotice()).not.toBeNull();
  document.querySelector<HTMLButtonElement>('[data-model-config="beta"]')!.click();
  expect(f.action('ai').textContent).toContain('Beta');
  expect(document.querySelector('.quick-model-config-title')?.textContent).toContain('Beta');
});

it('confirms a reset that changes the model and lets the user return to the previous model', async () => {
  const f = await fixture({ dynamic: false });
  f.action('ai').click();
  modelOption('beta').click();
  f.sessions[0].messages = [{ id: 'answer', role: 'assistant', content: 'Finished', status: 'success' }];
  f.receive();
  f.action('ai').click();
  document.querySelector<HTMLButtonElement>('#parameter-popover [data-focus-key="reset"]')!.click();
  expect(f.action('ai').textContent).toContain('Beta');
  expect(switchNotice()?.textContent).toContain('Alpha');
  switchNotice()!.querySelector<HTMLButtonElement>('.primary')!.click();
  expect(f.action('ai').textContent).toContain('Alpha');
  modelOption('beta').click();
  expect(switchNotice()).toBeNull();
  expect(f.action('ai').textContent).toContain('Beta');
});

it('cancels stale confirmations on a list refresh', async () => {
  const f = await fixture({ dynamic: false });
  f.sessions[0].messages = [{ id: 'answer', role: 'assistant', content: 'Finished', status: 'success' }];
  f.receive();
  f.action('ai').click();
  modelOption('beta').click();
  const stale = switchNotice()!.querySelector<HTMLButtonElement>('.primary')!;
  f.receive({ project: { ...f.project, fields: f.project.fields.map(field => field.name === 'model'
    ? { ...field, options: [{ value: 'alpha', label: 'Alpha' }] } : field) } });
  stale.click();
  expect(switchNotice()).toBeNull();
  expect(f.action('ai').textContent).toContain('Alpha');
});

it('keeps an open model picker mounted across unrelated conversation updates', async () => {
  const f = await fixture({ dynamic: false });
  const project: Project = { ...f.project, fields: f.project.fields.map(field => field.name === 'model'
    ? { ...field, userSetting: { key: 'agent.model', mode: 'default' }, userSettingValue: 'alpha',
      userModelSources: { alpha: 'system', beta: 'third-party' } } : field) };
  const refresh = () => f.receive({ project: structuredClone(project), sessions: structuredClone(f.sessions) });
  refresh(); f.action('ai').click();
  const popup = document.querySelector<HTMLElement>('#parameter-popover')!;
  const list = popup.querySelector<HTMLElement>('.quick-options-list')!;
  const option = list.querySelector<HTMLButtonElement>('[data-focus-key="option:beta"]')!;
  const icon = option.firstElementChild;
  option.focus(); list.scrollTop = 24;
  const focus = vi.fn(); popup.addEventListener('focusin', focus);
  for (let i = 0; i < 5; i++) {
    f.sessions[1].updatedAt = 100 + i;
    refresh();
  }
  expect(popup.querySelector('.quick-options-list')).toBe(list);
  expect(popup.querySelector('[data-focus-key="option:beta"]')).toBe(option);
  expect(option.firstElementChild).toBe(icon);
  expect(list.scrollTop).toBe(24);
  expect(document.activeElement).toBe(option);
  expect(focus).not.toHaveBeenCalled();
  option.click();
  expect(popup.hidden).toBe(true);
  expect(f.action('ai').textContent).toContain('Beta');
});

it('keeps the selected user model when a settings update rebuilds the composer during a run', async () => {
  const f = await fixture({ requiredModel: true });
  const descriptor: Project = { ...f.project, fields: f.project.fields.map(field => field.name === 'model'
    ? { ...field, userSetting: { key: 'agent.model', mode: 'default' } } : field) };
  const model = { id: 'flash', name: 'deepseek-flash', model: 'deepseek-flash', source: 'system' as const, credentialId: 'fixture' };
  const withModels = (...models: (typeof model)[]) =>
    projectWithUserSettings(descriptor, { agent: { permissionPolicy: 'auto', models } });
  f.receive({ project: withModels(model), parameterRevision: 2 });
  f.reply({ model: { resolvedOptions: [{ value: model.id, label: model.name }] } });
  expect(f.action('ai').textContent).toContain(model.name);
  const requests = f.requests().length;

  f.receive({ running: true });
  f.sessions[0].messages[0].model = model.name;
  f.type('Next message draft');
  f.receive({ project: withModels(model, { ...model, id: 'other', name: 'Other model', model: 'other' }), parameterRevision: 3 });
  expect(f.requests()).toHaveLength(requests);
  expect(document.querySelector('.message.assistant .message-metadata')?.textContent).toContain(model.name);
  expect(f.action('ai').textContent).toContain(model.name);
  expect(f.action('ai').textContent).not.toContain('Configure model');
  f.action('ai').click();
  expect(document.querySelector('[role=option][aria-selected=true]')?.textContent).toContain(model.name);
  expect(document.querySelectorAll('[role=option]')).toHaveLength(2);
  expect(host.postMessage.mock.calls.some(([message]) => message.type === 'open-user-setting')).toBe(false);
  expect(f.input.value).toBe('Next message draft');

  f.receive({ running: false });
  expect(f.requests()).toHaveLength(requests + 1);
  f.reply({ model: { resolvedOptions: [{ value: model.id, label: model.name }] } });
  expect(f.action('ai').textContent).toContain(model.name);
});

it('loads dynamic parameters once and reuses the per-conversation cache on navigation', async () => {
  const f = await fixture();
  expect(f.requests()).toHaveLength(1); expect(f.loading()).toBe(true);
  f.reply({ model: { resolvedOptions: [{ value: 'alpha', label: 'Cached Alpha' }, { value: 'beta' }] } });
  expect(f.loading()).toBe(false); expect(f.action('ai').textContent).toContain('Cached Alpha');
  f.type('draft'); await vi.advanceTimersByTimeAsync(1000);
  for (let index = 0; index < 4; index++) f.receive({ running: index < 3 });
  expect(f.requests()).toHaveLength(1);
  f.receive({ activeId: 'second' }); expect(f.requests()).toHaveLength(2);
  f.reply({ model: { resolvedOptions: [{ value: 'alpha', label: 'Second Alpha' }] } });
  f.receive({ activeId: 'first' });
  expect(f.requests()).toHaveLength(2); expect(f.loading()).toBe(false);
  expect(f.action('ai').textContent).toContain('Cached Alpha'); expect(f.input.value).toBe('draft');
});

it('coalesces edits, ignores stale replies and keeps cached menus and Slash commands usable during refresh', async () => {
  const f = await fixture(); f.reply();
  f.action('advanced').click();
  const note = document.querySelector<HTMLInputElement>('#param-note')!;
  const edit = async (value: string) => { note.value = value; note.dispatchEvent(new Event('input')); await vi.advanceTimersByTimeAsync(200); };
  await edit('one'); const old = f.requests().at(-1)!;
  await edit('two'); await edit('three');
  expect(f.requests()).toHaveLength(2); expect(f.loading()).toBe(false);
  expect(f.action('advanced').disabled).toBe(false); expect(f.action('mode').disabled).toBe(false);
  f.input.focus(); f.type('/plan'); f.input.setSelectionRange(5, 5); f.input.dispatchEvent(new Event('keyup'));
  expect(document.querySelector<HTMLElement>('#slash-menu')!.hidden).toBe(false);
  f.reply({ note: { value: 'obsolete' } }, old);
  expect(note.value).toBe('three'); expect(f.requests()).toHaveLength(3);
  expect(f.requests().at(-1)!.params.note).toBe('three');
  f.reply(); expect(f.loading()).toBe(false); expect(note.value).toBe('three');
});

it('only resolves opted-in input, debounces IME composition and pauses all background work during a run', async () => {
  const f = await fixture({ resolveOnInput: true }); f.reply();
  f.input.dispatchEvent(new CompositionEvent('compositionstart'));
  f.type('ni'); await vi.advanceTimersByTimeAsync(1000); expect(f.requests()).toHaveLength(1);
  f.input.dispatchEvent(new CompositionEvent('compositionend')); f.type('你好');
  await vi.advanceTimersByTimeAsync(349); expect(f.requests()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1); expect(f.requests()).toHaveLength(2); expect(f.loading()).toBe(false);
  const old = f.requests().at(-1)!;
  f.receive({ running: true }); f.type('next draft'); await vi.advanceTimersByTimeAsync(1000);
  f.receive({ parameterRevision: 2 });
  expect(f.requests()).toHaveLength(2); expect(f.loading()).toBe(false); expect(f.input.disabled).toBe(false);
  f.reply({ model: { value: 'beta' } }, old);
  f.receive({ running: false });
  expect(f.requests()).toHaveLength(3); expect(f.requests().at(-1)!.draftText).toBe('next draft');
  expect(f.requests().at(-1)!.params.model).toBe('alpha'); f.reply();
  expect(f.loading()).toBe(false); expect(f.input.value).toBe('next draft');
});

it('refreshes after configuration, identity, restart and reconnect changes without losing a parameter draft', async () => {
  const f = await fixture(); f.reply();
  f.action('advanced').click();
  const note = document.querySelector<HTMLInputElement>('#param-note')!;
  note.value = 'keep me'; note.dispatchEvent(new Event('input')); await vi.advanceTimersByTimeAsync(200); f.reply();
  for (const patch of [{ parameterRevision: 2 }, { authenticationRevision: 2 }, { serverInstanceId: 'replacement' }]) {
    const count = f.requests().length;
    f.receive(patch); expect(f.requests()).toHaveLength(count + 1); f.reply();
    expect(note.value).toBe('keep me'); expect(document.querySelector('#param-note')).toBe(note);
  }
  const count = f.requests().length;
  f.emit({ type: 'connection', status: 'reconnecting' }); f.emit({ type: 'connection', status: 'connected' });
  expect(f.requests()).toHaveLength(count + 1); f.reply(); expect(note.value).toBe('keep me');
});

it.each(['timeout', 'transport', 'host-rejection'])('ends %s failures, retains cached choices and supports explicit retry', async failure => {
  const f = await fixture(); f.reply();
  f.action('mode').click(); const request = f.requests().at(-1)!;
  if (failure === 'timeout') await vi.advanceTimersByTimeAsync(40_000);
  else if (failure === 'transport') f.emit({ type: 'error', requestType: 'resolve', requestId: request.requestId, sessionId: request.sessionId, message: 'Connection failed' });
  else {
    f.reply(); host.postMessage.mockImplementationOnce(() => Promise.reject(new Error('Host rejected')));
    f.action('mode').click(); await Promise.resolve();
  }
  expect(f.loading()).toBe(false); expect(document.querySelector<HTMLElement>('#parameter-error')!.hidden).toBe(false);
  const alert = document.querySelector<HTMLElement>('#parameter-error')!;
  alert.querySelector('button')!.click(); expect(alert.hidden).toBe(true);
  f.receive({ running: true }); expect(alert.hidden).toBe(true);
  f.input.focus(); f.type('/refresh');
  expect(refreshOption()!.textContent).toContain('Retry loading parameters');
  expect(refreshOption()!.disabled).toBe(true);
  f.receive({ running: false });
  expect(f.action('advanced').disabled).toBe(false);
  const count = f.requests().length;
  refreshOption()!.click(); expect(f.requests()).toHaveLength(count + 1);
  f.reply(); expect(document.querySelector<HTMLElement>('#parameter-error')!.hidden).toBe(true);
  f.type('/'); expect(refreshOption()!.textContent).toContain('Refresh parameters');
});

it('stops obsolete work on send, keeps the next draft and does not reload parameters throughout the run', async () => {
  const f = await fixture(); f.reply(); f.type('first turn');
  document.querySelector<HTMLButtonElement>('#send')!.click();
  const send = host.postMessage.mock.calls.map(([message]) => message).find(message => message.type === 'send')!;
  expect(send.text).toBe('first turn'); expect(send.params.model).toBe('alpha');
  f.emit({ ...send, type: 'sent' });
  f.sessions[0] = { ...f.sessions[0], messages: [{ id: send.requestId, role: 'assistant', content: 'Working', status: 'running' }] };
  f.receive({ sessions: [...f.sessions], running: true }); f.type('next turn'); await vi.advanceTimersByTimeAsync(1000);
  f.sessions[0].messages[0].status = 'success'; f.receive({ sessions: [...f.sessions], running: false });
  expect(f.requests()).toHaveLength(1); expect(f.loading()).toBe(false); expect(f.input.value).toBe('next turn');
});

it('retains a freshly validated model from the server until its options refresh after the run', async () => {
  const f = await fixture();
  f.reply({ model: { resolvedOptions: [{ value: 'alpha', label: 'Old model' }] } });
  f.sessions[0] = { ...f.sessions[0], parameterValues: { '': { model: 'beta' } } };
  f.receive({ sessions: [...f.sessions], running: true });
  expect(f.requests()).toHaveLength(1); expect(f.action('ai').textContent).toContain('beta');
  f.receive({ running: false }); expect(f.requests()).toHaveLength(2);
  expect(f.requests().at(-1)!.params.model).toBe('beta');
  f.reply({ model: { resolvedOptions: [{ value: 'beta', label: 'Current model' }] } });
  expect(f.action('ai').textContent).toContain('Current model'); expect(f.loading()).toBe(false);
});

it('moves manual refresh into the slash menu and bypasses a valid cache without sending or blocking the draft', async () => {
  const f = await fixture(); f.reply();
  expect(document.querySelector('#refresh-params')).toBeNull();
  f.input.focus(); f.type('Keep this /refresh');
  expect(refreshOption()!.querySelector('.codicon-refresh')).not.toBeNull();
  const enter = () => f.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
  enter();
  expect(f.requests()).toHaveLength(2);
  expect(f.requests()[1]).toMatchObject({ trigger: { kind: 'init' }, draftText: 'Keep this ', sessionId: 'first' });
  expect(f.input.value).toBe('Keep this ');
  expect(f.loading()).toBe(true);
  expect(f.action('advanced').disabled).toBe(false);
  f.type('/refresh'); expect(refreshOption()!.disabled).toBe(true);
  enter(); expect(f.requests()).toHaveLength(2);
  expect(host.postMessage.mock.calls.some(([message]) => ['command', 'send'].includes(message.type))).toBe(false);
  f.reply({ model: { resolvedOptions: [{ value: 'alpha', label: 'New catalogue' }] } });
  expect(f.loading()).toBe(false);
  expect(f.action('ai').textContent).toContain('New catalogue');
});

it('refreshes using the cleaned draft and cancels the input debounce, even when submitted from the send button', async () => {
  const f = await fixture({ resolveOnInput: true }); f.reply();
  f.input.focus(); f.type('/refresh');
  f.input.blur();
  document.querySelector<HTMLButtonElement>('#send')!.click();
  expect(f.requests()[1]).toMatchObject({ draftText: '', trigger: { kind: 'init' } });
  expect(f.input.value).toBe('');
  f.reply(); await vi.advanceTimersByTimeAsync(500);
  expect(f.requests()).toHaveLength(2);
  expect(host.postMessage.mock.calls.some(([message]) => ['command', 'send'].includes(message.type))).toBe(false);
});

it('keeps a project-defined refresh command and offers local refresh under an unused alias', async () => {
  const f = await fixture();
  f.project.conversation!.commands = [{ command: 'refresh', label: 'Project refresh', action: { kind: 'prompt', text: 'reload' } }];
  f.receive(); f.reply(); f.input.focus(); f.type('/');
  expect(refreshOption()!.textContent).toContain('Project refresh');
  const before = f.requests().length;
  document.querySelector<HTMLButtonElement>('#slash-menu [data-command="refresh-params"]')!.click();
  expect(f.requests()).toHaveLength(before + 1); f.reply();
  f.type('/refresh'); refreshOption()!.click();
  expect(host.postMessage.mock.calls.some(([message]) => message.type === 'command' && message.command === 'refresh')).toBe(true);
});

it('does not send a longer matching project command on Enter when refresh is available or already running', async () => {
  const f = await fixture();
  f.project.conversation!.commands = [{ command: 'refresh-cache', label: 'Reload cache', action: { kind: 'prompt', text: 'reload' } }];
  f.receive(); f.reply(); f.input.focus();
  const before = f.requests().length;
  for (let i = 0; i < 2; i++) {
    f.type('/refresh');
    f.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
  }
  expect(f.requests()).toHaveLength(before + 1);
  expect(host.postMessage.mock.calls.some(([message]) => ['command', 'send'].includes(message.type))).toBe(false);
});

it('keeps pending parameter edits when switching conversations and applies newer accepted effects on return', async () => {
  const f = await fixture(); f.reply();
  f.sessions[0] = { ...f.sessions[0], parameterValues: { '': { note: 'saved' } } };
  f.receive({ sessions: [...f.sessions] }); f.reply();
  f.action('advanced').click();
  const note = document.querySelector<HTMLInputElement>('#param-note')!;
  note.value = 'unsaved draft'; note.dispatchEvent(new Event('input'));
  f.receive({ activeId: 'second' }); f.reply();
  f.receive({ activeId: 'first' });
  expect(f.requests().at(-1)!.params.note).toBe('unsaved draft');
  f.reply(); f.action('advanced').click();
  expect(document.querySelector<HTMLInputElement>('#param-note')!.value).toBe('unsaved draft');
  f.receive({ activeId: 'second' }); f.reply();
  f.sessions[0] = { ...f.sessions[0], parameterValues: { '': {} }, parameterRevisions: { '': { note: 'accepted-clear' } } };
  f.receive({ sessions: [...f.sessions], activeId: 'first' });
  expect(f.requests().at(-1)!.params.note).toBe('');
});

it('restores saved parameter edits without replacing them with server values after reopening', async () => {
  const key = 'file:///parameters:first:';
  const f = await fixture({ savedState: { params: { [key]: { model: 'beta', note: 'restored draft' } }, parameterEdits: { [key]: { model: null, note: null } } } });
  expect(f.requests()[0].params).toMatchObject({ model: 'beta', note: 'restored draft' }); f.reply();
  f.sessions[0] = { ...f.sessions[0], parameterValues: { '': { model: 'alpha', note: 'older server value' } } };
  f.receive({ sessions: [...f.sessions] });
  f.action('advanced').click();
  expect(document.querySelector<HTMLInputElement>('#param-note')!.value).toBe('restored draft');
  expect(f.action('ai').textContent).toContain('Beta');
  f.sessions[0] = { ...f.sessions[0], parameterValues: { '': { model: 'alpha' } }, parameterRevisions: { '': { note: 'new-effect' } } };
  f.receive({ sessions: [...f.sessions] });
  expect(document.querySelector<HTMLInputElement>('#param-note')!.value).toBe('');
  expect(f.requests().at(-1)!.params.model).toBe('beta');
});

it('clears a removed server value', async () => {
  const f = await fixture(); f.reply();
  f.sessions[0] = { ...f.sessions[0], parameterValues: { '': { note: 'saved' } } };
  f.receive({ sessions: [...f.sessions] }); f.reply();
  f.sessions[0] = { ...f.sessions[0], parameterValues: { '': {} } };
  f.receive({ sessions: [...f.sessions] });
  expect(f.requests().at(-1)!.params.note).toBe('');
});

it('protects a parameter reset from an older server value while other fields refresh', async () => {
  const f = await fixture(); f.reply();
  f.sessions[0] = { ...f.sessions[0], parameterValues: { '': { model: 'beta', note: 'saved' } } };
  f.receive({ sessions: [...f.sessions] }); f.reply();
  f.action('ai').click(); document.querySelector<HTMLButtonElement>('.quick-reset')!.click();
  expect(f.action('ai').textContent).toContain('Alpha');
  f.sessions[0] = { ...f.sessions[0], parameterValues: { '': { model: 'beta', note: 'remote update' } } };
  f.receive({ sessions: [...f.sessions] });
  expect(f.action('ai').textContent).toContain('Alpha');
});

it('releases obsolete background loading immediately when an edit returns to its cached value', async () => {
  const f = await fixture(); f.reply(); f.action('mode').click();
  const obsolete = f.requests().at(-1)!;
  f.action('mode').click();
  f.input.focus(); f.type('/refresh');
  const refresh = refreshOption()!;
  expect(f.requests()).toHaveLength(2); expect(refresh.disabled).toBe(false);
  f.reply({ mode: { value: 'plan' } }, obsolete);
  expect(f.action('mode').textContent).toContain('build');
  refresh.click(); expect(f.requests()).toHaveLength(3);
});

it.each(['pending', 'failed', 'dismissed'])('validates required dynamic defaults on send while initial loading is %s', async phase => {
  const f = await fixture({ requiredModel: true });
  const request = f.requests()[0];
  if (phase !== 'pending') f.emit({ ...request, type: 'params', error: 'Catalogue unavailable' });
  if (phase === 'dismissed') document.querySelector<HTMLButtonElement>('#parameter-error button')!.click();
  f.type('resolve defaults when sending');
  document.querySelector<HTMLButtonElement>('#send')!.click();
  const send = host.postMessage.mock.calls.map(([message]) => message).find(message => message.type === 'send');
  expect(send?.text).toBe('resolve defaults when sending');
  expect(f.loading()).toBe(false);
  f.reply({ model: { value: 'obsolete' } }, request);
  f.type('next draft');
  expect(f.input.value).toBe('next draft');
});

it('rebuilds changed parameter definitions after a service restart at the same project URI', async () => {
  const f = await fixture(); f.reply();
  const fields: Project['fields'] = [{ name: 'temperature', type: 'number', control: 'range', range: { min: 0, max: 1, step: 0.01 }, panel: 'auxiliary', defaultValue: '0.5' }];
  f.receive({ serverInstanceId: 'replacement', project: { ...f.project, fields, paramResolver: undefined,
    paramLayout: { actions: [{ kind: 'auxiliary', id: 'new-options', label: 'New options', params: ['temperature'] }] } } });
  expect(f.action('advanced')).toBeNull();
  f.action('new-options').click();
  expect(document.querySelector<HTMLInputElement>('#param-temperature')!.value).toBe('0.5');
  const slider = document.querySelector<HTMLInputElement>('#param-temperature')!;
  expect(slider.type).toBe('range'); slider.value = '0.43'; slider.dispatchEvent(new Event('input'));
  expect(slider.parentElement!.querySelector('output')!.textContent).toBe('0.43');
  expect(f.requests()).toHaveLength(1); expect(f.loading()).toBe(false);
});

it('changes the parameter cache scope when an entrypoint is replaced with an identical definition', async () => {
  const f = await fixture(); f.reply();
  const parameters = { fields: f.project.fields, paramResolver: f.project.paramResolver, paramLayout: f.project.paramLayout };
  f.receive({ project: { ...f.project, projectType: 'workflow', entrypoints: [{ ...parameters, id: 'replacement' }] } });
  expect(f.requests()).toHaveLength(2); expect(f.requests().at(-1)!.entrypointId).toBe('replacement');
  f.reply();
  expect(host.setState.mock.calls.at(-1)![0].params['file:///parameters:first:replacement']).toBeDefined();
});

it('resumes a debounced parameter edit after a user-input prompt hides and restores the composer', async () => {
  const f = await fixture(); f.reply(); f.action('advanced').click();
  const note = document.querySelector<HTMLInputElement>('#param-note')!;
  note.value = 'pending edit'; note.dispatchEvent(new Event('input'));
  f.sessions[0] = { ...f.sessions[0], messages: [{ id: 'approval', role: 'assistant', content: '', status: 'waiting',
    pendingInput: { requestId: 'approval-input', nodeName: 'approval', title: 'Approval', params: [] } }] };
  f.receive({ sessions: [...f.sessions] });
  await vi.advanceTimersByTimeAsync(500);
  expect(f.requests()).toHaveLength(1);
  f.sessions[0] = { ...f.sessions[0], messages: [] }; f.receive({ sessions: [...f.sessions] });
  expect(f.requests()).toHaveLength(2); expect(f.requests().at(-1)!.params.note).toBe('pending edit');
});

it.each([['', 'High'], ['off', 'High'], ['low', 'Low']] as const)('restores effort %s and resets and sends High without legacy choices', async (saved, label) => {
  const f = await fixture({ dynamic: false });
  const field = { name: 'effort', flag: '--effort', type: 'string', control: 'select', panel: 'quick', defaultValue: 'high',
    options: ['', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map(value => ({
      value, label: value === '' ? 'Model default' : value === 'xhigh' ? 'Extra high' : value[0].toUpperCase() + value.slice(1),
    })) };
  f.project.fields.push(field);
  f.project.paramLayout!.actions.push({ kind: 'quick', id: 'effort', label: 'Effort', params: ['effort'], summary: ['effort'] });
  f.sessions[0].parameterValues = { '': { effort: saved } };
  f.receive({ parameterRevision: 2 });
  expect(f.action('effort').textContent).toContain(label);
  f.action('effort').click();
  const options = Array.from(document.querySelectorAll<HTMLButtonElement>('#parameter-popover [role=option]'));
  expect(options.map(item => item.textContent)).toEqual(['Minimal', 'Low', 'Medium', 'High', 'Extra high', 'Max']);
  expect(options.find(item => item.getAttribute('aria-selected') === 'true')?.textContent).toBe(label);
  options[2].click();
  expect(f.action('effort').textContent).toContain('Medium');
  f.action('effort').click();
  document.querySelector<HTMLButtonElement>('.quick-reset')!.click();
  expect(f.action('effort').textContent).toContain('High');
  f.type('Check effort');
  document.querySelector<HTMLButtonElement>('#send')!.click();
  const sent = host.postMessage.mock.calls.map(([message]) => message).find(message => message.type === 'send');
  expect(sent.params.effort).toBe('high');
  expect(projectParamArgs([field], { effort: saved })).toEqual(['--effort', label.toLowerCase()]);
});

it.each(['persistent', 'codex'])('shows Persistent during a run on a %s endpoint and clears it after an admin disables it', async target => {
  const f = await fixture({ requiredModel: true });
  const descriptor: Project = { ...f.project, fields: f.project.fields.map(field => field.name === 'model'
    ? { ...field, userSetting: { key: 'agent.model', mode: 'default' } } : field) };
  descriptor.fields.push({ name: 'effort', flag: '--effort', type: 'string', control: 'select', panel: 'quick', defaultValue: 'high',
    options: [{ value: 'high', label: 'High' }, { value: 'persistent', label: 'Persistent', description: '24 h' }] });
  descriptor.paramLayout!.actions.push({ kind: 'quick', id: 'effort', label: 'Effort', params: ['effort'], summary: ['effort'] });
  const model = { id: 'astra', model: 'gpt-6.3-astra', name: 'Astra', source: 'system' as const, credentialId: 'plan' };
  const project = (enabled: boolean) => projectWithUserSettings(descriptor, { agent: { permissionPolicy: 'auto', models: [model],
    modelAttributes: { astra: { thinkingLevelMap: { persistent: enabled ? target : null } } } } });
  f.receive({ project: project(true), running: true, parameterRevision: 2 });
  f.action('effort').click();
  const mode = () => document.querySelector<HTMLButtonElement>('#parameter-popover [data-focus-key="option:persistent"]');
  expect(mode()?.textContent).toContain('24 h');
  mode()!.click();
  expect(f.action('effort').textContent).toContain('Persistent');
  expect(projectParamArgs(descriptor.fields, { effort: 'persistent' })).toContain('persistent');
  f.receive({ project: project(false), running: true, parameterRevision: 3 });
  expect(f.action('effort').textContent).toContain('High');
  f.action('effort').click();
  expect(mode()).toBeNull();
});

it('persists model context window selection, emits --context-window, and clears stale choices on model switch', async () => {
  const f = await fixture({ dynamic: false });
  const descriptor: Project = { ...f.project, fields: f.project.fields.map(field => field.name === 'model'
    ? { ...field, userSetting: { key: 'agent.model', mode: 'default' } } : field) };
  descriptor.fields.push({ name: 'effort', flag: '--effort', type: 'string', control: 'select', panel: 'quick', defaultValue: 'high',
    options: [{ value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }] });
  descriptor.paramLayout!.actions.push({ kind: 'quick', id: 'effort', label: 'Effort', params: ['effort'], summary: ['effort'] });

  const models = [
    { id: 'astra', model: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', source: 'system' as const, credentialId: 'plan' },
    { id: 'sol', model: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', source: 'system' as const, credentialId: 'plan' },
    { id: 'other', model: 'deepseek-v4', name: 'DeepSeek V4', source: 'system' as const, credentialId: 'plan' },
  ];
  const project = projectWithUserSettings(descriptor, {
    agent: {
      permissionPolicy: 'auto',
      models,
      modelAttributes: {
        astra: {
          contextWindow: 272_000,
          contextWindowOptions: [272_000, 1_000_000],
          cost: {
            input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 3.125,
            longContext: { threshold: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
          },
        },
        sol: { contextWindow: 272_000, contextWindowOptions: [272_000, 1_000_000] },
        other: { contextWindow: 128_000 },
      },
    },
  });

  f.receive({ project, parameterRevision: 2 });
  expect(f.action('effort').textContent).toContain('High · 272K');
  expect(projectParamArgs(project.fields, { model: '', effort: 'high' })).not.toContain('--context-window');

  // Switch context window to 1M inside the config panel and verify pricing details are shown.
  f.action('effort').click();
  const tierCells = (selector: string) => Array.from(document.querySelectorAll('#parameter-popover .quick-pricing-table ' + selector))
    .map(el => el.textContent);
  expect(tierCells('thead th')).toEqual(['≤ 272,000', '> 272,000']);
  expect(tierCells('tbody td')).toEqual(['$2.5', '$5', '$15', '$22.5', '$0.25', '$0.5', '$3.125', '$6.25']);
  document.querySelector<HTMLButtonElement>('#parameter-popover [data-focus-key="context:1000000"]')!.click();
  expect(f.action('effort').textContent).toContain('High · 1M');
  expect(tierCells('thead th')).toEqual(['≤ 272,000', '> 272,000']);
  expect(host.setState.mock.calls.at(-1)![0].params['file:///parameters:first:'].contextWindow).toBe('1000000');
  expect(projectParamArgs(project.fields, { model: '', effort: 'high', contextWindow: '1000000' }))
    .toEqual(expect.arrayContaining(['--effort', 'high', '--context-window', '1000000']));

  // Sending transmits the selected contextWindow to the server.
  f.type('Use 1M context');
  document.querySelector<HTMLButtonElement>('#send')!.click();
  const sent = host.postMessage.mock.calls.map(([message]) => message).find(message => message.type === 'send');
  expect(sent.params.contextWindow).toBe('1000000');

  // Switching to a model that does not support 1M clears the stale contextWindow override while displaying its own 128K window.
  f.action('ai').click();
  expect(document.querySelector('#parameter-popover [data-focus-key="config:sol"] .quick-model-meta-text')?.textContent).toBe('High · 1M');
  expect(document.querySelector('#parameter-popover [data-focus-key="config:other"] .quick-model-meta-text')?.textContent).toBe('High · 128K');
  modelOption('other').click();
  expect(f.action('effort').textContent).toBe('High · 1M');
  expect(modelOption('astra').getAttribute('aria-selected')).toBe('true');
  modelOption('other').click();
  expect(f.action('effort').textContent).toBe('High · 128K');
  expect(host.setState.mock.calls.at(-1)![0].params['file:///parameters:first:'].contextWindow).toBe('');
});

it('displays unavailable built-in models in the composer when user has no plan or quota and opens settings on click', async () => {
  const f = await fixture({ dynamic: false });
  const descriptor: Project = { ...f.project, fields: f.project.fields.map(field => field.name === 'model'
    ? { ...field, userSetting: { key: 'agent.model', mode: 'default' } } : field) };
  const project = projectWithUserSettings(descriptor, {
    agent: {
      permissionPolicy: 'auto',
      models: [],
      unavailableSystemModels: [
        { model: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
        { model: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' },
      ],
    },
  });
  f.receive({ project, parameterRevision: 2 });
  expect(f.action('ai').textContent).toContain('Configure model');
  f.action('ai').click();
  const rows = Array.from(document.querySelectorAll<HTMLButtonElement>('#parameter-popover .quick-model-unavailable'));
  expect(rows.map(row => row.dataset.unavailableModel)).toEqual(['gpt-6.3-astra', 'gpt-6.2-sol']);
  rows[0].click();
  expect(host.postMessage).toHaveBeenCalledWith({ type: 'open-user-setting', key: 'agent.model' });
});

it('opens Studio permissions from Auto approve without changing the current policy', async () => {
  const f = await fixture({ dynamic: false });
  f.project.fields.push({ name: 'permissionPolicy', flag: '--permission-policy', type: 'string', control: 'select', panel: 'quick',
    userSetting: { key: 'agent.permissionPolicy', mode: 'fixed' }, userSettingValue: 'auto',
    options: [{ value: 'auto', label: 'Auto approve' }] });
  f.project.paramLayout!.actions.push({ kind: 'quick', id: 'permission', label: 'Permission', params: ['permissionPolicy'], summary: ['permissionPolicy'] });
  f.receive();
  const permission = f.action('permission');
  expect(permission.textContent).toContain('Auto approve');
  permission.click();
  expect(host.postMessage).toHaveBeenCalledWith({ type: 'open-user-setting', key: 'agent.permissionPolicy' });
  expect(host.setState.mock.calls.at(-1)![0].params['file:///parameters:first:'].permissionPolicy).toBe('');
});

it('persists user-default bindings as empty overrides while showing the current concrete option', async () => {
  const f = await fixture({ dynamic: false });
  const field = { name: 'permissionPolicy', flag: '--permission-policy', type: 'string', control: 'select', panel: 'quick',
    userSetting: { key: 'agent.permissionPolicy' as const, mode: 'default' as const }, userSettingValue: 'workspace',
    options: [{ value: 'read-only', label: 'Read only' }, { value: 'workspace', label: 'Workspace' }, { value: 'auto', label: 'Auto approve' }] };
  f.project.fields.push(field);
  f.project.paramLayout!.actions.push({ kind: 'quick', id: 'permission', label: 'Permission', params: ['permissionPolicy'], summary: ['permissionPolicy'] });
  f.receive(); expect(f.action('permission').textContent).toContain('Workspace');
  const savedValue = () => host.setState.mock.calls.at(-1)![0].params['file:///parameters:first:'].permissionPolicy;
  expect(savedValue()).toBe('');
  field.userSettingValue = 'auto'; f.receive({ parameterRevision: 2 });
  expect(f.action('permission').textContent).toContain('Auto approve'); expect(savedValue()).toBe('');
  f.action('permission').click();
  expect(document.querySelectorAll('#parameter-popover [role=option]')).toHaveLength(3);
  document.querySelector<HTMLButtonElement>('#parameter-popover [role=option]')!.click();
  expect(savedValue()).toBe('read-only');
  field.userSettingValue = 'workspace'; f.receive({ parameterRevision: 3 });
  expect(f.action('permission').textContent).toContain('Read only');
  f.action('permission').click(); document.querySelector<HTMLButtonElement>('.quick-reset')!.click();
  expect(savedValue()).toBe(''); expect(f.action('permission').textContent).toContain('Workspace');
  f.type('Use my default'); document.querySelector<HTMLButtonElement>('#send')!.click();
  const sent = host.postMessage.mock.calls.map(([message]) => message).find(message => message.type === 'send');
  expect(sent.params.permissionPolicy).toBe('');
});

it('keeps fixed setting fields accessible and respects resolver visibility', async () => {
  const f = await fixture();
  f.project.fields.push({ name: 'access', type: 'string', panel: 'auxiliary', label: 'Permission',
    userSetting: { key: 'agent.permissionPolicy', mode: 'fixed' }, userSettingValue: 'auto' });
  const advanced = f.project.paramLayout!.actions.find(action => action.kind === 'auxiliary')!;
  if (advanced.kind !== 'auxiliary') throw new Error('Expected auxiliary group');
  advanced.params.push('access'); f.receive();
  f.reply({ access: { visible: true } }); f.action('advanced').click();
  const root = document.querySelector<HTMLElement>('[data-param=access]')!;
  const note = document.querySelector<HTMLInputElement>('[data-param=note] input')!;
  note.value = 'hide'; note.dispatchEvent(new Event('change'));
  f.reply({ access: { visible: false } });
  expect(root.hidden).toBe(true);
  note.value = 'show'; note.dispatchEvent(new Event('change'));
  f.reply({ access: { visible: true } });
  expect(root.hidden).toBe(false);
  const button = root.querySelector<HTMLButtonElement>('button')!;
  expect(root.querySelector('label')!.control).toBe(button);
  button.click(); expect(host.postMessage).toHaveBeenCalledWith({ type: 'open-user-setting', key: 'agent.permissionPolicy' });
});
