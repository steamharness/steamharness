// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { KANBAN_PREVIEW_READY_MESSAGE } from '@steamharness/kanban-project';
import { createBoardPorts } from '../web/ui/board-ports';
import type { ProjectServerIssue, ProjectServerState } from '../web/project-server-state';

const cleanup: (() => void)[] = [];
it('reconciles only a failed close on reconnect and never sends project messages as native input', async () => {
  const sent: string[] = [];
  let offline = false;
  const ports = createBoardPorts(async ({message}) => {
    sent.push(message.type);
    if (offline) throw Object.assign(new Error('offline'), {code:'KANBAN_BRIDGE_UNAVAILABLE'});
    return {value:{nonce:'nonce',ok:true}};
  },async () => false,vi.fn());
  const port = {postMessage:vi.fn(),close:vi.fn()} as unknown as MessagePort;
  await ports.connect(window,port,{viewId:'view',proof:'proof'});
  const deliver = (data:object) => port.onmessage!(new MessageEvent('message',{data:{nonce:'nonce',...data}}));
  deliver({type:'kanban-native',message:{type:'resume'}});
  deliver({type:'steamharness:kanban-bridge-request',requestId:'write',operation:'entries.kanban',
    input:{entryId:'tasks',action:'call',method:'create',params:{},requestId:'write'}});
  offline = true;
  deliver({type:'steamharness:board-close'});
  await new Promise(resolve => setTimeout(resolve,0));
  offline = false; ports.reconnect();
  await new Promise(resolve => setTimeout(resolve,0));
  ports.reconnect();
  expect(sent).toEqual(['connect','kanban-bridge','steamharness:board-close','steamharness:board-close']);
  expect(port.close).toHaveBeenCalledOnce();
});
afterEach(() => {
  window.dispatchEvent(new Event('pagehide'));
  for (const dispose of cleanup.splice(0)) dispose();
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  document.body.replaceChildren();
});

async function fixture(language: 'en' | 'zh-CN', launch = false) {
  vi.resetModules(); vi.useFakeTimers();
  history.replaceState(null, '', launch ? '/?studioKanban=1' : '/'); sessionStorage.clear();
  document.body.innerHTML = '<div id="app"></div>';
  document.body.dataset.accountHost = 'true';
  document.body.dataset.platform = 'true';
  const add = window.addEventListener.bind(window), remove = window.removeEventListener.bind(window);
  vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, options) => {
    add(type, listener, options); cleanup.push(() => remove(type, listener, options));
  });
  vi.stubGlobal('addEventListener', window.addEventListener.bind(window));
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  // jsdom does not implement the iframe sandbox token list or dialog methods.
  Object.defineProperty(HTMLIFrameElement.prototype, 'sandbox', { configurable: true, get(this: HTMLIFrameElement) {
    return { add: (...tokens: string[]) => this.setAttribute('sandbox', tokens.join(' ')) };
  } });
  cleanup.push(() => { delete (HTMLIFrameElement.prototype as Partial<HTMLIFrameElement>).sandbox; });
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value(this: HTMLDialogElement) { this.open = false; } });
  cleanup.push(() => {
    delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).showModal;
    delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).close;
    delete document.body.dataset.accountHost;
  });
  const fetcher = vi.fn(async (_url?: unknown, _options?: any) => ({ ok: true, status: 200, json: async () => ({ messages: [] as any[] }) }));
  vi.stubGlobal('fetch', fetcher);
  const sources: Source[] = [];
  class Source {
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onerror?: () => void;
    close = vi.fn();
    addEventListener() {}
    constructor() { sources.push(this); }
  }
  vi.stubGlobal('EventSource', Source);
  (await import('@steamharness/i18n')).initI18n({ preference: language });
  await import('../web/ui/kanban-main');
  await vi.waitFor(() => expect(sources).toHaveLength(1));
  const receive = (state: object) => sources.at(-1)!.onmessage!({ data: JSON.stringify(state) });
  const sendState = (revision: number, nonce = 'first', serverDataIssue?: ProjectServerIssue, serverData?: ProjectServerState, serverInstanceId = 'kanban-process', authenticationRevision = 1, kanbanViewRevision?:number) => receive({
    type: 'state', project: { id: 'map', entryId: 'board', aggregateName: 'Map aggregate', name: 'Map 2D', projectType: 'kanban', folderPath: '/map', uri: 'file:///map', fields: [], entrypoints: [], entries: [{ entryId: 'board', type: 'kanban', name: 'Map 2D' }] },
    account: { status: 'authenticated', serverUrl: 'https://server.test', revision,
      user: { userId: 'user', email: 'user@example.com', displayName: 'User' } },
    authenticationRevision, kanbanViewRevision, stateRevision: revision, serverInstanceId,
    serverData,
    kanban: { revision, configuration: { id: 'profile', name: 'Default', params: {} },
      preview: { url: `/kanban/${nonce}/index.html`, nonce },
      serverDataIssue },
  });
  return { sources, sendState, receive, fetcher };
}

it.each(['en', 'zh-CN'] as const)('opens Studio Kanban without mounting and can stop and restart the exact page (%s)', async language => {
  const parent = { postMessage: vi.fn() } as unknown as Window;
  vi.spyOn(window, 'parent', 'get').mockReturnValue(parent);
  const { sendState, fetcher } = await fixture(language, true);
  const zh = language === 'zh-CN';
  const button = (id: string) => document.getElementById(id) as HTMLButtonElement;
  const app = document.getElementById('app')!;
  const frame = () => document.querySelector<HTMLIFrameElement>('#kanban-preview');
  const notify = (source: Window, data: object) => window.dispatchEvent(new MessageEvent('message', { source, data }));
  const ready = (source: Window, nonce = 'first') => notify(source, { type: KANBAN_PREVIEW_READY_MESSAGE, nonce, documentId: 'view' });
  const posts = () => fetcher.mock.calls.flatMap(([, options]) => options?.body ? [JSON.parse(options.body)] : []);
  expect(button('start-kanban').disabled).toBe(true);
  sendState(1);
  expect(app.dataset.kanbanState).toBe('open');
  expect(frame()).toBeNull();
  expect(button('kanban-launch').hidden).toBe(false);
  expect(button('kanban-state').textContent).toBe(zh ? '已打开' : 'Board open');
  expect(button('start-kanban').textContent).toBe(zh ? '启动看板' : 'Start Kanban');
  expect(button('stop-kanban').title).toBe(zh ? '停止看板' : 'Stop Kanban');
  expect(button('kanban-configuration').textContent).toContain('Default');
  expect(button('methods').hidden).toBe(true);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(posts().some(m => m.type === 'kanban-method-state')).toBe(false);
  button('start-kanban').click();
  const first = frame()!.contentWindow!;
  expect(app.dataset.kanbanState).toBe('starting');
  expect(button('preview-viewport').inert).toBe(true);
  ready(first, 'wrong');
  expect(button('preview-status').hidden).toBe(false);
  ready(first);
  expect(app.dataset.kanbanState).toBe('running');
  expect(button('kanban-state').textContent).toBe(zh ? '运行中' : 'Running');
  expect(button('preview-viewport').inert).toBe(false);
  expect(button('stop-kanban').hidden).toBe(false);
  await vi.advanceTimersByTimeAsync(51);
  const published = posts().find(m => m.type === 'kanban-method-state');
  expect(published).toMatchObject({ ready: true, nonce: 'first', pageRevision: 1 });
  notify(first, { type: 'workflow-host', stopKanban: true });
  expect(app.dataset.kanbanState).toBe('running');
  button('stop-kanban').click();
  expect(posts().at(-1)).toMatchObject({ type: 'kanban-page-close', pageRevision: 2 });
  expect(frame()).toBeNull();
  expect(document.activeElement).toBe(button('start-kanban'));
  sendState(2, 'second');
  ready(first);
  await vi.advanceTimersByTimeAsync(6_000);
  expect(posts().filter(m => m.type === 'kanban-method-state')).toHaveLength(1);
  expect(app.dataset.kanbanState).toBe('open');
  button('start-kanban').click();
  expect(frame()!.src).toContain('/kanban/second/');
  ready(first, 'second');
  expect(app.dataset.kanbanState).toBe('starting');
  ready(frame()!.contentWindow!, 'second');
  expect(app.dataset.kanbanState).toBe('running');
  notify(parent, { type: 'workflow-host', stopKanban: true });
  expect(frame()).toBeNull();
  expect(app.dataset.kanbanState).toBe('open');
  expect(parent.postMessage).toHaveBeenCalledWith({ type: 'workflow-kanban', version: 1, phase: 'running' }, '*');
});

it('cancels a pending launch, retires a timed-out page and retries without refreshing other windows', async () => {
  const { sendState, fetcher } = await fixture('en', true);
  const button = (id: string) => document.getElementById(id) as HTMLButtonElement;
  const phase = () => button('app').dataset.kanbanState;
  sendState(1);
  button('start-kanban').click();
  button('stop-kanban').click();
  await vi.advanceTimersByTimeAsync(10_001);
  expect(phase()).toBe('open');
  button('start-kanban').click();
  const stale = document.querySelector('iframe#kanban-preview') as HTMLIFrameElement;
  const oldWindow = stale.contentWindow!;
  await vi.advanceTimersByTimeAsync(10_001);
  expect(phase()).toBe('failed');
  expect(stale.isConnected).toBe(false);
  expect(button('retry-preview').hidden).toBe(false);
  button('retry-preview').click();
  const ready = (source: Window) => window.dispatchEvent(new MessageEvent('message', { source, data: { type: KANBAN_PREVIEW_READY_MESSAGE, nonce: 'first' } }));
  ready(oldWindow);
  expect(phase()).toBe('starting');
  ready(document.querySelector<HTMLIFrameElement>('#kanban-preview')!.contentWindow!);
  expect(phase()).toBe('running');
  expect(fetcher.mock.calls.some(([, options]) => JSON.parse(options?.body ?? '{}').type === 'kanban-refresh')).toBe(false);
});

it('starts a matching card navigation once, including when it arrives before the first snapshot', async () => {
  const parent = { postMessage: vi.fn() } as unknown as Window;
  vi.spyOn(window, 'parent', 'get').mockReturnValue(parent);
  const { sendState } = await fixture('en', true);
  const navigate = (requestId: string, entryId = 'board') => window.dispatchEvent(new MessageEvent('message', { source: parent,
    data: { type: 'workflow-host', entryNavigation: { projectId: 'map', entryId, params: { tab: 'foo' }, requestId } } }));
  navigate('before');
  sendState(1);
  const app = document.getElementById('app')!;
  expect(app.dataset.kanbanState).toBe('starting');
  document.getElementById('stop-kanban')!.click();
  navigate('before');
  sendState(2);
  navigate('other', 'other');
  expect(app.dataset.kanbanState).toBe('open');
  navigate('again');
  expect(app.dataset.kanbanState).toBe('starting');
});

it('waits for user intent in remote Studio frames without adding fields to the preview ticket', async () => {
  vi.spyOn(window, 'parent', 'get').mockReturnValue({ postMessage: vi.fn() } as unknown as Window);
  document.body.dataset.remoteViewer = 'true';
  cleanup.push(() => { delete document.body.dataset.remoteViewer; });
  const { sendState } = await fixture('en');
  sendState(1);
  await vi.waitFor(() => expect(document.getElementById('kanban-launch')!.hidden).toBe(false));
  expect(document.getElementById('kanban-preview')).toBeNull();
  document.getElementById('start-kanban')!.click();
  expect(document.querySelector<HTMLIFrameElement>('#kanban-preview')!.src).toContain('/kanban/first/');
  document.getElementById('stop-kanban')!.click();
  expect(document.getElementById('kanban-preview')).toBeNull();
});

it('leaves the account entry to the Studio title bar when embedded', async () => {
  vi.spyOn(window, 'parent', 'get').mockReturnValue({ postMessage: vi.fn() } as unknown as Window);
  const { sendState } = await fixture('en');
  sendState(1);
  expect(document.querySelector('#web-account, #account-dialog')).toBeNull();
});

it.each(['en', 'zh-CN'] as const)('connects the real Kanban host without a sidebar and finishes loading (%s)', async language => {
  const { sources, sendState } = await fixture(language);
  const status = document.getElementById('preview-status')!;
  expect(status.dataset.error).toBe('false');
  expect(status.textContent).toContain(language === 'en' ? 'Loading Kanban' : '正在加载看板');
  expect(document.getElementById('project-menu')).toBeNull();
  const account = document.querySelector<HTMLButtonElement>('.toolbar-actions > #web-account')!;
  expect(account).not.toBeNull(); expect(account.hidden).toBe(true);
  const reload = document.querySelector<HTMLButtonElement>('.toolbar-actions #project-reload')!;
  expect(reload.nextElementSibling?.id).toBe('project-info');
  expect(reload.title).toBe(language === 'en' ? 'Reload project' : '刷新项目');
  sources[0].onopen!(); sendState(1);
  expect(account.hidden).toBe(false);
  expect(document.getElementById('connection-status')!.hidden).toBe(true);
  expect(document.getElementById('kanban-title')!.textContent).toBe('Map 2D');
  const frame = document.querySelector<HTMLIFrameElement>('#kanban-preview')!;
  expect(frame.src).toContain('/kanban/first/index.html');
  window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow!, data: { type: KANBAN_PREVIEW_READY_MESSAGE, nonce: 'first' } }));
  expect(status.hidden).toBe(true);
  await vi.advanceTimersByTimeAsync(10_001);
  expect(status.hidden).toBe(true); expect(status.dataset.error).toBe('false');
});

it('keeps the live board when only model access rotates, and remounts on project identity change', async () => {
  const {sources,sendState}=await fixture('en');
  sources[0].onopen!();
  sendState(1,'first',undefined,undefined,'process',1,1);
  const frame=document.querySelector<HTMLIFrameElement>('#kanban-preview')!;
  const setSource=vi.spyOn(frame,'src','set');
  sendState(2,'first',undefined,undefined,'process',2,1);
  expect(setSource).not.toHaveBeenCalled();
  sendState(3,'first',undefined,undefined,'process',3,2);
  expect(setSource).toHaveBeenCalledTimes(1);
});

it('keeps local-only Kanban previews usable without unrelated Server guidance', async () => {
  const {sources,sendState}=await fixture('en');sources[0].onopen!();
  const issue={kind:'connection-unavailable' as const,serverUrl:'https://unavailable.test'};
  sendState(1,'local',undefined,{checking:false,blocking:false,issue});
  expect(document.getElementById('server-guidance-panel')).toBeNull();
  expect(document.getElementById('preview-stage')!.hidden).toBe(false);
  sendState(2,'local',undefined,{checking:false,blocking:true,issue});
  expect(document.getElementById('server-guidance')).toBeNull();
  expect(document.getElementById('preview-stage')!.hidden).toBe(false);
});

it('copies only current preview requests through the UI clipboard and delegates focused edits', async () => {
  const writeText = vi.fn(async () => {});
  const previousClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  cleanup.push(() => { if (previousClipboard) Object.defineProperty(navigator, 'clipboard', previousClipboard); else delete (navigator as any).clipboard; });
  const { sources, sendState, fetcher } = await fixture('en');
  sources[0].onopen!(); sendState(1);
  const frame = document.querySelector<HTMLIFrameElement>('#kanban-preview')!, replies = vi.spyOn(frame.contentWindow!, 'postMessage');
  const copy = { type: 'steamharness:kanban-copy', version: 1, nonce: 'first', requestId: 'copy-1', text: '正文与引用\nconst n = 1;' };
  const send = (source: MessageEventSource | null, data: object) => window.dispatchEvent(new MessageEvent('message', { source, data }));
  send(null, copy); send(frame.contentWindow!, { ...copy, nonce: 'stale' });
  expect(writeText).not.toHaveBeenCalled();
  send(frame.contentWindow!, copy);
  await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(copy.text));
  expect(fetcher.mock.calls.some(([, options]) => String(options?.body ?? '').includes('copy-1'))).toBe(false);
  await vi.waitFor(() => expect(replies).toHaveBeenCalledWith({ type: 'steamharness:kanban-copy-result', version: 1, nonce: 'first', requestId: 'copy-1', ok: true }, '*'));
  frame.focus();
  const command = new CustomEvent('project-edit-command', { cancelable: true, detail: { command: 'copy', restoreFocus: false } });
  window.dispatchEvent(command); expect(command.defaultPrevented).toBe(true);
  expect(replies).toHaveBeenCalledWith(expect.objectContaining({ type: 'steamharness:kanban-edit-command', command: 'copy', nonce: 'first' }), '*');
  writeText.mockRejectedValueOnce(new Error('clipboard denied'));
  send(frame.contentWindow!, { ...copy, requestId: 'copy-2' });
  await vi.waitFor(() => expect(replies).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'copy-2', ok: false }), '*'));
});

it('routes native edit commands and host clipboard requests for a hosted Web app', async () => {
  const writeText = vi.fn(async () => {});
  const previousClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  cleanup.push(() => { if (previousClipboard) Object.defineProperty(navigator, 'clipboard', previousClipboard); else delete (navigator as any).clipboard; });
  const { sources, sendState } = await fixture('en');
  sources[0].onopen!();
  const webAppState = (revision: number, nonce: string, url = `${location.origin}/kanban/${nonce}/index.html`) => ({
    type: 'state', project: { id: 'im', entryId: 'im', aggregateName: 'IM', name: 'IM', projectType: 'kanban', folderPath: '/im', uri: 'file:///im', fields: [], entrypoints: [], entries: [{ entryId: 'im', type: 'kanban', name: 'IM' }] },
    account: { status: 'authenticated', serverUrl: 'https://server.test', revision, user: { userId: 'user', email: 'user@example.com', displayName: 'User' } },
    authenticationRevision: 1, stateRevision: revision, serverInstanceId: 'kanban-process',
    kanban: { revision, configuration: { id: 'profile', name: 'Default', params: {} }, preview: { url, nonce, webApp: true, permissions: ['microphone'] } },
  });
  sources.at(-1)!.onmessage!({ data: JSON.stringify(webAppState(1, 'first')) });
  const frame = document.querySelector<HTMLIFrameElement>('#kanban-preview')!, replies = vi.spyOn(frame.contentWindow!, 'postMessage');
  const receive = (data: object) => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow!, origin: location.origin, data }));
  receive({ type: 'steamharness:web-app-edit', version: 1, nonce: 'first', command: 'paste', clipboardData: { text: 'native paste' } });
  expect(replies).toHaveBeenCalledWith({ type: 'steamharness:kanban-edit-command', nonce: 'first', command: 'paste', clipboardData: { text: 'native paste' } }, '*');
  receive({ type: 'steamharness:web-app-clipboard', version: 1, nonce: 'first', requestId: 'copy-native', text: 'selected' });
  await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('selected'));
  await vi.waitFor(() => expect(replies).toHaveBeenCalledWith({ type: 'steamharness:web-app-clipboard-result', version: 1, nonce: 'first', requestId: 'copy-native', ok: true }, '*'));
});

it.each(['entries.workflow', 'conversations.viewMessage'])('keeps the Workflow receipt window through the Kanban page adapter (%s)', async operation => {
  const { sources, sendState, fetcher } = await fixture('en');
  sources[0]!.onopen!(); sendState(1);
  const frame = document.querySelector<HTMLIFrameElement>('#kanban-preview')!;
  const posted = vi.spyOn(frame.contentWindow!, 'postMessage');
  let finish!: () => void;
  fetcher.mockImplementationOnce((_url, options) => new Promise(resolve => {
    const message = JSON.parse(options.body);
    finish = () => resolve({ ok: true, status: 200, json: async () => ({ messages: [{ type: 'kanban-bridge-result', requestId: message.requestId, ok: true, value: 'durable receipt' }] }) });
  }));
  window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow!, data: {
    type: 'steamharness:kanban-bridge-request', nonce: 'first', requestId: 'slow-receipt', operation,
    input: operation === 'entries.workflow' ? { entryId: 'api', action:'call', entrypointId: 'send', params: {}, requestId: 'submit' } : { viewId: 'view', message: { type: 'send' } },
  } }));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(finish).toBeTypeOf('function');
  expect(posted.mock.calls.filter(([message]) => message.type === 'steamharness:kanban-bridge-response')).toHaveLength(0);
  finish(); await vi.advanceTimersByTimeAsync(1);
  expect(posted).toHaveBeenCalledWith(expect.objectContaining({ type: 'steamharness:kanban-bridge-response', requestId: 'slow-receipt', ok: true, value: 'durable receipt' }), '*');
});

it.each([true, false])('routes verified Bot settings shortcuts (Studio settings available: %s)', async hosted => {
  const parent = { postMessage: vi.fn() } as unknown as Window;
  vi.spyOn(window, 'parent', 'get').mockReturnValue(parent);
  const { sendState, fetcher } = await fixture('zh-CN');
  sendState(1);
  const board = document.querySelector<HTMLIFrameElement>('#kanban-preview')!.contentWindow!;
  const bot = { parent: board, closed: false, postMessage: vi.fn() } as unknown as Window;
  const dispatch = (source: Window, data: object) => window.dispatchEvent(new MessageEvent('message', { source, data }));
  if (hosted) dispatch(parent, { type: 'workflow-host', userSettingsVersion: 1 });
  const requests: unknown[] = [];
  fetcher.mockImplementation(async (_url, options) => {
    const input = JSON.parse(options?.body ?? '{}');
    if (input.type !== 'kanban-native') return { ok: true, status: 200, json: async () => ({ messages: [] }) };
    requests.push(input);
    return { ok: true, status: 200, json: async () => ({ messages: [
      { type: 'kanban-native-result', requestId: input.requestId, messages: [{ type: 'open-user-setting', key: input.message.key }] },
    ] }) };
  });
  const native = { type: 'steamharness:bot-native', viewId: 'bot', proof: 'proof', message: { type: 'open-user-setting', key: 'agent.model' } };
  dispatch(board, native);
  expect(requests).toHaveLength(0);
  dispatch(bot, native);
  await vi.waitFor(() => {
    expect(requests).toEqual([expect.objectContaining({ type: 'kanban-native', viewId: 'bot', proof: 'proof', message: native.message })]);
    const error = document.getElementById('error')!;
    if (hosted) {
      expect(parent.postMessage).toHaveBeenCalledWith({ type: 'workflow-user-settings', version: 1, key: 'agent.model' }, '*');
      expect(error.hidden).toBe(true);
    } else {
      expect(parent.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'workflow-user-settings' }), '*');
      expect(error.hidden).toBe(false);
      expect(error.textContent).toBe('在 Studio 中打开此项目以修改用户设置。');
    }
  });
});

it('preserves a transport interruption code when a pending native view request is cancelled', async () => {
  const { sendState, fetcher, sources } = await fixture('en');
  sendState(1);
  const frame = document.querySelector<HTMLIFrameElement>('#kanban-preview')!;
  const posted = vi.spyOn(frame.contentWindow!, 'postMessage');
  fetcher.mockImplementationOnce(() => new Promise(() => {}));
  window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow!, data: {
    type: 'steamharness:kanban-bridge-request', nonce: 'first', requestId: 'interrupted-native',
    operation: 'conversations.viewMessage', input: { viewId: 'view', message: { type: 'navigate' } },
  } }));
  sources[0]!.onerror!();
  await vi.advanceTimersByTimeAsync(1);
  expect(posted).toHaveBeenCalledWith(expect.objectContaining({ type: 'steamharness:kanban-bridge-response',
    requestId: 'interrupted-native', ok: false, error: expect.objectContaining({ code: 'KANBAN_BRIDGE_UNAVAILABLE' }) }), '*');
});

it('offers retry when an iframe fails to become ready and recovers on a fresh preview', async () => {
  const { sendState } = await fixture('en'); sendState(1);
  const status = document.getElementById('preview-status')!;
  await vi.advanceTimersByTimeAsync(10_001);
  expect(status.dataset.error).toBe('true');
  expect(status.textContent).toContain('Failed to load Kanban');
  expect(document.getElementById('retry-preview')!.hidden).toBe(false);
  sendState(2, 'second');
  expect(status.dataset.error).toBe('false');
  expect(document.getElementById('retry-preview')!.hidden).toBe(true);
  const frame = document.querySelector<HTMLIFrameElement>('#kanban-preview')!;
  window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow!, data: { type: KANBAN_PREVIEW_READY_MESSAGE, nonce: 'first' } }));
  expect(status.hidden).toBe(false);
  window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow!, data: { type: KANBAN_PREVIEW_READY_MESSAGE, nonce: 'second' } }));
  expect(status.hidden).toBe(true);
});

it('requests a full project reload from the toolbar and leaves the current preview open on failure', async () => {
  const { sendState, fetcher } = await fixture('en'); sendState(1);
  const button = document.querySelector<HTMLButtonElement>('#project-reload')!;
  fetcher.mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ messages: [], message: 'Invalid declaration.' }) });
  button.click();
  expect(button.disabled).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(fetcher.mock.calls.at(-1)![1].body)).toMatchObject({ type: 'project-reload' });
  expect(document.querySelector('#error')?.textContent).toBe('Invalid declaration.');
  expect(document.querySelector<HTMLIFrameElement>('#kanban-preview')!.src).toContain('/kanban/first/index.html');
  expect(button.disabled).toBe(false);
});

it.each(['en', 'zh-CN'] as const)('keeps the map mounted and automatic reconnects silent after loading (%s)', async language => {
  const { sources, sendState } = await fixture(language);
  sendState(1);
  const frame = document.querySelector<HTMLIFrameElement>('#kanban-preview')!, preview = frame.src;
  const banner = document.getElementById('connection-status')!;
  sources[0].onerror!();
  await vi.advanceTimersByTimeAsync(500);
  expect(banner.hidden).toBe(true);
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(0);
  expect(sources).toHaveLength(2); sendState(2);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(banner.hidden).toBe(true); expect(frame.src).toBe(preview);

  sources[1].onerror!();
  await vi.advanceTimersByTimeAsync(750);
  expect(banner.hidden).toBe(true);
  expect(document.getElementById('preview-offline')!.hidden).toBe(false);
  await vi.advanceTimersByTimeAsync(1_250);
  expect(sources).toHaveLength(3); sendState(3);
  await vi.advanceTimersByTimeAsync(500);
  expect(banner.hidden).toBe(true);
  expect(document.getElementById('preview-offline')!.hidden).toBe(true);
  sources[2].onerror!();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(banner.hidden).toBe(true); expect(frame.src).toBe(preview);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(sources).toHaveLength(4); sendState(4);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(banner.hidden).toBe(true); expect(frame.src).toBe(preview);
});

it('avoids a stale offline banner when the browser comes back online', async () => {
  const { sendState } = await fixture('zh-CN');
  sendState(1);
  const banner = document.getElementById('connection-status')!;
  window.dispatchEvent(new Event('offline'));
  await vi.advanceTimersByTimeAsync(500);
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(banner.hidden).toBe(true);
  sendState(2);
  window.dispatchEvent(new Event('offline'));
  await vi.advanceTimersByTimeAsync(750);
  expect(banner.hidden).toBe(false);
  expect(banner.textContent).toContain('网络恢复后将自动重连。');
  expect(banner.textContent).not.toContain('连接已中断');
  expect(banner.querySelector('button')!.hidden).toBe(true);
  window.dispatchEvent(new Event('online'));
  expect(banner.hidden).toBe(true);
});

it('offers recovery during a stalled first load and explains an expired session without an unusable retry', async () => {
  const { sources, sendState, fetcher } = await fixture('en');
  const banner = document.getElementById('connection-status')!;
  const retry = banner.querySelector('button')!;
  await vi.advanceTimersByTimeAsync(750);
  expect(banner.hidden).toBe(false);
  expect(banner.textContent).toContain('Connecting to project');
  retry.click();
  expect(retry.disabled).toBe(true); expect(retry.getAttribute('aria-busy')).toBe('true');
  expect(banner.textContent).toContain('Reconnecting...');
  await vi.advanceTimersByTimeAsync(0);
  sources.at(-1)!.onerror!();
  expect(retry.disabled).toBe(false); expect(banner.textContent).toContain('Reconnection failed.');
  retry.click(); await vi.advanceTimersByTimeAsync(0); sendState(1);
  expect(banner.hidden).toBe(true);
  sources.at(-1)!.onerror!();
  fetcher.mockResolvedValue({ ok: false, status: 401, json: async () => ({ messages: [] }) });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(banner.hidden).toBe(false);
  expect(banner.textContent).toContain("Reopen using the project's run URL.");
  expect(retry.hidden).toBe(true);
});

it('publishes one current method catalog for a burst of map registrations and stops publishing after page departure', async () => {
  const { sendState, fetcher } = await fixture('en'); sendState(1);
  const frame = document.querySelector<HTMLIFrameElement>('#kanban-preview')!;
  const send = (data: object) => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow!, data: { nonce: 'first', ...data } }));
  send({ type: KANBAN_PREVIEW_READY_MESSAGE, documentId: 'map-document' });
  const methods = Array.from({ length: 11 }, (_, index) => ({ name: `map.query${index}`, description: 'Map query', inputSchema: { type: 'object' }, readOnly: true }));
  for (let revision = 1; revision <= methods.length; revision++) send({ type: 'steamharness:kanban-method-catalog', documentId: 'map-document', configurationId: 'profile', revision, methods: methods.slice(0, revision) });
  const publications = () => fetcher.mock.calls.filter(([, options]) => options?.body && JSON.parse(options.body).type === 'kanban-method-state');
  expect(publications()).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(50);
  expect(publications()).toHaveLength(1);
  expect(JSON.parse(publications()[0]![1].body).methods).toEqual(methods);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(publications()).toHaveLength(2);
  send({ type: 'steamharness:kanban-method-catalog', documentId: 'map-document', configurationId: 'profile', revision: 12, methods: [] });
  window.dispatchEvent(new Event('pagehide'));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(publications()).toHaveLength(2);
});

it('does not send unchanged configuration back on ready acknowledgements or state snapshots', async () => {
  const { sendState } = await fixture('en'); sendState(1);
  const frame = document.querySelector<HTMLIFrameElement>('#kanban-preview')!;
  const post = vi.spyOn(frame.contentWindow!, 'postMessage');
  const ready = () => window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow!, data: { type: KANBAN_PREVIEW_READY_MESSAGE, nonce: 'first', documentId: 'map' } }));
  ready(); ready(); sendState(2); ready();
  const configurations = () => post.mock.calls.filter(([message]) => message.type === 'steamharness:kanban-configuration');
  expect(configurations()).toHaveLength(1);
  frame.dispatchEvent(new Event('load')); ready();
  expect(configurations()).toHaveLength(2);
});

it('rejects late Kanban states from a retired service after accepting its replacement', async () => {
  const { sendState } = await fixture('en');
  sendState(10, 'old');
  sendState(1, 'replacement', undefined, { checking: false }, 'replacement-process');
  const frame = document.querySelector<HTMLIFrameElement>('#kanban-preview')!;
  expect(frame.src).toContain('/kanban/replacement/index.html');
  sendState(11, 'retired');
  expect(frame.src).toContain('/kanban/replacement/index.html');
  sendState(1, 'duplicate', undefined, { checking: true }, 'replacement-process');
  expect(frame.src).toContain('/kanban/replacement/index.html');
});


it.each(['en', 'zh-CN'] as const)('mounts Kanban and keeps it running regardless of old project or service checks (%s)', async language => {
  const { sendState, sources, fetcher } = await fixture(language);
  sources[0].onopen!();
  let revision = 0;
  for (const serverData of [{ checking: true },
    ...(['project-unavailable', 'connection-unavailable', 'sign-in-required', 'access-denied'] as const)
      .map(kind => ({ checking: false, blocking: true, issue: { kind } })),
  ]) {
    sendState(++revision, 'local', undefined, serverData);
    const frame = document.querySelector<HTMLIFrameElement>('#kanban-preview')!;
    expect(frame.src).toContain('/kanban/local/index.html');
    expect(document.getElementById('server-guidance')).toBeNull();
    expect(document.getElementById('preview-stage')!.hidden).toBe(false);
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    expect(frame.src).toContain('/kanban/local/index.html');
    expect(document.querySelector<HTMLButtonElement>('#project-reload')!.disabled).toBe(false);
  }
  expect(fetcher.mock.calls.some(([, options]) => JSON.parse(options?.body ?? '{}').type === 'project-server-check')).toBe(false);
});
