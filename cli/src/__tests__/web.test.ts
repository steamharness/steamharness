import { testDataDirectory } from './test-data-directory';
import { seedTestSessions, readTestSessions, temporaryRuntimePersistence } from "./web-test-storage";
import { writeProjectFixture } from '../../scripts/test-project-fixture.mjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile, symlink } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { request as httpRequest, ServerResponse } from 'node:http';
import { createServer as createProxy, connect as connectSocket, type Socket } from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { parseWebArgs } from '../web';
import { startEntryWebServer as startWebServer } from './web-test-storage';
import { startEntryWebServer as startLocalWebServer } from '../web/server';
import { createWebRuntime, sanitizeWebWorkerEnvironment } from '../web/runtime';
import { readCliAuthConfig, writeCliAuthConfig } from '../auth-config';
import { resolveOnlineConnections } from '../online';
import { parseHostConfiguration, parseHostConnection, parseHostAuthentication } from '../web/host-config';
import type { WebHostConfiguration } from '../web/host-config';
import type { ConversationSession, Project, Runtime, Run, Report } from '../web/workflow-types';
import type { AgentSessionSnapshot } from 'steamharness/agent';
import { initI18n } from '@steamharness/i18n';
import { t } from '../web/localization';
import { resolveHarnessRoot } from './harness-source';
import { ConversationState } from '../web/conversation-state';
import { ConversationHistory } from '../web/conversation-history';

const folders: string[] = [];
const services: Awaited<ReturnType<typeof startWebServer>>[] = [];
// Account verification and application registration are independent reads.
function registeredProject(input: unknown): Promise<Response> | undefined {
  const match = String(input).match(/\/api\/projects\/([a-f\d-]{36})$/i);
  return match ? Promise.resolve(Response.json({ errCode: 0, data: { id: match[1] } })) : undefined;
}
afterEach(async () => {
  for (const app of services.splice(0)) await app.close();
  for (const folder of folders.splice(0)) {
    const directoryKey = createHash('sha256').update(await realpath(folder)).digest('hex');
    const manifest = await readFile(path.join(folder, 'package.json'), 'utf8').then(JSON.parse).catch(() => ({}));
    const keys = [directoryKey, ...(manifest.id ? [createHash('sha256').update(`application:${manifest.id}`).digest('hex')] : [])];
    for (const key of keys) {
      const config = path.join(os.homedir(), '.steamharness', 'configurations', `${key}.json`);
      for (const suffix of ['', '.lock.sqlite', '.lock.sqlite-wal', '.lock.sqlite-shm']) await rm(`${config}${suffix}`, { force: true });
    }
    await rm(path.join(os.homedir(), '.steamharness', 'configurations', 'snapshots', directoryKey), { recursive: true, force: true });
    await rm(folder, { recursive: true, force: true });
  }
  vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks();
});

async function accountState(app: Awaited<ReturnType<typeof startWebServer>>, cookie: string) {
  const events = await fetch(`${app.origin}/api/events`, { headers: { Cookie: cookie } });
  return (await initialState(events)).account;
}

async function initialState(events: Response) {
  const reader = events.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error('Event stream closed before its state snapshot.');
      buffer += decoder.decode(chunk.value, { stream: true });
      const end = buffer.search(/\r?\n\r?\n/);
      if (end >= 0) return JSON.parse(buffer.slice(0, end).slice('data: '.length));
    }
  } finally { await reader.cancel(); }
}

async function fixture(host?: WebHostConfiguration, beforeStart?: () => Promise<void>, projectType: Project['projectType'] = 'bot', online = false, start = startWebServer) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'steamharness-web-')); folders.push(directory);
  vi.stubEnv('STEAMHARNESS_CLI_AUTH_DIR', path.join(directory, 'auth')); vi.stubEnv('STEAMHARNESS_SERVER_URL', ''); vi.stubEnv('STEAMHARNESS_SERVER_ADMIN_KEY', '');
  const project: Project = {entryId:"main",aggregateName:"Test aggregate",defaultEntry:"main",entryRoot:directory,entries:[{entryId:"main",name:"Main",type:"workflow",root:".",entry:"index.ts"}], id: randomUUID(), uri: '', folderPath: directory, name: 'Test conversation', projectType, fields: [{ name: 'model', flag: '--model', type: 'string', panel: 'auxiliary' }], paramLayout: { actions: [{ kind: 'auxiliary', id: 'ai', label: 'AI', params: ['model'] }] }, paramResolver: { enabled: true }, entrypoints: [], tools: [{ name: 'read', enabled: true, autoApprove: false }] };
  project.entries[0] = { entryId: 'main', name: project.name, type: projectType, root: '.', entry: projectType === 'kanban' ? 'index.html' : 'index.ts' };
  await writeProjectFixture(path.join(directory, 'package.json'), JSON.stringify({ id: project.id, name: 'test-web', version: "0.1.0",  entries: project.entries, defaultEntry: 'main'  }));
  await writeFile(path.join(directory, project.entries[0].entry), projectType === 'kanban' ? '<!doctype html><title>Board</title>' : 'export {};');
  let count = 0;
  const runtime: Runtime = {
    available: true, inspect: vi.fn(async () => ({ projects: [project], errors: [] })),
    resolveParams: vi.fn(async () => ({ params: {} })),
    run: vi.fn(async (request: Run, emit) => {
      count++;
      emit({ type: 'node_chunk', chunk: { type: 'output_item_start', item: { id: 'answer', title: 'Output', content: '', contentType: 'markdown' } } });
      emit({ type: 'node_chunk', chunk: { type: 'output_item_delta', itemId: 'answer', delta: `Turn ${count}` } });
      return { status: 'success', output: { items: [{ id: 'answer', title: 'Output', content: `Turn ${count}`, contentType: 'markdown' }] }, runId: request.runId } as Report;
    }),
    cancel: vi.fn(), dispose: vi.fn(), uploadFiles: vi.fn(async () => []), readFile: vi.fn(async () => { throw new Error('Unknown file.'); }),
    deleteFiles: vi.fn(async () => {}), cancelConversation: vi.fn(async () => {}), deleteConversation: vi.fn(async () => {}),
  };
  await beforeStart?.();
  const app = await start({ projectDir: directory, dataDir: path.join(testDataDirectory(directory)), runtime, host,
    initialPlatform: online ? await resolveOnlineConnections(['project']) : undefined }); services.push(app);
  const token = new URLSearchParams(new URL(app.url).hash.slice(1)).get('session');
  const auth = await fetch(`${app.origin}/api/session`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  const cookie = auth.headers.get('set-cookie')!.split(';')[0];
  const post = async (message: object, headers: Record<string, string> = {}) => fetch(`${app.origin}/api/message`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', Origin: app.origin, ...headers }, body: JSON.stringify(message) });
  return { directory, project, runtime, app, cookie, post };
}

describe('steamharness web', () => {
  it('submits an HTTP follow-up after failure with seven queued background reports and no active task', async () => {
    const { app, runtime, post } = await fixture();
    app.project.conversation = { durable: { enabled: true }, recovery: { enabled: true }, inputQueue: { enabled: true } };
    let publish!: (frame: AgentSessionSnapshot) => void, finish!: (report: Report) => void;
    let frame!: AgentSessionSnapshot;
    vi.mocked(runtime.run).mockImplementation((request, emit) => {
      publish = snapshot => emit({ type: 'node_chunk', chunk: { type: 'output_item_start', item: { id: 'agent-session', content: snapshot, metadata: { kind: 'agent-session' } } } });
      frame = { version: 1, ownerId: 'fixture-owner', revision: 1, conversationId: 1, foreground: false, backgroundCount: 0, epoch: 0,
        configuration: { version: 0, provider: 'fixture', model: 'model', effort: 'off' }, prompt: { hash: 'digest', version: 1 }, plan: { version: 0, items: [] },
        tasks: [], history: [], contexts: [], receipts: [], records: [], usage: [], conversations: [{ id: 1, title: 'Main', background: false }],
        turns: [{ requestId: `${request.runId}:agent:build`, conversationId: 1, prompt: 'First', mode: 'reject', status: 'unanswered',
          reason: 'model_error', detail: 'Service temporarily unavailable', epoch: 0, entryId: 1, items: [] },
          ...Array.from({ length: 7 }, (_, index) => ({ requestId: `report:${index}`, conversationId: 1, prompt: 'Saved background result', mode: 'report' as const, status: 'queued' as const, epoch: 0, items: [] }))] };
      publish(frame);
      return new Promise(resolve => { finish = resolve; });
    });
    runtime.agentControl = vi.fn(async (_runId, command) => {
      if (command.type !== 'submit') throw new Error('Expected explicit user input');
      frame = { ...frame, revision: frame.revision + 1, turns: [frame.turns[0], { requestId: command.requestId, conversationId: 1,
        prompt: command.prompt, mode: command.mode, status: 'done', epoch: 0, entryId: 3, answerId: 4,
        items: [{ id: 'continued', title: 'Output', content: 'Continued from saved results', contentType: 'markdown' }] }] };
      publish(frame);
      return { requestId: command.requestId, conversationId: 1, status: 'accepted' as const };
    });
    runtime.cancel = vi.fn(() => finish({ status: 'failed' }));
    try {
      expect((await post({ type: 'send', text: 'First', params: {}, attachments: [] })).status).toBe(200);
      await expect.poll(() => app.controller!.current.messages.at(-1)?.status).toBe('failed');
      expect(app.controller!.running).toBe(false); expect(app.controller!.current.agent?.tasks).toEqual([]);
      const response = await post({ type: 'send', requestId: randomUUID(), text: 'Continue', params: {}, attachments: [] });
      expect(response.status, await response.text()).toBe(200);
      await expect.poll(() => app.controller!.current.messages.at(-1)?.content).toBe('Continued from saved results');
      expect(runtime.agentControl).toHaveBeenCalledOnce();
      expect(app.controller!.current.queuedInputs).toEqual([]);
      expect(app.controller!.current.messages.filter(message => message.role === 'user').map(message => message.content)).toEqual(['First', 'Continue']);
    } finally { finish?.({ status: 'success' }); await app.controller!.idle(); }
  });

  it('resolves and persists dropped paths, imports browser folders, and passes readable context to Core', async () => {
    const { app, directory, runtime, post } = await fixture();
    const folder = path.join(directory, 'dropped folder'); await mkdir(folder); await writeFile(path.join(folder, 'source.txt'), 'original bytes');
    const resolved = await (await post({ type: 'resolve-paths', paths: [folder], requestId: 'resolve-drop' })).json();
    const references = resolved.messages.find((message: any) => message.type === 'path-references').references;
    expect(references).toEqual([{ path: folder, name: 'dropped folder', kind: 'directory' }]);
    await post({ type: 'draft', text: '', attachments: [], references });
    expect(app.controller!.current.draft).toMatchObject({ text: '', references });
    await post({ type: 'send', text: '', params: {}, attachments: [], references }); await app.controller!.idle();
    const originalArgs = vi.mocked(runtime.run).mock.calls[0][0].args;
    const originalPrompt = originalArgs[originalArgs.indexOf('--message') + 1];
    expect(originalPrompt).toContain('original on the execution host, with no copy made');
    expect(JSON.parse(originalPrompt.slice(originalPrompt.indexOf('\n[') + 1))).toEqual([
      { kind: 'directory', path: folder, source: 'local-reference' },
    ]);
    expect(app.controller!.current.messages[0]).toMatchObject({ content: '', references });
    const imported = await (await post({ type: 'import-drop', entries: [{ name: 'browser/nested.txt', kind: 'file', data: Buffer.from('browser bytes').toString('base64') }, { name: 'browser/empty', kind: 'directory' }], requestId: 'import-drop' })).json();
    const reference = imported.messages.find((message: any) => message.type === 'path-references').references[0];
    expect(reference.source).toBe('workspace-upload');
    expect(path.dirname(path.dirname(reference.path))).toBe(path.join(await realpath(testDataDirectory(directory)), 'projects', app.project.id, 'entries/main/files/uploads'));
    expect(await readFile(path.join(reference.path, 'nested.txt'), 'utf8')).toBe('browser bytes');
    const mixed = [...references, reference];
    await post({ type: 'draft', text: 'Compare the directories', attachments: [], references: mixed });
    expect(app.controller!.current.draft?.references).toEqual(mixed);
    await post({ type: 'send', text: 'Compare the directories', params: {}, attachments: [], references: mixed }); await app.controller!.idle();
    const args = vi.mocked(runtime.run).mock.calls[1][0].args;
    const prompt = args[args.indexOf('--message') + 1];
    expect(prompt).toContain('use the listed path, not the original on the client');
    expect(JSON.parse(prompt.slice(prompt.indexOf('\n[') + 1))).toEqual([
      { kind: 'directory', path: folder, source: 'local-reference' }, { kind: 'directory', path: reference.path, source: 'workspace-upload' },
    ]);
    expect((await post({ type: 'import-drop', entries: [{ name: '../escape', kind: 'directory' }] })).status).toBeGreaterThanOrEqual(400);
    await post({ type: 'session-action', id: app.controller!.current.id, action: 'delete' });
    expect(await readFile(path.join(reference.path, 'nested.txt'), 'utf8')).toBe('browser bytes');
    expect(await readFile(path.join(folder, 'source.txt'), 'utf8')).toBe('original bytes');
  });

  it.each(['assistant', 'folder-bot'] as const)('imports into the %s entry store without writing into the bound folder', async surface => {
    const workdir = await mkdtemp(path.join(os.tmpdir(), 'steamharness-workdir-')); folders.push(workdir);
    const host: WebHostConfiguration = surface === 'assistant' ? { surface: 'assistant', assistantProjectDir: workdir,
      assistant: { workdir, roots: [{ uri: 'file:///workspace', folderPath: workdir, name: 'Workspace' }] } }
      : { surface: 'editor', folderBot: { id: randomUUID(), projectId: randomUUID(), directory: workdir, background: false } };
    const { directory, post } = await fixture(host);
    const response = await post({ type: 'import-drop', entries: [{ name: 'nested/remote.txt', kind: 'file', data: 'YQ==' }], requestId: 'remote' });
    expect(response.ok, await response.clone().text()).toBe(true);
    const { messages } = await response.json();
    const reference = messages.find((message: { type: string }) => message.type === 'path-references').references[0];
    expect(reference.path.startsWith(await realpath(testDataDirectory(directory)) + path.sep)).toBe(true);
    expect(path.dirname(path.dirname(reference.path))).toMatch(/entries[\\/]main[\\/]files[\\/]uploads$/);
    expect(await readFile(path.join(reference.path, 'remote.txt'), 'utf8')).toBe('a');
    await expect(realpath(path.join(directory, '.steamharness', 'conversation-uploads'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('sends an uploaded file of an undeclared type using its resolved path, not the client path', async () => {
    const { app, directory, runtime, post } = await fixture();
    app.project.conversation = { attachments: { images: true } };
    const actualPath = path.join(directory, 'archive.unknown'); await writeFile(actualPath, 'original bytes');
    const reference = { id: 'archive', name: 'archive.unknown', kind: 'file' as const, mimeType: 'application/octet-stream', size: 14,
      storage: 'local' as const, createdAt: '', conversationId: app.controller!.current.id };
    vi.mocked(runtime.readFile).mockResolvedValue({ reference, path: actualPath });
    const result = await post({ type: 'send', text: '', params: {}, attachments: [{ id: reference.id, path: '/spoofed/path' }] });
    expect(result.status, await result.text()).toBe(200);
    await app.controller!.idle();
    const args = vi.mocked(runtime.run).mock.calls[0][0].args;
    expect(args).not.toContain('--files');
    const prompt = args[args.indexOf('--message') + 1];
    expect(prompt).toContain('the original location of an imported-copy entry is unknown');
    expect(JSON.parse(prompt.split('\n').slice(1).join('\n'))).toEqual([{ kind: 'file', path: actualPath, source: 'imported-copy' }]);
    expect(app.controller!.current.messages[0].attachments).toEqual([{ ...reference, path: actualPath }]);
  });

  it('reconciles terminal durable turns imported by cross-window history refresh before publishing or saving them', async () => {
    const { app, directory, runtime, post } = await fixture();
    app.project.conversation = { durable: { enabled: true }, recovery: { enabled: true } };
    await app.controller!.persist();
    const imported: ConversationSession = { id: randomUUID(), title: 'Completed elsewhere', queuePaused: true,
      queuedInputs: [{ id: 'paused', text: 'Keep waiting', params: {}, attachments: [], createdAt: 1, hostQueued: true }],
      messages: [{ id: 'reply', role: 'assistant', content: 'Saved checkpoint', status: 'running', recovering: true,
        sessionRequestId: 'completed', sessionConversationId: 1, createdAt: Date.now() - 70 * 60 * 60 * 1000 }],
      agent: { version: 1, ownerId: 'remote-owner', revision: 5, conversationId: 1, foreground: false, backgroundCount: 0, epoch: 0,
        configuration: { version: 0, provider: 'fixture', model: 'one', effort: 'off' }, prompt: { hash: 'digest', version: 1 }, plan: { version: 0, items: [] },
        tasks: [], history: [], receipts: [], records: [], usage: [], contexts: [], conversations: [{ id: 1, title: 'Main', background: false }],
        turns: [{ requestId: 'completed', conversationId: 1, prompt: 'Hello', mode: 'followUp', status: 'done', epoch: 0, entryId: 1, answerId: 2,
          items: [{ id: 'answer', title: 'Output', content: 'Completed answer', contentType: 'markdown' }] }] } };
    const historyPath = path.join(testDataDirectory(directory), 'projects', app.project.id, 'entries', app.project.entryId, 'conversations.json');
    await seedTestSessions(path.join(testDataDirectory(directory)), [imported], false);
    const response = await post({ type: 'ready' });
    expect(response.status).toBe(200);
    const state = (await response.json()).messages.find((message: any) => message.type === 'state');
    expect(state.sessions.find((session: any) => session.id === imported.id).messages[0]).toMatchObject({ status: 'success', recovering: false, content: 'Completed answer' });
    expect(app.controller!.sessions.find(session => session.id === imported.id)?.messages[0]).toMatchObject({ status: 'success', recovering: false });
    const acquired = await post({ type: 'draft', sessionId: imported.id, text: 'Next draft', attachments: [] });
    expect(acquired.status).toBe(200);
    const saved = (await readTestSessions(path.join(testDataDirectory(directory)))).sessions.find((session: any) => session.id === imported.id);
    expect(saved!.messages[0]).toMatchObject({ status: 'success', recovering: false, content: 'Completed answer' });
    expect(saved!.queuePaused).toBe(true); expect(saved!.queuedInputs).toEqual(imported.queuedInputs);
    expect(runtime.run).not.toHaveBeenCalled();
  });

  it('keeps raw trace and export data out of live snapshots without changing persisted history', async () => {
    const { app, cookie, post } = await fixture();
    const clientId = crypto.randomUUID();
    await post({ type: 'ready', clientId });
    const payload = 'raw output '.repeat(100_000);
    const answer = { id: 'answer', role: 'assistant' as const, content: 'Visible answer', status: 'success', items: [{ id: 'item', content: 'Visible answer' }],
      events: [
        { type: 'node_chunk', timestamp: 10, chunk: { type: 'output_item_start', item: { id: 'item', content: payload } } },
        { type: 'node_chunk', timestamp: 20, chunk: { type: 'output_item_delta', itemId: 'item', delta: payload } },
        { type: 'node_chunk', timestamp: 30, chunk: { type: 'output_item_end', itemId: 'item', result: payload } },
      ], report: { status: 'success', result: { data: payload }, outputs: [payload], nodes: [{ executionId: 'node', output: 'Node detail' }] } };
    app.controller!.current.messages.push(answer);
    await app.controller!.persist();
    const state = await initialState(await fetch(`${app.origin}/api/events?clientId=${clientId}`, { headers: { Cookie: cookie } }));
    expect(JSON.stringify(state).length).toBeLessThan(20_000);
    expect(state.sessions[0].messages[0]).toMatchObject({ items: answer.items, report: { nodes: answer.report.nodes } });
    const trace = await (await post({ type: 'trace', clientId, sessionId: app.controller!.activeId, messageId: 'answer' })).json();
    expect(trace.messages[0].content.events).toEqual(answer.events);
    expect(trace.messages[0].content.report.result.data).toBe(payload);
    const exported = await (await post({ type: 'session-action', clientId, id: app.controller!.activeId, action: 'export' })).json();
    expect(JSON.parse(exported.messages[0].content).messages[0]).toEqual(answer);
    expect(app.controller!.current.messages[0].events).toEqual(answer.events);
  });

  it('skips serialization for blocked clients and sends their latest state after drain while other pages keep receiving updates', async () => {
    const { app, cookie, post, runtime } = await fixture();
    let emit!: (event: Record<string, unknown>) => void, finish!: (report: Report) => void;
    vi.mocked(runtime.run).mockImplementation((_request, onEvent) => {
      emit = onEvent; return new Promise(resolve => { finish = resolve; });
    });
    await post({ type: 'send', text: 'Run', params: {}, attachments: [] });
    await vi.waitFor(() => expect(emit).toBeDefined());
    let slow: ServerResponse | undefined, released = false;
    const write = ServerResponse.prototype.write;
    vi.spyOn(ServerResponse.prototype, 'write').mockImplementation(function (this: ServerResponse, chunk: any, ...args: any[]) {
      const result = Reflect.apply(write, this, [chunk, ...args]);
      if (this.getHeader('Content-Type') === 'text/event-stream' && !slow) slow = this;
      return this === slow && !released ? false : result;
    });
    const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
    const next = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
      let text = '';
      while (!text.includes('\n\n')) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error('Stream closed before snapshot.');
        text += new TextDecoder().decode(chunk.value);
      }
      return JSON.parse(text.split('\n\n')[0].slice('data: '.length));
    };
    try {
      for (let index = 0; index < 2; ++index) {
        const response = await fetch(`${app.origin}/api/events?clientId=${crypto.randomUUID()}`, { headers: { Cookie: cookie } });
        const reader = response.body!.getReader(); readers.push(reader); await next(reader);
      }
      const snapshots = vi.spyOn(ConversationState.prototype, 'sessions');
      for (let index = 0; index < 3; ++index) {
        app.controller!.current.title = `Update ${index}`;
        emit({ type: 'node_chunk', chunk: { type: 'output_item_delta', itemId: 'answer', delta: String(index) } });
        expect((await next(readers[1])).sessions[0].title).toBe(`Update ${index}`);
        expect(snapshots).toHaveBeenCalledTimes(index + 1);
      }
      released = true; slow!.emit('drain');
      expect((await next(readers[0])).sessions[0].title).toBe('Update 2');
      expect(snapshots).toHaveBeenCalledTimes(4);
    } finally {
      released = true; finish({ status: 'success' }); await app.controller!.idle();
      await Promise.all(readers.map(reader => reader.cancel()));
    }
  });

  it('makes duplicate windows read-only and runs different conversations in independent services without losing history', async () => {
    const { app: one, directory, runtime: first } = await fixture();
    const left = crypto.randomUUID(), right = crypto.randomUUID();
    const post = (app: typeof one, clientId: string, message: object) => fetch(`${app.origin}/api/message`, {
      method: 'POST', headers: { Authorization: `Bearer ${new URL(app.url).hash.slice('#session='.length)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId, ...message }),
    });
    const replies = async (response: Response) => {
      const value = await response.json(); expect(response.status, JSON.stringify(value)).toBe(200);
      return value.messages.find((message: any) => message.type === 'state');
    };
    const original = one.controller!.activeId;
    await replies(await post(one, left, { type: 'ready' }));
    await post(one, left, { type: 'draft', sessionId: original, text: 'Original draft', attachments: [] });
    const second: Runtime = { ...first, run: vi.fn(), dispose: vi.fn() };
    const two = await startWebServer({ projectDir: directory, dataDir: path.join(testDataDirectory(directory)), runtime: second }); services.push(two);
    let finishLeft!: (report: Report) => void, finishRight!: (report: Report) => void;
    vi.mocked(first.run).mockImplementation(() => new Promise(resolve => { finishLeft = resolve; }));
    vi.mocked(second.run).mockImplementation(() => new Promise(resolve => { finishRight = resolve; }));
    const streams: ReadableStreamDefaultReader<Uint8Array>[] = [];
    try {
      for (const [app, clientId] of [[one, left], [two, right]] as const) {
        const response = await fetch(`${app.origin}/api/events?session=${new URL(app.url).hash.slice('#session='.length)}&clientId=${clientId}`);
        const reader = response.body!.getReader(); streams.push(reader); await reader.read();
      }
      expect((await replies(await post(two, right, { type: 'ready' }))).conversationAccess).toEqual({ readOnly: true, reason: 'opened' });
      expect((await post(two, right, { type: 'conversation-takeover', sessionId: original })).status).toBe(400);
      const blocked = await post(two, right, { type: 'send', sessionId: original, text: 'Duplicate', params: {}, attachments: [] });
      expect(blocked.status).toBe(400); expect((await blocked.json()).message).toMatch(/another window|其它/);
      expect(second.run).not.toHaveBeenCalled();
      expect((await post(two, right, { type: 'new', sessionId: original, text: 'Stale duplicate draft' })).status).toBe(200);
      const created = await replies(await post(two, right, { type: 'ready' }));
      const other = created.activeId;
      expect(other).not.toBe(original); expect(created.conversationAccess.readOnly).toBe(false);
      await Promise.all([
        post(one, left, { type: 'send', sessionId: original, text: 'Left runs', params: {}, attachments: [] }),
        post(two, right, { type: 'send', sessionId: other, text: 'Right runs', params: {}, attachments: [] }),
      ]);
      await vi.waitFor(() => { expect(first.run).toHaveBeenCalledOnce(); expect(second.run).toHaveBeenCalledOnce(); });
      expect(one.controller!.hasRuns).toBe(true); expect(two.controller!.hasRuns).toBe(true);
      finishLeft({ status: 'success' }); finishRight({ status: 'success' });
      await Promise.all([one.controller!.idle(), two.controller!.idle()]);
      const key = path.join('projects', one.project.id, 'entries', one.project.entryId);
      const history = (await readTestSessions(path.join(testDataDirectory(directory))));
      expect(history.sessions.find((session: any) => session.id === original)!.messages[0].content).toBe('Left runs');
      expect(history.sessions.find((session: any) => session.id === other)!.messages[0].content).toBe('Right runs');
      await streams[0].cancel();
      await one.close();
      expect((await post(two, right, { type: 'select', id: original })).status).toBe(200);
      const transferred = await replies(await post(two, right, { type: 'ready' }));
      expect(transferred.conversationAccess.readOnly).toBe(false);
      expect(transferred.sessions.find((session: any) => session.id === original).messages[0].content).toBe('Left runs');
    } finally {
      finishLeft?.({ status: 'aborted' }); finishRight?.({ status: 'aborted' });
      await Promise.all(streams.map(reader => reader.cancel()));
    }
  });

  it.each(['ready', 'events'])('restores the writer when a Studio view reloads before its old page leaves (%s first)', async first => {
    vi.stubEnv('STEAMHARNESS_WEB_HOST', 'studio');
    const { app, cookie, post, runtime } = await fixture({ surface: 'editor' });
    const original = randomUUID(), replacement = randomUUID(), other = randomUUID();
    const ready = async (clientId: string, previousClientId?: string) => {
      const response = await post({ type: 'ready', clientId, previousClientId });
      expect(response.status).toBe(200);
      return (await response.json()).messages[0];
    };
    const events = (clientId: string, previousClientId?: string) => fetch(`${app.origin}/api/events?${new URLSearchParams({
      clientId, conversationPage: '1', ...(previousClientId && { previousClientId }),
    })}`, { headers: { Cookie: cookie } });
    const { activeId } = await ready(original);
    expect((await post({ type: 'draft', clientId: original, sessionId: activeId, text: 'Saved draft' })).status).toBe(200);
    expect((await ready(other)).conversationAccess).toMatchObject({ readOnly: true, reason: 'opened' });

    const restored = first === 'ready' ? await ready(replacement, original) : await initialState(await events(replacement, original));
    expect(restored).toMatchObject({ activeId, conversationAccess: { readOnly: false } });
    expect(restored.sessions.find((session: ConversationSession) => session.id === activeId).draft.text).toBe('Saved draft');
    expect((await post({ type: 'ready', clientId: original })).status).toBe(409);
    expect((await events(original)).status).toBe(204);
    expect((await fetch(`${app.origin}/api/conversation-page`, {
      method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'leave', clientId: original }),
    })).status).toBe(204);
    expect((await ready(replacement, original)).conversationAccess).toEqual({ readOnly: false });
    expect((await post({ type: 'resolve', clientId: replacement, sessionId: activeId, requestId: 1, params: {} })).status).toBe(200);
    expect(runtime.resolveParams).toHaveBeenCalledOnce();
    expect((await ready(other)).conversationAccess).toMatchObject({ readOnly: true, reason: 'opened', canTakeOver: true });
  });

  it('keeps a reloaded Studio view pending if the old page already left with an admitted edit', async () => {
    vi.stubEnv('STEAMHARNESS_WEB_HOST', 'studio');
    const { app, cookie, post, runtime } = await fixture({ surface: 'editor' });
    const original = randomUUID(), replacement = randomUUID();
    const sessionId = app.controller!.activeId;
    await post({ type: 'ready', clientId: original });
    let finish!: (result: { params: {} }) => void;
    vi.mocked(runtime.resolveParams).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const resolution = post({ type: 'resolve', clientId: original, sessionId, requestId: 1, params: {} });
    const ready = async () => {
      const response = await post({ type: 'ready', clientId: replacement, previousClientId: original });
      expect(response.status).toBe(200);
      return (await response.json()).messages[0];
    };
    try {
      await vi.waitFor(() => expect(finish).toBeDefined());
      expect((await fetch(`${app.origin}/api/conversation-page`, {
        method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'leave', clientId: original }),
      })).status).toBe(204);
      expect((await ready()).conversationAccess).toEqual({ readOnly: true, reason: 'pending' });
    } finally {
      finish?.({ params: {} });
      expect((await resolution).status).toBe(200);
    }
    expect((await ready()).conversationAccess).toEqual({ readOnly: false });
  });

  it('releases an authorized page that closes after ready but before EventSource connects', async () => {
    const { app, cookie, post } = await fixture();
    const original = crypto.randomUUID(), replacement = crypto.randomUUID();
    const ready = async (clientId: string) => (await (await post({ type: 'ready', clientId })).json()).messages[0];
    const initial = await ready(original);
    await post({ type: 'draft', sessionId: initial.activeId, clientId: original, text: 'Saved draft' });
    const leave = (headers: Record<string, string>) => fetch(`${app.origin}/api/conversation-page`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ action: 'leave', clientId: original }),
    });
    expect((await leave({})).status).toBe(401);
    expect((await leave({ Cookie: cookie, Origin: 'http://example.test' })).status).toBe(403);
    expect((await ready(replacement)).conversationAccess).toMatchObject({ readOnly: true, canTakeOver: true });
    expect((await leave({ Cookie: cookie })).status).toBe(204);
    expect((await post({ type: 'ready', clientId: original })).status).toBe(409);
    expect((await fetch(`${app.origin}/api/events?clientId=${original}&conversationPage=1`, { headers: { Cookie: cookie } })).status).toBe(204);
    const reopened = await ready(replacement);
    expect(reopened).toMatchObject({ activeId: initial.activeId, conversationAccess: { readOnly: false } });
    expect(reopened.sessions.find((session: ConversationSession) => session.id === initial.activeId).draft.text).toBe('Saved draft');
  });

  it('opens a conversation read-only when its restored draft belongs to another window', async () => {
    const { app, post, runtime } = await fixture(), writer = randomUUID(), reader = randomUUID();
    const id = app.controller!.activeId;
    await post({ type: 'ready', clientId: writer });
    await post({ type: 'draft', clientId: writer, sessionId: id, text: 'Current draft' });
    const response = await post({ type: 'navigate', id, clientId: reader, requestId: 1, deferConflictingDrafts: true,
      updates: [{ id, draft: { text: 'Unsynced local draft', attachments: [{ id: 'no-longer-available' }] } }] });
    expect(response.status).toBe(200);
    expect((await response.json()).messages).toMatchObject([
      { activeId: id, conversationAccess: { readOnly: true, canTakeOver: true } },
      { type: 'navigated', activeId: id, deferredDraftIds: [id] },
    ]);
    expect(app.controller!.current.draft?.text).toBe('Current draft');
    expect(runtime.readFile).not.toHaveBeenCalled();
  });

  it('keeps the newest navigation even when an older save finishes last', async () => {
    const { app, post } = await fixture(), clientId = randomUUID(), first = app.controller!.activeId, next = randomUUID();
    const navigate = (id: string, requestId: number, updates: object[] = []) => post({ type: 'navigate', clientId, requestId, id, updates });
    await navigate(next, 1, [{ id: next, create: true, draft: { text: '', attachments: [] } }]);
    let entered!: () => void, resume!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { resume = resolve; });
    const original = app.controller!.navigate.bind(app.controller!);
    vi.spyOn(app.controller!, 'navigate').mockImplementationOnce(async (...args) => { await original(...args); entered(); await gate; });
    const older = navigate(first, 2);
    try { await started; expect((await navigate(next, 3)).status).toBe(200); }
    finally { resume(); }
    expect((await (await older).json()).messages[0].activeId).toBe(next);
    expect((await (await post({ type: 'ready', clientId })).json()).messages[0].activeId).toBe(next);
  });

  it('does not transfer the writer twice for clicks on the same ownership notice', async () => {
    const { app, post } = await fixture(), sessionId = app.controller!.activeId;
    const ready = async (clientId: string) => (await (await post({ type: 'ready', clientId })).json()).messages[0];
    const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
    await ready(a);
    const access = (await ready(b)).conversationAccess; await ready(c);
    const take = (clientId: string) => post({ type: 'conversation-takeover', clientId, sessionId, writerVersion: access.writerVersion, requestId: randomUUID() });
    expect((await take(b)).status).toBe(200);
    expect((await take(c)).ok).toBe(false);
    expect((await ready(b)).conversationAccess.readOnly).toBe(false);
    expect((await ready(c)).conversationAccess.readOnly).toBe(true);
  });

  it('moves a running conversation to the new window without restarting it or admitting writes from the old window', async () => {
    const { app, cookie, post, runtime } = await fixture();
    const original = crypto.randomUUID(), replacement = crypto.randomUUID(), sessionId = app.controller!.activeId;
    const ready = async (clientId: string) => (await (await post({ type: 'ready', clientId })).json()).messages[0];
    const connections = [new AbortController(), new AbortController()];
    let finish: ((report: Report) => void) | undefined;
    vi.mocked(runtime.run).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    try {
      for (const [index, clientId] of [original, replacement].entries()) {
        const stream = await fetch(`${app.origin}/api/events?clientId=${clientId}&conversationPage=1`, { headers: { Cookie: cookie }, signal: connections[index]!.signal });
        expect(stream.status).toBe(200);
      }
      expect((await post({ type: 'send', clientId: original, sessionId, text: 'Keep this turn running', params: {}, attachments: [] })).status).toBe(200);
      const access = (await ready(replacement)).conversationAccess;
      expect(access).toMatchObject({ readOnly: true, canTakeOver: true, writerVersion: expect.any(String) });
      expect((await post({ type: 'conversation-takeover', clientId: replacement, sessionId: randomUUID() })).status).toBe(400);
      const requestId = randomUUID();
      const takeover = await post({ type: 'conversation-takeover', clientId: replacement, sessionId, requestId, writerVersion: access.writerVersion });
      expect(takeover.status).toBe(200);
      expect((await takeover.json()).messages).toMatchObject([
        { activeId: sessionId, running: true, conversationAccess: { readOnly: false } },
        { type: 'conversation-taken-over', sessionId, requestId },
      ]);
      expect((await ready(original)).conversationAccess).toMatchObject({ readOnly: true });
      expect((await post({ type: 'draft', clientId: original, sessionId, text: 'Old window must not write' })).status).toBe(400);
      expect(runtime.cancel).not.toHaveBeenCalled(); expect(runtime.cancelConversation).not.toHaveBeenCalled();
      expect(runtime.run).toHaveBeenCalledOnce();
      finish!({ status: 'success' }); await app.controller!.idle();
      expect((await post({ type: 'send', clientId: replacement, sessionId, text: 'Next turn here', params: {}, attachments: [] })).status).toBe(200);
      await app.controller!.idle();
      expect(runtime.run).toHaveBeenCalledTimes(2);
    } finally {
      for (const connection of connections) connection.abort();
      finish?.({ status: 'failed' });
      await app.controller!.idle();
    }
  });

  it('removes deployment and credential environment values from project workers', () => {
    const environment = sanitizeWebWorkerEnvironment({
      PATH: '/bin',
      NODE_OPTIONS: '--require ./private-hook.mjs',
      STEAMHARNESS_SERVER_ADMIN_KEY: 'project-admin',
      STEAMHARNESS_AI_SERVER_ADMIN_KEY: 'ai-admin',
      STEAMHARNESS_AI_UPSTREAM_API_KEY: 'provider-key',
      STEAMHARNESS_STUDIO_INTERNAL: '1',
      STEAMHARNESS_STUDIO_INTERNAL_MODULE: '/private/studio-internal/src/extension-layer.mjs',
      STEAMHARNESS_STUDIO_INTERNAL_SERVER_URL: 'http://127.0.0.1:7127',
      STEAMHARNESS_STUDIO_CONTROL_MCP_SERVER: '{"id":"workflow-studio"}',
      STEAMHARNESS_STUDIO_CONTROL_BRIDGE_URL: 'http://127.0.0.1:9999/studio-control',
      STEAMHARNESS_STUDIO_CONTROL_BRIDGE_TOKEN: 'capability-token',
      SUB2API_JWT_SECRET: 'sub2api-secret',
      DATABASE_URL: 'postgres://private',
      GOOGLE_APPLICATION_CREDENTIALS: '/private/gcp.json',
      CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: '/private/gcloud.json',
      AWS_SHARED_CREDENTIALS_FILE: '/private/aws-credentials',
      AWS_CONFIG_FILE: '/private/aws-config',
      DOCKER_CONFIG: '/private/docker',
      KUBECONFIG: '/private/kubeconfig',
      SSH_AUTH_SOCK: '/private/ssh-agent.sock',
      STEAMHARNESS_RUNTIME_LOCALE: 'zh-CN',
    });
    expect(environment).toEqual({ PATH: '/bin', STEAMHARNESS_RUNTIME_LOCALE: 'zh-CN',
      STEAMHARNESS_STUDIO_CONTROL_MCP_SERVER: '{"id":"workflow-studio"}',
      STEAMHARNESS_STUDIO_CONTROL_BRIDGE_URL: 'http://127.0.0.1:9999/studio-control',
      STEAMHARNESS_STUDIO_CONTROL_BRIDGE_TOKEN: 'capability-token' });
  });

  it('routes Trace controls to an explicitly selected historical session and rejects a replaced owner', async () => {
    const { app, post } = await fixture();
    const root = app.controller!.current;
    const childId = crypto.randomUUID();
    root.agent = { version: 1, ownerId: 'owner', revision: 1, conversationId: 1, foreground: false, backgroundCount: 0, epoch: 0,
      configuration: { version: 0, provider: 'fixture', model: 'test', effort: 'off' }, prompt: { hash: 'digest', version: 1 }, plan: { version: 0, items: [] },
      conversations: [{ id: 1, title: 'Main', background: false }, { id: 2, title: 'Child', background: true }],
      tasks: [], history: [], turns: [], receipts: [], records: [], contexts: [], usage: [] };
    app.controller!.sessions.push({ ...root, id: childId, agentOwnerId: root.id, agentConversationId: 2 });
    const control = vi.spyOn(app.controller, 'agentCommand').mockResolvedValue({ requestId: 'trace-command', status: 'accepted', conversationId: 2 });
    const open = vi.spyOn(app.controller, 'openAgentConversation').mockResolvedValue(root.id);
    const request = { type: 'agent-command', sessionId: childId, agentOwner: 'owner', command: { type: 'compact', requestId: 'trace-command', targetId: 2 } };
    const response = await post(request);
    expect(response.status, await response.text()).toBe(200);
    expect(control).toHaveBeenCalledWith(childId, request.command);
    expect((await post({ ...request, agentOwner: 'previous-owner' })).status).toBe(400);
    expect(control).toHaveBeenCalledOnce();
    const opened = await post({ type: 'agent-open', sessionId: childId, agentOwner: 'owner', conversationId: 1, requestId: 'open-from-child' });
    expect(opened.status).toBe(200);
    expect((await opened.json()).messages).toContainEqual({ type: 'agent-opened', sessionId: root.id, sourceSessionId: childId, projectUri: app.project.uri, requestId: 'open-from-child' });
    expect(open).toHaveBeenCalledWith(childId, 1);
    expect((await post({ type: 'agent-open', sessionId: childId, agentOwner: 'previous-owner', conversationId: 1 })).status).toBe(400);
    expect(open).toHaveBeenCalledOnce(); expect(app.controller!.current.id).toBe(root.id);
  });
  it('confirms an optimistic send by request identity without clearing a draft typed during slow parameter resolution', async () => {
    const { app, post, runtime } = await fixture();
    const sessionId = app.controller!.current.id, requestId = crypto.randomUUID();
    let resolve!: (value: { params: {} }) => void;
    vi.mocked(runtime.resolveParams).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const message = { type: 'send', sessionId, requestId, text: 'First message', params: {}, attachments: [], preserveDraft: true };
    const sending = post(message);
    await vi.waitFor(() => expect(runtime.resolveParams).toHaveBeenCalledOnce());
    expect((await post({ type: 'navigate', clientId: crypto.randomUUID(), requestId: 1, id: sessionId,
      updates: [{ id: sessionId, draft: { text: 'Next draft', attachments: [] } }] })).status).toBe(200);
    resolve({ params: {} });
    const response = await sending;
    expect(response.status).toBe(200);
    const replies = (await response.json()).messages;
    expect(replies.find((reply: any) => reply.type === 'sent')).toMatchObject({ sessionId, projectUri: app.project.uri, requestId });
    const snapshot = replies.find((reply: any) => reply.type === 'state');
    expect(snapshot.sessions[0].draft.text).toBe('Next draft');
    expect(snapshot.sessions[0].messages[1].id).toBe(requestId);
    await app.controller!.idle();
    expect((await post(message)).status).toBe(200);
    await app.controller!.idle();
    expect(runtime.run).toHaveBeenCalledOnce();
    expect(app.controller!.current.draft?.text).toBe('Next draft');
  });

  it.each(['stop', 'cancel'])('handles %s for the requested session while another mutation is stalled', async type => {
    const { app, post } = await fixture();
    const target = app.controller!.current;
    target.messages.push({ id: 'answer', role: 'assistant', content: 'Working', status: 'running' });
    await app.controller!.create();
    expect(app.controller!.current.id).not.toBe(target.id);
    let release!: () => void;
    const draft = vi.spyOn(app.controller, 'updateDraft').mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const stalled = post({ type: 'draft', sessionId: target.id, text: 'Saved draft', attachments: [] });
    const stop = vi.spyOn(app.controller, 'stop').mockResolvedValue();
    const command = vi.spyOn(app.controller, 'agentCommand').mockImplementation(async (_id, message) => ({ requestId: message.requestId, status: 'accepted', conversationId: 1 }));
    let queued: Promise<Response> | undefined;
    try {
      await vi.waitFor(() => expect(draft).toHaveBeenCalledOnce());
      queued = post({ type: 'agent-command', sessionId: target.id, command: { type: 'compact', requestId: 'compact' } });
      const requestId = crypto.randomUUID();
      const response = await post({ type: type === 'cancel' ? 'agent-command' : 'stop', sessionId: target.id, requestId,
        ...(type === 'cancel' ? { command: { type: 'cancel', scope: 'foreground', requestId } } : {}) });
      expect(response.status).toBe(200);
      const replies = (await response.json()).messages;
      expect(replies).toContainEqual(expect.objectContaining({ type: type === 'cancel' ? 'agent-receipt' : 'stopped', projectUri: app.project.uri, sessionId: target.id, requestId }));
      expect(replies.some((reply: any) => reply.type === 'state')).toBe(true);
      if (type === 'cancel') expect(command).toHaveBeenCalledWith(target.id, { type: 'cancel', scope: 'foreground', requestId });
      else expect(stop).toHaveBeenCalledWith(target);
      expect(command.mock.calls.some(([, message]) => message.type === 'compact')).toBe(false);
    } finally {
      release?.(); await stalled; await queued;
    }
    expect(command.mock.calls.some(([, message]) => message.type === 'compact')).toBe(true);
  });

  it('rejects a delayed stop after the session starts a different run', async () => {
    const { app, post } = await fixture();
    const target = app.controller!.current;
    target.activeRunId = 'new-run';
    const stop = vi.spyOn(app.controller, 'stop').mockResolvedValue();
    expect((await post({ type: 'stop', sessionId: target.id, runId: 'old-run' })).status).toBe(400);
    expect(stop).not.toHaveBeenCalled();
    expect((await post({ type: 'stop', sessionId: target.id, runId: 'new-run' })).status).toBe(200);
    expect(stop).toHaveBeenCalledWith(target);
  });

  it('reports pending access when navigating from a populated conversation to an unclaimed blank conversation', async () => {
    const { app, directory, post } = await fixture();
    const clientId = crypto.randomUUID(), original = app.controller!.activeId;
    await post({ type: 'ready', clientId });
    await post({ type: 'send', clientId, sessionId: original, text: 'Previous conversation', params: {}, attachments: [] });
    await app.controller!.idle();
    const blank: ConversationSession = { id: crypto.randomUUID(), title: 'New conversation', createdAt: 1, updatedAt: 1, messages: [], draft: { text: '', attachments: [] } };
    await seedTestSessions(testDataDirectory(directory), [blank], false);
    const persistence = temporaryRuntimePersistence(testDataDirectory(directory));
    const acquire = persistence.acquire.bind(persistence);
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    vi.spyOn(persistence, 'acquire').mockImplementation(async (scope, onLost) => {
      if (scope === blank.id) await gate;
      return acquire(scope, onLost);
    });
    try {
      await post({ type: 'ready', clientId });
      const response = await post({ type: 'navigate', clientId, requestId: 1, id: blank.id,
        updates: [{ id: original, draft: { text: '', attachments: [] } }] });
      expect(response.status).toBe(200);
      const state = (await response.json()).messages.find((message: any) => message.type === 'state');
      expect(state).toMatchObject({ activeId: blank.id, conversationAccess: { readOnly: true, reason: 'pending' } });
      expect(state.sessions.find((session: ConversationSession) => session.id === blank.id).messages).toEqual([]);
      expect(state.sessions.find((session: ConversationSession) => session.id === original).messages[0].content).toBe('Previous conversation');
    } finally { finish(); }
    const ready = await post({ type: 'ready', clientId });
    expect((await ready.json()).messages.find((message: any) => message.type === 'state'))
      .toMatchObject({ activeId: blank.id, conversationAccess: { readOnly: false } });
  });

  it('keeps page selections independent and routes sends to their explicit conversations', async () => {
    const { app, cookie, post, runtime } = await fixture();
    const firstClient = crypto.randomUUID(), secondClient = crypto.randomUUID();
    const ready = async (clientId: string) => (await (await post({ type: 'ready', clientId })).json()).messages.find((reply: any) => reply.type === 'state');
    const initial = await ready(firstClient), first = initial.activeId, second = crypto.randomUUID();
    expect((await post({ type: 'navigate', clientId: secondClient, requestId: 1, id: second,
      updates: [{ id: second, create: true, draft: { text: 'Second draft', attachments: [] } }] })).status).toBe(200);
    expect((await ready(firstClient)).activeId).toBe(first);
    expect((await ready(secondClient)).activeId).toBe(second);
    expect((await ready(crypto.randomUUID())).activeId).toBe(second);
    for (const [clientId, sessionId, text] of [[firstClient, first, 'First page'], [secondClient, second, 'Second page']]) {
      expect((await post({ type: 'send', clientId, sessionId, text, params: {}, attachments: [] })).status).toBe(200);
    }
    await vi.waitFor(() => expect(runtime.run).toHaveBeenCalledTimes(2));
    expect(vi.mocked(runtime.run).mock.calls.map(([request]) => request.conversationId)).toEqual([first, second]);
    for (const [clientId, selected] of [[firstClient, first], [secondClient, second]]) {
      const events = await fetch(`${app.origin}/api/events?clientId=${clientId}`, { headers: { Cookie: cookie } });
      const state = await initialState(events);
      expect(state.activeId).toBe(selected);
      expect(state.sessions.find((session: any) => session.id === first).messages[0].content).toBe('First page');
      expect(state.sessions.find((session: any) => session.id === second).messages[0].content).toBe('Second page');
    }
  });

  it('creates a new tool conversation while the original is running and preserves its selection and draft', async () => {
    const { app, post, runtime } = await fixture();
    const firstClient = crypto.randomUUID(), secondClient = crypto.randomUUID(), original = app.controller!.current;
    let finish!: (report: Report) => void;
    vi.mocked(runtime.run).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const ready = async (clientId: string) => (await (await post({ type: 'ready', clientId })).json()).messages.find((reply: any) => reply.type === 'state');
    await ready(firstClient);
    expect((await post({ type: 'send', clientId: firstClient, sessionId: original.id, text: 'Keep running', params: {}, attachments: [] })).status).toBe(200);
    try {
      await vi.waitFor(() => expect(runtime.run).toHaveBeenCalledOnce());
      expect((await post({ type: 'navigate', clientId: firstClient, requestId: 1, id: original.id,
        updates: [{ id: original.id, draft: { text: 'Original next turn', attachments: [] } }] })).status).toBe(200);
      const id = crypto.randomUUID(), request = { type: 'navigate', clientId: secondClient, requestId: 1, id,
        updates: [{ id, create: true, draft: { text: '', attachments: [] } }] };
      expect((await post(request)).status).toBe(200); expect((await post(request)).status).toBe(200);
      const second = await ready(secondClient), first = await ready(firstClient);
      expect(second.activeId).toBe(id); expect(second.running).toBe(false);
      expect(second.sessions.find((session: any) => session.id === id)).toMatchObject({ messages: [], draft: { text: '', attachments: [] } });
      expect(first.activeId).toBe(original.id); expect(first.running).toBe(true);
      expect(first.sessions.find((session: any) => session.id === original.id).draft.text).toBe('Original next turn');
      expect(app.controller!.sessions.filter(session => session.id === id)).toHaveLength(1);
      expect(runtime.cancel).not.toHaveBeenCalled(); expect(runtime.cancelConversation).not.toHaveBeenCalled();
    } finally { finish?.({ status: 'success', runId: original.activeRunId } as Report); await app.controller!.idle(); }
  });

  it.each(['queue-promote', 'queue-remove'] as const)('acknowledges %s only after completion and binds it to the original conversation', async type => {
    const { app, post } = await fixture();
    const original = app.controller!.current;
    await app.controller!.recordCommand('fixture', 'Original conversation');
    await app.controller!.create();
    const selected = app.controller!.current;
    let finish!: () => void;
    const method = type === 'queue-promote' ? 'promoteQueued' : 'removeQueued';
    const operation = vi.spyOn(app.controller, method).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const requestId = crypto.randomUUID();
    let completed = false;
    const pending = post({ type, sessionId: original.id, id: 'queued', requestId }).then(response => { completed = true; return response; });
    await vi.waitFor(() => expect(operation).toHaveBeenCalledOnce());
    expect(operation).toHaveBeenCalledWith('queued', original, requestId); expect(completed).toBe(false);
    finish();
    const response = await pending; expect(response.status).toBe(200);
    const { messages } = await response.json();
    expect(messages).toContainEqual({ type: 'queue-updated', projectUri: app.controller!.project.uri, sessionId: original.id, requestId, id: 'queued' });
    expect(messages.find((reply: any) => reply.type === 'state').activeId).toBe(selected.id);
    expect((await post({ type, sessionId: original.id, id: 'queued', requestId: 'invalid' })).status).toBe(400);
    expect(operation).toHaveBeenCalledOnce();
    operation.mockResolvedValue(undefined);
    expect((await post({ type, sessionId: original.id, id: 'queued' })).status).toBe(200);
    expect(operation).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('restores the last selected conversation after reopening (older conversation=%s)', async older => {
    const { directory, app, post, runtime } = await fixture();
    const clientId = crypto.randomUUID(), first = app.controller!.activeId, second = crypto.randomUUID();
    expect((await post({ type: 'send', clientId, sessionId: first, text: 'First run', params: {}, attachments: [] })).status).toBe(200);
    await app.controller!.idle();
    expect((await post({ type: 'navigate', clientId, requestId: 1, id: second,
      updates: [{ id: second, create: true, draft: { text: 'Second draft', attachments: [] } }] })).status).toBe(200);
    expect((await post({ type: 'send', clientId, sessionId: second, text: 'Last run', params: {}, attachments: [] })).status).toBe(200);
    await app.controller!.idle();
    if (older) {
      expect((await post({ type: 'navigate', clientId, requestId: 2, id: first, updates: [] })).status).toBe(200);
      expect((await post({ type: 'navigate', clientId, requestId: 1, id: second, updates: [] })).status).toBe(200);
    }
    await app.close();
    const next = await startWebServer({ projectDir: directory, dataDir: path.join(testDataDirectory(directory)), runtime }); services.push(next);
    expect(next.controller!.activeId).toBe(older ? first : second);
    expect(next.controller!.current.messages[0].content).toBe(older ? 'First run' : 'Last run');
    expect(runtime.run).toHaveBeenCalledTimes(2);
  });

  it.each(['stale', 'missing', 'deleted'] as const)('opens the most recently active conversation from Server history with a %s selection', async selection => {
    const { directory, app, runtime } = await fixture();
    const template = app.controller!.current;
    await app.close();
    const sessions = [10, 20, 50, 30, 40].map((updatedAt, index) => ({
      ...template, id: crypto.randomUUID(), title: `Conversation ${index + 1}`, createdAt: index + 1, updatedAt,
      messages: [{ role: 'user', content: `Message ${index + 1}`, createdAt: updatedAt }],
    }));
    const key = path.join('projects', app.project.id, 'entries', app.project.entryId);
    const historyPath = path.join(testDataDirectory(directory), key, 'conversations.json');
    await seedTestSessions(path.join(testDataDirectory(directory)), sessions as ConversationSession[]);
    const backend = temporaryRuntimePersistence(path.join(testDataDirectory(directory)));
    const metadata = (await backend.list('workflow')).find(record => record.key === 'conversation-selection');
    if (metadata) { const lease = await backend.acquire(metadata.scope); try { await lease.write({ ...metadata, state: selection === 'missing' ? {} : { activeId: selection === 'stale' ? 123 : crypto.randomUUID() } }); } finally { await lease.close(); } }
    const next = await startWebServer({ projectDir: directory, dataDir: path.join(testDataDirectory(directory)), runtime }); services.push(next);
    expect(next.controller!.activeId).toBe(sessions[2].id);
    const token = new URLSearchParams(new URL(next.url).hash.slice(1)).get('session');
    const auth = await fetch(`${next.origin}/api/session`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    const cookie = auth.headers.get('set-cookie')!.split(';')[0];
    const events = await fetch(`${next.origin}/api/events?clientId=${crypto.randomUUID()}`, { headers: { Cookie: cookie } });
    const state = await initialState(events);
    expect(state.activeId).toBe(sessions[2].id);
    expect(state.sessions).toEqual(sessions);
    await next.close();
    expect((await readTestSessions(path.join(testDataDirectory(directory))))).toMatchObject({ selectionVersion: 1, activeId: sessions[2].id });
    expect(runtime.run).not.toHaveBeenCalled();
  });

  it.each(['new', 'select'])('updates a pinned page selection for legacy %s requests', async type => {
    const { app, post } = await fixture();
    const clientId = crypto.randomUUID(), first = app.controller!.activeId;
    await post({ type: 'ready', clientId });
    await app.controller!.recordCommand('fixture', 'First conversation');
    await app.controller!.create();
    const id = app.controller!.activeId;
    await app.controller!.recordCommand('fixture', 'Second conversation');
    await app.controller!.select(first);
    const changed = await post({ type, clientId, id });
    expect(changed.status, await changed.text()).toBe(200);
    const response = await (await post({ type: 'ready', clientId })).json();
    const selected = response.messages.find((reply: any) => reply.type === 'state').activeId;
    expect(selected).toBe(app.controller!.activeId);
    expect(selected).not.toBe(first);
    if (type === 'select') expect(selected).toBe(id);
  });

  it.each([
    ['bot', 'workflow-ui'], ['workflow', 'workflow-workspace'], ['kanban', 'kanban-workspace'],
  ] as const)('serves the shared theme after the %s page styles, including resource previews', async (projectType, ui) => {
    const { app } = await fixture(undefined, undefined, projectType);
    for (const [pathname, stylesheet] of [['/', ui], [`/resource/${crypto.randomUUID()}`, 'resource-preview']]) {
      const response = await fetch(`${app.origin}${pathname}`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-security-policy')?.split(';').map(directive => directive.trim()).find(directive => directive.startsWith('font-src'))).toBe("font-src 'self' data:");
      const imagePolicy = response.headers.get('content-security-policy')?.split(';').find(directive => directive.trim().startsWith('img-src'));
      expect(imagePolicy?.split(/\s+/)).toContain('blob:');
      const html = await response.text();
      expect(html).toContain(`<link rel="stylesheet" href="/assets/${stylesheet}.css"><link rel="stylesheet" href="/assets/theme.css">`);
    }
    const theme = await fetch(`${app.origin}/assets/theme.css`);
    expect(theme.status).toBe(200);
    expect(theme.headers.get('content-type')).toBe('text/css');
    expect(await theme.text()).toBe(await readFile(fileURLToPath(new URL('../web/theme.css', import.meta.url)), 'utf8'));
  });

  it.each(['en', 'zh-CN'] as const)('serves the %s UI language from the CLI invocation', async language => {
    initI18n({ preference: language });
    try {
      const { app } = await fixture();
      expect(await fetch(app.origin).then(response => response.text())).toContain(`<html lang="${language}"`);
    } finally { initI18n({ preference: 'zh-CN' }); }
  });
  it('parses host options and rejects invalid ports, themes and flags', () => {
    expect(parseWebArgs(['.', '--port', '0', '--no-open', '--json', '--theme', 'dark'])).toMatchObject({ port: 0, open: false, json: true, theme: 'dark' });
    for (const argv of [['--port', '-1'], ['--port', '65536'], ['--port', '1.5'], ['--theme', 'purple'], ['--port'], ['--host', '0.0.0.0'], ['one', 'two']]) { expect(() => parseWebArgs(argv)).toThrow(); }
    expect(parseWebArgs(['--inspect', '--json'])).toMatchObject({ inspect: true });
    expect(parseWebArgs(['--host-stdio'])).toMatchObject({ hostStdio: true });
  });

  it('validates the private host configuration and assistant workspace', () => {
    expect(parseHostConfiguration({ type: 'configure', surface: 'editor', connection: null })).toMatchObject({ surface: 'editor', connection: undefined, systemAiConnection: undefined, platform: false });
    expect(parseHostConnection({ serverUrl: 'https://steamharness.test/', accessToken: 'host-token' })).toEqual({ serverUrl: 'https://steamharness.test', accessToken: 'host-token' });
    for (const connection of [{ serverUrl: 'file:///tmp', accessToken: 'token' }, { serverUrl: 'https://user:password@steamharness.test', accessToken: 'token' }, { serverUrl: 'https://steamharness.test', accessToken: '' }]) { expect(() => parseHostConnection(connection)).toThrow(); }
    const aiConnection = { serverUrl: 'https://steamharness.test', accessToken: 'host-token', aiServerUrl: 'https://ai.workflow.test', aiAccessToken: 'ai-token' };
    // Editor surfaces also receive the host's system-AI connection: a project
    // that asks for host LLM credentials must be able to run in the editor.
    const connection = { serverUrl: aiConnection.serverUrl, accessToken: aiConnection.accessToken };
    const systemAiConnection = { serverUrl: aiConnection.aiServerUrl, accessToken: aiConnection.aiAccessToken };
    expect(parseHostConfiguration({ type: 'configure', surface: 'editor', connection: aiConnection })).toMatchObject({ connection, systemAiConnection });
    expect(parseHostConfiguration({ type: 'configure', surface: 'editor', connection, systemAiConnection })).toMatchObject({ connection, systemAiConnection });
    expect(parseHostAuthentication({ connection, systemAiConnection })).toEqual({ project: connection, ai: systemAiConnection });
    expect(parseHostAuthentication({ connection, systemAiConnection: null })).toEqual({ project: connection, ai: undefined });
    expect(parseHostAuthentication({ connection: null, systemAiConnection: null })).toEqual({ project: undefined, ai: undefined });
    expect(parseHostAuthentication({ connection: null, systemAiConnection })).toEqual({ project: undefined, ai: systemAiConnection });
    expect(() => parseHostAuthentication({ connection: aiConnection, systemAiConnection })).toThrow('Duplicate');
    for (const ai of [{ serverUrl: 'file:///tmp', accessToken: 'token' }, { serverUrl: 'https://user:password@ai.test', accessToken: 'token' },
      { serverUrl: 'https://ai.test?secret', accessToken: 'token' }, { serverUrl: systemAiConnection.serverUrl }, { accessToken: 'token' },
      { ...systemAiConnection, accessToken: '' }, { ...systemAiConnection, accessToken: 'x'.repeat(16_385) }]) {
      expect(() => parseHostAuthentication({ connection, systemAiConnection: ai })).toThrow();
    }
    expect(parseHostConfiguration({ type: 'configure', surface: 'assistant', connection: aiConnection,
      assistant: { workdir: '/tmp/workflow-assistant', roots: [{ uri: 'file:///tmp/workflow-assistant', folderPath: '/tmp/workflow-assistant', name: 'Assistant' }] },
      assistantProjectDir: '/tmp/workflow-assistant' })).toMatchObject({ connection, systemAiConnection });
    expect(() => parseHostConfiguration({ type: 'configure', surface: 'unknown' })).toThrow();
    expect(() => parseHostConfiguration({ type: 'configure', surface: 'assistant', assistant: { workdir: 'relative', roots: [] } })).toThrow();
  });

  it('supports embedded sessions without cookies and limits query credentials to read endpoints', async () => {
    const { app } = await fixture();
    const token = new URLSearchParams(new URL(app.url).hash.slice(1)).get('session')!;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    expect((await fetch(`${app.origin}/api/session`, { headers })).status).toBe(200);
    for (const method of ['GET', 'POST']) {
      expect((await fetch(`${app.origin}/api/memory`, { method, headers })).status).toBe(404);
    }
    const created = await fetch(`${app.origin}/api/message`, { method: 'POST', headers, body: JSON.stringify({ type: 'new' }) });
    expect(created.status, await created.text()).toBe(200);
    const events = await fetch(`${app.origin}/api/events?session=${token}`);
    expect(events.status).toBe(200);
    const reader = events.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('"type":"state"'); await reader.cancel();
    expect((await fetch(`${app.origin}/api/message?session=${token}`, { method: 'POST', body: '{"type":"new"}' })).status).toBe(401);
    expect((await fetch(`${app.origin}/api/session?session=${token}`)).status).toBe(401);
  });

  it('reads project runtime dependency metadata on demand without running or installing the project', async () => {
    const { app, directory, runtime, cookie } = await fixture();
    const route = `${app.origin}/api/project-runtime-dependencies`;
    expect((await fetch(route)).status).toBe(401);
    const pkgFile = path.join(directory, 'package.json');
    const pkg = JSON.parse(await readFile(pkgFile, 'utf8'));
    await writeFile(pkgFile, JSON.stringify({ ...pkg, dependencies: { steamharness: '0.2.9' }, devDependencies: { '@steamharness/cli': 'file:./vendor/steamharness/steamharness-cli.tgz' } }));
    const sharedModules = path.join(directory, 'shared-runtime', 'node_modules');
    await mkdir(path.join(sharedModules, 'steamharness'), { recursive: true });
    await writeFile(path.join(sharedModules, 'steamharness', 'package.json'), JSON.stringify({ name: 'steamharness', version: '0.2.9' }));
    await symlink(sharedModules, path.join(directory, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    const response = await fetch(route, { headers: { Cookie: cookie } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ dependencies: [
      { name: 'steamharness', source: 'npm', requested: '0.2.9', installed: '0.2.9', linked: true },
      { name: '@steamharness/cli', source: 'vendor', archive: { error: 'missing' } },
    ] });
    expect(runtime.run).not.toHaveBeenCalled();
  });

  it('supports a forwarded loopback port for embedded pages while rejecting foreign origins', async () => {
    const { app } = await fixture({ surface: 'editor' });
    const sockets = new Set<Socket>();
    const proxy = createProxy(socket => {
      const target = connectSocket(Number(new URL(app.origin).port), '127.0.0.1');
      for (const entry of [socket, target]) { sockets.add(entry); entry.on('close', () => sockets.delete(entry)); }
      socket.on('error', () => target.destroy()); target.on('error', () => socket.destroy());
      socket.pipe(target).pipe(socket);
    });
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const token = new URL(app.url).hash.slice('#session='.length);
    try {
      const headers = { Authorization: `Bearer ${token}`, Origin: origin, 'Content-Type': 'application/json' };
      expect((await fetch(`${origin}/api/session`, { method: 'POST', headers })).status).toBe(200);
      const created = await fetch(`${origin}/api/message`, { method: 'POST', headers, body: JSON.stringify({ type: 'new' }) });
      expect(created.status, await created.text()).toBe(200);
      const events = await fetch(`${origin}/api/events?session=${token}`, { headers: { Origin: origin } });
      expect(events.status).toBe(200);
      const reader = events.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('"type":"state"'); await reader.cancel();
      expect((await fetch(`${origin}/api/message`, { method: 'POST', headers: { ...headers, Origin: 'https://example.com' }, body: JSON.stringify({ type: 'new' }) })).status).toBe(403);
    } finally { for (const socket of sockets) { socket.destroy(); } await new Promise<void>(resolve => proxy.close(() => resolve())); }
  });

  it('sends observable SSE heartbeats while the project is idle', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { app, cookie } = await fixture();
    const response = await fetch(`${app.origin}/api/events`, { headers: { Cookie: cookie } });
    const reader = response.body!.getReader();
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('"type":"state"');
      const next = (async () => {
        let frames = '';
        while (!frames.includes('event: heartbeat\ndata: {}\n\n')) {
          const frame = await reader.read();
          if (frame.done) throw new Error('Event stream closed before its heartbeat.');
          frames += new TextDecoder().decode(frame.value);
        }
        return frames;
      })();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await next).toContain('event: heartbeat\ndata: {}\n\n');
    } finally { await reader.cancel(); }
  });

  it('injects and clears host login without writing host credentials to CLI configuration', async () => {
    const { app, cookie, post } = await fixture({ surface: 'editor', platform: true });
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
      if (!String(input).startsWith('https://steamharness.test')) { return realFetch(input, options); }
      expect(new Headers(options?.headers).get('Authorization')).toBe('Bearer private-host-token');
      return new Response(JSON.stringify({ errCode: 0, data: { profile: { userId: 'host', email: 'host@example.com', displayName: 'Host user', secret: 'non-public-profile-field' } } }));
    });
    await app.setHostConnection({ serverUrl: 'https://steamharness.test', accessToken: 'private-host-token' });
    expect(await readCliAuthConfig()).toEqual({ serverUrl: '', apiKey: '' });
    const state = async () => {
      const events = await fetch(`${app.origin}/api/events`, { headers: { Cookie: cookie } }); const reader = events.body!.getReader();
      const result = new TextDecoder().decode((await reader.read()).value); await reader.cancel(); return result;
    };
    expect(await state()).toContain('"status":"authenticated"');
    expect(await state()).not.toContain('private-host-token');
    expect(await state()).not.toContain('non-public-profile-field');
    expect((await post({ type: 'verify' })).status).toBe(200);
    await app.setHostConnection(undefined);
    expect(await state()).toContain('"status":"signed-out"');
    expect(await readCliAuthConfig()).toEqual({ serverUrl: '', apiKey: '' });
  });

  it.each(['cache', 'environment'])('keeps a signed-out host authoritative over %s credentials', async source => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const realFetch = globalThis.fetch;
    const verify = vi.fn(async () => new Response(JSON.stringify({ errCode: 0, data: {
      profile: { userId: 'host', email: 'host@example.com', displayName: 'Host user' },
    } })));
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, options) => registeredProject(input) ?? (String(input).startsWith('https://steamharness.test') ? verify() : realFetch(input, options)));
    const saved = { serverUrl: 'https://steamharness.test', apiKey: 'cached-cli-token', user: { userId: 'cached', email: 'cached@example.com', displayName: 'Cached user' } };
    const { app, cookie, post } = await fixture({ surface: 'editor', platform: true }, async () => {
      await writeCliAuthConfig(saved);
      vi.stubEnv('STEAMHARNESS_SERVER_URL', source === 'environment' ? saved.serverUrl : undefined);
      vi.stubEnv('STEAMHARNESS_SERVER_ADMIN_KEY', source === 'environment' ? 'environment-token' : undefined);
    });
    expect(await accountState(app, cookie)).toMatchObject({ status: 'signed-out' });
    expect(await accountState(app, cookie)).not.toHaveProperty('user');
    expect((await post({ type: 'verify' })).status).toBe(200);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(verify).not.toHaveBeenCalled();
    expect(await readCliAuthConfig()).toEqual(saved);

    await app.setHostConnection({ serverUrl: saved.serverUrl, accessToken: 'host-token' });
    expect(await accountState(app, cookie)).toMatchObject({ status: 'authenticated', user: { displayName: 'Host user' } });
    await app.setHostConnection(undefined);
    expect((await post({ type: 'verify' })).status).toBe(200);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await accountState(app, cookie)).toMatchObject({ status: 'signed-out' });
    expect(await accountState(app, cookie)).not.toHaveProperty('user');
    expect(verify).toHaveBeenCalledOnce();
    expect(await readCliAuthConfig()).toEqual(saved);
  });

  it('restores cached CLI login only for standalone Web started with --online project', async () => {
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
      if (!String(input).startsWith('https://steamharness.test')) { return realFetch(input, options); }
      expect(new Headers(options?.headers).get('Authorization')).toBe('Bearer cached-cli-token');
      return new Response(JSON.stringify({ errCode: 0, data: { profile: { userId: 'cached', email: 'cached@example.com', displayName: 'Cached user' } } }));
    });
    const { app, cookie } = await fixture(undefined, async () => {
      vi.stubEnv('STEAMHARNESS_SERVER_URL', undefined); vi.stubEnv('STEAMHARNESS_SERVER_ADMIN_KEY', undefined);
      await writeCliAuthConfig({ serverUrl: 'https://steamharness.test', apiKey: 'cached-cli-token' });
    }, 'bot', true);
    expect(await accountState(app, cookie)).toMatchObject({ status: 'authenticated', user: { displayName: 'Cached user' } });
  });

  it('routes embedded account management to the host and refuses independent login or logout', async () => {
    const { app, cookie, post } = await fixture({ surface: 'editor', platform: true });
    const realFetch = globalThis.fetch;
    const verify = vi.fn(async () => new Response(JSON.stringify({ errCode: 0, data: { profile: { userId: 'host', email: 'host@example.com', displayName: 'Host user' } } })));
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, options) => registeredProject(input) ?? (String(input).startsWith('https://steamharness.test') ? verify() : realFetch(input, options)));
    expect(await fetch(app.origin).then(response => response.text())).toContain('data-account-host="true"');
    for (const action of [
      { type: 'login', serverUrl: 'https://steamharness.test', email: 'other@example.com', password: 'password' },
      { type: 'login', serverUrl: 'https://steamharness.test' },
      { type: 'logout' },
    ]) { expect((await post(action)).status).toBe(400); }
    expect(verify).not.toHaveBeenCalled();
    expect(await readCliAuthConfig()).toEqual({ serverUrl: '', apiKey: '' });
    await app.setHostConnection({ serverUrl: 'https://steamharness.test', accessToken: 'host-token' });
    expect((await post({ type: 'logout' })).status).toBe(400);
    expect(await accountState(app, cookie)).toMatchObject({ status: 'authenticated', user: { displayName: 'Host user' } });
  });

  it('redacts failed host verification even after the active connection is cleared', async () => {
    const { app, cookie } = await fixture({ surface: 'editor', platform: true });
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => String(input).startsWith('https://steamharness.test') ? new Response('secret-host-value') : realFetch(input, options));
    await app.setHostConnection({ serverUrl: 'https://steamharness.test', accessToken: 'secret-host-value' });
    const events = await fetch(`${app.origin}/api/events`, { headers: { Cookie: cookie } });
    const reader = events.body!.getReader(); const state = new TextDecoder().decode((await reader.read()).value); await reader.cancel();
    expect(state).toContain('"status":"error"'); expect(state).not.toContain('secret-host-value');
  });

  it.each(['host', 'environment'])('does not borrow a saved CLI expiry for an account supplied by %s', async source => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const expired = { serverUrl: 'https://old-account.test', apiKey: 'old-cli-token', expiresAt: '2000-01-01T00:00:00.000Z' };
    const realFetch = globalThis.fetch;
    let checks = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
      if (!String(input).startsWith('https://steamharness.test')) { return realFetch(input, options); }
      const registration = registeredProject(input); if (registration) return registration;
      checks++;
      expect(new Headers(options?.headers).get('Authorization')).toBe('Bearer current-token');
      return new Response(JSON.stringify({ errCode: 0, data: { profile: { userId: 'current', email: 'current@example.com', displayName: 'Current account' } } }));
    });
    const { app, cookie } = await fixture(source === 'host' ? { surface: 'editor', platform: true } : undefined, async () => {
      await writeCliAuthConfig(expired);
      if (source === 'environment') { vi.stubEnv('STEAMHARNESS_SERVER_URL', 'https://steamharness.test'); vi.stubEnv('STEAMHARNESS_SERVER_ADMIN_KEY', 'current-token'); }
    }, 'bot', source === 'environment');
    if (source === 'host') { await app.setHostConnection({ serverUrl: 'https://steamharness.test', accessToken: 'current-token' }); }
    const account = await accountState(app, cookie);
    expect(account).toMatchObject({ status: 'authenticated', user: { displayName: 'Current account' } });
    expect(account).not.toHaveProperty('expiresAt');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(checks).toBe(1);
    expect(await readCliAuthConfig()).toMatchObject({ apiKey: 'old-cli-token', expiresAt: '2000-01-01T00:00:00.000Z' });
  });

  it('does not authenticate a token when the server returns a malformed account profile', async () => {
    const { app, cookie } = await fixture({ surface: 'editor', platform: true });
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, options) => String(input).startsWith('https://steamharness.test')
      ? Promise.resolve(new Response(JSON.stringify({ errCode: 0, data: { profile: {} } }))) : realFetch(input, options));
    await app.setHostConnection({ serverUrl: 'https://steamharness.test', accessToken: 'host-token' });
    expect(await accountState(app, cookie)).toMatchObject({ status: 'error' });
  });

  it.each(['host', 'standalone'])('refreshes changed and removed profile avatars for %s without invalidating project authentication', async source => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const realFetch = globalThis.fetch;
    let profile = { userId: 'user', email: 'user@example.com', displayName: 'Original user', avatarUrl: 'data:image/png;base64,b2xk' as string | undefined };
    const verify = vi.fn(async () => Response.json({ errCode: 0, data: { profile } }));
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, options) => registeredProject(input) ?? (String(input).startsWith('https://steamharness.test') ? verify() : realFetch(input, options)));
    const { app, cookie, post } = await fixture(source === 'host' ? { surface: 'editor', platform: true, connection: { serverUrl: 'https://steamharness.test', accessToken: 'profile-token' } } : undefined, async () => {
      if (source === 'standalone') {
        vi.stubEnv('STEAMHARNESS_SERVER_URL', undefined); vi.stubEnv('STEAMHARNESS_SERVER_ADMIN_KEY', undefined);
        await writeCliAuthConfig({ serverUrl: 'https://steamharness.test', apiKey: 'profile-token' });
      }
    }, 'bot', source === 'standalone');
    const initial = await accountState(app, cookie);
    const stop = vi.spyOn(app.controller, 'stop');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(verify).toHaveBeenCalledOnce();
    expect(await accountState(app, cookie)).toEqual(initial);

    profile = { ...profile, displayName: 'Updated user', avatarUrl: 'data:image/webp;base64,bmV3' };
    expect((await post({ type: 'verify' })).ok).toBe(true);
    await vi.waitFor(async () => expect(await accountState(app, cookie)).toMatchObject({ status: 'authenticated', user: profile }));
    const refreshed = await accountState(app, cookie);
    expect(refreshed.revision).toBe(initial.revision + 1);

    profile = { ...profile, avatarUrl: undefined };
    expect((await post({ type: 'verify' })).ok).toBe(true);
    await vi.waitFor(async () => expect((await accountState(app, cookie)).user).not.toHaveProperty('avatarUrl'));
    expect(stop).not.toHaveBeenCalled();
  });

  it('stays idle until explicit verification, then drops unavailable and revoked credentials', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const realFetch = globalThis.fetch;
    let unavailable = false, revoked = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
      if (!String(input).startsWith('https://steamharness.test')) { return realFetch(input, options); }
      if (unavailable) { throw new TypeError('Temporary network failure.'); }
      if (revoked) { return Response.json({ errCode: 401 }, { status: 401 }); }
      return Response.json({ errCode: 0, data: { profile: { userId: 'user', email: 'user@example.com', displayName: 'Current user' } } });
    });
    const { app, cookie, post } = await fixture({ surface: 'editor', platform: true, connection: { serverUrl: 'https://steamharness.test', accessToken: 'profile-token' } });
    const initial = await accountState(app, cookie), stop = vi.spyOn(app.controller, 'stop');
    unavailable = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await accountState(app, cookie)).toEqual(initial);
    expect(stop).not.toHaveBeenCalled();
    expect((await post({ type: 'verify' })).ok).toBe(true);
    expect(await accountState(app, cookie)).toMatchObject({ status: 'error', error: 'Temporary network failure.' });
    expect(await accountState(app, cookie)).not.toHaveProperty('user');
    unavailable = false; revoked = true;
    expect((await post({ type: 'verify' })).ok).toBe(true);
    await vi.waitFor(async () => expect(await accountState(app, cookie)).toMatchObject({ status: 'expired' }));
    expect(stop).not.toHaveBeenCalled();
  });

  it('opens local Bot history and saves parameters while Studio is still verifying its account', async () => {
    // Studio uses the local SQLite store, not the injected in-memory backend.
    const { app, post, runtime } = await fixture({ surface: 'editor', platform: true }, undefined, 'bot', false, startLocalWebServer);
    const clientId = randomUUID(), id = app.controller!.activeId;
    await app.controller!.persist();
    await app.controller!.create(true);
    const realFetch = globalThis.fetch;
    const serverUrl = 'https://studio-account.test';
    let finish!: (value: Response) => void, startCheck!: () => void;
    const verify = new Promise<Response>(resolve => { finish = resolve; });
    const started = new Promise<void>(resolve => { startCheck = resolve; });
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, options) => {
      if (String(input) !== `${serverUrl}/api/auth/me`) return realFetch(input, options);
      startCheck(); return verify;
    });
    const checking = app.setHostConnection({ serverUrl, accessToken: 'studio-token' });
    try {
      await started;
      const draft = { text: 'Unsent draft', attachments: [] };
      const navigation = await post({ type: 'navigate', clientId, id, requestId: 1, updates: [{ id, draft }] });
      expect(await navigation.json()).toMatchObject({ messages: [
        { type: 'state', activeId: id, runtimeStorage: { ready: true }, account: { status: 'checking' } },
        { type: 'navigated', activeId: id },
      ] });
      const params = await post({ type: 'resolve', clientId, sessionId: id, requestId: 2, params: { model: 'local' } });
      expect((await params.json()).messages[0]).toMatchObject({ type: 'params', params: expect.any(Object) });
      expect(runtime.run).not.toHaveBeenCalled();
    } finally {
      finish(Response.json({ errCode: 0, data: { profile: { userId: 'host', email: null, displayName: 'Studio' } } }));
      await checking;
    }
    const ready = await (await post({ type: 'ready', clientId })).json();
    expect(ready.messages[0]).toMatchObject({ activeId: id, runtimeStorage: { ready: true }, account: { status: 'authenticated' } });
    expect(app.controller!.current.draft?.text).toBe('Unsent draft');
    expect((await post({ type: 'send', clientId, sessionId: id, text: 'Continue', params: {}, attachments: [] })).ok).toBe(true);
    await app.controller!.idle();
    expect(runtime.run).toHaveBeenCalledOnce();
  });

  it('waits for the local history reload and keeps navigation usable after a failed Studio check', async () => {
    const { app, post } = await fixture({ surface: 'editor', platform: true }, undefined, 'bot', false, startLocalWebServer);
    const clientId = randomUUID(), id = app.controller!.activeId;
    await app.controller!.persist();
    await app.controller!.create(true);
    const realFetch = globalThis.fetch, read = ConversationHistory.prototype.read;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, options) => String(input) === 'https://studio-account.test/api/auth/me'
      ? Promise.resolve(Response.json({}, { status: 401 })) : realFetch(input, options));
    let release!: () => void;
    const paused = new Promise<void>(resolve => { release = resolve; });
    const reload = vi.spyOn(ConversationHistory.prototype, 'read').mockImplementationOnce(async function (this: ConversationHistory) {
      await paused; return read.call(this);
    });
    const checking = app.setHostConnection({ serverUrl: 'https://studio-account.test', accessToken: 'expired-studio-token' });
    let navigation: Promise<Response>;
    try {
      await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
      navigation = post({ type: 'navigate', clientId, id, requestId: 1, updates: [] });
      await vi.waitFor(() => expect(app.pendingMessages).toHaveLength(1));
    } finally { release(); await checking; }
    expect((await navigation).ok).toBe(true);
    expect(reload).toHaveBeenCalledOnce();
    const ready = await (await post({ type: 'ready', clientId })).json();
    expect(ready.messages[0]).toMatchObject({ activeId: id, runtimeStorage: { ready: true }, account: { status: 'expired' } });
    expect((await post({ type: 'draft', sessionId: id, clientId, text: 'Still editable', attachments: [] })).ok).toBe(true);
    expect(app.controller!.current.draft?.text).toBe('Still editable');
  });

  it('attaches the Studio account without cancelling idle Agent history', async () => {
    const { app, cookie, runtime } = await fixture({ surface: 'editor', platform: true });
    app.project.conversation = { engine: 'agent', durable: { enabled: true }, recovery: { enabled: true } };
    const { current } = app.controller!;
    current.messages.push({ role: 'assistant', content: 'Previous answer', status: 'success' });
    current.agent = { version: 1, ownerId: 'previous-owner', revision: 1, conversationId: 1, foreground: false, backgroundCount: 0, epoch: 0,
      configuration: { version: 0, provider: 'fixture', model: 'model', effort: 'off' }, prompt: { hash: 'digest', version: 1 }, plan: { version: 0, items: [] },
      tasks: [], history: [], contexts: [], receipts: [], records: [], usage: [], turns: [], conversations: [{ id: 1, title: 'Main', background: false }] };
    await app.controller!.persist();
    vi.mocked(runtime.cancelConversation).mockRejectedValue(new Error('Could not open saved Agent state'));
    const realFetch = globalThis.fetch;
    const serverUrl = 'https://steamharness.test';
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, options) => String(input) === `${serverUrl}/api/auth/me`
      ? Promise.resolve(Response.json({ errCode: 0, data: { profile: { userId: 'studio', email: null, displayName: 'Studio account' } } }))
      : realFetch(input, options));

    await app.setHostConnection({ serverUrl, accessToken: 'studio-token' });

    expect(await accountState(app, cookie)).toMatchObject({ status: 'authenticated', user: { displayName: 'Studio account' } });
    expect(runtime.cancelConversation).not.toHaveBeenCalled();
    expect(app.controller!.sessions).toContainEqual(expect.objectContaining({ id: current.id, messages: current.messages, agent: current.agent }));
  });

  it('reports a runtime cleanup failure and stops the live task before retrying the same Studio account', async () => {
    const { app, cookie, post, runtime } = await fixture({ surface: 'editor', platform: true });
    let finish!: (report: Report) => void;
    vi.mocked(runtime.run).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    vi.mocked(runtime.cancel).mockImplementation(() => finish({ status: 'failed' }));
    const stop = vi.spyOn(app.controller!, 'stop').mockRejectedValueOnce(new Error('Could not stop the previous run'));
    const realFetch = globalThis.fetch;
    const serverUrl = 'https://steamharness.test';
    const verify = vi.fn(() => Response.json({ errCode: 0, data: { profile: { userId: 'studio', email: null, displayName: 'Studio account' } } }));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => String(input) === `${serverUrl}/api/auth/me` ? verify() : realFetch(input, options));
    const connection = { serverUrl, accessToken: 'studio-token' };

    try {
      expect((await post({ type: 'send', text: 'Running before sign-in', params: {}, attachments: [] })).status).toBe(200);
      await vi.waitFor(() => expect(finish).toBeDefined());
      await app.setHostConnection(connection);
      expect(await accountState(app, cookie)).toMatchObject({ status: 'error', error: t('Sign-in failed.') });
      expect(verify).not.toHaveBeenCalled();

      await app.setHostConnection(connection);
      expect(stop).toHaveBeenCalledTimes(2);
      expect(runtime.cancel).toHaveBeenCalledOnce();
      expect(verify).toHaveBeenCalledOnce();
      expect(await accountState(app, cookie)).toMatchObject({ status: 'authenticated', user: { displayName: 'Studio account' } });
    } finally { finish?.({ status: 'failed' }); await app.controller!.idle(); }
  });

  it('an older host verification cannot replace a newer injected account', async () => {
    const { app, cookie } = await fixture({ surface: 'editor', platform: true });
    const realFetch = globalThis.fetch;
    let finishOld!: (response: Response) => void;
    const profile = (name: string) => new Response(JSON.stringify({ errCode: 0, data: { profile: { userId: name, email: `${name}@example.com`, displayName: name } } }));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
      if (!String(input).startsWith('https://steamharness.test')) { return realFetch(input, options); }
      return new Headers(options?.headers).get('Authorization') === 'Bearer old-host-token' ? new Promise(resolve => { finishOld = resolve; }) : profile('New account');
    });
    const old = app.setHostConnection({ serverUrl: 'https://steamharness.test', accessToken: 'old-host-token' });
    await vi.waitFor(() => expect(finishOld).toBeDefined());
    await app.setHostConnection({ serverUrl: 'https://steamharness.test', accessToken: 'new-host-token' });
    finishOld(profile('Old account')); await old;
    const events = await fetch(`${app.origin}/api/events`, { headers: { Cookie: cookie } });
    const reader = events.body!.getReader(); const state = new TextDecoder().decode((await reader.read()).value); await reader.cancel();
    expect(state).toContain('New account'); expect(state).not.toContain('Old account'); expect(state).not.toContain('host-token');
  });

  it('does not return an in-flight model catalog after switching only the AI account', async () => {
    const { app, post } = await fixture({ surface: 'editor', platform: true });
    const realFetch = globalThis.fetch;
    const serverUrl = 'https://ai-switch.test';
    let requested!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { requested = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const identities: Array<string | null> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
      if (String(input) !== `${serverUrl}/api/ai/catalog`) return realFetch(input, options);
      const token = new Headers(options?.headers).get('Authorization');
      identities.push(token);
      if (token === 'Bearer old-ai-token') { requested(); await held; }
      return Response.json({ errCode: 0, data: { credentials: [] } });
    });
    await app.setHostConnection(undefined, { serverUrl, accessToken: 'old-ai-token' });
    const old = post({ type: 'project-ai-catalog' });
    try {
      await started;
      await app.setHostConnection(undefined, { serverUrl, accessToken: 'new-ai-token' });
    } finally { release(); }
    const stale = await old;
    expect(stale.status).toBe(400);
    expect((await stale.json()).message).toContain('Account changed');
    expect((await post({ type: 'project-ai-catalog' })).status).toBe(200);
    expect(identities).toEqual(['Bearer old-ai-token', 'Bearer new-ai-token']);
  });

  it('retries the same account only on explicit verification after a transient failure', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { app, cookie, post } = await fixture({ surface: 'editor', platform: true });
    const realFetch = globalThis.fetch;
    let checks = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
      if (!String(input).startsWith('https://steamharness.test')) { return realFetch(input, options); }
      const registration = registeredProject(input); if (registration) return registration;
      if (++checks === 1) { throw new TypeError('Temporary network failure.'); }
      return new Response(JSON.stringify({ errCode: 0, data: { profile: { userId: 'host', email: 'host@example.com', displayName: 'Recovered account' } } }));
    });
    await app.setHostConnection({ serverUrl: 'https://steamharness.test', accessToken: 'host-token' });
    expect(await accountState(app, cookie)).toMatchObject({ status: 'error' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(checks).toBe(1);
    expect((await post({ type: 'verify' })).ok).toBe(true);
    await vi.waitFor(async () => expect(await accountState(app, cookie)).toMatchObject({ status: 'authenticated', user: { displayName: 'Recovered account' } }));
    expect(checks).toBe(2);
  });

  it('does not supersede a slow authentication check with a polling request', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { app, cookie } = await fixture({ surface: 'editor', platform: true });
    const realFetch = globalThis.fetch;
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    let checks = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, options) => {
      if (!String(input).startsWith('https://steamharness.test')) { return realFetch(input, options); }
      checks++;
      return pending;
    });
    const checking = app.setHostConnection({ serverUrl: 'https://steamharness.test', accessToken: 'host-token' });
    try {
      await vi.waitFor(() => expect(checks).toBe(1));
      await vi.advanceTimersByTimeAsync(5_000);
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(checks).toBe(1);
    } finally {
      finish(new Response(JSON.stringify({ errCode: 0, data: { profile: { userId: 'host', email: 'host@example.com', displayName: 'Slow account' } } })));
      await checking;
    }
    expect(await accountState(app, cookie)).toMatchObject({ status: 'authenticated', user: { displayName: 'Slow account' } });
  });

  it('keeps a newer injected identity when an earlier browser authorization finishes', async () => {
    const realFetch = globalThis.fetch;
    let finishLogin!: (response: Response) => void;
    const profile = (userId: string) => ({ userId, email: null, displayName: userId });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
      const url = String(input);
      if (!url.startsWith('https://steamharness.test')) return realFetch(input, options);
      if (url.endsWith('/device/start')) return Response.json({errCode:0,data:{deviceCode:'host-secret',userCode:'ABCD-1234',verificationUriComplete:'https://steamharness.test/login/device?user_code=ABCD-1234',intervalSeconds:1,expiresAt:new Date(Date.now()+60_000).toISOString()}});
      if (url.endsWith('/device/token')) return new Promise(resolve => { finishLogin = resolve; });
      const name = new Headers(options?.headers).get('Authorization') === 'Bearer host-token' ? 'Injected account' : 'CLI account';
      return Response.json({ errCode: 0, data: { profile: profile(name) } });
    });
    const { app, cookie, post } = await fixture(undefined, async () => {
      vi.stubEnv('STEAMHARNESS_SERVER_ADMIN_KEY', undefined);
      await writeCliAuthConfig({ serverUrl: 'https://steamharness.test', apiKey: 'original-cli-token' });
    }, 'bot', true);
    expect((await post({ type: 'login', serverUrl: 'https://steamharness.test' })).status).toBe(200);
    await vi.waitFor(() => expect(finishLogin).toBeDefined());
    await app.setHostConnection({ serverUrl: 'https://steamharness.test', accessToken: 'host-token' });
    finishLogin(Response.json({ errCode: 0, data: { accessToken: 'cli-token', apiKey: { id: 'cli-key' }, user: profile('CLI account') } }));
    await vi.waitFor(async () => expect(await readCliAuthConfig()).toMatchObject({apiKey:'cli-token'}));
    await vi.waitFor(async () => expect(await accountState(app, cookie)).toMatchObject({ status: 'authenticated', user: { displayName: 'Injected account' } }));
  });

  it('serves the real UI and protects APIs against missing sessions, foreign origins and path traversal', async () => {
    const { app, cookie, post } = await fixture();
    const html = await fetch(app.origin).then(response => response.text());
    expect(html).toContain('/assets/workflow-ui.js');
    expect(html).not.toContain('session=');
    const bundle = await fetch(`${app.origin}/assets/workflow-ui.js`).then(response => response.text());
    expect(bundle).toContain('history-popover'); expect(bundle).toContain('agent-activity');
    expect((await fetch(`${app.origin}/api/events`)).status).toBe(401);
    expect((await fetch(`${app.origin}/api/session`)).status).toBe(401);
    expect(await fetch(`${app.origin}/api/session`, { headers: { Cookie: cookie } }).then(response => response.json())).toEqual({ connected: true });
    expect((await fetch(`${app.origin}/api/session`, { method: 'POST', headers: { Authorization: 'Bearer wrong' } })).status).toBe(401);
    expect((await post({ type: 'new' }, { Origin: 'https://example.com' })).status).toBe(403);
    const foreignHost = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(`${app.origin}/api/events`, { headers: { Host: 'example.com', Cookie: cookie } }, response => { response.resume(); resolve(response.statusCode!); });
      request.on('error', reject); request.end();
    });
    expect(foreignHost).toBe(403);
    expect((await fetch(`${app.origin}/assets/%2e%2e/package.json`)).status).toBe(404);
    expect((await fetch(`${app.origin}/api/file/..%2fsecret`, { headers: { Cookie: cookie } })).status).toBe(400);
    expect((await post({ type: 'upload', files: [{ name: 'secret', data: '', path: '/etc/passwd' }] })).status).toBe(400);
  });

  it('serves the same project UI with Brotli, gzip and identity representations', async () => {
    const { app } = await fixture();
    const url = `${app.origin}/assets/workflow-ui.js`;
    const identity = await fetch(url, { headers: { 'Accept-Encoding': 'identity' } });
    const body = await identity.text();
    for (const [header, encoding] of [['gzip, br', 'br'], ['br;q=0, gzip', 'gzip']]) {
      const response = await fetch(url, { headers: { 'Accept-Encoding': header } });
      expect(response.headers.get('content-encoding')).toBe(encoding);
      expect(response.headers.get('vary')).toBe('Accept-Encoding');
      expect(Number(response.headers.get('content-length'))).toBeLessThan(body.length / 2);
      expect(await response.text()).toBe(body);
    }
    expect((await fetch(url, { headers: { 'Accept-Encoding': 'identity;q=0, br;q=0, gzip;q=0' } })).status).toBe(406);
    expect((await fetch(`${url}.br`)).status).toBe(404);
  });

  it('streams state, passes project parameters and restores history after restart', async () => {
    const { directory, runtime, app, cookie, post } = await fixture();
    const events = await fetch(`${app.origin}/api/events`, { headers: { Cookie: cookie } });
    const reader = events.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('"type":"state"'); await reader.cancel();
    expect((await post({ type: 'send', text: 'Hello', params: { model: 'demo' }, attachments: [] })).status).toBe(200);
    await app.controller!.idle();
    expect(app.controller!.current.messages.at(-1)?.content).toBe('Turn 1');
    expect(runtime.run).toHaveBeenCalledWith(expect.objectContaining({ args: ['--model', 'demo', '--message', 'Hello'], project: expect.objectContaining({ folderPath: directory }) }), expect.any(Function));
    expect(runtime.resolveParams).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ args: ['--model', 'demo'] }), undefined);
    const id = app.controller!.activeId;
    await app.close();
    const next = await startWebServer({ projectDir: directory, dataDir: path.join(testDataDirectory(directory)), runtime }); services.push(next);
    expect(next.controller!.activeId).toBe(id); expect(next.controller!.current.messages.at(-1)?.content).toBe('Turn 1');
  });

  it('preserves credential-named custom Conversation parameters in state, resolution and export', async () => {
    const { app, project, runtime, post } = await fixture();
    project.fields.push({ name: 'apiKey', flag: '--api-key', type: 'string' });
    vi.mocked(runtime.resolveParams).mockResolvedValue({ params: { apiKey: { value: 'project-key' } } });
    const resolved = await post({ type: 'resolve', params: { apiKey: 'project-key' } }).then(response => response.json());
    expect(resolved.messages[0].params.apiKey).toEqual({ value: 'project-key' });
    const next = await post({ type: 'ready' }).then(response => response.json());
    expect(next.messages[0].parameterValues[''].apiKey).toBe('project-key');
    await post({ type: 'send', text: 'Custom', params: { apiKey: 'project-key' }, attachments: [] }); await app.controller!.idle();
    const exported = await post({ type: 'session-action', action: 'export', id: app.controller!.activeId }).then(response => response.json());
    expect(JSON.parse(exported.messages[0].content).messages[0].input.params.apiKey).toBe('project-key');
  });

  it('returns browser sign-in to the originating Bot conversation without sharing its writer', async () => {
    const realFetch = globalThis.fetch;
    const profile = { userId: 'test-user', email: null, displayName: 'Test User' };
    let finishLogin!: (response: Response) => void;
    let callbackUrl: string | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
      const url = String(input);
      if (!url.startsWith('https://steamharness.test')) return realFetch(input, options);
      const registration = registeredProject(input); if (registration) return registration;
      if (url.endsWith('/device/start')) {
        const { context } = JSON.parse(String(options?.body));
        expect(context).toEqual({ clientKind: 'cli-web', channel: expect.any(String), state: expect.any(String), returnUrl: `${app.origin}/` });
        callbackUrl = `${context.returnUrl}?auth_state=${context.state}`;
        return Response.json({ errCode: 0, data: { deviceCode: 'host-secret', userCode: 'ABCD-1234', verificationUriComplete: 'https://steamharness.test/login/device?user_code=ABCD-1234', intervalSeconds: 1, expiresAt: new Date(Date.now() + 60_000).toISOString() } });
      }
      if (url.endsWith('/device/token')) return new Promise(resolve => { finishLogin = resolve; });
      return Response.json({ errCode: 0, data: { profile, principal: { expiresAt: '2027-01-01T00:00:00Z' } } });
    });
    const { app, cookie, post } = await fixture(undefined, async () => {
      vi.stubEnv('STEAMHARNESS_SERVER_ADMIN_KEY', undefined);
      await writeCliAuthConfig({ serverUrl: 'https://steamharness.test', apiKey: 'original-cli-token' });
    }, 'bot', true);
    const clientId = randomUUID(), resumeClientId = randomUUID(), otherClientId = randomUUID(), returnTicket = randomUUID();
    const events = (id: string, ticket?: string) => fetch(`${app.origin}/api/events?${new URLSearchParams({ clientId: id, ...(ticket ? { returnTicket: ticket } : {}) })}`, { headers: { Cookie: cookie } });
    const originalId = app.controller!.activeId;
    await post({ type: 'navigate', id: originalId, clientId, requestId: 52, updates: [] });
    const originalStream = await events(clientId);
    expect((await post({ type: 'new', clientId: otherClientId })).status).toBe(200);
    expect(app.controller!.activeId).not.toBe(originalId);
    expect((await post({ type: 'login', serverUrl: 'https://steamharness.test', password: 'obsolete' })).status).toBe(400);
    const started = await post({ type: 'login', serverUrl: 'https://steamharness.test', clientId, returnTicket }).then(response => response.json());
    const signIn = started.messages[0].signIn;
    expect(signIn.url).toContain('/login/device'); expect(JSON.stringify(started)).not.toContain('host-secret');
    const pending = await initialState(await events(otherClientId));
    expect(pending.account).toMatchObject({ status: 'checking', signInPending: true });
    expect(JSON.stringify(pending)).not.toContain(signIn.state);
    expect(JSON.stringify(pending)).not.toContain(signIn.url);
    const simultaneous = await post({ type: 'login', serverUrl: 'https://steamharness.test', clientId: otherClientId }).then(response => response.json());
    expect(simultaneous.messages).toEqual([]);
    const callback = await fetch(callbackUrl!, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
    expect(callback.status).toBe(200);
    expect(callback.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await callback.text()).toContain('/assets/workflow-ui.js');
    expect((await fetch(`${app.origin}/?auth_state=wrong`)).status).toBe(400);
    expect((await fetch(`${app.origin}/api/session?auth_state=${signIn.state}`)).status).toBe(400);

    const resumed = await initialState(await events(resumeClientId, returnTicket));
    expect(resumed).toMatchObject({ activeId: originalId, conversationAccess: { readOnly: false } });
    await originalStream.body!.cancel();
    const duplicateId = randomUUID();
    expect((await post({ type: 'select', id: originalId, clientId: duplicateId })).status).toBe(200);
    expect((await initialState(await events(duplicateId, returnTicket))).conversationAccess).toEqual({ readOnly: true, reason: 'opened', canTakeOver: true, writerVersion: expect.any(String) });
    const draft = { text: 'After return', attachments: [] };
    expect((await post({ type: 'navigate', id: originalId, clientId: resumeClientId, requestId: 1, updates: [{ id: originalId, draft }] })).status).toBe(200);
    expect(app.controller!.sessions.find(session => session.id === originalId)?.draft).toMatchObject(draft);

    finishLogin(Response.json({errCode:0,data:{accessToken:'test-api-key',apiKey:{id:'key-id'},user:profile}}));
    await vi.waitFor(async () => expect(await readCliAuthConfig()).toMatchObject({ apiKey:'test-api-key',user:profile,source:'device_flow' }));
    await vi.waitFor(async () => expect(await accountState(app,cookie)).toMatchObject({status:'authenticated'}));
    expect((await post({ type: 'verify' })).status).toBe(200);
    const state = JSON.stringify(await initialState(await events(resumeClientId)));
    expect(state).toContain('"status":"authenticated"'); expect(state).toContain('Test User');
    expect(state).not.toContain('test-api-key'); expect(state).not.toContain('host-secret');
    expect((await post({ type: 'logout' })).status).toBe(200);
    expect(await readCliAuthConfig()).toEqual({ serverUrl: '', apiKey: '' });
  });

  it('preserves tool approval and resumes the original answer', async () => {
    const { app, runtime, post } = await fixture();
    vi.mocked(runtime.run).mockResolvedValueOnce({ status: 'waiting_for_input', pendingUserInput: { requestId: 'approval', nodeName: 'tool', title: 'Read file?', params: [{ name: 'decision', type: 'string', defaultValue: 'approve' }] } }).mockResolvedValueOnce({ status: 'success', output: { items: [{ id: 'done', content: 'Approved', contentType: 'text' }] } });
    await post({ type: 'send', text: 'Read', params: {}, attachments: [] }); await app.controller!.idle();
    const answer = app.controller!.current.messages.at(-1)!;
    expect(answer.status).toBe('waiting_for_input');
    await post({ type: 'resume', messageId: answer.id, requestId: 'approval', values: { decision: 'approve' } }); await app.controller!.idle();
    expect(app.controller!.current.messages).toHaveLength(2);
    expect(app.controller!.current.messages.find(message => message.id === answer.id)).toMatchObject({ content: 'Approved', status: 'success' });
    expect(runtime.run).toHaveBeenLastCalledWith(expect.objectContaining({ resolvedInputs: [expect.objectContaining({ requestId: 'approval' })], resumeAfterRequestId: 'approval' }), expect.any(Function));
  });

  it('does not let an older resolver overwrite parameters set by an accepted user input', async () => {
    const { runtime, app, post } = await fixture();
    const project = app.project;
    project.fields.push({ name: 'review', flag: '--review', type: 'boolean', panel: 'slash', defaultValue: 'true' });
    project.conversation = { userInput: { effects: [{ when: { type: 'review', values: { accepted: true } }, params: { review: 'false' } }] } };
    const request = { requestId: 'review-request', nodeName: 'review', title: 'Accept?', metadata: { type: 'review' }, params: [{ name: 'accepted', type: 'boolean' }] };
    vi.mocked(runtime.run).mockResolvedValueOnce({ status: 'waiting_for_input', pendingUserInput: request }).mockResolvedValueOnce({ status: 'success' });
    await post({ type: 'send', text: 'Review', params: { model: 'chosen', review: 'true' }, attachments: [] }); await app.controller!.idle();
    let finish!: (value: { params: {} }) => void;
    vi.mocked(runtime.resolveParams).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const oldRequest = post({ type: 'resolve', requestId: 1, params: { model: 'chosen', review: 'true' } });
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    await post({ type: 'resume', messageId: app.controller!.current.messages.at(-1)!.id, requestId: request.requestId, values: { accepted: true } }); await app.controller!.idle();
    finish({ params: {} });
    const outdated = await oldRequest.then(response => response.json());
    expect(outdated.messages).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'params', requestId: 1, stale: true })]));
    expect(app.controller!.current.parameterValues?.['']).toEqual({ model: 'chosen', review: 'false' });
  });

  it('invalidates cached parameter options on configuration edits and acknowledges obsolete resolutions', async () => {
    const { app, runtime, post } = await fixture();
    const before = (await post({ type: 'ready' }).then(response => response.json())).messages.find((message: any) => message.type === 'state');
    let finish!: (value: { params: {} }) => void;
    vi.mocked(runtime.resolveParams).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const resolving = post({ type: 'resolve', requestId: 42, params: { model: 'old' } });
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    await app.configurations!.dispatch({ action: 'field.save', revision: app.configurations!.state.revision, field: { name: 'label', type: 'string' } });
    finish({ params: {} });
    const result = await resolving.then(response => response.json());
    expect(result.messages).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'params', requestId: 42, stale: true })]));
    expect(result.messages.find((message: any) => message.type === 'state').parameterRevision).toBeGreaterThan(before.parameterRevision);
    expect(app.controller!.current.parameterValues ?? {}).toEqual({});
    await post({ type: 'resolve', requestId: 43, params: { model: 'new' } });
    expect(app.controller!.current.parameterValues).toEqual({ '': { model: 'new' } });
  });

  it('validates every send against fresh options and rejects configuration changes during validation', async () => {
    const { app, runtime, post } = await fixture();
    app.project.fields[0].control = 'select';
    vi.mocked(runtime.resolveParams).mockResolvedValueOnce({ params: { model: { resolvedOptions: [{ value: 'cached' }] } } });
    await post({ type: 'resolve', requestId: 1, params: { model: 'cached' } });
    vi.mocked(runtime.resolveParams).mockResolvedValueOnce({ params: { model: { resolvedOptions: [{ value: 'current' }] } } });
    expect((await post({ type: 'send', text: 'Validate current options', params: { model: 'cached' }, attachments: [] })).status).toBe(400);
    expect(runtime.run).not.toHaveBeenCalled();
    let finish!: (value: { params: {} }) => void;
    vi.mocked(runtime.resolveParams).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const sending = post({ type: 'send', text: 'Validate current configuration', params: { model: 'current' }, attachments: [] });
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    await app.configurations!.dispatch({ action: 'field.save', revision: app.configurations!.state.revision, field: { name: 'label', type: 'string' } });
    finish({ params: {} });
    const response = await sending;
    expect(response.status).toBe(400); expect(await response.text()).toMatch(/configuration changed|项目配置已变更/u);
    expect(runtime.run).not.toHaveBeenCalled(); expect(app.controller!.current.messages).toEqual([]);
  });

  it('rejects a cached selection when fresh resolution returns no available options', async () => {
    const { app, runtime, post } = await fixture();
    app.project.fields[0].control = 'select';
    vi.mocked(runtime.resolveParams).mockResolvedValueOnce({ params: { model: { resolvedOptions: [{ value: 'cached' }] } } });
    await post({ type: 'resolve', requestId: 1, params: { model: 'cached' } });
    vi.mocked(runtime.resolveParams).mockResolvedValueOnce({ params: { model: { resolvedOptions: [] } } });
    const response = await post({ type: 'send', text: 'All models were removed', params: { model: 'cached' }, attachments: [] });
    expect(response.status).toBe(400);
    expect(runtime.run).not.toHaveBeenCalled(); expect(app.controller!.current.messages).toEqual([]);
    expect(app.controller!.current.parameterValues?.['']?.model).toBe('cached');
  });

  it('resolves a required dynamic default on send after initial background resolution fails', async () => {
    const { app, runtime, post } = await fixture();
    Object.assign(app.project.fields[0], { control: 'select', required: true, options: [] });
    vi.mocked(runtime.resolveParams).mockRejectedValueOnce(new Error('Catalogue unavailable'));
    const background = await post({ type: 'resolve', requestId: 1, params: { model: '' } }).then(response => response.json());
    expect(background.messages[0].error).toBe('Catalogue unavailable');
    vi.mocked(runtime.resolveParams).mockResolvedValueOnce({ params: { model: { value: 'current', resolvedOptions: [{ value: 'current' }] } } });
    expect((await post({ type: 'send', text: 'Use fresh default', params: { model: '' }, attachments: [] })).status).toBe(200);
    await app.controller!.idle();
    expect(runtime.run).toHaveBeenCalledWith(expect.objectContaining({ args: ['--model', 'current', '--message', 'Use fresh default'] }), expect.any(Function));
  });

  it('translates the composer parameter protocol and saves edited parameters before sending', async () => {
    const { app, runtime, post } = await fixture();
    const response = await post({ type: 'resolve', requestId: 3, params: { model: 'chosen-model' }, draftText: 'draft', trigger: { kind: 'param', paramName: 'model' } }).then(response => response.json());
    expect(response.messages[0]).toMatchObject({ type: 'params', requestId: 3 });
    expect(runtime.resolveParams).toHaveBeenCalledWith(expect.anything(), { draftText: 'draft', args: ['--model', 'chosen-model'], inputMode: 'form', trigger: { kind: 'param', paramName: 'model' } }, undefined);
    expect(app.controller!.current.parameterValues).toEqual({ '': { model: 'chosen-model' } });
  });

  it('keeps the newest parameters when resolver replies arrive in reverse order', async () => {
    const { app, runtime, post } = await fixture();
    let finishOld!: (result: { params: {} }) => void;
    const oldResult = new Promise<{ params: {} }>(resolve => { finishOld = resolve; });
    vi.mocked(runtime.resolveParams).mockImplementationOnce(() => oldResult);
    const oldRequest = post({ type: 'resolve', requestId: 1, params: { model: 'old' } });
    await vi.waitFor(() => expect(runtime.resolveParams).toHaveBeenCalledTimes(1));
    await post({ type: 'resolve', requestId: 2, params: { model: 'new' } });
    finishOld({ params: {} });
    expect(await oldRequest.then(response => response.json())).toMatchObject({ messages: [{ type: 'params', requestId: 1, params: {} }] });
    expect(app.controller!.current.parameterValues).toEqual({ '': { model: 'new' } });
  });

  it('replies to each page loading project options without replacing the latest saved values', async () => {
    const { app, runtime, post } = await fixture();
    const options = { params: { model: { resolvedOptions: [{ value: 'alpha', label: 'Project Alpha' }, { value: 'beta', label: 'Project Beta' }] } } };
    let finishFirst!: (result: typeof options) => void;
    vi.mocked(runtime.resolveParams).mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; })).mockResolvedValueOnce(options);
    const firstPage = post({ type: 'resolve', requestId: 3, params: { model: 'alpha' } });
    await vi.waitFor(() => expect(runtime.resolveParams).toHaveBeenCalledTimes(1));
    const secondPage = await post({ type: 'resolve', requestId: 3, params: { model: 'beta' } }).then(response => response.json());
    finishFirst(options);
    const firstReply = await firstPage.then(response => response.json());
    for (const reply of [firstReply, secondPage]) {
      expect(reply.messages).toEqual([expect.objectContaining({ type: 'params', requestId: 3, params: options.params })]);
    }
    expect(app.controller!.current.parameterValues).toEqual({ '': { model: 'beta' } });
  });

  it('does not overwrite sent parameters with a resolver that started before the send', async () => {
    const { app, runtime, post } = await fixture();
    let finishOld!: (result: { params: {} }) => void;
    vi.mocked(runtime.resolveParams).mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
    const oldRequest = post({ type: 'resolve', requestId: 1, params: { model: 'old' } });
    await vi.waitFor(() => expect(runtime.resolveParams).toHaveBeenCalledTimes(1));
    await post({ type: 'send', text: 'Hello', params: { model: 'sent-model' }, attachments: [] });
    finishOld({ params: {} }); await oldRequest; await app.controller!.idle();
    expect(app.controller!.current.parameterValues).toEqual({ '': { model: 'sent-model' } });
    expect(runtime.run).toHaveBeenCalledWith(expect.objectContaining({ args: ['--model', 'sent-model', '--message', 'Hello'] }), expect.any(Function));
  });

  it('rejects command collisions across accumulated Slash option patches without saving invalid states', async () => {
    const { app, runtime, post } = await fixture();
    app.project.fields = ['first', 'second'].map(name => ({ name, flag: `--${name}`, type: 'string', panel: 'slash',
      defaultValue: name, options: [{ value: name }] }));
    app.project.paramLayout = { actions: [{ kind: 'slash', name: 'first' }, { kind: 'slash', name: 'second' }] };
    app.project.conversation = { commands: [{ command: 'export', label: 'Export', action: { kind: 'export' } }] };
    vi.mocked(runtime.resolveParams).mockResolvedValueOnce({ params: { first: { resolvedOptions: [{ value: 'shared' }], value: 'shared' } } })
      .mockResolvedValueOnce({ params: { second: { resolvedOptions: [{ value: 'shared' }], value: 'shared' } } })
      .mockResolvedValueOnce({ params: { second: { resolvedOptions: [{ value: 'export' }], value: 'export' } } })
      .mockResolvedValueOnce({ params: { second: { resolvedOptions: [{ value: 'shared' }] } } })
      .mockResolvedValueOnce({ params: {} })
      .mockResolvedValueOnce({ params: { first: { resolvedOptions: null, value: 'first' }, second: { resolvedOptions: [{ value: 'shared' }], value: 'shared' } } });
    const initial = await post({ type: 'resolve', requestId: 1, params: { first: 'first', second: 'second' } }).then(response => response.json());
    expect(initial.messages[0].error).toBeUndefined();
    const values = { first: 'shared', second: 'second' };
    for (const requestId of [2, 3]) {
      const reply = await post({ type: 'resolve', requestId, params: values }).then(response => response.json());
      expect(reply.messages[0]).toMatchObject({ type: 'params', requestId, error: expect.stringContaining(requestId === 2 ? 'shared' : 'export') });
      expect(app.controller!.current.parameterValues?.['']).toEqual(values);
    }
    const invalidSend = await post({ type: 'send', text: 'Reject conflicting options', params: values });
    expect(invalidSend.status).toBe(400);
    expect(app.controller!.current.parameterValues?.['']).toEqual(values);
    expect(runtime.run).not.toHaveBeenCalled();
    expect((await post({ type: 'send', text: 'Retain valid options', params: values })).status).toBe(200);
    await app.controller!.idle();
    expect(runtime.run).toHaveBeenLastCalledWith(expect.objectContaining({ args: ['--first', 'shared', '--second', 'second', '--message', 'Retain valid options'] }), expect.any(Function));
    const restored = await post({ type: 'resolve', requestId: 4, params: values }).then(response => response.json());
    expect(restored.messages[0].error).toBeUndefined();
    expect(app.controller!.current.parameterValues?.['']).toEqual({ first: 'first', second: 'shared' });
  });

  it('rejects stale conversation mutations and retains public tool policy and export actions', async () => {
    const { app, post } = await fixture();
    expect((await post({ type: 'send', sessionId: 'stale', text: 'ignored', params: {} })).status).toBe(400);
    await post({ type: 'tool-policy', policies: { read: { enabled: true, autoApprove: true }, injected: { enabled: true } } });
    expect(app.controller!.current.toolPermissionPolicies).toEqual({ read: { enabled: true, autoApprove: true } });
    const id = app.controller!.activeId;
    await post({ type: 'session-action', action: 'rename', id, title: 'Named chat' }); expect(app.controller!.current.title).toBe('Named chat');
    const exported = await post({ type: 'session-action', action: 'export', id }).then(response => response.json());
    expect(exported.messages[0]).toMatchObject({ type: 'download', name: `conversation-${id}.json` });
    await post({ type: 'session-action', action: 'delete', id }); expect(app.controller!.activeId).not.toBe(id);
  });

  it('rejects the retired title lock action and applies automatic title updates after a rename', async () => {
    const { app, post, runtime } = await fixture();
    const controller = app.controller!;
    const id = controller.activeId;
    vi.mocked(runtime.run).mockImplementation(async (_request, emit) => {
      emit({ type: 'conversation_title_updated', title: 'Automatic title' });
      return { status: 'success' };
    });

    expect((await post({ type: 'session-action', action: 'lock', id })).status).toBe(400);
    expect((await post({ type: 'send', text: 'First message', params: {} })).status).toBe(200);
    await controller.idle();
    expect(controller.current.title).toBe('Automatic title');

    expect((await post({ type: 'session-action', action: 'rename', id, title: 'My title' })).status).toBe(200);
    expect(controller.current.title).toBe('My title');
    expect((await post({ type: 'send', text: 'Another message', params: {} })).status).toBe(200);
    await controller.idle();
    expect(controller.current.title).toBe('Automatic title');
  });

  it('persists pins by conversation ID without switching the active conversation', async () => {
    const { app, directory, post } = await fixture();
    const controller = app.controller!;
    const id = controller.activeId;
    const clientId = crypto.randomUUID();
    expect((await post({ type: 'ready', clientId })).ok).toBe(true);
    const saved = async () => (await readTestSessions(testDataDirectory(directory))).sessions.find(session => session.id === id);
    expect((await post({ type: 'send', clientId, sessionId: id, text: 'Keep at the top', params: {} })).ok).toBe(true);
    await controller.idle();
    const updatedAt = controller.current.updatedAt;
    expect((await post({ type: 'new', clientId, sessionId: id })).ok).toBe(true);
    const activeId = controller.activeId;
    expect(activeId).not.toBe(id);
    const pin = (pinned: unknown) => post({ type: 'session-action', action: 'pin', clientId, sessionId: activeId, id, pinned });

    expect((await pin('true')).status).toBe(400);
    expect((await pin(true)).ok).toBe(true);
    const pinned = await saved();
    expect(pinned).toMatchObject({ id, pinnedAt: expect.any(Number), updatedAt });
    expect(controller.activeId).toBe(activeId);
    expect((await pin(true)).ok).toBe(true);
    expect((await saved())?.pinnedAt).toBe(pinned?.pinnedAt);
    expect((await pin(false)).ok).toBe(true);
    expect((await saved())?.pinnedAt).toBeUndefined();
  });

  it('exports all current messages with a persistent command result and dispatches only declared prompts', async () => {
    const { app, runtime, post } = await fixture();
    app.project.conversation = { commands: [
      { command: 'export', label: 'Export', action: { kind: 'export' } },
      { command: 'compact', label: 'Summarize', action: { kind: 'prompt', text: '/compact' } },
      { command: 'review', label: 'Review', action: { kind: 'prompt', text: 'Review the current project.' } },
    ] };
    await post({ type: 'send', text: 'First turn', params: {}, attachments: [] }); await app.controller!.idle();
    await post({ type: 'send', text: 'Second turn', params: {}, attachments: [] }); await app.controller!.idle();
    await post({ type: 'draft', text: 'Unsent draft', attachments: [] });
    const id = app.controller!.activeId;
    const exported = await post({ type: 'command', command: 'export', sessionId: id }).then(response => response.json());
    expect(exported.messages[0]).toMatchObject({ type: 'download', name: `conversation-${id}.json` });
    const snapshot = JSON.parse(exported.messages[0].content);
    expect(snapshot.messages.map((message: { content: string }) => message.content)).toEqual([
      'First turn', 'Turn 1', 'Second turn', 'Turn 2', '/export', expect.stringContaining(`conversation-${id}.json`),
    ]);
    expect(app.controller!.current.messages.at(-1)).toMatchObject({ role: 'assistant', status: 'success', content: t("Conversation export ready: {0} ({1} messages).", `conversation-${id}.json`, snapshot.messages.length) });
    expect(runtime.run).toHaveBeenCalledTimes(2);
    const ready = await post({ type: 'ready' }).then(response => response.json());
    expect(app.controller!.current.messages).toEqual(snapshot.messages);
    expect(ready.messages[0].sessions.find((session: { id: string }) => session.id === id).messages)
      .toMatchObject(snapshot.messages.map(({ id, role, content }: { id: string; role: string; content: string }) => ({ id, role, content })));
    expect((await post({ type: 'command', command: 'unknown', params: {} })).status).toBe(400);
    expect((await post({ type: 'command', command: 'export', sessionId: 'stale' })).status).toBe(400);
    await post({ type: 'command', command: 'compact', text: 'Ignore this injected prompt', params: {} }); await app.controller!.idle();
    expect(runtime.run).toHaveBeenLastCalledWith(expect.objectContaining({ args: ['--message', '/compact'] }), expect.any(Function));
    expect(app.controller!.current.draft).toEqual({ text: 'Unsent draft', attachments: [] });
    await post({ type: 'command', command: 'review', params: {} }); await app.controller!.idle();
    expect(runtime.run).toHaveBeenLastCalledWith(expect.objectContaining({ args: ['--message', 'Review the current project.'] }), expect.any(Function));
  });

  it('queues only declared compaction prompts in submission order and preserves the draft', async () => {
    const { app, runtime, post } = await fixture();
    app.project.conversation = { inputQueue: { enabled: true }, commands: [
      { command: 'compact', label: 'Summarize', action: { kind: 'prompt', text: '/compact' } },
      { command: 'brief', label: 'Brief', action: { kind: 'prompt', text: '/summarize' } },
      { command: 'summarize', label: 'Other', action: { kind: 'prompt', text: 'Custom instruction' } },
      { command: 'export', label: 'Export', action: { kind: 'export' } },
    ] };
    let finish!: (report: Report) => void;
    vi.mocked(runtime.run).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const send = (text: string) => post({ type: 'send', text, params: {}, attachments: [] });
    await send('Working');
    await vi.waitFor(() => expect(runtime.run).toHaveBeenCalledOnce());
    await send('Before');
    await post({ type: 'draft', text: 'Unsent draft', attachments: [] });
    const requestId = randomUUID();
    const command = { type: 'command', command: 'compact', params: {}, requestId, text: 'Do not run this text' };
    expect((await post(command)).status).toBe(200);
    expect((await post(command)).status).toBe(200);
    expect(app.controller!.current.draft?.text).toBe('Unsent draft');
    for (const name of ['export', 'summarize']) expect((await post({ ...command, command: name, requestId: randomUUID() })).status).toBe(400);
    expect((await post({ ...command, mode: 'steer' })).status).toBe(400);
    await send('After');
    expect(app.controller!.current.queuedInputs?.map(input => input.text)).toEqual(['Before', '/compact', 'After']);
    expect(runtime.run).toHaveBeenCalledOnce();
    finish({ status: 'success' });
    await vi.waitFor(() => expect(runtime.run).toHaveBeenCalledTimes(4));
    await app.controller!.idle();
    expect(vi.mocked(runtime.run).mock.calls.map(([request]) => request.args.at(-1))).toEqual(['Working', 'Before', '/compact', 'After']);
    expect(app.controller!.current.queuedInputs).toEqual([]);
  });

  it('does not start a context command without a queue or while awaiting approval', async () => {
    const { app, runtime, post } = await fixture();
    app.project.conversation = { commands: [{ command: 'compact', label: 'Summarize', action: { kind: 'prompt', text: '/compact' } }] };
    let finish!: (report: Report) => void;
    vi.mocked(runtime.run).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await post({ type: 'send', text: 'Working', params: {} });
    await vi.waitFor(() => expect(runtime.run).toHaveBeenCalledOnce());
    expect((await post({ type: 'command', command: 'compact', params: {} })).status).toBe(400);
    expect(app.controller!.current.queuedInputs).toEqual([]);
    finish({ status: 'waiting_for_input', pendingUserInput: { requestId: 'approval', nodeName: 'approve', title: 'Approve', params: [] } });
    await app.controller!.idle();
    app.project.conversation.inputQueue = { enabled: true };
    expect((await post({ type: 'command', command: 'compact', params: {} })).status).toBe(400);
    expect(runtime.run).toHaveBeenCalledOnce();
  });

  it('runs declared commands after a durable foreground finishes while its worker remains alive', async () => {
    const { app, runtime, post } = await fixture();
    app.project.conversation = { durable: { enabled: true }, recovery: { enabled: true }, commands: [
      { command: 'export', label: 'Export', action: { kind: 'export' } },
      { command: 'compact', label: 'Summarize', action: { kind: 'prompt', text: '/compact' } },
    ] };
    let finish!: (report: Report) => void;
    vi.mocked(runtime.run).mockImplementationOnce((request, emit) => new Promise(resolve => {
      finish = resolve;
      emit({ type: 'node_chunk', chunk: { type: 'output_item_start', item: { id: 'agent-session', metadata: { kind: 'agent-session' }, content: {
        version: 1, ownerId: 'owner', revision: 1, conversationId: 1, foreground: false, tasks: [], history: [], receipts: [],
        conversations: [{ id: 1, title: 'Main', background: false }], contexts: [],
        turns: [{ requestId: `${request.runId}:agent:build`, conversationId: 1, prompt: 'First', mode: 'reject', status: 'done', epoch: 0, entryId: 1, answerId: 2, items: [] }],
      } } } });
    }));
    runtime.agentControl = vi.fn(async (_runId, command) => ({ requestId: command.requestId, conversationId: 1, status: 'accepted' as const }));
    try {
      await post({ type: 'send', text: 'First', params: {}, attachments: [] });
      await vi.waitFor(() => expect(app.controller!.current.agent).toBeDefined());
      expect(app.controller!.running).toBe(false); expect(app.controller!.hasRuns).toBe(true);
      await post({ type: 'draft', text: 'Unsent', attachments: [] });
      const exported = await post({ type: 'command', command: 'export', params: {} });
      expect(exported.status).toBe(200);
      expect((await exported.json()).messages[0].type).toBe('download');
      expect((await post({ type: 'command', command: 'compact', params: {} })).status).toBe(200);
      expect(runtime.agentControl).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ type: 'compact' }), app.controller!.current.id, undefined);
      expect(app.controller!.current.draft?.text).toBe('Unsent');
      expect(runtime.run).toHaveBeenCalledOnce();
    } finally { finish?.({ status: 'success' }); await app.controller!.idle(); }
  });

  it('uses the Core resolved from the project and isolates development aliases', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'steamharness-web-runtime-')); folders.push(directory);
    await mkdir(path.join(directory, 'node_modules'));
    const harnessRoot = await resolveHarnessRoot();
    await symlink(harnessRoot, path.join(directory, 'node_modules/steamharness'), process.platform === 'win32' ? 'junction' : 'dir');
    const harnessVersion = JSON.parse(await readFile(path.join(harnessRoot, 'package.json'), 'utf8')).version;
    await writeProjectFixture(path.join(directory, 'package.json'), JSON.stringify({ id: randomUUID(), name: 'project-runtime', type: 'module', devDependencies: { 'steamharness': harnessVersion }, version: "0.1.0",  defaultEntry: 'main', entries: [{entryId:'main',name:'Main',type:'workflow',root:'.',entry:'index.ts'}] }));
    await writeFile(path.join(directory, 'index.ts'), `
      const flow = steamharness.defineProject({ name: 'test', run() { return {
        errCode: 0, errMessage: '', text: 'project runtime',
        llmServer: process.env.STEAMHARNESS_AI_SERVER_URL,
        llmToken: process.env.STEAMHARNESS_AI_API_KEY,
        llmLoginIsCurrent: process.env.STEAMHARNESS_AI_API_KEY === process.env.STEAMHARNESS_SERVER_ADMIN_KEY,
        assistantEnvironmentEmpty: !process.env.STEAMHARNESS_DEVELOPER_ASSISTANT_HOST && !process.env.STEAMHARNESS_DEVELOPER_ASSISTANT_WORKDIR && !process.env.STEAMHARNESS_DEVELOPER_ASSISTANT_WORKSPACE_MANIFEST
      }; } });
      export const executor = steamharness.defineExecutor({
        projectType: 'workflow', defaultEntrypoint: 'main',
        entrypoints: [steamharness.defineEntrypoint({ id: 'main', title: 'Main', workflow: flow,
        params: [
          { kind: 'auxiliary', id: 'formatting', label: 'Project formatting', fields: [
            { name: 'compact', flag: '--compact', type: 'boolean', label: 'Compact output', defaultValue: 'true' }
          ] },
          { kind: 'quick', id: 'audience-menu', label: 'Project audience', summary: ['audience'], fields: [
            { name: 'audience', flag: '--audience', type: 'string', control: 'select', label: 'Audience', options: [] }
          ] },
          { kind: 'auxiliary', id: 'delivery-panel', label: 'Delivery', fields: [
            { name: 'delivery', flag: '--delivery', type: 'string', control: 'select', label: 'Delivery', defaultValue: 'draft', options: [
              { value: 'draft', label: 'Draft' }, { value: 'published', label: 'Published' }
            ] }
          ] },
          { kind: 'auxiliary', id: 'brief-panel', label: 'Project brief', fields: [
            { name: 'brief', flag: '--brief', type: 'string', label: 'Project brief', control: 'textarea', defaultValue: 'Explain the project' }
          ] }
        ],
        resolveParams() { return { params: { audience: {
          value: 'developers', resolvedOptions: [{ value: 'developers', label: 'Developers' }, { value: 'operators', label: 'Operators' }],
          options: { operators: { disabled: true } }
        } } }; },
        createInput() { return {}; }
        })]
      });
    `);
    vi.stubEnv('TSX_TSCONFIG_PATH', path.join(directory, 'missing.json'));
    vi.stubEnv('STEAMHARNESS_LOCAL_HARNESS_ROOT', '/missing/core');
    vi.stubEnv('STEAMHARNESS_AI_SERVER_URL', 'https://old-account.test');
    vi.stubEnv('STEAMHARNESS_AI_API_KEY', 'old-account-token');
    vi.stubEnv('STEAMHARNESS_DEVELOPER_ASSISTANT_HOST', 'vscode');
    vi.stubEnv('STEAMHARNESS_DEVELOPER_ASSISTANT_WORKDIR', '/old-workspace');
    vi.stubEnv('STEAMHARNESS_DEVELOPER_ASSISTANT_WORKSPACE_MANIFEST', '/old-workspace/workspace.json');
    let activeConnection: { serverUrl: string; accessToken: string; aiServerUrl?: string; aiAccessToken?: string } | undefined;
    const runtime = createWebRuntime(directory, path.join(testDataDirectory(directory)), () => activeConnection);
    try {
      const inspected = await runtime.inspect([directory]); expect(inspected.errors).toEqual([]);
      expect((inspected.projects[0] as unknown as { runtime: { harnessPath: string } }).runtime.harnessPath).toBe(path.join(harnessRoot, 'dist', 'index.js'));
      const project = { ...inspected.projects[0], uri: '' };
      const entrypoint = project.entrypoints![0];
      expect(entrypoint.fields.map(field => field.name)).toEqual(['compact', 'audience', 'delivery', 'brief']);
      expect(entrypoint.fields).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'compact', defaultValue: 'true' }),
        expect.objectContaining({ name: 'delivery', defaultValue: 'draft' }),
        expect.objectContaining({ name: 'brief', control: 'textarea', defaultValue: 'Explain the project' }),
      ]));
      expect(entrypoint.paramLayout).toEqual({ actions: [
        { kind: 'auxiliary', id: 'formatting', label: 'Project formatting', params: ['compact'] },
        { kind: 'quick', id: 'audience-menu', label: 'Project audience', summary: ['audience'], params: ['audience'] },
        { kind: 'auxiliary', id: 'delivery-panel', label: 'Delivery', params: ['delivery'] },
        { kind: 'auxiliary', id: 'brief-panel', label: 'Project brief', params: ['brief'] },
      ] });
      expect(entrypoint.paramResolver).toEqual({ enabled: true });
      expect(await runtime.resolveParams(project, { args: [], draftText: '', inputMode: 'form', trigger: { kind: 'init' } }, 'main')).toMatchObject({
        params: { audience: {
          value: 'developers', resolvedOptions: [{ value: 'developers', label: 'Developers' }, { value: 'operators', label: 'Operators' }],
          options: { operators: { disabled: true } },
        } },
      });
      const report = await runtime.run({ project, conversationId: 'offline-test', runId: 'test-run', args: [] }, () => {});
      expect(report.status).toBe('success'); expect(report.output?.items?.[0].content).toMatchObject({ text: 'project runtime', llmServer: '', llmLoginIsCurrent: true, assistantEnvironmentEmpty: true });
      activeConnection = { serverUrl: 'https://current-account.test', accessToken: 'current-account-token', aiServerUrl: 'https://current-ai.test', aiAccessToken: 'current-ai-token' };
      const signedIn = await runtime.run({ project, conversationId: 'offline-test', runId: 'signed-in-run', args: [] }, () => {});
      expect(signedIn.output?.items?.[0].content).toMatchObject({ llmServer: activeConnection.aiServerUrl, llmLoginIsCurrent: false });
      const restrictedRuntime = createWebRuntime(directory, path.join(directory, 'restricted-data'), () => activeConnection, { allowSystemAi: false });
      try {
        const restricted = await restrictedRuntime.run({ project, conversationId: 'offline-test', runId: 'restricted-run', args: [] }, () => {});
        expect(restricted.output?.items?.[0].content).toMatchObject({ llmServer: '', llmToken: '', llmLoginIsCurrent: false });
      } finally { restrictedRuntime.dispose(); }
      activeConnection = undefined;
      const signedOut = await runtime.run({ project, conversationId: 'offline-test', runId: 'signed-out-run', args: [] }, () => {});
      expect(signedOut.output?.items?.[0].content).toMatchObject({ llmServer: '', llmLoginIsCurrent: true });
      project.requiresLogin = true;
      await expect(runtime.run({ project, conversationId: 'offline-test', runId: 'local-run', args: [] }, () => {})).resolves.toMatchObject({ status: 'success' });
      await expect(runtime.resolveParams(project, { args: [], draftText: '', inputMode: 'form', trigger: { kind: 'init' } }, 'main')).resolves.toMatchObject({
        params: { audience: { value: 'developers' } },
      });
    } finally { runtime.dispose(); }
  }, 30_000);

  it('accepts delayed pipe chunks, large uploads and split UTF-8 filenames', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'steamharness-web-pipe-')); folders.push(directory);
    await mkdir(path.join(directory, 'node_modules'));
    const harnessRoot = await resolveHarnessRoot();
    await symlink(harnessRoot, path.join(directory, 'node_modules/steamharness'), process.platform === 'win32' ? 'junction' : 'dir');
    await writeProjectFixture(path.join(directory, 'package.json'), JSON.stringify({ type: 'module' }));
    const filename = '\u6587\u4ef6.txt';
    const content = Buffer.alloc(256 * 1024, 'x');
    const request = Buffer.from(JSON.stringify({ method: 'upload', project: { folderPath: directory, id: randomUUID(), entryId: 'main' },
      storageDir: path.join(testDataDirectory(directory)), conversationId: 'pipe-conversation',
      files: [{ name: filename, mimeType: 'text/plain', data: content.toString('base64') }],
    }));
    const split = request.indexOf(Buffer.from(filename)) + 1;
    const child = spawn(process.execPath, [fileURLToPath(new URL('../../dist/web/worker.mjs', import.meta.url))], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; }); child.stderr.on('data', data => { stderr += data; });
    child.stdin.on('error', () => undefined);
    const closed = new Promise<number | null>((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
    const remainder = setTimeout(() => child.stdin.end(request.subarray(split)), 750);
    try {
      child.stdin.write(request.subarray(0, split));
      expect(await closed, stderr || stdout).toBe(0);
      const response = JSON.parse(stdout.split('\n').find(line => line.startsWith('__STEAMHARNESS_WEB__'))!.slice('__STEAMHARNESS_WEB__'.length));
      expect(response.kind).toBe('result'); expect(response.value[0].name).toBe(filename);
      expect(await readFile(response.value[0].path)).toEqual(content);
    } finally { clearTimeout(remainder); if (child.exitCode === null) { child.kill('SIGKILL'); await closed; } }
  }, 15_000);
});

it.each(['foreground', 'all'])('binds a %s stop across process replacement to the original run and exact task identities', async scope => {
  const { app, post } = await fixture();
  const current = app.controller!.current;
  current.activeRunId = 'restored-run';
  current.agent = { version: 1, ownerId: 'replacement', revision: 1, conversationId: 1, foreground: true, backgroundCount: 0, epoch: 0,
    configuration: { version: 0, provider: 'fixture', model: 'test', effort: 'off' }, prompt: { hash: 'digest', version: 1 }, plan: { version: 0, items: [] },
    conversations: [{ id: 1, title: 'Main', background: false }],
    tasks: [{ id: 42, conversationId: 1, kind: 'pi.generation', label: 'Model', status: 'running', background: false, stopping: false, blockedOn: [] }],
    history: [], turns: [], receipts: [], records: [], contexts: [], usage: [] };
  const control = vi.spyOn(app.controller, 'agentCommand').mockResolvedValue({ requestId: 'original-stop', conversationId: 1, status: 'accepted' });
  const stop = vi.spyOn(app.controller, 'stop').mockResolvedValue();
  const request = { type: 'agent-command', sessionId: current.id, agentOwner: 'exited-owner', runId: 'restored-run', taskIds: [42], errorScope: 'stop',
    command: { type: 'cancel', scope, requestId: 'original-stop' } };
  expect((await post({ ...request, taskIds: [43] })).status).toBe(400);
  expect((await post({ ...request, runId: 'another-run' })).status).toBe(400);
  expect((await post({ ...request, taskIds: [] })).status).toBe(400);
  expect((await post({ ...request, command: { ...request.command, type: 'reset' } })).status).toBe(400);
  if (scope === 'all') expect((await post({ ...request, agentOwner: undefined, runId: 'another-run' })).status).toBe(400);
  expect(control).not.toHaveBeenCalled();
  expect(stop).not.toHaveBeenCalled();
  const stopped = await post(request);
  const result = await stopped.json();
  expect(stopped.status, JSON.stringify(result)).toBe(200);
  if (scope === 'all') {
    expect(stop).toHaveBeenCalledExactlyOnceWith(current, 'original-stop');
    expect(control).not.toHaveBeenCalled();
    expect(result.messages).toContainEqual(expect.objectContaining({ type: 'stopped', requestId: 'original-stop' }));
  } else expect(control).toHaveBeenCalledExactlyOnceWith(current.id, request.command);
});
