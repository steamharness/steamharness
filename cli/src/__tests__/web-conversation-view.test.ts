// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import type { ConversationAccess } from '../web/conversation-ownership';
import type { ConversationSession, Project } from '../web/workflow-types';
import type { KanbanConversationUi } from '@steamharness/kanban-project';

const host = vi.hoisted(() => ({ postMessage: vi.fn(), getState: vi.fn(), setState: vi.fn(),
  checkOutputPaths: vi.fn(async (paths: readonly string[]) => new Set(paths)), }));
vi.mock('../web/ui/host', () => ({ acquireProjectHost: () => host }));
vi.mock('../web/ui/conversation-tools', () => ({ ConversationTools: class { open = false; close() {} closeUsage() {} } }));
const listeners: { target: EventTarget; type: string; listener: EventListenerOrEventListenerObject; options?: boolean | AddEventListenerOptions }[] = [];
const viewId = 'aaaaaaaa-1111-2222-3333-444444444444';
const project: Project = {entryId:"main",aggregateName:"Test aggregate",defaultEntry:"main",entryRoot:'/view',entries:[{entryId:"main",name:"Main",type:'bot',root:".",entry:"index.ts"}], id: 'view', uri: 'file:///view', folderPath: '/view', name: 'View', projectType: 'bot', fields: [], entrypoints: [] };
const session = (id: string): ConversationSession => ({ id, title: id, createdAt: 1, updatedAt: 1, messages: [], draft: { text: '', attachments: [] } });

afterEach(() => {
  window.dispatchEvent(new Event('pagehide'));
  for (const { target, type, listener, options } of listeners.splice(0)) target.removeEventListener(type, listener, options);
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); document.body.replaceChildren();
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView'); history.replaceState(null, '', '/');
});

async function fixture(query = '', saved?: object, surface: 'bot' | 'workflow' = 'bot', definition = project) {
  vi.resetModules(); vi.useFakeTimers(); host.postMessage.mockReset(); host.getState.mockReturnValue(saved); host.setState.mockReset();
  document.documentElement.lang = 'en';
  history.replaceState(null, '', `/${query}`);
  for (const target of [window, document]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, 'addEventListener').mockImplementation((type, listener, options) => {
      if (listener) listeners.push({ target, type, listener, options }); add(type, listener, options);
    });
  }
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }));
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value() {} });
  const matches = Element.prototype.matches;
  vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector) { return selector === ':popover-open' ? false : matches.call(this, selector); });
  const frames = new Map<number, FrameRequestCallback>(); let frameId = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++frameId, callback); return frameId; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  document.body.innerHTML = '<div id="app"></div>';
  if (surface === 'workflow') await import('../web/ui/workflow-main');
  else await import('../web/ui/main');
  const emit = (message: object) => window.dispatchEvent(new MessageEvent('message', { data: message }));
  const receive = (sessions: ConversationSession[], activeId = 'running', conversationAccess: ConversationAccess = { readOnly: activeId === 'running' }, conversationUi?: KanbanConversationUi, running = activeId === 'running', account?: object) => {
    emit({ type: 'state', project: definition, sessions, activeId, running, conversationAccess, conversationUi, account });
    const callbacks = [...frames.values()]; frames.clear(); for (const callback of callbacks) callback(0);
  };
  const requests = () => host.postMessage.mock.calls.map(([message]) => message).filter(message => message.type === 'navigate');
  const savedState = () => host.setState.mock.calls.at(-1)?.[0];
  return { receive, emit, requests, savedState, input: document.querySelector<HTMLTextAreaElement>('#message')! };
}

it.each([false, true])('respects entry card navigation boundaries in a Bot view (embedded=%s)', async embedded => {
  const marker = document.createElement('meta');
  marker.name = 'steamharness-conversation-view';
  marker.content = viewId;
  if (embedded) document.head.append(marker);
  try {
    const view = await fixture();
    const current = session(viewId);
    current.messages.push({ id: 'reply', role: 'assistant', content: 'Ready', status: 'success', items: [
      { id: 'entry-card:atlas', metadata: { kind: 'entry-card' }, contentType: 'application/json',
        content: { cardId: 'atlas', entryId: 'atlas', title: 'Atlas', preview: true } },
    ] });
    view.receive([current], viewId);
    await vi.advanceTimersByTimeAsync(1);
    const button = document.querySelector<HTMLButtonElement>('.resource-target');
    expect(button?.disabled).toBe(false);
    expect(document.querySelector('.entry-content')).not.toBeNull();
    const previews = host.postMessage.mock.calls.filter(([message]) => message.type === 'preview-entry-card');
    expect(previews).toHaveLength(1);
    {
      expect(host.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open-entry-card' }));
      button!.click();
      expect(host.postMessage).toHaveBeenLastCalledWith({
        type: 'open-entry-card', projectUri: project.uri, sessionId: viewId, messageId: 'reply', cardId: 'atlas',
        requestId:expect.any(String),check:false,workbench:false,
      });
    }
  } finally { marker.remove(); }
});

it('keeps Bot command rows neutral through streaming, errors and history replay without changing execution results', async () => {
  const f = await fixture('?projectLocale=zh-CN');
  const current = session('work');
  const render = (status: string, running = true) => {
    current.messages = [{ id: 'answer', role: 'assistant', content: '', status: running ? 'running' : 'success', items: [
      { id: 'ok', metadata: { kind: 'agent-part', partType: 'tool', status: 'success' },
        content: { tool: 'bash', input: { command: 'echo ready' } } },
      { id: 'step', metadata: { kind: 'agent-part', partType: 'tool', status },
        content: { tool: 'exec_command', input: { cmd: 'check project' },
          ...(status === 'failed' && { error: 'Exit code 2: invalid input' }) } },
    ] }];
    f.receive([current], current.id, { readOnly: false }, undefined, running);
  };
  render('running');
  const row = document.querySelector<HTMLDetailsElement>('.agent-activity-item[data-item-id=step]')!;
  const summary = row.querySelector('summary')!;
  expect(summary.textContent).toBe('已运行 check project');
  expect(summary.querySelector('.codicon-loading')).not.toBeNull();
  expect(document.querySelector('[data-item-id=ok] summary')?.textContent).toBe('已运行 echo ready');
  row.open = true; row.dispatchEvent(new Event('toggle'));
  for (const running of [true, false]) {
    render('failed', running);
    expect(document.querySelector('[data-item-id=step]')).toBe(row);
    expect(row.dataset.state).toBe('failed');
    expect(summary.title).toBe('已运行 check project');
    expect(summary.textContent).toBe(summary.title);
    expect(summary.querySelector('.codicon-error, .codicon-loading')).toBeNull();
    expect(document.querySelector('.activity-group-title')?.textContent).not.toContain('失败');
    expect(row.querySelector('.activity-body')?.textContent).toContain('Exit code 2: invalid input');
  }
  render('aborted');
  expect(summary.textContent).not.toContain('已运行');
});

it('keeps the pending prompt in the composer position across refreshes and removes it on session changes', async () => {
  const f = await fixture('?projectLocale=zh-CN');
  const pending = session('review'), other = session('other');
  pending.messages.push({ id: 'proposal', role: 'assistant', content: '', status: 'waiting_for_input',
    pendingInput: { requestId: 'review-1', nodeName: 'plan-approval', title: 'Review', metadata: { type: 'agent-plan-approval' },
      params: [{ name: 'decision', type: 'string' }, { name: 'instructions', type: 'string' }] } });
  const publish = () => f.receive([pending, other], pending.id, { readOnly: false });
  publish();
  const dock = document.querySelector<HTMLElement>('.prompt-dock')!;
  const composer = document.querySelector<HTMLElement>('.composer-area')!;
  expect(composer.hidden).toBe(true); expect(dock.hidden).toBe(false);
  expect(dock.querySelector('h2')?.textContent).toBe('是否执行这份计划？');
  const feedback = dock.querySelector('textarea')!;
  feedback.value = '调整范围'; feedback.dispatchEvent(new Event('input'));
  publish();
  expect(dock.querySelector('textarea')).toBe(feedback);
  expect(feedback.value).toBe('调整范围');
  dock.querySelector<HTMLButtonElement>('.plan-send')!.click();
  expect(host.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'resume', messageId: 'proposal',
    requestId: 'review-1', values: { decision: 'decline', instructions: '调整范围' } }));
  document.querySelector<HTMLButtonElement>('[data-session-id="other"]')!.click();
  expect(dock.hidden).toBe(true); expect(dock.childElementCount).toBe(0); expect(composer.hidden).toBe(false);
});

it('shows feedback and approval as ordinary messages between plan cards and execution output', async () => {
  const f = await fixture('?projectLocale=zh-CN'); const chat = session('review');
  const receipt = (requestId: string, decision: string, instructions: string, precedingOutputItemIds: string[]) => ({
    requestId, nodeName: 'plan-approval', values: { decision, instructions }, precedingOutputItemIds, submittedAt: new Date().toISOString(),
    request: { requestId, nodeName: 'plan-approval', title: 'Review', metadata: { type: 'agent-plan-approval' }, params: [] },
  });
  chat.messages.push({ id: 'original', role: 'user', content: '阅读计划' }, { id: 'task', role: 'assistant', status: 'success', content: '开始执行',
    items: [{ id: 'a', content: '初版', metadata: { plan: true } }, { id: 'b', content: '修订版', metadata: { plan: true } },
      { id: 'result', content: '开始执行', contentType: 'markdown' }],
    resolvedInputs: [receipt('first', 'decline', '改为七天', ['a']), receipt('second', 'approve', '', ['a', 'b'])] });
  f.receive([chat], chat.id); f.receive([chat], chat.id);
  expect([...document.querySelectorAll('.message.user .message-content')].map(node => node.textContent)).toEqual(['阅读计划', '改为七天', '请按计划执行。']);
  expect([...document.querySelectorAll('.message.assistant .message-content')].map(node => node.textContent?.trim())).toEqual(['初版', '修订版', '开始执行']);
  expect(document.querySelectorAll('.resolved-inputs, .input-prompt')).toHaveLength(0);
  expect(document.querySelectorAll('.message.assistant .message-actions:not([hidden])')).toHaveLength(1);
  expect(host.postMessage.mock.calls.some(([action]) => ['resume', 'send'].includes(action.type))).toBe(false);
  const reply = chat.messages.at(-1)!;
  reply.items!.pop(); reply.content = ''; reply.status = 'aborted'; reply.error = '已停止';
  f.receive([chat], chat.id);
  const last = document.querySelector<HTMLElement>('.message.assistant:last-child')!;
  expect(last.querySelector('.message-metadata')?.textContent).toContain('已停止');
  expect(last.querySelector('.message-feedback[hidden]')).not.toBeNull();
  reply.error = '连接中断'; f.receive([chat], chat.id);
  expect(last.querySelector('.message-feedback:not([hidden])')?.textContent).toContain('连接中断');
});

it('keeps an opt-in composer visible alongside its inline input request', async () => {
  const f = await fixture('', undefined, 'bot', { ...project, conversation: { userInput: { hideComposer: false } } });
  const current = session('review');
  current.messages.push({ id: 'reply', role: 'assistant', content: '', status: 'waiting_for_input',
    pendingInput: { requestId: 'question', nodeName: 'ask', title: 'Review', params: [] } });
  f.receive([current], current.id);
  expect(document.querySelector('.message-prompt > .input-prompt')).not.toBeNull();
  expect(document.querySelector('.prompt-dock[hidden]')).not.toBeNull();
  expect(document.querySelector('.composer-area[hidden]')).toBeNull();
});

it('shows the current conversation actions and renders unpinned titles as text', async () => {
  const f = await fixture('?projectLocale=zh-CN');
  const named = { ...session('named'), title: '我的标题 <示例>' };
  f.receive([named], named.id);

  const actions = document.querySelectorAll('#session-menu [role="menuitem"]');
  expect(Array.from(actions, button => button.textContent)).toEqual(['重命名', '置顶', '导出对话', '存档', '恢复', '删除对话']);
  const label = document.querySelector('[data-session-id="named"] .session-title');
  expect(label?.textContent).toBe(named.title);
  expect(label?.childElementCount).toBe(0);
});

function stubHistoryPopover(id: string) {
  const menu = document.getElementById(id)!;
  let open = false;
  const matches = menu.matches.bind(menu);
  vi.spyOn(menu, 'matches').mockImplementation((selector: string) => selector === ':popover-open' ? open : matches(selector));
  menu.showPopover = () => { open = true; };
  menu.hidePopover = () => { open = false; };
  return { menu, isOpen: () => open };
}

it.each([
  { surface: 'bot', menu: 'session-menu', list: 'session-list', idAttribute: 'data-session-id', request: { type: 'session-action', action: 'pin' } },
  { surface: 'workflow', menu: 'run-menu', list: 'run-list', idAttribute: 'data-run-id', request: { type: 'workflow-pin' } },
] as const)('pins and unpins with the same history menu and row button in $surface', async ({ surface, menu: menuId, list, idAttribute, request }) => {
  const f = await fixture('?projectLocale=zh-CN', undefined, surface);
  const recent = { ...session('recent'), title: 'Recent', createdAt: 2, updatedAt: 2 };
  const old = { ...session('old'), title: 'Old <title>' };
  const publish = (pinned: boolean) => {
    const previous = { ...old, pinnedAt: pinned ? 123 : undefined };
    if (surface === 'bot') f.receive([recent, previous], recent.id);
    else f.emit({ type: 'state', project: { ...project, projectType: 'workflow' }, drafts: {}, running: false, authenticationRevision: 0,
      runs: (pinned ? [previous, recent] : [recent, previous]).map(run => ({ ...run, status: 'success' })),
      history: { total: 2, hasMore: false, query: '' } });
  };
  publish(false);
  const { menu, isOpen } = stubHistoryPopover(menuId);
  const row = document.querySelector<HTMLButtonElement>(`#${list} [${idAttribute}="old"]`)!;
  vi.spyOn(row, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList);
  const pin = menu.querySelector<HTMLButtonElement>('[data-action="pin"]')!;
  const shortcut = row.parentElement!.querySelector<HTMLButtonElement>('.history-pin-action')!;
  expect(shortcut.title).toBe('置顶');

  row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  expect(isOpen()).toBe(true);
  expect(pin.textContent).toBe('置顶');
  pin.click();
  expect(host.postMessage).toHaveBeenCalledWith(expect.objectContaining({ ...request, id: old.id, pinned: true }));
  expect(document.activeElement).toBe(row);

  publish(true);
  expect(document.querySelector(`#${list} > :first-child > [${idAttribute}]`)).toBe(row);
  expect(row.querySelector('.history-pin[aria-label="已置顶"]')).not.toBeNull();
  expect(row.querySelector('.session-title')?.textContent).toBe(old.title);
  expect(shortcut.title).toBe('取消置顶');
  row.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }));
  expect(isOpen()).toBe(true);
  expect(pin.textContent).toBe('取消置顶');
  menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
  expect(document.activeElement).toBe(menu.querySelector('[data-action=archive]'));
  expect(menu.querySelector<HTMLButtonElement>('[data-action=delete]')!.hidden).toBe(true);
  menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
  expect(document.activeElement).toBe(menu.querySelector('[data-action=rename]'));
  menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  expect(document.activeElement).toBe(pin);
  pin.click();
  expect(host.postMessage).toHaveBeenCalledWith(expect.objectContaining({ ...request, id: old.id, pinned: false }));

  publish(false);
  expect(document.querySelector(`#${list} > :first-child > [${idAttribute}]`)?.getAttribute(idAttribute)).toBe(recent.id);
  expect(row.querySelector('.history-pin')).toBeNull();
  host.postMessage.mockClear();
  shortcut.click();
  publish(true);
  shortcut.click();
  const rowRequests = host.postMessage.mock.calls.map(([message]) => message).filter(message => message.type !== 'trace-active');
  expect(rowRequests).toEqual([
    expect.objectContaining({ ...request, id: old.id, pinned: true }),
    expect.objectContaining({ ...request, id: old.id, pinned: false }),
  ]);
});

it('fills the Bot sidebar and appends older conversations as the last row comes into view', async () => {
  let intersect!: (target: Element) => void;
  let observed: Element | undefined;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (entries: Partial<IntersectionObserverEntry>[]) => void, options: IntersectionObserverInit) {
      expect(options.root).toBe(document.getElementById('chats'));
      intersect = target => callback([{ target, isIntersecting: true }]);
    }
    observe(target: Element) { observed = target; }
    disconnect() { observed = undefined; }
  });
  const f = await fixture();
  const entries = Array.from({ length: 70 }, (_, i) => ({ ...session('entry-' + i), updatedAt: 100 - i }));
  const list = document.getElementById('session-list')!;
  f.receive(entries, 'entry-0');
  expect(list.children).toHaveLength(30);
  expect(document.querySelector('.sh-history-paging')).toBeNull();
  const first = list.firstElementChild;
  const tail = list.lastElementChild!;
  expect(observed).toBe(tail);
  intersect(tail);
  expect(list.children).toHaveLength(60);
  expect(list.firstElementChild).toBe(first);
  expect(observed).toBe(list.lastElementChild);
  intersect(tail);
  expect(list.children).toHaveLength(60);
  intersect(list.lastElementChild!);
  expect(observed).toBeUndefined();
  expect(Array.from(list.querySelectorAll<HTMLButtonElement>('.session'), row => row.dataset.sessionId))
    .toEqual(entries.map(entry => entry.id));
});

it.each(['bot', 'workflow'] as const)('protects busy %s rows and restores local archives without a delete', async surface => {
  const f = await fixture('?projectLocale=zh-CN', undefined, surface);
  const bot = surface === 'bot';
  const list = bot ? '#session-list' : '#run-list';
  const render = (owner: string, resumed = false) => {
    const entries = Array.from({ length: 13 }, (_, i) => ({
      ...session('entry-' + i), updatedAt: 50 - i, pinnedAt: i === 0 ? 51 : undefined,
      status: i === 1 || (resumed && i === 2) ? 'running' : i === 2 ? 'failed' : 'success',
      activeRunId: i === 1 || (resumed && i === 2) ? 'busy' : undefined, draft: { text: i === 3 ? 'unfinished' : '', attachments: [] },
      messages: i === 2 ? [{ role: 'assistant' as const, content: '', status: 'failed' }] : [],
    }));
    if (bot) return f.receive(entries, 'entry-1', { readOnly: false }, undefined, true, { user: { userId: owner } });
    f.emit({ type: 'state', project: { ...project, projectType: surface }, account: { user: { userId: owner } },
      sessions: entries, activeId: 'entry-1', runs: entries, occupiedId: 'entry-1', drafts: {}, authenticationRevision: 0,
      history: { total: entries.length, hasMore: false, query: '' } });
  };
  const rows = () => document.querySelectorAll(list + ' .sh-history-row');
  const button = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!;
  render('one');
  expect(rows()).toHaveLength(bot ? 13 : 6);
  expect(document.querySelectorAll(list + ' time')).toHaveLength(bot ? 0 : 6);
  expect(rows()[0].querySelector('.sh-history-result')).toBeNull();
  const activity = rows()[1].querySelector<HTMLElement>('.sh-history-result[data-status=running]')!;
  expect(activity.title).toBe('正在运行');
  expect(activity.textContent).toBe('');
  expect(activity.querySelector('.codicon-loading')).not.toBeNull();
  expect(rows()[1].querySelector('.sh-history-link')?.getAttribute('aria-label')).toContain('正在运行');
  expect(rows()[2].querySelector('.sh-history-result')?.textContent).toBe('失败');
  expect(rows()[1].querySelector<HTMLButtonElement>('.history-archive-action')!.disabled).toBe(true);
  if (bot) {
    expect(rows()[3].querySelector<HTMLButtonElement>('.history-archive-action')!.disabled).toBe(true);
    expect(document.querySelector('.sh-history-paging')).toBeNull();
  } else {
    button('.sh-history-more').click();
    expect(rows()).toHaveLength(11);
    button('.sh-history-less').click();
    expect(rows()).toHaveLength(6);
  }
  const findTarget = () => document.querySelector(list + ' [data-' + (bot ? 'session' : 'run') + '-id="entry-2"]');
  rows()[2].querySelector<HTMLButtonElement>('.history-archive-action')!.click();
  expect(findTarget()).toBeNull();
  render('two');
  expect(findTarget()).not.toBeNull();
  render('one');
  expect(findTarget()).toBeNull();
  if (bot) Object.defineProperty(document.getElementById('history-popover')!, 'matches', {
    value: (selector: string) => selector === ':popover-open',
  });
  button('.history-archive-toggle').click();
  button('.history-archive-action[data-action=restore]').click();
  expect(findTarget()).not.toBeNull();
  expect(document.getElementById('history-empty')!.hidden).toBe(false);
  rows()[2].querySelector<HTMLButtonElement>('.history-archive-action')!.click();
  expect(findTarget()).toBeNull();
  render('one', true);
  expect(findTarget()).not.toBeNull();
  expect(findTarget()?.querySelector('.sh-history-result[data-status=running] .codicon-loading')).not.toBeNull();
  expect(rows()[2].querySelector<HTMLButtonElement>('.history-archive-action')!.disabled).toBe(true);
  expect(host.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'delete' }));
  expect(host.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'workflow-delete' }));
});

it.each([
  ['zh-CN', '运行参数', '未传入参数', '复制 JSON 参数数组'],
  ['en', 'Run parameters', 'No arguments passed', 'Copy JSON argument array'],
])('shows saved arguments alongside a failed Workflow result, keeps them open during updates and clears them on selection in %s', async (language, title, empty, copy) => {
  const f = await fixture('?projectLocale=' + language, undefined, 'workflow');
  const failed = { id: 'failed', scopeId: 'failed', title: 'Configure', status: 'failed', createdAt: 10, updatedAt: 10, entrypointId: 'configure',
    args: ['--input', '{}', '--token', 'private-value', '--name', '<img src=x>'], params: { input: 'unrelated draft' },
    items: [], files: [], events: [], logs: '', error: 'Missing storage', argumentPreview: 'input={} · token=[redacted] · name=<img src=x>' };
  const other = { ...failed, id: 'other', status: 'success', args: [], error: undefined, argumentPreview: '' };
  const render = (run: object) => f.emit({ type: 'state', project: { ...project, projectType: 'workflow' }, drafts: {}, running: false,
    authenticationRevision: 0, runs: [failed, other], run, history: { total: 2, hasMore: false, query: '' } });
  render(failed);
  const panel = document.querySelector<HTMLDetailsElement>('#run-input')!;
  expect(panel.querySelector('summary')!.textContent).toContain(title);
  expect(panel.querySelector('summary')!.textContent).toContain('input={}');
  expect(document.querySelector('#run-error')?.textContent).toBe('Missing storage');
  for (const id of ['run-list', 'search-results']) {
    const row = document.querySelector<HTMLElement>(`#${id} [data-run-id=failed]`)!;
    expect(row.querySelector('.run-subtitle')?.textContent).toContain('input={}');
    expect(row.ariaLabel).toContain('input={}');
    expect(row.querySelector('img')).toBeNull();
  }
  panel.open = true;
  const json = document.querySelector<HTMLDetailsElement>('#run-args-json')!;
  json.open = true;
  render({ ...failed, title: 'Renamed', updatedAt: 22 });
  expect(panel.open && json.open).toBe(true);
  expect(panel.textContent).not.toMatch(/private-value|unrelated draft/);
  expect(panel.querySelector('img')).toBeNull();
  expect(panel.querySelector('#run-arguments dd')?.textContent).toBe('{}');
  expect(panel.querySelector('#run-identity')?.textContent).toContain('configure');
  const button = document.querySelector<HTMLButtonElement>('#copy-run-args')!;
  expect(button.ariaLabel).toBe(copy);
  button.click();
  expect(host.postMessage).toHaveBeenCalledWith({ type: 'copy', text: JSON.stringify(['--input', '{}', '--token', '[redacted]', '--name', '<img src=x>'], null, 2) });
  render(other);
  expect(panel.open || json.open).toBe(false);
  expect(panel.textContent).not.toContain('--input');
  expect(panel.querySelector('summary')!.textContent).toContain(empty);
  expect(json.hidden).toBe(true);
});

it('renames, exports and confirms deletion for the right-clicked Workflow record', async () => {
  const f = await fixture('?projectLocale=zh-CN', undefined, 'workflow');
  const createElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation((name, options) => {
    const element = createElement(name, options);
    if (element instanceof HTMLDialogElement) {
      element.showModal = () => { element.open = true; };
      element.close = () => { element.open = false; element.dispatchEvent(new Event('close')); };
    }
    return element;
  });
  const active = { id: 'active', scopeId: 'active', title: 'Selected', status: 'success', createdAt: 2, updatedAt: 2,
    items: [], files: [], events: [], logs: '', params: {}, policies: {}, args: [] };
  const publish = (title: string, occupiedId?: string) => {
    f.emit({ type: 'state', project: { ...project, projectType: 'workflow' }, drafts: {}, running: !!occupiedId, authenticationRevision: 0,
      runs: [active, { id: 'target', title, status: 'success', createdAt: 1 }], run: active, occupiedId,
      history: { total: 2, hasMore: false, query: '' } });
  };
  publish('Previous title');
  const { menu, isOpen } = stubHistoryPopover('run-menu');
  const showMenu = (list: string) => {
    const row = document.querySelector<HTMLButtonElement>(`#${list} [data-run-id="target"]`)!;
    if (!vi.isMockFunction(row.getClientRects)) vi.spyOn(row, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList);
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect(isOpen()).toBe(true);
    return row;
  };
  const action = (name: string) => menu.querySelector<HTMLButtonElement>(`[data-action="${name}"]`)!;
  const dialog = () => document.querySelector<HTMLDialogElement>('.action-dialog')!;
  const confirm = async () => {
    dialog().querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await Promise.resolve();
  };

  const row = showMenu('run-list');
  expect(Array.from(menu.querySelectorAll('[role="menuitem"]:not([hidden])'), item => item.textContent)).toEqual(['重命名', '置顶', '导出记录', '存档']);
  action('rename').click();
  expect(dialog().querySelector('h2')?.textContent).toBe('重命名运行记录');
  const input = dialog().querySelector('input')!;
  expect(input.value).toBe('Previous title');
  input.value = '  New <title>  ';
  await confirm();
  expect(host.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'workflow-rename', id: 'target', title: 'New <title>' }));
  publish('New <title>');
  expect(row.querySelector('.session-title')?.textContent).toBe('New <title>');
  expect(document.getElementById('run-title')?.textContent).toBe('Selected');

  const search = document.querySelector<HTMLDialogElement>('#history-dialog')!;
  search.open = true;
  const searchRow = showMenu('search-results');
  expect(searchRow.querySelector('.session-title')?.textContent).toBe('New <title>');
  expect(menu.parentElement).toBe(search);
  action('export').click();
  expect(host.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'workflow-export', id: 'target' }));

  showMenu('search-results');
  action('archive').click();
  expect(document.querySelector('#run-list [data-run-id="target"]')).toBeNull();
  expect(host.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'workflow-delete' }));
  document.querySelector<HTMLButtonElement>('.history-archive-toggle')!.click();
  showMenu('search-results');
  action('delete').click();
  expect(dialog().querySelector('h2')?.textContent).toBe('删除这条运行记录？');
  dialog().querySelector<HTMLButtonElement>('.prompt-navigation button[type="button"]')!.click();
  await Promise.resolve();
  expect(host.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'workflow-delete' }));
  showMenu('search-results');
  action('delete').click();
  await confirm();
  expect(host.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'workflow-delete', id: 'target' }));
  expect(host.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'workflow-select' }));

  showMenu('search-results');
  action('restore').click();
  publish('Running target', 'target');
  showMenu('run-list');
  expect(action('archive').disabled).toBe(true);
  expect(action('archive').title).toContain('只能存档已结束的运行记录');
});

it('keeps an early Studio link on the exact read-only Bot conversation until history arrives', async () => {
  const target = 'cccccccc-1111-2222-3333-444444444444';
  const f = await fixture(`?projectView=${viewId}&conversationId=${target}&studioConversation=${target}&projectLocale=zh-CN`);
  const other = { ...session('local'), messages: [{ id: 'unrelated', role: 'user' as const, content: 'Other history' }] };
  f.receive([other], other.id, { readOnly: false });
  expect(document.querySelector('#bot-invocation')?.textContent).toBe('正在等待 Bot 会话');
  expect(document.querySelector<HTMLElement>('.composer-area')!.hidden).toBe(true);
  expect(document.querySelector('#transcript-content')?.textContent).not.toContain('Other history');
  expect(f.requests()).toEqual([]);

  const arrived = { ...session(target), origin: 'host' as const, messages: [{ id: 'im', role: 'user' as const, content: 'Matched IM history' }] };
  f.receive([other, arrived], other.id, { readOnly: false });
  expect(document.querySelector('#bot-invocation')?.textContent).toBe('Bot 调用 · 只读');
  expect(document.querySelector('#transcript-content')?.textContent).toContain('Matched IM history');
  expect(f.requests().at(-1)).toMatchObject({ id: target, updates: [] });
});

it.each([
  ['zh-CN', 'Bot 调用', 'Bot 调用 · 只读'],
  ['en', 'Bot invocation', 'Bot invocation · Read-only'],
])('renders host history as read-only in %s without hiding the local composer', async (language, label, title) => {
  const f = await fixture(`?projectLocale=${language}`);
  const local = session('local'), hosted: ConversationSession = { ...session('hosted'), origin: 'host', messages: [
    { id: 'input', role: 'user', content: 'Message from IM' },
    { id: 'reply', role: 'assistant', content: 'Reply from bot', status: 'success', pendingInput: { requestId: 'confirm', nodeName: 'bot', title: 'Confirm', params: [] } },
  ] };
  f.receive([local, hosted], local.id);
  document.querySelector<HTMLButtonElement>('[data-session-id="hosted"]')!.click();
  expect(document.querySelector<HTMLElement>('.composer-area')!.hidden).toBe(true);
  const badge = document.querySelector<HTMLElement>('#bot-invocation')!;
  expect(badge.hidden).toBe(false);
  expect(badge.textContent).toBe(title);
  expect(document.querySelector('[data-session-id="hosted"] .bot-invocation')?.textContent).toBe(label);
  expect(document.querySelector('.conversation-access[hidden]')).not.toBeNull();
  expect(document.querySelector('.message.assistant')?.textContent).toContain('Reply from bot');
  expect(document.querySelector<HTMLButtonElement>('.message.assistant .copy-message')!.disabled).toBe(false);
  expect(document.querySelector('.input-prompt')).toBeNull();
  expect(document.querySelector<HTMLButtonElement>('.retry-message')!.hidden).toBe(true);
  document.querySelector<HTMLButtonElement>('[data-session-id="local"]')!.click();
  expect(document.querySelector<HTMLElement>('.composer-area')!.hidden).toBe(false);
  expect(f.input.disabled).toBe(false);
  expect(badge.hidden).toBe(true);
  expect(f.requests().flatMap(request => request.updates).some(update => update.id === hosted.id)).toBe(false);
});

it('anchors project cards to their assistant turn and preserves drafts and history on UI updates', async () => {
  const f = await fixture(), entry: ConversationSession = { ...session('cards'), messages: [
    { id: 'question', sessionRequestId: 'turn-1', role: 'user', content: 'First request' },
    { id: 'answer-1', sessionRequestId: 'turn-1', role: 'assistant', content: 'First answer', status: 'success' },
    { id: 'answer-2', sessionRequestId: 'turn-2', role: 'assistant', content: 'Second answer', status: 'success' },
  ] };
  const card = { id: 'delivery', requestId: 'turn-1', title: '发送给执行员', text: '你好', status: { label: '等待发送' }, action: { label: '查看协作对话' } };
  f.receive([entry], entry.id, { readOnly: false }, { messageCards: [card, { ...card, id: 'unknown', requestId: 'other-turn' }] });
  const root = document.querySelector('[data-message-card-id="delivery"]')!;
  expect(root.closest('.message')?.getAttribute('data-message-id')).toBe('answer-1');
  expect(document.querySelector('.message.user .conversation-message-card')).toBeNull();
  expect(document.querySelector('[data-message-card-id="unknown"]')).toBeNull();
  f.input.value = '未发送草稿'; f.input.dispatchEvent(new Event('input', { bubbles: true }));
  f.receive([entry], entry.id, { readOnly: false }, { messageCards: [{ ...card, status: { label: '已发送', tone: 'success' } }] });
  expect(document.querySelector('[data-message-card-id="delivery"]')).toBe(root);
  expect(root.textContent).toContain('已发送'); expect(f.input.value).toBe('未发送草稿');
  root.querySelector<HTMLButtonElement>('button')!.click();
  expect(host.postMessage).toHaveBeenCalledWith({ type: 'view-message-card-action', id: 'delivery', requestId: 'turn-1' });
  expect(entry.messages.map(message => message.content)).toEqual(['First request', 'First answer', 'Second answer']);
});

it('renders a submitted Bot prompt as Markdown immediately and sends and copies its source', async () => {
  const f = await fixture(), entry = session('prompt');
  f.receive([entry], entry.id);
  const text = '## Review\n\n- **first**\n- `second`\n\nline one\nline two\n\n```js\nconst x = 1;\n```';
  f.input.value = text; f.input.dispatchEvent(new Event('input', { bubbles: true }));
  document.querySelector<HTMLButtonElement>('#send')!.click();
  expect(host.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'send', text }));
  const bubble = document.querySelector('.message.user .message-bubble')!;
  expect(bubble.querySelector('h2')?.textContent).toBe('Review');
  expect(bubble.querySelector('li strong')?.textContent).toBe('first');
  expect(bubble.querySelector('li code')?.textContent).toBe('second');
  expect(bubble.querySelector('p br')).not.toBeNull();
  expect(bubble.querySelector('pre code')?.textContent).toBe('const x = 1;\n');
  bubble.querySelector<HTMLButtonElement>('.code-toolbar button')!.click();
  expect(host.postMessage).toHaveBeenCalledWith({ type: 'copy', text: 'const x = 1;\n' });
  document.querySelector<HTMLButtonElement>('.message.user .copy-message')!.click();
  expect(host.postMessage).toHaveBeenCalledWith({ type: 'copy', text });
});

it('keeps sanitized user Markdown stable during streamed replies and updates changed history', async () => {
  const f = await fixture(), entry = session('history');
  const text = '**Read** [guide](https://example.org/guide) [bad](javascript:alert(1))\n\n<kbd onclick="bad()">F1</kbd><script>bad()</script>';
  entry.messages.push({ id: 'prompt', role: 'user', content: text }, { id: 'answer', role: 'assistant', content: 'A', status: 'running' });
  f.receive([entry], entry.id);
  const content = document.querySelector('.message.user .message-content')!;
  const bold = content.querySelector('strong');
  expect(bold?.textContent).toBe('Read');
  expect(content.querySelector('script, [onclick]')).toBeNull();
  expect(content.querySelectorAll('a[href]')).toHaveLength(1);
  content.querySelector<HTMLAnchorElement>('a[href]')!.click();
  expect(host.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'open-url', url: 'https://example.org/guide' }));
  entry.messages[1].content += 'B';
  f.receive([entry], entry.id);
  expect(content.querySelector('strong')).toBe(bold);
  entry.messages[0].content = '*Edited*';
  f.receive([entry], entry.id);
  expect(content.querySelector('em')?.textContent).toBe('Edited');
});

it('resolves user Markdown images from shared attachments without fetching arbitrary local images', async () => {
  const f = await fixture(), entry = session('images');
  const file = { id: 'plot', path: '/work/plot.png', name: 'plot.png', kind: 'image' as const, storage: 'local' as const,
    mimeType: 'image/png', size: 10, createdAt: '2026-10-22T00:00:00Z', previewUrl: '/preview/first' };
  entry.messages.push({ id: 'prompt', role: 'user', content: '![plot](/work/plot.png) ![other](/work/other.png)', attachments: [file] });
  f.receive([entry], entry.id);
  const content = document.querySelector('.message.user .message-content')!;
  expect(content.querySelectorAll('img')).toHaveLength(1);
  expect(content.querySelector('img.preview-image')?.getAttribute('src')).toBe('/preview/first');
  expect(content.querySelector('.image-unavailable')?.textContent).toBe('other');
  file.previewUrl = '/preview/second';
  f.receive([entry], entry.id);
  expect(content.querySelector('img')?.getAttribute('src')).toBe('/preview/second');
});

it('renders current reference labels while preserving raw history, code, links and drafts', async () => {
  const f = await fixture(), entry: ConversationSession = { ...session('labels'), messages: [
    { id: 'question', role: 'user', content: '**@bot:executor** 你好，@bot:missing\n\n`@bot:executor`' },
    { id: 'answer', role: 'assistant', content: '已联系 @bot:executor。\n\n`@bot:executor`\n\n[查看 @bot:executor](https://example.com/@bot:executor)', status: 'success' },
  ] };
  const ui = (label: string) => ({ mentions: [{ kind: 'bot', label: 'Bot', items: [{ value: 'executor', label, suggest: false }] }] });
  f.receive([entry], entry.id, { readOnly: false }, ui('执行员'));
  const question = document.querySelector('.message.user .message-content')!;
  expect(question.querySelector('p')?.textContent).toBe('@执行员 你好，@bot:missing');
  expect(question.querySelector('code')?.textContent).toBe('@bot:executor');
  expect(document.querySelector('.message.assistant .message-content p')?.textContent).toBe('已联系 @执行员。');
  expect(document.querySelector('.message.assistant code')?.textContent).toBe('@bot:executor');
  expect(document.querySelector('.message.assistant a')?.getAttribute('href')).toBe('https://example.com/@bot:executor');
  f.input.value = '未发送草稿'; f.input.dispatchEvent(new Event('input', { bubbles: true })); f.input.setSelectionRange(1, 3);
  f.receive([entry], entry.id, { readOnly: false }, ui('执行助手'));
  expect(question.querySelector('strong')?.textContent).toBe('@执行助手');
  expect(f.input.value).toBe('未发送草稿'); expect(f.input.selectionStart).toBe(1); expect(f.input.selectionEnd).toBe(3);
  expect(entry.messages[0]!.content).toBe('**@bot:executor** 你好，@bot:missing\n\n`@bot:executor`');
});

it.each([false, true])('does not flash an ownership warning when leaving a populated conversation (readOnly=%s)', async readOnly => {
  const f = await fixture(readOnly ? '?studioConversation=previous' : '');
  const original: ConversationSession = { ...session('previous'), messages: [{ id: 'reply', role: 'assistant', content: 'Previous answer', status: 'success' }] };
  const blank = session('blank'), notice = document.querySelector<HTMLElement>('.conversation-access')!;
  f.receive([original, blank], original.id, { readOnly, reason: readOnly ? 'opened' : undefined });
  expect(notice.hidden).toBe(!readOnly);
  document.querySelector<HTMLButtonElement>('#new')!.click();
  const request = f.requests().at(-1), id = request.id as string;
  expect(id).toMatch(/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i);
  expect(id).not.toBe(blank.id);
  expect(request.updates).toContainEqual({ id, create: true, draft: { text: '', attachments: [] } });
  expect(document.querySelector('#transcript-content')!.textContent).not.toContain('Previous answer');
  expect(notice.hidden).toBe(true);
  f.receive([original, blank], original.id, { readOnly: true, reason: 'opened' });
  expect(notice.hidden).toBe(true);
  f.receive([original, blank, session(id)], id, { readOnly: true, reason: 'pending' });
  expect(notice.hidden).toBe(true); expect(f.input.disabled).toBe(true);
  f.emit({ type: 'navigated', requestId: request.requestId, activeId: id });
  f.receive([original, blank, session(id)], id, { readOnly: false });
  expect(notice.hidden).toBe(true); expect(f.input.disabled).toBe(false);
  f.receive([original, blank, session(id)], id, { readOnly: true, reason: 'opened' });
  expect(notice.hidden).toBe(false); expect(f.input.disabled).toBe(true);
});

it('creates a distinct conversation when the current and historical blanks belong to another window', async () => {
  const f = await fixture('?studioConversation=occupied');
  const occupied = session('occupied'), other = session('other-blank');
  f.receive([occupied, other], occupied.id, { readOnly: true, reason: 'opened' });
  document.querySelector<HTMLButtonElement>('#new')!.click();
  const request = f.requests().at(-1), id = request.id as string;
  expect(id).not.toBe(occupied.id); expect(id).not.toBe(other.id);
  expect(request.updates.filter((update: { create?: boolean }) => update.create)).toEqual([{ id, create: true, draft: { text: '', attachments: [] } }]);
  f.emit({ type: 'navigated', requestId: request.requestId, activeId: id });
  f.receive([occupied, other, session(id)], id, { readOnly: false });
  expect(f.input.disabled).toBe(false);
  f.input.value = 'Independent message'; f.input.dispatchEvent(new Event('input', { bubbles: true }));
  document.querySelector<HTMLButtonElement>('#send')!.click();
  expect(host.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'send', sessionId: id, text: 'Independent message' }));
});

it.each([['en', 'Continue in this window'], ['zh-CN', '在此窗口继续']])('offers takeover only for a transferable writer (%s)', async (language, label) => {
  const f = await fixture(`?projectLocale=${language}&studioConversation=topic`), entry = session('topic');
  const button = document.querySelector<HTMLButtonElement>('.conversation-access button')!;
  f.receive([entry], entry.id, { readOnly: true, reason: 'opened' });
  expect(button.hidden).toBe(true);
  f.receive([entry], entry.id, { readOnly: true, reason: 'opened', canTakeOver: true, writerVersion: 'shown-writer' });
  expect(button.hidden).toBe(false); expect(button.textContent).toBe(label); expect(f.input.disabled).toBe(true);
  button.click();
  const request = host.postMessage.mock.calls.find(([message]) => message.type === 'conversation-takeover')?.[0];
  expect(request).toMatchObject({ projectUri: project.uri, sessionId: entry.id, writerVersion: 'shown-writer' });
  expect(button.disabled).toBe(true);
  f.emit({ type: 'error', requestType: 'conversation-takeover', requestId: request.requestId, sessionId: entry.id, message: 'Busy' });
  expect(button.disabled).toBe(false);
  button.click();
  const retry = host.postMessage.mock.calls.at(-1)?.[0];
  f.emit({ type: 'conversation-taken-over', requestId: retry.requestId, sessionId: entry.id });
  f.receive([entry], entry.id, { readOnly: false });
  expect(button.hidden).toBe(true); expect(f.input.disabled).toBe(false);
});

it('keeps an unsynced draft without blocking navigation from a displaced window', async () => {
  const f = await fixture(), entry = session('topic');
  f.receive([entry], entry.id, { readOnly: false });
  f.input.value = 'Local draft'; f.input.dispatchEvent(new Event('input', { bubbles: true }));
  f.receive([entry], entry.id, { readOnly: true, reason: 'opened', canTakeOver: true });
  document.querySelector<HTMLButtonElement>('#new')!.click();
  expect(f.requests().at(-1).updates.map((update: { id: string }) => update.id)).not.toContain(entry.id);
  expect(f.savedState().drafts[`${project.uri}:${entry.id}`]).toBe('Local draft');
});

it('keeps a deferred draft locally without repeatedly trying to write it', async () => {
  const draft = { text: 'Not yet synced', attachments: [] }, update = { id: 'other', draft };
  const f = await fixture('', { navigation: { projectUri: project.uri, activeId: 'viewed', updates: [update] } });
  const entries = [session('viewed'), session('other')];
  f.receive(entries, 'viewed', { readOnly: false });
  const request = f.requests()[0]; expect(request).toMatchObject({ deferConflictingDrafts: true, updates: [update] });
  f.emit({ type: 'navigated', requestId: request.requestId, activeId: 'viewed', deferredDraftIds: ['other'] });
  f.receive(entries, 'viewed', { readOnly: false });
  expect(f.requests()).toHaveLength(1);
  expect(f.savedState().navigation.updates).toEqual([update]);
});

it('shows changes to a saved draft before a clean read-only window takes over', async () => {
  const f = await fixture('?studioConversation=topic'), entry = session('topic');
  const readOnly = { readOnly: true, reason: 'opened' } as const;
  f.receive([entry], entry.id, readOnly);
  const changed = { ...entry, draft: { text: 'Saved in the editing window', attachments: [] } };
  f.receive([changed], entry.id, readOnly);
  expect(f.input.value).toBe(changed.draft.text);
  f.receive([changed], entry.id, { readOnly: false });
  expect(f.input.disabled).toBe(false); expect(f.input.value).toBe(changed.draft.text);
});

it('starts a new conversation on implicit opens when occupied, while direct selection keeps the occupied conversation', async () => {
  const f = await fixture();
  const occupied: ConversationSession = { ...session('occupied'), messages: [{ id: 'reply', role: 'assistant', content: 'Busy elsewhere', status: 'success' }] };
  const notice = document.querySelector<HTMLElement>('.conversation-access')!;
  f.receive([occupied], occupied.id, { readOnly: true, reason: 'opened', canTakeOver: true });
  const freshRequest = f.requests().at(-1), freshId = freshRequest.id as string;
  expect(freshId).toMatch(/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i);
  expect(freshId).not.toBe(occupied.id);
  expect(freshRequest.updates).toContainEqual({ id: freshId, create: true, draft: { text: '', attachments: [] } });
  expect(notice.hidden).toBe(true);
  expect(document.querySelector('#transcript-content')!.textContent).not.toContain('Busy elsewhere');
  f.emit({ type: 'navigated', requestId: freshRequest.requestId, activeId: freshId });
  f.receive([occupied, session(freshId)], freshId, { readOnly: false });
  expect(notice.hidden).toBe(true);
  expect(f.input.disabled).toBe(false);

  // Directly clicking the occupied conversation in the list opens it with the ownership notice.
  document.querySelector<HTMLButtonElement>('[data-session-id="occupied"]')!.click();
  const directRequest = f.requests().at(-1);
  expect(directRequest.id).toBe(occupied.id);
  f.emit({ type: 'navigated', requestId: directRequest.requestId, activeId: occupied.id });
  f.receive([occupied, session(freshId)], occupied.id, { readOnly: true, reason: 'opened', canTakeOver: true });
  expect(f.requests()).toHaveLength(2);
  expect(notice.hidden).toBe(false);
  expect(document.querySelector('#transcript-content')!.textContent).toContain('Busy elsewhere');
});

it('switches to a fresh conversation if an occupied SSE snapshot arrives before navigated completes on an implicit open', async () => {
  const f = await fixture(`?projectView=${viewId}&conversationId=occupied`);
  const occupied = session('occupied'), other = session('other');
  const notice = document.querySelector<HTMLElement>('.conversation-access')!;
  f.receive([other, occupied], other.id, { readOnly: false });
  const navRequest = f.requests().at(-1);
  expect(navRequest.id).toBe(occupied.id);
  // Server pushes occupied state before the HTTP navigated ack arrives.
  f.receive([other, occupied], occupied.id, { readOnly: true, reason: 'opened', canTakeOver: true });
  expect(notice.hidden).toBe(true);
  f.emit({ type: 'navigated', requestId: navRequest.requestId, activeId: occupied.id });
  const freshRequest = f.requests().at(-1), freshId = freshRequest.id as string;
  expect(freshId).toMatch(/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i);
  expect(freshId).not.toBe(occupied.id);
  expect(notice.hidden).toBe(true);
});

it('restores a compact file reference but saves and submits its complete path after editing surrounding text', async () => {
  const f = await fixture(), source = '@file:/project/deeply/nested/package.json ';
  const entry = { ...session('file-draft'), draft: { text: source, attachments: [] } };
  f.receive([entry], entry.id);
  expect(f.input.value).toBe('@file:package.json ');
  expect(document.querySelector<HTMLElement>('.mention-highlights mark')!.title).toBe('/project/deeply/nested/package.json');
  f.input.value = `检查 ${f.input.value}`; f.input.dispatchEvent(new Event('input', { bubbles: true }));
  expect(f.savedState().drafts[`${project.uri}:${entry.id}`]).toBe(`检查 ${source}`);
  document.querySelector<HTMLButtonElement>('#send')!.click();
  expect(host.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'send', text: `检查 ${source}` }));
});

it('folds the earlier reply before a correction and streams into a new section at that position', async () => {
  const f = await fixture();
  const input = { id: 'input', role: 'user' as const, content: 'Original task' };
  const answer = { id: 'reply', role: 'assistant' as const, content: 'Original output', status: 'running', createdAt: 10,
    items: [{ id: 'before', content: 'Original output', contentType: 'markdown', metadata: { startedAt: 10 } }] };
  const entry: ConversationSession = { ...session('queue-placement'), messages: [input, answer] };
  f.receive([entry], entry.id);
  const root = document.querySelector('[data-message-id="reply"]');
  const steer = { id: 'steer:correction', role: 'user' as const, content: 'Queued correction', status: 'steer', createdAt: 20 };
  // Also repair an already displayed bubble from an older host snapshot.
  entry.messages = [input, answer, steer]; f.receive([entry], entry.id);
  entry.messages = [input, steer, answer]; f.receive([entry], entry.id);
  const correction = document.querySelector('[data-message-id="steer:correction"]');
  const continuation = document.querySelector('[data-message-id="reply:after:correction"]');
  expect([...document.querySelectorAll('#transcript-content > .message')].map(node => (node as HTMLElement).dataset.messageId)).toEqual(['input', 'reply', 'steer:correction', 'reply:after:correction']);
  const previous = root?.querySelector<HTMLDetailsElement>('.conversation-segment');
  expect(previous?.open).toBe(false); expect(previous?.textContent).toContain('Original output');
  expect(correction?.previousElementSibling).toBe(root); expect(correction?.nextElementSibling).toBe(continuation);
  expect(document.querySelector('.pending')?.closest('.message')).toBe(continuation);
  previous!.open = true;
  answer.content = 'Reply after the queued correction'; f.receive([structuredClone(entry)], entry.id);
  answer.items.push({ id: 'after', content: answer.content, contentType: 'markdown', metadata: { startedAt: 30 } });
  f.receive([structuredClone(entry)], entry.id);
  expect(document.querySelector('[data-message-id="steer:correction"]')).toBe(correction);
  expect(document.querySelector('[data-message-id="reply"]')).toBe(root);
  expect(continuation?.textContent).toContain(answer.content); expect(previous?.open).toBe(true);
  expect(correction?.nextElementSibling).toBe(continuation);
  answer.status = 'success'; f.receive([entry], entry.id);
  expect(document.querySelector('.pending')).toBeNull();
  expect(correction?.nextElementSibling).toBe(continuation);
});

it.each([false, true])('reuses Send now rows across stop and restart snapshots (manual stop=%s)', async manualStop => {
  const f = await fixture();
  const entry: ConversationSession = { ...session('chat'), activeRunId: 'worker', messages: [
    { id: 'input', role: 'user', content: 'Task', createdAt: 10 },
    { id: 'reply', role: 'assistant', content: 'Partial output', status: 'running', createdAt: 10 },
  ], queuedInputs: [{ id: 'correction', text: 'Correction', params: {}, attachments: [], createdAt: 20 },
    { id: 'later', text: 'Wait for success', params: {}, attachments: [], createdAt: 30 }] };
  const state = (running: boolean) => f.receive([structuredClone(entry)], entry.id, { readOnly: false }, undefined, running);
  const row = (id: string) => document.querySelector(`[data-message-id="${id}"]`);
  const send = document.querySelector<HTMLButtonElement>('#send')!;
  state(true);
  const oldReply = row('reply');
  if (manualStop) send.click();
  document.querySelector<HTMLButtonElement>('#input-queue [data-id="correction"] button[title="Send now"]')!.click();
  await Promise.resolve();
  const bubble = row('promotion:correction:user'), pending = row('promotion:correction:assistant');
  expect(bubble?.previousElementSibling).toBe(oldReply);
  expect(bubble?.textContent).toContain('Correction');
  expect(pending?.querySelector('.pending')?.textContent).toBe('Sending message...');
  expect(document.querySelector('.conversation-segment')).toBeNull();
  expect(document.querySelector('#input-queue [data-id="later"]')).not.toBeNull();
  const operations = host.postMessage.mock.calls.map(([message]) => message).filter(message => ['queue-promote', 'stop'].includes(message.type));
  expect(operations.map(message => message.type)).toEqual(manualStop ? ['stop', 'queue-promote'] : ['queue-promote']);
  if (manualStop) f.emit({ ...operations[0], type: 'stopped' });

  delete entry.activeRunId; entry.queuedInputs!.shift();
  Object.assign(entry.messages[1], { status: 'aborted', error: 'Stopped' });
  state(false);
  f.emit({ ...operations.at(-1), type: 'queue-updated' });
  await Promise.resolve();
  expect(row('promotion:correction:user')).toBe(bubble);
  expect(row('promotion:correction:assistant')).toBe(pending);
  expect(pending?.textContent).not.toContain('Stopped');
  expect(oldReply?.textContent).toContain('Stopped');
  expect(document.querySelector<HTMLElement>('#stop-feedback')!.hidden).toBe(true);
  expect(send.ariaLabel).toBe('Sending');

  entry.activeRunId = 'new-worker';
  entry.messages.push({ id: 'new-input', role: 'user', content: 'Correction', sessionRequestId: 'correction' },
    { id: 'new-reply', role: 'assistant', content: '', status: 'running', sessionRequestId: 'correction' });
  state(true);
  expect(row('new-input')).toBe(bubble);
  expect(row('new-reply')).toBe(pending);
  expect(bubble?.previousElementSibling).toBe(oldReply);
  expect(bubble?.nextElementSibling).toBe(pending);
  expect(document.querySelectorAll('#transcript .message.user')).toHaveLength(2);
  expect(pending?.querySelector('.pending > .codicon-loading')).not.toBeNull();
  expect(pending?.querySelector('.pending-label.sr-only')?.textContent).toBe('Running');
  expect(document.querySelector<HTMLElement>('#stop-feedback')!.hidden).toBe(true);
  expect(send.ariaLabel).toBe('Stop');
});

it('keeps Stop available and retires the Send now preview when a different queued turn starts first', async () => {
  const f = await fixture();
  const entry: ConversationSession = { ...session('chat'), activeRunId: 'worker', messages: [
    { id: 'input', role: 'user', content: 'Task' }, { id: 'reply', role: 'assistant', content: 'Working', status: 'running' },
  ], queuedInputs: ['older', 'later', 'priority'].map(id => ({ id, text: id, params: {}, attachments: [], createdAt: 1 })) };
  const state = (running: boolean) => f.receive([structuredClone(entry)], entry.id, { readOnly: false }, undefined, running);
  const send = document.querySelector<HTMLButtonElement>('#send')!;
  state(true);
  document.querySelector<HTMLButtonElement>('#input-queue [data-id="priority"] button[title="Send now"]')!.click();
  await Promise.resolve();
  const action = host.postMessage.mock.calls.map(([message]) => message).find(message => message.type === 'queue-promote');
  Object.assign(entry.messages[1], { status: 'aborted' });
  entry.queuedInputs!.shift();
  entry.messages.push({ id: 'older-input', role: 'user', content: 'older', sessionRequestId: 'older' },
    { id: 'older-reply', role: 'assistant', content: '', status: 'running', sessionRequestId: 'older' });
  state(true);
  f.emit({ ...action, type: 'queue-updated' });
  await Promise.resolve();
  expect(send.ariaLabel).toBe('Stop'); expect(send.disabled).toBe(false);
  expect(document.querySelector('[data-message-id="promotion:priority:assistant"]')).toBeNull();
  expect(document.querySelectorAll('#input-queue [data-id="priority"]')).toHaveLength(1);
  send.click();
  expect(host.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'stop', runId: 'worker' }));
  delete entry.activeRunId; entry.queuePaused = true; entry.messages.at(-1)!.status = 'aborted';
  state(false);
  expect(send.ariaLabel).toBe('Send'); expect(send.getAttribute('aria-busy')).toBe('false');
  expect(document.querySelectorAll('#transcript .message.user')).toHaveLength(2);
});

it('lets Stop cancel a pending Send now without leaving a sending bubble after a late receipt', async () => {
  const f = await fixture();
  const entry: ConversationSession = { ...session('chat'), activeRunId: 'worker', messages: [
    { id: 'reply', role: 'assistant', content: 'Working', status: 'running' },
  ], queuedInputs: [{ id: 'next', text: 'Next', params: {}, attachments: [], createdAt: 1 }] };
  f.receive([structuredClone(entry)], entry.id, { readOnly: false }, undefined, true);
  const button = document.querySelector<HTMLButtonElement>('#input-queue button[title="Send now"]')!;
  button.click(); button.click(); await Promise.resolve();
  const actions = host.postMessage.mock.calls.map(([message]) => message).filter(message => message.type === 'queue-promote');
  expect(actions).toHaveLength(1);
  const send = document.querySelector<HTMLButtonElement>('#send')!;
  expect(send.ariaLabel).toBe('Stop'); expect(send.disabled).toBe(false);
  send.click();
  f.emit({ ...actions[0], type: 'queue-updated' });
  delete entry.activeRunId; entry.queuePaused = true; entry.messages[0].status = 'aborted';
  f.receive([entry], entry.id, { readOnly: false }, undefined, false);
  expect(document.querySelectorAll('#input-queue [data-id="next"]')).toHaveLength(1);
  expect(document.querySelector('[data-message-id^="promotion:"]')).toBeNull();
  expect(send.ariaLabel).toBe('Send'); expect(send.getAttribute('aria-busy')).toBe('false');
});

it('restores a queued message and discards its preview if Send now fails', async () => {
  const f = await fixture();
  const entry: ConversationSession = { ...session('chat'), activeRunId: 'worker', messages: [
    { id: 'input', role: 'user', content: 'Task', createdAt: 10 },
    { id: 'reply', role: 'assistant', content: 'Working', status: 'running', createdAt: 10 },
  ], queuedInputs: [{ id: 'correction', text: 'Correction', params: {}, attachments: [], createdAt: 20 }] };
  f.receive([entry], entry.id, { readOnly: false });
  document.querySelector<HTMLButtonElement>('#input-queue button[title="Send now"]')!.click();
  await Promise.resolve();
  const correction = document.querySelector('[data-message-id="promotion:correction:user"]');
  expect(correction?.textContent).toContain('Correction');
  expect(document.querySelector('.conversation-segment')).toBeNull();
  expect(document.querySelector('#input-queue')?.textContent).not.toContain('Send requested');
  const action = host.postMessage.mock.calls.map(([message]) => message).find(message => message.type === 'queue-promote');
  f.emit({ ...action, type: 'error', requestType: 'queue-promote', message: 'Not accepted' });
  await Promise.resolve();
  expect(document.querySelector('[data-message-id="promotion:correction:user"]')).toBeNull();
  expect(document.querySelector('.conversation-segment')).toBeNull();
  expect(document.querySelector('#input-queue')?.textContent).toContain('Not accepted');
});

it('keeps current task-plan progress beside the continuation after folding its earlier update', async () => {
  const f = await fixture();
  const entry: ConversationSession = { ...session('plan'), messages: [
    { id: 'input', role: 'user', content: 'Task', createdAt: 10 },
    { id: 'steer:correction', role: 'user', status: 'steer', content: 'Correction', createdAt: 20 },
    { id: 'reply', role: 'assistant', content: '', status: 'running', createdAt: 10, items: [{ id: 'plan', metadata: {
      kind: 'agent-part', partType: 'tool', status: 'success', startedAt: 10,
    }, content: { tool: 'update_plan', input: { items: [{ id: 'task', text: 'Keep working', status: 'in_progress' }] }, status: 'success' } }] },
  ] };
  f.receive([entry], entry.id);
  const current = document.querySelector('[data-message-id="reply:after:correction"]');
  expect(current?.querySelector('.plan-button')?.textContent).toContain('Keep working');
  expect(document.querySelector('.conversation-segment .plan-button')).toBeNull();
});

it.each(['success', 'failed', 'aborted'])('keeps the final duration in the reply metadata after %s', async status => {
  const f = await fixture(), startedAt = Date.now();
  const entry: ConversationSession = { ...session('duration'), messages: [{ id: 'reply', role: 'assistant', content: 'Answer', status: 'running', createdAt: startedAt - 12_000 }] };
  f.receive([entry], entry.id);
  const metadata = () => document.querySelector('.assistant .message-metadata')!.textContent;
  expect(metadata()).toContain('Responding'); expect(metadata()).toContain('Duration 12s');
  entry.messages[0] = { ...entry.messages[0], status, durationMs: 12_000 };
  f.receive([entry], entry.id);
  expect(metadata()).toContain('Duration 12s'); expect(metadata()).not.toContain('Responding');
  vi.setSystemTime(startedAt + 70 * 60 * 60 * 1000); vi.advanceTimersByTime(1000);
  f.receive([structuredClone(entry)], entry.id);
  expect(metadata()).toContain('Duration 12s');
});

it.each(['bbbbbbbb-1111-2222-3333-444444444444', 'cccccccc-1111-2222-3333-444444444444'])(
  'a new assistant view opens its own blank conversation %s without touching a running conversation or reusing another blank', async id => {
    const f = await fixture(`?projectView=${viewId}&conversationId=${id}&createConversation=1`);
    const running = { ...session('running'), activeRunId: 'active-run', draft: { text: 'Keep the original draft', attachments: [] },
      messages: [{ id: 'reply', role: 'assistant' as const, content: 'Original conversation is still running', status: 'running' }] };
    const original = structuredClone(running), availableBlank = session('existing-blank');
    f.receive([running, availableBlank]);
    expect(f.input.value).toBe(''); expect(f.input.disabled).toBe(false);
    expect(document.querySelector('#transcript-content')?.textContent).not.toContain('Original conversation');
    expect(f.requests()).toHaveLength(1);
    const request = f.requests()[0];
    expect(request).toMatchObject({ id, updates: [{ id, create: true, draft: { text: '', attachments: [] } }] });
    expect(request.updates).toHaveLength(1); expect(running).toEqual(original);
    expect(f.savedState().navigation.activeId).toBe(id);
    f.emit({ type: 'navigated', requestId: request.requestId, activeId: id });
    expect(f.savedState().navigation).toMatchObject({ activeId: id, updates: [] });
    f.receive([running, availableBlank, session(id)]);
    expect(f.requests().flatMap(request => request.updates).filter(update => update.create)).toHaveLength(1);
    expect(f.input.value).toBe(''); expect(running).toEqual(original);
  },
);

it('restores a tab selection ahead of the workspace default and an obsolete startup target', async () => {
  const selected = 'dddddddd-1111-2222-3333-444444444444';
  const f = await fixture(`?projectView=${viewId}&conversationId=${viewId}&createConversation=1`, {
    navigation: { projectUri: project.uri, activeId: selected, updates: [] },
  });
  f.receive([session('running'), { ...session(selected), draft: { text: 'This tab draft', attachments: [] } }, session(viewId)]);
  expect(f.input.value).toBe('This tab draft');
  expect(f.requests()[0]).toMatchObject({ id: selected, updates: [] });
  expect(f.savedState().navigation.activeId).toBe(selected);
});

it('restores the host selection after a service origin changes without creating it again', async () => {
  const f = await fixture(`?projectView=${viewId}&conversationId=${viewId}`);
  f.receive([session('running'), { ...session(viewId), draft: { text: 'Recovered draft', attachments: [] } }]);
  expect(f.input.value).toBe('Recovered draft');
  expect(f.requests()[0]).toMatchObject({ id: viewId, updates: [] });
});

it('ordinary CLI pages continue opening the last selected conversation', async () => {
  const f = await fixture();
  f.receive([{ ...session('running'), draft: { text: 'Last selected draft', attachments: [] } }]);
  expect(f.input.value).toBe('Last selected draft'); expect(f.requests()).toEqual([]);
});

it('forwards file links in restored assistant replies with the current project and conversation', async () => {
  const f = await fixture();
  f.receive([{ ...session('running'), messages: [
    { id: 'reply', role: 'assistant', content: '[configuration](file:///work/a%20b.json#L12C3)', status: 'success' },
  ] }]);
  await Promise.resolve();
  document.querySelector<HTMLAnchorElement>('.message-content a[href]')!.click();
  expect(host.postMessage).toHaveBeenCalledWith({ type: 'open-path', path: '/work/a b.json', line: 12, column: 3, projectUri: project.uri, sessionId: 'running' });
});
