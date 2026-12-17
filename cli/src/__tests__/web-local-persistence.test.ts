import { testDataDirectory } from './test-data-directory';
import { afterEach, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeProjectFixture } from '../../scripts/test-project-fixture.mjs';
import { startEntryWebServer } from '../web/server';
import { WEB_HOST_ENV } from '../web/runtime';
import { ConversationOwnership } from '../web/conversation-ownership';
import type { AgentSessionSnapshot } from 'steamharness/agent';
import type { Project, Report, Runtime } from '../web/workflow-types';

const services: Awaited<ReturnType<typeof startEntryWebServer>>[] = [];
const directories: { directory: string; projectId: string }[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
  for (const { directory, projectId } of directories.splice(0)) {
    const key = createHash('sha256').update(`${projectId}:main`).digest('hex');
    const config = path.join(os.homedir(), '.steamharness', 'configurations', `${key}.json`);
    for (const suffix of ['', '.lock.sqlite', '.lock.sqlite-wal', '.lock.sqlite-shm']) await rm(`${config}${suffix}`, { force: true });
    await rm(path.join(os.homedir(), '.steamharness', 'configurations', 'snapshots', key), { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  }
  vi.restoreAllMocks(); vi.unstubAllEnvs();
});

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'steamharness-local-history-'));
  const projectId = randomUUID();
  directories.push({ directory, projectId });
  const entry = { entryId: 'main', name: 'Offline', type: 'bot' as const, root: '.', entry: 'index.ts' };
  const project: Project = { id: projectId, entryId: 'main', aggregateName: 'Offline', defaultEntry: 'main', entries: [entry],
    entryRoot: directory, folderPath: directory, uri: '', name: 'Offline', projectType: 'bot', fields: [], entrypoints: [] };
  await writeProjectFixture(path.join(directory, 'package.json'), JSON.stringify({ id: projectId, name: 'offline-history', version: '0.1.0', entries: [entry], defaultEntry: 'main' }));
  await writeFile(path.join(directory, 'index.ts'), 'export {};');
  const runtime: Runtime = {
    available: true, inspect: vi.fn(async () => ({ projects: [project], errors: [] })),
    resolveParams: vi.fn(async () => ({ params: {} })),
    run: vi.fn(async request => ({ status: 'success', runId: request.runId, output: { items: [{ id: 'answer', title: 'Answer', content: 'Offline reply', contentType: 'markdown' }] } })),
    cancel: vi.fn(), dispose: vi.fn(), uploadFiles: vi.fn(async () => []), readFile: vi.fn(async () => { throw new Error('Unknown file.'); }),
    deleteFiles: vi.fn(async () => {}), cancelConversation: vi.fn(async () => {}), deleteConversation: vi.fn(async () => {}),
  };
  const originalFetch = globalThis.fetch;
  const remoteRequests: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (new URL(url).hostname === '127.0.0.1') return originalFetch(input, init);
    remoteRequests.push(url);
    if (url.endsWith('/api/auth/me')) return Response.json({ errCode: 0, data: { profile: { userId: 'local-user', email: 'local@example.test', displayName: 'Local' } } });
    if (url.endsWith(`/api/projects/${projectId}`)) return Response.json({ errCode: 0, data: { id: projectId } });
    throw new Error(`Unexpected network access: ${url}`);
  });
  const start = async () => {
    const app = await startEntryWebServer({ projectDir: directory, dataDir: path.join(testDataDirectory(directory)), runtime, host: { surface: 'editor' } });
    services.push(app);
    const token = new URLSearchParams(new URL(app.url).hash.slice(1)).get('session');
    const auth = await fetch(`${app.origin}/api/session`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    const cookie = auth.headers.get('set-cookie')!.split(';')[0];
    const post = (message: object) => fetch(`${app.origin}/api/message`, { method: 'POST', headers: { Cookie: cookie, Origin: app.origin, 'Content-Type': 'application/json' }, body: JSON.stringify(message) });
    return { app, post, cookie };
  };
  return { directory, projectId, project, runtime, remoteRequests, start };
}

it('can broadcast Studio ownership while the initial account check is still pending', async () => {
  vi.stubEnv(WEB_HOST_ENV, 'studio');
  const {directory, runtime} = await fixture();
  const update = vi.spyOn(ConversationOwnership.prototype, 'update');
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  vi.mocked(fetch).mockImplementationOnce(() => { update.mockClear(); return pending; });
  const starting = startEntryWebServer({ projectDir: directory, dataDir: testDataDirectory(directory), runtime,
    host: { surface:'editor', connection:{ serverUrl:'https://host.example.test', accessToken:'fixture-account' } } });
  try {
    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledWith('https://host.example.test/api/auth/me', expect.anything());
      expect(update).toHaveBeenCalledWith(expect.any(Set), expect.any(Set), expect.any(Function));
    }, { timeout: 3000 });
  } finally {
    finish(Response.json({errCode:0, data:{profile:{userId:'local-user', email:null, displayName:'Local'}}}));
    services.push(await starting);
  }
});

it('persists and reopens offline history through the default host backend without runtime-storage HTTP requests', async () => {
  const { directory, projectId, runtime, remoteRequests, start } = await fixture();
  const first = await start();
  const sessionId = first.app.controller!.current.id;
  const response = await first.post({ type: 'send', sessionId, requestId: randomUUID(), text: 'Local message', params: {}, attachments: [] });
  expect(response.status, await response.text()).toBe(200);
  await first.app.controller!.idle();
  expect(runtime.run).toHaveBeenCalledOnce();
  expect(first.app.controller!.current.messages).toEqual(expect.arrayContaining([
    expect.objectContaining({ role: 'user', content: 'Local message' }), expect.objectContaining({ role: 'assistant', content: 'Offline reply', status: 'success' }),
  ]));
  expect((await first.post({ type: 'navigate', clientId: randomUUID(), requestId: 1, id: sessionId, updates: [{ id: sessionId, draft: { text: 'Saved offline draft', attachments: [] } }] })).status).toBe(200);
  expect(remoteRequests).toEqual([]);
  await first.app.close(); services.splice(services.indexOf(first.app), 1);
  const sqlite = path.join(testDataDirectory(directory), 'projects', projectId, 'entries', 'main', 'runtime', 'history.sqlite');
  expect((await readFile(sqlite)).subarray(0, 15).toString()).toBe('SQLite format 3');

  const second = await start();
  const restored = second.app.controller!.sessions.find(session => session.id === sessionId)!;
  expect(restored.draft?.text).toBe('Saved offline draft');
  expect(restored.messages).toEqual(expect.arrayContaining([expect.objectContaining({ content: 'Offline reply', status: 'success' })]));
  await second.app.setHostConnection({ serverUrl: 'https://host.example.test', accessToken: 'test-account' });
  await second.app.setHostConnection(undefined);
  expect(second.app.controller!.sessions.find(session => session.id === sessionId)?.draft?.text).toBe('Saved offline draft');
  expect(remoteRequests.some(url => url.includes('/api/runtime-storage'))).toBe(false);
});

async function writableState(events: Response) {
  const reader = events.body!.getReader(), decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error('Stream closed before the conversation became writable.');
      const lines = (buffer + decoder.decode(chunk.value, { stream: true })).split('\n');
      buffer = lines.pop()!;
      for (const line of lines) if (line.startsWith('data: ')) {
        const state = JSON.parse(line.slice(6));
        if (state.conversationAccess?.readOnly === false) return state;
      }
    }
  } finally { await reader.cancel(); }
}

it.each(['leave', 'host exit during reply'])('returns a Studio conversation to a new service without refreshing (%s)', async exit => {
  vi.stubEnv('STEAMHARNESS_WEB_HOST', 'studio');
  const { project, runtime, start } = await fixture();
  project.conversation = { engine: 'agent', durable: { enabled: true }, recovery: { enabled: true, startup: 'manual' } };
  let finish!: (report: Report) => void, complete!: () => void;
  vi.mocked(runtime.run).mockImplementation((request, emit) => new Promise(resolve => {
    finish = resolve;
    const snapshot: AgentSessionSnapshot = { version: 1, ownerId: 'owner', revision: 1, conversationId: 1, foreground: false,
      backgroundCount: 0, epoch: 0, configuration: { version: 0, provider: 'fixture', model: 'model', effort: 'off' },
      prompt: { hash: 'digest', version: 1 }, plan: { version: 0, items: [] }, tasks: [], history: [], contexts: [], receipts: [],
      records: [], usage: [], conversations: [{ id: 1, title: 'Main', background: false }],
      turns: [{ requestId: `${request.runId}:agent:build`, conversationId: 1, prompt: 'First', mode: 'reject', status: 'done',
        epoch: 0, entryId: 1, answerId: 2, items: [{ id: 'result', title: 'Answer', content: 'Completed reply', contentType: 'markdown' }] }] };
    const publish = (content: AgentSessionSnapshot) => emit({ type: 'node_chunk', chunk: { type: 'output_item_start',
      item: { id: 'agent-session', content, metadata: { kind: 'agent-session' } } } });
    publish({ ...snapshot, foreground: true, turns: snapshot.turns.map(turn => ({ ...turn, status: 'placed', items: [] })) });
    complete = () => publish({ ...snapshot, revision: 2 });
  }));
  runtime.suspend = vi.fn(() => finish({ status: 'aborted' }));
  const first = await start(), original = randomUUID(), replacement = randomUUID();
  const sessionId = first.app.controller!.activeId;
  const ready = async (service: typeof first, clientId: string) => (await (await service.post({ type: 'ready', clientId })).json()).messages[0];
  const events = (service: typeof first, clientId: string) => fetch(`${service.app.origin}/api/events?clientId=${clientId}&conversationPage=1`,
    { headers: { Cookie: service.cookie }, signal: AbortSignal.timeout(4000) });
  try {
    await ready(first, original);
    const originalStream = await events(first, original);
    expect((await first.post({ type: 'send', clientId: original, sessionId, requestId: randomUUID(), text: 'First', params: {}, attachments: [] })).status).toBe(200);
    await vi.waitFor(() => expect(complete).toBeDefined());
    if (exit === 'leave') complete();
    expect((await first.post({ type: 'draft', clientId: original, sessionId, text: 'Next draft', attachments: [] })).status).toBe(200);
    const second = await start();
    expect((await ready(second, replacement)).conversationAccess).toEqual({ readOnly: true, reason: 'opened' });
    const stream = await events(second, replacement);
    if (exit === 'leave') {
      expect((await fetch(`${first.app.origin}/api/conversation-page`, { method: 'POST', headers: { Cookie: first.cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'leave', clientId: original }) })).status).toBe(204);
      await originalStream.body!.cancel();
    } else {
      first.app.hostDetached();
      await originalStream.body!.cancel();
      expect((await ready(second, replacement)).conversationAccess.readOnly).toBe(true);
      expect(runtime.suspend).not.toHaveBeenCalled();
      complete();
    }
    const restored = await writableState(stream);
    expect(restored.activeId).toBe(sessionId);
    expect(restored.sessions[0].draft.text).toBe('Next draft');
    expect(restored.sessions[0].messages.at(-1)).toMatchObject({ status: 'success', content: 'Completed reply' });
    expect((await second.post({ type: 'draft', clientId: replacement, sessionId, text: 'Continued' })).status).toBe(200);
    expect(second.app.controller!.current.draft?.text).toBe('Continued');
    expect(runtime.suspend).toHaveBeenCalledOnce();
    expect(runtime.cancel).not.toHaveBeenCalled();
    expect(runtime.run).toHaveBeenCalledOnce();
    expect(runtime.dispose).not.toHaveBeenCalled();
  } finally { finish?.({ status: 'success' }); }
});
