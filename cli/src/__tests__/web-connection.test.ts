import { expect, it, vi } from 'vitest';
import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';
import { randomUUID } from 'node:crypto';
import type { BrowserConnection } from '../web/ui/connection';

const compiled = build({ entryPoints: ['src/web/ui/connection.ts'], bundle: true, platform: 'node', format: 'cjs', write: false, loader: { '.css': 'empty' } });

async function connectionFixture(status: number, live = true, recoverHost?: () => Promise<string | undefined>,
  view?: { id: string; storage: Map<string, string> }) {
  const listeners = new Map<string, (event?: { persisted: boolean }) => void>();
  const updates: string[] = [];
  const messages: Record<string, unknown>[] = [];
  const timers = new Map<number, { callback: () => void; delay: number }>();
  let timerId = 0;
  const retry = vi.fn((callback: () => void, delay: number) => { timers.set(++timerId, { callback, delay }); return timerId; });
  const clear = vi.fn((id: number) => timers.delete(id));
  const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status })).mockResolvedValue(new Response(null, { status: 200 }));
  const navigatorState = { onLine: true };
  class Source {
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onerror?: () => void;
    close = vi.fn();
    events = new Map<string, () => void>();
    constructor(readonly url: string) { source = this; }
    addEventListener(name: string, callback: () => void) { this.events.set(name, callback); }
  }
  let source: Source | undefined;
  const module = { exports: {} as { BrowserConnection: typeof BrowserConnection } };
  runInNewContext((await compiled).outputFiles[0].text, {
    module, exports: module.exports, URL, URLSearchParams, AbortSignal, AbortController, crypto: { randomUUID },
    location: { href: 'http://127.0.0.1:1234/', hash: '#session=test-capability', pathname: '/', search: '' },
    navigator: navigatorState, sessionStorage: { getItem: (key: string) => view?.storage.get(key) ?? null, setItem: (key: string, value: string) => view?.storage.set(key, value) },
    history: { replaceState() {} },
    queueMicrotask() {}, addEventListener: (name: string, callback: (event?: { persisted: boolean }) => void) => listeners.set(name, callback),
    setTimeout: retry, clearTimeout: clear, fetch: fetcher,
    EventSource: Source, document: { querySelector: () => null },
  });
  const connection = new module.exports.BrowserConnection(message => { if (message.type === 'connection') updates.push(message.status); messages.push(message); },
    live, false, recoverHost, undefined, Boolean(view), view?.id);
  const fire = (delay: number) => {
    const timer = [...timers].find(([, timer]) => timer.delay === delay);
    expect(timer, `No timer scheduled for ${delay} ms`).toBeDefined();
    timers.delete(timer![0]); timer![1].callback();
  };
  const open = (state: Record<string, unknown> = { type: 'state' }) => {
    source!.onopen!(); source!.onmessage!({ data: JSON.stringify(state) });
  };
  return { listeners, updates, messages, retry, clear, fetcher, connection, navigatorState, timers, fire, open, source: () => source };
}

it('keeps local file capabilities out of nested Bot and Kanban messages', async () => {
  const fixture = await connectionFixture(200);
  fixture.listeners.get('online')!();
  await vi.waitFor(() => expect(fixture.source()).toBeDefined());
  fixture.open();
  for (const type of ['kanban-bridge-result', 'kanban-conversation-view', 'kanban-native-result', 'kanban-workflow-result']) {
    const message = { type, messages: [{ previewUrl: '/entries/assistant/api/file/wf_test' }] };
    fixture.source()!.onmessage!({ data: JSON.stringify(message) });
    expect(fixture.messages.at(-1)).toMatchObject({ type, messages: [{ previewUrl: undefined }] });
  }
});

it('resumes only the previous document of the same Studio view', async () => {
  const view = { id: randomUUID(), storage: new Map<string, string>() };
  const connect = async (target: typeof view) => {
    const fixture = await connectionFixture(200, true, undefined, target);
    fixture.listeners.get('online')!();
    await vi.waitFor(() => expect(fixture.source()).toBeDefined());
    fixture.open();
    const query = new URL(fixture.source()!.url).searchParams;
    return { ...fixture, query, id: query.get('clientId') };
  };
  const first = await connect(view);
  const replacement = await connect(view);
  const other = await connect({ ...view, id: randomUUID() });
  try {
    expect(first.query.has('previousClientId')).toBe(false);
    expect(other.query.has('previousClientId')).toBe(false);
    expect(replacement.id).not.toBe(first.id);
    expect(replacement.query.get('previousClientId')).toBe(first.id);
    replacement.fetcher.mockResolvedValueOnce(Response.json({ messages: [] }));
    await replacement.connection.request({ type: 'ready' });
    const [route, request] = replacement.fetcher.mock.lastCall!;
    expect(route).toBe('/api/message');
    expect(JSON.parse(request.body)).toMatchObject({ clientId: replacement.id, previousClientId: first.id });
  } finally {
    for (const fixture of [first, replacement, other]) fixture.listeners.get('pagehide')!();
  }
  expect(JSON.parse(first.fetcher.mock.lastCall![1].body)).toEqual({ action: 'leave', clientId: first.id });
});

it('sends Stop on a healthy connection without waiting for host recovery', async () => {
  const recover = vi.fn(() => new Promise<string | undefined>(() => {}));
  const fixture = await connectionFixture(200, true, recover);
  fixture.listeners.get('online')!(); await vi.waitFor(() => expect(fixture.source()).toBeDefined()); fixture.open();
  fixture.fetcher.mockResolvedValueOnce(Response.json({ messages: [{ type: 'stopped', requestId: 'stop' }] }));
  await expect(fixture.connection.request({ type: 'stop', requestId: 'stop' })).resolves.toEqual([{ type: 'stopped', requestId: 'stop' }]);
  expect(recover).not.toHaveBeenCalled();
  expect(fixture.fetcher.mock.calls.filter(([url]) => url === '/api/message')).toHaveLength(1);
  fixture.listeners.get('pagehide')!();
});

it('accepts the project reload acknowledgement after the old event stream disconnects without replaying the action', async () => {
  const fixture = await connectionFixture(200);
  fixture.listeners.get('online')!(); await vi.waitFor(() => expect(fixture.source()).toBeDefined()); fixture.open();
  let finish!: (response: Response) => void, signal!: AbortSignal;
  fixture.fetcher.mockImplementationOnce((_url, options) => new Promise(resolve => { finish = resolve; signal = options.signal; }));
  const reloading = fixture.connection.request({ type: 'project-reload' });
  fixture.source()!.onerror!();
  expect(fixture.updates.at(-1)).toBe('reconnecting');
  expect(signal.aborted).toBe(false);
  finish(Response.json({ messages: [{ type: 'project-reloaded' }] }));
  await expect(reloading).resolves.toEqual([{ type: 'project-reloaded' }]);
  expect(fixture.fetcher.mock.calls.filter(([url]) => url === '/api/message')).toHaveLength(1);
  fixture.listeners.get('pagehide')!();
});

it('accepts a pending Bot send after an idle event stream drops without asking the host to restart the project', async () => {
  const recover = vi.fn(async () => undefined);
  const fixture = await connectionFixture(200, true, recover);
  fixture.listeners.get('online')!(); await vi.waitFor(() => expect(fixture.source()).toBeDefined()); fixture.open();
  const old = fixture.source()!;
  fixture.fire(45_000);
  // The browser can discover the dead stream just as the user submits a message.
  fixture.fetcher.mockResolvedValueOnce(Response.json({ messages: [{ type: 'sent', requestId: 'input' }] }));
  await expect(fixture.connection.request({ type: 'send', requestId: 'input' })).resolves.toEqual([{ type: 'sent', requestId: 'input' }]);
  fixture.fire(2_000); await vi.waitFor(() => expect(fixture.source()).not.toBe(old)); fixture.open();
  expect(recover).not.toHaveBeenCalled();

  let finish!: (response: Response) => void, signal!: AbortSignal;
  fixture.fetcher.mockImplementationOnce((_url, options) => new Promise(resolve => { finish = resolve; signal = options.signal; }));
  const pending = fixture.connection.request({ type: 'send', requestId: 'next' });
  fixture.source()!.onerror!();
  expect(signal.aborted).toBe(false);
  finish(Response.json({ messages: [{ type: 'sent', requestId: 'next' }] }));
  await expect(pending).resolves.toEqual([{ type: 'sent', requestId: 'next' }]);
  expect(fixture.fetcher.mock.calls.filter(([url]) => url === '/api/message')).toHaveLength(2);
  fixture.listeners.get('pagehide')!();
});

it('recovers an expired control endpoint once if the host exits before the event stream notices', async () => {
  const recover = vi.fn(async () => 'b'.repeat(64));
  const fixture = await connectionFixture(200, true, recover);
  fixture.listeners.get('online')!(); await vi.waitFor(() => expect(fixture.source()).toBeDefined()); fixture.open();
  fixture.fetcher.mockImplementation(async url => url === '/api/message'
    ? Response.json({ messages: [{ type: 'stopped', requestId: 'stop' }] }) : new Response(null, { status: 200 }));
  fixture.fetcher.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await expect(fixture.connection.request({ type: 'stop', requestId: 'stop' })).resolves.toEqual([{ type: 'stopped', requestId: 'stop' }]);
  expect(recover).toHaveBeenCalledOnce();
  const requests = fixture.fetcher.mock.calls.filter(([url]) => url === '/api/message');
  expect(requests).toHaveLength(2);
  expect(requests[1][1].headers.Authorization).toBe(`Bearer ${'b'.repeat(64)}`);
  fixture.listeners.get('pagehide')!();
});

it('retries temporary session errors without marking the capability expired', async () => {
  const connection = await connectionFixture(503);
  connection.listeners.get('online')!();
  await vi.waitFor(() => expect([...connection.timers.values()].map(timer => timer.delay)).toEqual([2_000]));
  expect(connection.updates).toContain('reconnecting'); expect(connection.updates).not.toContain('expired');
  connection.fire(2_000);
  await vi.waitFor(() => expect(connection.source()).toBeDefined());
  connection.open();
  expect(connection.updates.at(-1)).toBe('connected');
  expect(connection.fetcher).toHaveBeenCalledTimes(2);
});

it('requires a new capability after the server rejects the session with 401', async () => {
  const connection = await connectionFixture(401);
  connection.listeners.get('online')!();
  await vi.waitFor(() => expect(connection.updates).toContain('expired'));
  expect(connection.timers.size).toBe(0); expect(connection.source()).toBeUndefined();
});

it('binds commands and ready snapshots to the page event connection', async () => {
  const fixture = await connectionFixture(200);
  fixture.listeners.get('online')!(); await vi.waitFor(() => expect(fixture.source()).toBeDefined()); fixture.open();
  const clientId = new URL(fixture.source()!.url).searchParams.get('clientId'); expect(clientId).toBeTruthy();
  for (const type of ['kanban-method-state', 'kanban-method-reply', 'ready', 'send', 'agent-command']) {
    fixture.fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ messages: [] })));
    await fixture.connection.request({ type });
    const body = JSON.parse(fixture.fetcher.mock.calls.at(-1)![1].body);
    expect(body.clientId).toBe(clientId);
  }
});

it('keeps the event connection alive while a full application recheck exceeds an ordinary request deadline', async () => {
  const fixture = await connectionFixture(200);
  fixture.listeners.get('online')!(); await vi.waitFor(() => expect(fixture.source()).toBeDefined()); fixture.open();
  const ordinaryDeadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms <= 60_000 ? ordinaryDeadline.signal : new AbortController().signal);
  let finish!: (response: Response) => void, signal: AbortSignal | undefined;
  fixture.fetcher.mockImplementationOnce((_url, options) => new Promise((resolve, reject) => {
    signal = options.signal; finish = resolve;
    signal!.addEventListener('abort', () => reject(new Error('Timed out')), { once: true });
  }));
  try {
    const checking = fixture.connection.request({ type: 'project-server-check' });
    ordinaryDeadline.abort();
    expect(signal?.aborted).toBe(false); expect(fixture.updates.at(-1)).toBe('connected');
    finish(Response.json({ messages: [{ type: 'project-server-checked' }] }));
    await expect(checking).resolves.toEqual([{ type: 'project-server-checked' }]);
    expect(fixture.fetcher.mock.calls.filter(([url]) => url === '/api/message')).toHaveLength(1);
  } finally { timeout.mockRestore(); }
});

it.each(['kanban-bridge', 'resource-bridge'])('preserves the full file read window through %s transport', async type => {
  const fixture = await connectionFixture(200);
  fixture.listeners.get('online')!(); await vi.waitFor(() => expect(fixture.source()).toBeDefined()); fixture.open();
  const ordinary = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms <= 60_000 ? ordinary.signal : new AbortController().signal);
  let finish!: (response: Response) => void;
  fixture.fetcher.mockImplementationOnce((_url, options) => new Promise((resolve, reject) => {
    finish = resolve; options.signal.addEventListener('abort', () => reject(new Error('Timed out')), { once: true });
  }));
  try {
    const reading = fixture.connection.request({ type, call: { operation: 'files.readFile', input: { database: 'data', fileId: 'image' } } });
    ordinary.abort(); expect(timeout).toHaveBeenCalledWith(125_000);
    expect(fixture.updates.at(-1)).toBe('connected');
    finish(Response.json({ messages: [{ type, value: { base64: 'image-bytes' } }] }));
    await expect(reading).resolves.toEqual([{ type, value: { base64: 'image-bytes' } }]);
    expect(fixture.fetcher.mock.calls.filter(([url]) => url === '/api/message')).toHaveLength(1);
  } finally { timeout.mockRestore(); }
});

it('preserves a slow Workflow receipt past the ordinary transport deadline without replaying it', async () => {
  const fixture = await connectionFixture(200);
  fixture.listeners.get('online')!(); await vi.waitFor(() => expect(fixture.source()).toBeDefined()); fixture.open();
  const ordinary = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms <= 60_000 ? ordinary.signal : new AbortController().signal);
  let finish!: (response: Response) => void;
  fixture.fetcher.mockImplementationOnce((_url, options) => new Promise((resolve, reject) => {
    finish = resolve; options.signal.addEventListener('abort', () => reject(new Error('Timed out')), { once: true });
  }));
  try {
    const writing = fixture.connection.request({ type: 'kanban-bridge', call: { operation: 'entries.workflow', input: { entryId: 'api', action: 'call', entrypointId: 'message-send', params: {} } } });
    ordinary.abort(); expect(timeout).toHaveBeenCalledWith(135_000);
    finish(Response.json({ messages: [{ type: 'kanban-bridge-result', ok: true, value: { receipt: 'persisted' } }] }));
    await expect(writing).resolves.toEqual([{ type: 'kanban-bridge-result', ok: true, value: { receipt: 'persisted' } }]);
    expect(fixture.fetcher.mock.calls.filter(([url]) => url === '/api/message')).toHaveLength(1);
  } finally { timeout.mockRestore(); }
});

it('does not reconnect a departed page from a late session handshake and restores it from browser history', async () => {
  const fixture = await connectionFixture(200);
  let finish!: (response: Response) => void;
  fixture.fetcher.mockReset().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue(new Response(null, { status: 200 }));
  fixture.listeners.get('online')!(); await vi.waitFor(() => expect(finish).toBeDefined());
  fixture.listeners.get('pagehide')!(); finish(new Response(null, { status: 200 }));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(fixture.source()).toBeUndefined(); expect(fixture.timers.size).toBe(0);
  fixture.listeners.get('pageshow')!({ persisted: true });
  await vi.waitFor(() => expect(fixture.source()).toBeDefined()); fixture.open();
  expect(fixture.updates.at(-1)).toBe('connected');
});

it('ignores an older handshake when offline and online events start a new connection', async () => {
  const fixture = await connectionFixture(200);
  let finish!: (response: Response) => void;
  fixture.fetcher.mockReset().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue(new Response(null, { status: 200 }));
  fixture.listeners.get('online')!(); await vi.waitFor(() => expect(finish).toBeDefined());
  fixture.navigatorState.onLine = false; fixture.listeners.get('offline')!();
  fixture.navigatorState.onLine = true; fixture.listeners.get('online')!();
  await vi.waitFor(() => expect(fixture.source()).toBeDefined());
  const latest = fixture.source(); fixture.open(); finish(new Response(null, { status: 200 }));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(fixture.source()).toBe(latest); expect(fixture.updates.at(-1)).toBe('connected');
});

it('does not tear down a new event stream when an older mutation fails', async () => {
  const fixture = await connectionFixture(200);
  fixture.listeners.get('online')!(); await vi.waitFor(() => expect(fixture.source()).toBeDefined()); fixture.open();
  let fail!: (error: Error) => void;
  fixture.fetcher.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
  const result = expect(fixture.connection.request({ type: 'workflow-run' })).rejects.toThrow();
  await vi.waitFor(() => expect(fail).toBeDefined());
  const old = fixture.source(); fixture.navigatorState.onLine = false; fixture.listeners.get('offline')!();
  fixture.navigatorState.onLine = true; fixture.listeners.get('online')!();
  await vi.waitFor(() => expect(fixture.source()).not.toBe(old)); fixture.open();
  fail(new Error('Old network request failed')); await result;
  expect(fixture.updates.at(-1)).toBe('connected'); expect([...fixture.timers.values()].map(timer => timer.delay)).toEqual([45_000]);
});

it.each(['queue-promote', 'queue-remove'])('times out a stalled %s request and reconnects without automatically replaying it', async type => {
  const fixture = await connectionFixture(200);
  fixture.listeners.get('online')!(); await vi.waitFor(() => expect(fixture.source()).toBeDefined()); fixture.open();
  const controller = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(controller.signal);
  try {
    fixture.fetcher.mockImplementationOnce((_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('Timed out')), { once: true });
    }));
    const pending = expect(fixture.connection.request({ type, requestId: randomUUID(), sessionId: 'original', id: 'queued' })).rejects.toThrow('Connection interrupted.');
    expect(timeout).toHaveBeenCalledWith(135_000);
    controller.abort(); await pending;
    expect(fixture.updates.at(-1)).toBe('reconnecting');
    const old = fixture.source();
    fixture.fire(2_000); await vi.waitFor(() => expect(fixture.source()).not.toBe(old)); fixture.open();
    expect(fixture.updates.at(-1)).toBe('connected');
    expect(fixture.fetcher.mock.calls.filter(([url]) => url === '/api/message')).toHaveLength(1);
  } finally { timeout.mockRestore(); }
});

it('times out a stream that opens without a snapshot and reconnects without waiting for an error event', async () => {
  const fixture = await connectionFixture(200);
  fixture.listeners.get('online')!(); await vi.waitFor(() => expect(fixture.source()).toBeDefined());
  const old = fixture.source()!; old.onopen!();
  expect(fixture.updates).not.toContain('connected');
  fixture.fire(10_000);
  expect(old.close).toHaveBeenCalledOnce(); expect(fixture.updates.at(-1)).toBe('reconnecting');
  fixture.fire(2_000);
  await vi.waitFor(() => expect(fixture.source()).not.toBe(old));
  fixture.open({ type: 'state', running: false });
  expect(fixture.updates.at(-1)).toBe('connected');
  expect(fixture.messages).toContainEqual({ type: 'state', running: false });
});

it('starts another attempt when a session handshake hangs, even if abort has not settled its fetch', async () => {
  const recover = vi.fn(async () => undefined);
  const fixture = await connectionFixture(200, true, recover);
  let signal!: AbortSignal;
  fixture.fetcher.mockReset().mockImplementationOnce((_url, options) => { signal = options.signal; return new Promise(() => {}); })
    .mockResolvedValue(new Response(null, { status: 200 }));
  fixture.listeners.get('online')!(); await vi.waitFor(() => expect(signal).toBeDefined());
  fixture.fire(10_000);
  expect(signal.aborted).toBe(true); expect(fixture.updates.at(-1)).toBe('reconnecting');
  fixture.fire(2_000);
  await vi.waitFor(() => expect(fixture.source()).toBeDefined()); fixture.open();
  expect(recover).toHaveBeenCalledOnce();
  expect(fixture.updates.at(-1)).toBe('connected');
});

it('manual Retry cancels a pending attempt and reads a new snapshot immediately', async () => {
  const fixture = await connectionFixture(200);
  let finish!: (response: Response) => void, signal!: AbortSignal;
  fixture.fetcher.mockReset().mockImplementationOnce((_url, options) => { signal = options.signal; return new Promise(resolve => { finish = resolve; }); })
    .mockResolvedValue(new Response(null, { status: 200 }));
  fixture.listeners.get('online')!(); await vi.waitFor(() => expect(finish).toBeDefined());
  const reconnect = fixture.connection.reconnect();
  expect(signal.aborted).toBe(true);
  expect(fixture.messages.at(-1)).toMatchObject({ status: 'reconnecting', manual: true });
  await vi.waitFor(() => expect(fixture.source()).toBeDefined());
  fixture.open({ type: 'state', running: false, sessions: [{ id: 'existing', queuedInputs: [{ id: 'queued' }] }] });
  await reconnect;
  finish(new Response(null, { status: 200 }));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(fixture.messages.at(-1)).toMatchObject({ status: 'connected', manual: false });
  expect(fixture.fetcher.mock.calls.every(([url]) => url === '/api/session')).toBe(true);
  expect([...fixture.timers.values()].map(timer => timer.delay)).toEqual([45_000]);
});

it('releases obsolete HTTP requests on Retry without replaying them or interrupting a pending stop', async () => {
  const fixture = await connectionFixture(200);
  fixture.listeners.get('online')!(); await vi.waitFor(() => expect(fixture.source()).toBeDefined()); fixture.open();
  let oldSignal!: AbortSignal, stopSignal!: AbortSignal, finishOld!: (response: Response) => void, finishStop!: (response: Response) => void;
  fixture.fetcher.mockImplementationOnce((_url, options) => { oldSignal = options.signal; return new Promise(resolve => { finishOld = resolve; }); });
  const old = expect(fixture.connection.request({ type: 'resource-data' })).rejects.toThrow('Connection changed.');
  fixture.fetcher.mockImplementationOnce((_url, options) => { stopSignal = options.signal; return new Promise(resolve => { finishStop = resolve; }); });
  const stopping = fixture.connection.request({ type: 'agent-command', command: { type: 'cancel', requestId: 'stop' }, sessionId: 'original' });
  const previous = fixture.source();
  const reconnecting = fixture.connection.reconnect();
  expect(oldSignal.aborted).toBe(true); expect(stopSignal.aborted).toBe(false);
  await vi.waitFor(() => expect(fixture.source()).not.toBe(previous)); fixture.open(); await reconnecting;
  finishOld(new Response(JSON.stringify({ messages: [{ type: 'state', stale: true }] }))); await old;
  finishStop(new Response(JSON.stringify({ messages: [{ type: 'stopped', sessionId: 'original' }] })));
  expect(await stopping).toEqual([{ type: 'stopped', sessionId: 'original' }]);
  expect(fixture.updates.at(-1)).toBe('connected');
  expect(fixture.fetcher.mock.calls.filter(([url]) => url === '/api/message')).toHaveLength(2);
});

it('aborts a departed page during response-body reads, including cancellation requests', async () => {
  const fixture = await connectionFixture(200);
  let signal!: AbortSignal, finish!: (reply: object) => void;
  fixture.fetcher.mockReset().mockImplementationOnce(async (_url, options) => {
    signal = options.signal;
    return { ok: true, status: 200, json: () => new Promise(resolve => { finish = resolve; }) };
  });
  const result = expect(fixture.connection.request({ type: 'stop' })).rejects.toThrow('Connection changed.');
  await vi.waitFor(() => expect(finish).toBeDefined()); fixture.listeners.get('pagehide')!();
  expect(signal.aborted).toBe(true);
  finish({ messages: [{ type: 'state' }] }); await result;
  expect(fixture.source()).toBeUndefined();
});

it('reports a failed manual attempt and resets the feedback on a successful retry', async () => {
  const fixture = await connectionFixture(503);
  await fixture.connection.reconnect();
  expect(fixture.messages.at(-1)).toMatchObject({ status: 'reconnecting', manual: false, retryFailed: true });
  const reconnect = fixture.connection.reconnect();
  expect(fixture.messages.at(-1)).toMatchObject({ manual: true, retryFailed: false });
  await vi.waitFor(() => expect(fixture.source()).toBeDefined()); fixture.fire(10_000);
  expect(fixture.messages.at(-1)).toMatchObject({ manual: false, retryFailed: true });
  await reconnect;
  const previous = fixture.source();
  const retry = fixture.connection.reconnect();
  await vi.waitFor(() => expect(fixture.source()).not.toBe(previous)); fixture.open(); await retry;
  expect(fixture.messages.at(-1)).toMatchObject({ status: 'connected', manual: false, retryFailed: false });
});

it.each(['stop', 'cancel'])('bounds a stalled %s control even while the event stream is unavailable', async type => {
  const fixture = await connectionFixture(200);
  const controller = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(controller.signal);
  try {
    fixture.fetcher.mockImplementationOnce((_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('Timed out')), { once: true });
    }));
    const pending = expect(fixture.connection.request(type === 'stop' ? { type } : { type: 'agent-command', command: { type: 'cancel' } })).rejects.toThrow('Connection interrupted.');
    expect(timeout).toHaveBeenCalledWith(135_000);
    controller.abort(); await pending;
    expect(fixture.updates.at(-1)).toBe('reconnecting');
  } finally { timeout.mockRestore(); }
});

it('keeps retrying a temporary outage with bounded backoff and reconnects when the service recovers', async () => {
  const fixture = await connectionFixture(503);
  fixture.fetcher.mockResolvedValue(new Response(null, { status: 503 }));
  fixture.listeners.get('online')!();
  for (const delay of [2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
    await vi.waitFor(() => expect([...fixture.timers.values()].map(timer => timer.delay)).toEqual([delay]));
    fixture.fire(delay);
  }
  await vi.waitFor(() => expect([...fixture.timers.values()].map(timer => timer.delay)).toEqual([30_000]));
  fixture.fetcher.mockResolvedValue(new Response(null, { status: 200 })); fixture.fire(30_000);
  await vi.waitFor(() => expect(fixture.source()).toBeDefined()); fixture.open();
  expect(fixture.updates.at(-1)).toBe('connected'); expect(fixture.updates).not.toContain('expired');
});

it('detects a silent event stream, renews its heartbeat deadline and ignores obsolete callbacks', async () => {
  const fixture = await connectionFixture(200);
  fixture.listeners.get('online')!(); await vi.waitFor(() => expect(fixture.source()).toBeDefined()); fixture.open();
  const old = fixture.source()!, deadline = [...fixture.timers.keys()][0];
  old.events.get('heartbeat')!();
  expect(fixture.timers.has(deadline)).toBe(false);
  expect([...fixture.timers.values()].map(timer => timer.delay)).toEqual([45_000]);
  fixture.fire(45_000);
  expect(old.close).toHaveBeenCalledOnce(); expect(fixture.updates.at(-1)).toBe('reconnecting');
  fixture.fire(2_000); await vi.waitFor(() => expect(fixture.source()).not.toBe(old)); fixture.open();
  const count = fixture.messages.length;
  old.onopen!(); old.onerror!(); old.onmessage!({ data: '{"type":"state","running":true}' }); old.events.get('heartbeat')!();
  expect(fixture.messages).toHaveLength(count); expect(fixture.updates.at(-1)).toBe('connected');
});

it('retries an invalid state frame instead of leaving the connection apparently healthy', async () => {
  const fixture = await connectionFixture(200);
  fixture.listeners.get('online')!(); await vi.waitFor(() => expect(fixture.source()).toBeDefined()); fixture.open();
  const old = fixture.source()!;
  old.onmessage!({ data: 'incomplete state' });
  expect(old.close).toHaveBeenCalledOnce(); expect(fixture.updates.at(-1)).toBe('reconnecting');
  fixture.fire(2_000); await vi.waitFor(() => expect(fixture.source()).not.toBe(old)); fixture.open();
  expect(fixture.updates.at(-1)).toBe('connected');
});

it('card previews use short authenticated snapshots and still observe account changes without opening event streams', async () => {
  const fixture = await connectionFixture(200, false);
  let authenticationRevision = 1;
  fixture.fetcher.mockReset().mockImplementation(async (url, options) => {
    expect(options.headers.Authorization).toBe('Bearer test-capability');
    return new Response(JSON.stringify(url === '/api/resource-state' ? { type: 'state', authenticationRevision } : { messages: [] }));
  });
  fixture.listeners.get('online')!(); await vi.waitFor(() => expect([...fixture.timers.values()].map(timer => timer.delay)).toEqual([5_000]));
  expect(fixture.source()).toBeUndefined(); expect(fixture.updates).toContain('connected');
  expect(fixture.messages.at(-1)).toMatchObject({ authenticationRevision: 1 });
  await fixture.connection.request({ type: 'resource-data', id: 'preview' });
  authenticationRevision = 2; fixture.fire(5_000);
  await vi.waitFor(() => expect(fixture.messages.at(-1)).toMatchObject({ authenticationRevision: 2 }));
  expect(fixture.source()).toBeUndefined();
  fixture.listeners.get('pagehide')!(); expect(fixture.clear).toHaveBeenCalled();
  fixture.retry.mock.calls.at(-1)![0]();
  expect(fixture.source()).toBeUndefined();
});

it('applies incremental session-update frames without replacing untouched sessions and resyncs on mismatch', async () => {
  const fixture = await connectionFixture(200);
  fixture.listeners.get('online')!();
  await vi.waitFor(() => expect(fixture.source()).toBeDefined());
  const s1 = { id: 'one', title: 'First', messages: [{ id: 'm1', role: 'assistant', content: 'Old' }] };
  const s2 = { id: 'two', title: 'Second', messages: [{ id: 'm2', role: 'assistant', content: 'Untouched' }] };
  fixture.open({ type: 'state', serverInstanceId: 'srv-1', stateRevision: 1, project: { id: 'p', entryId: 'e' },
    activeId: 'one', running: true, sessions: [s1, s2] });
  const initial = [...fixture.messages].reverse().find(message => message.type === 'state')! as { sessions: unknown[] };
  expect(fixture.source()!.url).toContain('incremental=1');

  const updatedOne = { id: 'one', title: 'First', messages: [{ id: 'm1', role: 'assistant', content: 'Streamed' }] };
  fixture.source()!.onmessage!({ data: JSON.stringify({
    type: 'session-update', serverInstanceId: 'srv-1', stateRevision: 2, activeId: 'one', running: false, sessions: [updatedOne],
  }) });
  const merged = fixture.messages.at(-1)! as { type: string; stateRevision: number; running: boolean; sessions: unknown[] };
  expect(merged.type).toBe('state');
  expect(merged.stateRevision).toBe(2);
  expect(merged.running).toBe(false);
  expect(merged.sessions[0]).toEqual(updatedOne);
  expect(merged.sessions[1]).toBe(initial.sessions[1]);

  // Unknown session triggers a full ready resync instead of applying partial state.
  fixture.fetcher.mockClear().mockImplementationOnce(async () => new Response(JSON.stringify({
    messages: [{ type: 'state', serverInstanceId: 'srv-1', stateRevision: 3, project: { id: 'p', entryId: 'e' }, activeId: 'three', running: false, sessions: [updatedOne, s2, { id: 'three', title: 'New', messages: [] }] }],
  })));
  fixture.source()!.onmessage!({ data: JSON.stringify({
    type: 'session-update', serverInstanceId: 'srv-1', stateRevision: 3, activeId: 'three', running: false, sessions: [{ id: 'three', title: 'New', messages: [] }],
  }) });
  await vi.waitFor(() => expect((fixture.messages.at(-1) as { sessions?: unknown[] } | undefined)?.sessions).toHaveLength(3));
  expect(fixture.fetcher).toHaveBeenCalledOnce();
});

it('patches drafts without retransmitting messages and keeps the stream open after a failed draft post', async () => {
  const fixture = await connectionFixture(200);
  fixture.listeners.get('online')!();
  await vi.waitFor(() => expect(fixture.source()).toBeDefined());
  fixture.open({ type: 'state', serverInstanceId: 'local', stateRevision: 1, project: { id: 'p', entryId: 'e' },
    activeId: 'two', running: false, sessions: [{ id: 'one', messages: [{ content: 'long transcript' }] }, { id: 'two', messages: [] }] });
  const initial = fixture.messages.find(message => message.type === 'state')!.sessions as any[];
  const source = fixture.source()!;
  const draft = { text: 'Next', attachments: [] };
  source.onmessage!({ data: JSON.stringify({ type: 'session-update', serverInstanceId: 'local', stateRevision: 2, sessions: [], drafts: [{ id: 'one', draft }] }) });
  const sessions = fixture.messages.at(-1)!.sessions as any[];
  expect(sessions[0].messages).toBe(initial[0].messages);
  expect(sessions[0].draft).toEqual(draft);
  expect(sessions[1]).toBe(initial[1]);
  fixture.fetcher.mockRejectedValueOnce(new Error('Timeout'));
  await expect(fixture.connection.request({ type: 'conversation-draft', sessionId: 'one', draft })).rejects.toThrow();
  expect(source.close).not.toHaveBeenCalled();
  expect(fixture.updates.at(-1)).toBe('connected');
});
