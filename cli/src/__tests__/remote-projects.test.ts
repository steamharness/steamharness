import { expect, it } from 'vitest';
import { relayWorkerResponse } from '../remote/agent';
import { remoteWorkbenchTasks } from '../web/remote-workbench';
import { relayPath } from '../remote/runtime';

const message = (type: string, additional = {}) => ({
  path: '/entries/agent/api/message', method: 'POST',
  body: Buffer.from(JSON.stringify({ type, ...additional })).toString('base64'),
});

it('relays the project page, runtime events, Workflow actions, Bot requests, and Kanban bridge', () => {
  for (const path of ['/', '/entries/agent/', '/entries/workflow/api/events?client=123', '/entries/board/kanban/asset.png']) {
    expect(relayPath({ path, method: 'GET' })).toBe(path);
  }
  for (const type of ['workflow-run', 'project-reload', 'navigate', 'conversation-draft', 'send', 'stop', 'kanban-bridge', 'kanban-page-close', 'bot-credential-input']) {
    expect(relayPath(message(type))).toBe('/entries/agent/api/message');
  }
});

it('denies host controls, URL traversal, filesystem imports, and settings outside the actor session', () => {
  for (const path of ['//127.0.0.1/admin', '/entries/main/%2e%2e/api/host-workflow-schedule', '/entries/main/api/file/a%2fb']) {
    expect(() => relayPath({ path, method: 'GET' })).toThrow();
  }
  for (const type of ['login', 'logout', 'resolve-paths', 'import-drop', 'bot-credentials-manage']) {
    expect(() => relayPath(message(type))).toThrow();
  }
  expect(() => relayPath(message('session-action', { action: 'import' }))).toThrow();
  const route = { path: '/entries/agent/api/host-remote-turn', method: 'POST' };
  expect(() => relayPath(route)).toThrow();
  expect(relayPath({ ...route, privateTurn: true })).toBe(route.path);
});

it('limits workbench reads to the private route and projects only task metadata', () => {
  const route = { path: '/entries/main/api/host-remote-workbench', method: 'GET' };
  expect(() => relayPath(route)).toThrow();
  expect(() => relayPath({ ...route, privateWorkbench: true, method: 'POST' })).toThrow();
  expect(relayPath({ ...route, privateWorkbench: true })).toBe(route.path);
  const task = { id: 'a', title: 'one', createdAt: 1, updatedAt: 5, workdir: '/private', draft: { text: 'private', attachments: [] } };
  const running = { role: 'assistant' as const, createdAt: 3, content: 'private', id: 'answer' };
  const tasks = remoteWorkbenchTasks([
    { ...task, messages: [running], activeRunId: 'active' },
    { ...task, messages: [{ ...running, status: 'failed', durationMs: 2 }] },
    { ...task, messages: [{ ...running, pendingInput: {} as never }] },
  ]);
  expect(tasks).toMatchObject([{ status: 'running', activeSince: 3 }, { status: 'failed', endedAt: 5, durationMs: 2 }, { status: 'waiting' }]);
  const runs = remoteWorkbenchTasks([], [{ ...task, status: 'waiting_for_input', logs: 'private' } as never, { ...task, status: 'success' } as never]);
  expect(runs).toMatchObject([{ status: 'waiting', activeSince: 1 }, { status: 'success', endedAt: 5 }]);
  expect(JSON.stringify([tasks, runs])).not.toContain('private');
});

it('does not revive a stale running message after its agent has stopped', () => {
  const [task] = remoteWorkbenchTasks([{
    id: 'previous', title: 'Interrupted', updatedAt: 42,
    agent: { conversationId: 1, foreground: false, contexts: [], tasks: [], turns: [], conversations: [] } as never,
    messages: [{ id: 'reply', role: 'assistant', content: '', status: 'running' }],
  }]);
  expect(task).toMatchObject({ status: 'interrupted', endedAt: 42 });
  expect(task).not.toHaveProperty('activeSince');
});

it('drains a bundled asset before relay latency can close the worker socket and preserves the final partial frame', async () => {
  const source = Buffer.alloc(2_523_271, 'test-bundle');
  let sent = 0;
  let socket!: ReadableStreamDefaultController<Uint8Array>;
  const asset = new Response(new ReadableStream<Uint8Array>({
    start(controller) { socket = controller; },
    pull(controller) {
      const chunk = source.subarray(sent, sent + 33_179);
      if (!chunk.length) { controller.close(); return; }
      controller.enqueue(chunk);
      sent += chunk.length;
    },
  }), { headers: { 'content-length': String(source.length), 'content-type': 'application/javascript' } });
  const frames: { kind: string; bytes?: string }[] = [];
  await relayWorkerResponse('/entries/main/assets/workflow-ui.js?v=1', asset, async value => {
    // Expire any unread bytes at the first simulated slow acknowledgement.
    if (!frames.length && sent < source.length) socket.error(new Error('worker socket closed'));
    frames.push(value as typeof frames[number]);
  }, new AbortController().signal);
  expect(frames[0]).toMatchObject({ kind: 'headers', status: 200 });
  expect(frames.at(-1)).toEqual({ kind: 'end' });
  const data = frames.slice(1, -1).map(frame => Buffer.from(frame.bytes!, 'base64'));
  expect(data.every(bytes => bytes.length <= 64 * 1024)).toBe(true);
  expect(Buffer.concat(data).equals(source)).toBe(true);
});

it.each([
  ['/entries/main/api/events', { 'content-type': 'text/event-stream' }],
  ['/entries/main/api/file/report', { 'content-length': '2' }],
  ['/entries/main/assets/unknown.js', {}],
  ['/entries/main/assets/large.js', { 'content-length': '9000000' }],
] as const)('streams %s without waiting for the response to finish', async (url, headers) => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(new ReadableStream<Uint8Array>({
    start(stream) { controller = stream; stream.enqueue(Uint8Array.of(1)); },
  }), { headers });
  const events: string[] = [];
  await relayWorkerResponse(url, response, async value => {
    const { kind, bytes } = value as { kind: string; bytes?: string };
    events.push(bytes ?? kind);
    if (kind === 'data' && events.length === 2) {
      controller.enqueue(Uint8Array.of(2));
      controller.close();
    }
  }, new AbortController().signal);
  expect(events).toEqual(['headers', 'AQ==', 'Ag==', 'end']);
});

it('stops sending buffered asset frames when the viewer disconnects', async () => {
  const abort = new AbortController();
  const frames: string[] = [];
  const response = new Response(Buffer.alloc(100_000), { headers: { 'content-length': '100000' } });
  await expect(relayWorkerResponse('/entries/main/assets/app.css', response, async value => {
    const { kind } = value as { kind: string };
    frames.push(kind);
    if (kind === 'data') abort.abort();
  }, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(frames).toEqual(['headers', 'data']);
});
