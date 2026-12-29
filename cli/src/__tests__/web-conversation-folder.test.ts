import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { writeProjectFixture } from '../../scripts/test-project-fixture.mjs';
import { DEVELOPER_ASSISTANT_PROJECT_ID } from '../web/assistant-project';
import { parseHostConfiguration } from '../web/host-config';
import { seedTestSessions, startWebServer } from './web-test-storage';
import type { Project, Runtime } from '../web/workflow-types';

const open = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return { ...original, spawn: (command: string, ...args: unknown[]) => {
    if (!['open', 'explorer.exe', 'xdg-open'].includes(command)) return Reflect.apply(original.spawn, undefined, [command, ...args]);
    open(command, ...args);
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    queueMicrotask(() => child.emit('spawn'));
    return child;
  } };
});

it('opens only the directory saved for the requested conversation', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'steamharness-web-folder-')));
  const directory = path.join(root, 'Project with spaces');
  const dataDir = path.join(root, 'data');
  const entry = { entryId: 'main', type: 'bot' as const, root: '.', entry: 'index.ts', name: 'Bot' };
  const project: Project = { id: randomUUID(), entryId: entry.entryId, defaultEntry: entry.entryId, projectType: 'bot', uri: '',
    folderPath: directory, entryRoot: directory, name: entry.name, aggregateName: entry.name, entries: [entry], fields: [], entrypoints: [],
    conversation: { folderSelection: { enabled: true } } };
  const runtime: Runtime = { available: true, inspect: async () => ({ projects: [project], errors: [] }),
    resolveParams: vi.fn(), run: vi.fn(async () => ({ status: 'success' })), uploadFiles: vi.fn(), readFile: vi.fn(),
    deleteFiles: vi.fn(), cancelConversation: vi.fn(), deleteConversation: vi.fn(), cancel: vi.fn(), dispose: vi.fn() };
  let app: Awaited<ReturnType<typeof startWebServer>> | undefined;
  vi.stubEnv('STEAMHARNESS_CLI_AUTH_DIR', path.join(root, 'auth'));
  try {
    await mkdir(directory);
    await writeProjectFixture(path.join(directory, 'package.json'), JSON.stringify({ id: project.id, name: 'folder-test',
      version: '0.1.0', defaultEntry: entry.entryId, entries: [entry] }));
    await writeFile(path.join(directory, 'index.ts'), 'export {};');
    app = await startWebServer({ projectDir: directory, dataDir, runtime });
    const entryUrl = new URL(app.url);
    const capability = new URLSearchParams(entryUrl.hash.slice(1)).get('session');
    const endpoint = new URL('api/message', entryUrl);
    const post = (body: object, token = capability, origin = entryUrl.origin) => fetch(endpoint, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body),
    });
    const id = app.controller!.current.id;
    const request = { type: 'conversation-open-folder', id, path: root };
    expect((await post(request, '')).status).toBe(401);
    expect((await post(request, capability, 'https://example.test')).status).toBe(403);
    expect((await post(request)).ok).toBe(false);
    expect(open).not.toHaveBeenCalled();

    const sent = await post({ type: 'send', text: 'Review this folder', params: {}, attachments: [], workdir: directory });
    expect(sent.ok).toBe(true);
    expect((await sent.json()).messages[0]).toMatchObject({ localWorkingFolders: true, sessions: [expect.objectContaining({ id, workdir: directory })] });
    expect((await post({ type: 'new' })).ok).toBe(true);
    expect(app.controller!.current.id).not.toBe(id);
    expect((await post(request)).ok).toBe(true);
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^(open|explorer\.exe|xdg-open)$/), [directory],
      expect.objectContaining({ shell: false }));
    expect((await post({ ...request, id: randomUUID() })).ok).toBe(false);
    expect(open).toHaveBeenCalledTimes(1);
  } finally {
    await app?.close();
    await rm(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
});

it('remembers the last selected working folder per project across restarts and clears it explicitly', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'steamharness-web-last-folder-')));
  const projectDir = path.join(root, 'bot');
  const folderA = path.join(root, 'folder-a');
  const folderB = path.join(root, 'folder-b');
  const dataDir = path.join(root, 'data');
  const entry = { entryId: 'main', type: 'bot' as const, root: '.', entry: 'index.ts', name: 'Bot' };
  const project: Project = { id: randomUUID(), entryId: entry.entryId, defaultEntry: entry.entryId, projectType: 'bot', uri: '',
    folderPath: projectDir, entryRoot: projectDir, name: entry.name, aggregateName: entry.name, entries: [entry], fields: [], entrypoints: [],
    conversation: { folderSelection: { enabled: true } } };
  const runtime: Runtime = { available: true, inspect: async () => ({ projects: [project], errors: [] }),
    resolveParams: vi.fn(), run: vi.fn(async () => ({ status: 'success' })), uploadFiles: vi.fn(), readFile: vi.fn(),
    deleteFiles: vi.fn(), cancelConversation: vi.fn(), deleteConversation: vi.fn(), cancel: vi.fn(), dispose: vi.fn() };
  let app: Awaited<ReturnType<typeof startWebServer>> | undefined;
  vi.stubEnv('STEAMHARNESS_CLI_AUTH_DIR', path.join(root, 'auth'));
  const start = async (resourceProjects: string[] = [folderA, folderB]) => {
    app = await startWebServer({ projectDir, dataDir, runtime, host: { surface: 'editor', resourceProjects } });
    const entryUrl = new URL(app.url);
    const capability = new URLSearchParams(entryUrl.hash.slice(1)).get('session');
    const endpoint = new URL('api/message', entryUrl);
    const post = (body: object) => fetch(endpoint, {
      method: 'POST', headers: { Authorization: `Bearer ${capability}`, 'Content-Type': 'application/json', Origin: entryUrl.origin }, body: JSON.stringify(body),
    });
    return { app, post };
  };
  try {
    await Promise.all([mkdir(projectDir), mkdir(folderA), mkdir(folderB)]);
    await writeProjectFixture(path.join(projectDir, 'package.json'), JSON.stringify({ id: project.id, name: 'last-folder-test',
      version: '0.1.0', defaultEntry: entry.entryId, entries: [entry] }));
    await writeFile(path.join(projectDir, 'index.ts'), 'export {};');

    // Fresh project starts with no remembered folder.
    let session = await start();
    let ready = await (await session.post({ type: 'ready' })).json();
    expect(ready.messages[0].project.conversation.folderSelection.lastWorkdir).toBeNull();

    // Sending a conversation with folderA persists folderA as the remembered folder.
    const sent = await session.post({ type: 'send', text: 'Inspect A', params: {}, attachments: [], workdir: folderA });
    expect(sent.ok).toBe(true);
    expect((await sent.json()).messages[0].project.conversation.folderSelection.lastWorkdir).toBe(folderA);
    await session.app.close();

    // Restarting restores folderA from persistent storage.
    session = await start();
    ready = await (await session.post({ type: 'ready' })).json();
    expect(ready.messages[0].project.conversation.folderSelection.lastWorkdir).toBe(folderA);

    // Updating the selection via set-last-workdir switches to folderB immediately and survives restart.
    const updated = await (await session.post({ type: 'set-last-workdir', requestId: 'req-b', workdir: folderB })).json();
    expect(updated.messages[0].project.conversation.folderSelection.lastWorkdir).toBe(folderB);
    expect(updated.messages[1]).toMatchObject({ type: 'last-workdir-updated', requestId: 'req-b', workdir: folderB });
    await session.app.close();

    session = await start();
    ready = await (await session.post({ type: 'ready' })).json();
    expect(ready.messages[0].project.conversation.folderSelection.lastWorkdir).toBe(folderB);
    await session.app.close();

    // Removing the remembered directory from disk gracefully falls back to null.
    await rm(folderB, { recursive: true, force: true });
    session = await start([folderA, folderB]);
    ready = await (await session.post({ type: 'ready' })).json();
    expect(ready.messages[0].project.conversation.folderSelection.lastWorkdir).toBeNull();

    // Selecting folderA and then explicitly clearing keeps lastWorkdir null even though history contains folderA.
    await session.post({ type: 'set-last-workdir', requestId: 'req-a', workdir: folderA });
    const cleared = await (await session.post({ type: 'set-last-workdir', requestId: 'req-clear', workdir: null })).json();
    expect(cleared.messages[0].project.conversation.folderSelection.lastWorkdir).toBeNull();
    expect(cleared.messages[1]).toMatchObject({ type: 'last-workdir-updated', requestId: 'req-clear', workdir: null });
    await session.app.close();

    session = await start([folderA]);
    ready = await (await session.post({ type: 'ready' })).json();
    expect(ready.messages[0].project.conversation.folderSelection.lastWorkdir).toBeNull();
    await session.app.close();

    // Projects with prior conversation workdir history but no explicit folder-selection record fall back to the most recent valid workdir.
    const legacyDataDir = path.join(root, 'legacy-data');
    await seedTestSessions(legacyDataDir, [
      { id: randomUUID(), title: 'Older', createdAt: 10, updatedAt: 10, workdir: projectDir, messages: [{ id: 'u1', role: 'user', content: 'old' }] },
      { id: randomUUID(), title: 'Recent', createdAt: 20, updatedAt: 20, workdir: folderA, messages: [{ id: 'u2', role: 'user', content: 'recent' }] },
    ]);
    app = await startWebServer({ projectDir, dataDir: legacyDataDir, runtime, host: { surface: 'editor', resourceProjects: [folderA] } });
    const legacyUrl = new URL(app.url);
    const legacyToken = new URLSearchParams(legacyUrl.hash.slice(1)).get('session');
    const legacyReady = await (await fetch(new URL('api/message', legacyUrl), {
      method: 'POST', headers: { Authorization: `Bearer ${legacyToken}`, 'Content-Type': 'application/json', Origin: legacyUrl.origin }, body: JSON.stringify({ type: 'ready' }),
    })).json();
    expect(legacyReady.messages[0].project.conversation.folderSelection.lastWorkdir).toBe(folderA);
  } finally {
    await app?.close();
    await rm(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
});

it('preselects the folder opened by a Bot instance and uses it for file mentions and the first turn', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'steamharness-folder-instance-')));
  const projectDir = path.join(root, 'source'), workdir = path.join(root, 'Review notes'), other = path.join(root, 'other');
  const entry = { entryId: 'main', type: 'bot' as const, root: '.', entry: 'index.ts', name: 'Review Bot', folderContext: true };
  const project: Project = { id: randomUUID(), entryId: entry.entryId, defaultEntry: entry.entryId, projectType: 'bot', uri: '',
    folderPath: projectDir, entryRoot: projectDir, name: entry.name, aggregateName: entry.name, entries: [entry], fields: [], entrypoints: [],
    conversation: { folderSelection: { enabled: true } } };
  const runtime: Runtime = { available: true, inspect: async () => ({ projects: [project], errors: [] }),
    resolveParams: vi.fn(), run: vi.fn(async () => ({ status: 'success' })), uploadFiles: vi.fn(), readFile: vi.fn(),
    deleteFiles: vi.fn(), cancelConversation: vi.fn(), deleteConversation: vi.fn(), cancel: vi.fn(), dispose: vi.fn() };
  let app: Awaited<ReturnType<typeof startWebServer>> | undefined;
  vi.stubEnv('STEAMHARNESS_CLI_AUTH_DIR', path.join(root, 'auth'));
  try {
    await Promise.all([mkdir(projectDir), mkdir(workdir), mkdir(other)]);
    await writeProjectFixture(path.join(projectDir, 'package.json'), JSON.stringify({ id: project.id, name: 'review-bot',
      version: '0.1.0', defaultEntry: entry.entryId, entries: [entry] }));
    await writeFile(path.join(projectDir, 'index.ts'), 'export {};');
    const file = path.join(workdir, 'chapter.md');
    await writeFile(file, 'Review');
    const folderBot = { id: randomUUID(), projectId: project.id, directory: workdir, background: false };
    app = await startWebServer({ projectDir, dataDir: path.join(root, 'data'), runtime,
      host: { surface: 'editor', folderBot, resourceProjects: [other, workdir] } });
    const url = new URL(app.url);
    const post = async (body: object) => {
      const response = await fetch(new URL('api/message', url), { method: 'POST',
        headers: { Authorization: `Bearer ${url.hash.slice('#session='.length)}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      expect(response.ok).toBe(true);
      return (await response.json()).messages[0];
    };
    const ready = await post({ type: 'ready' });
    expect(ready.project.conversation.folderSelection).toEqual({ enabled: true, lastWorkdir: workdir, options: [
      { id: workdir, name: path.basename(workdir), path: workdir }, { id: other, name: path.basename(other), path: other },
    ] });
    expect(ready.project.folderPath).toBe(projectDir);
    expect((await post({ type: 'project-mention-files', sessionId: ready.activeId, requestId: 'files', query: 'chapter' })).value.files)
      .toEqual([{ name: 'chapter.md', path: file }]);
    await post({ type: 'send', text: 'Review', params: {}, attachments: [] });
    expect(app.controller!.current.workdir).toBe(workdir);
    await vi.waitFor(() => expect(runtime.run).toHaveBeenCalledWith(expect.objectContaining({ workdir }), expect.any(Function)));
    await post({ type: 'new' });
    expect((await post({ type: 'ready' })).project.conversation.folderSelection.lastWorkdir).toBe(workdir);
    expect((await post({ type: 'set-last-workdir', workdir: other })).project.conversation.folderSelection.lastWorkdir).toBe(other);
    expect((await post({ type: 'set-last-workdir', workdir: null })).project.conversation.folderSelection.lastWorkdir).toBeNull();
  } finally {
    await app?.close();
    await rm(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
});

it('uses the editor workspace for new assistant conversations while retaining saved conversation folders', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'steamharness-assistant-folder-')));
  const projectDir = path.join(root, 'assistant');
  const workdir = path.join(root, 'workspace');
  const savedWorkdir = path.join(root, 'saved-folder');
  const dataDir = path.join(root, 'data');
  const entry = { entryId: 'main', type: 'bot' as const, root: '.', entry: 'index.ts', name: 'Assistant' };
  const project: Project = { id: DEVELOPER_ASSISTANT_PROJECT_ID, entryId: entry.entryId, defaultEntry: entry.entryId, projectType: 'bot', uri: '',
    folderPath: projectDir, entryRoot: projectDir, name: entry.name, aggregateName: entry.name, entries: [entry], fields: [], entrypoints: [],
    conversation: { folderSelection: { enabled: true } } };
  const runtime: Runtime = { available: true, inspect: async () => ({ projects: [project], errors: [] }),
    resolveParams: vi.fn(), run: vi.fn(async () => ({ status: 'success' })), uploadFiles: vi.fn(), readFile: vi.fn(),
    deleteFiles: vi.fn(), cancelConversation: vi.fn(), deleteConversation: vi.fn(), cancel: vi.fn(), dispose: vi.fn() };
  let app: Awaited<ReturnType<typeof startWebServer>> | undefined;
  vi.stubEnv('STEAMHARNESS_CLI_AUTH_DIR', path.join(root, 'auth'));
  const start = async (workspaceBound?: true) => {
    const assistant = { standalone: true, workdir, workspaceBound, roots: [{ uri: 'file:///workspace', folderPath: workdir, name: 'Workspace' }] };
    const host = parseHostConfiguration({ type: 'configure', surface: 'assistant', assistant, assistantProjectDir: projectDir,
      resourceProjects: [savedWorkdir] });
    app = await startWebServer({ projectDir, dataDir, runtime, host });
    const url = new URL(app.url);
    return async (body: object) => {
      const response = await fetch(new URL('api/message', url), { method: 'POST',
        headers: { Authorization: `Bearer ${url.hash.slice('#session='.length)}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      expect(response.ok).toBe(true);
      return response.json();
    };
  };
  try {
    await Promise.all([mkdir(projectDir), mkdir(workdir), mkdir(savedWorkdir)]);
    await writeProjectFixture(path.join(projectDir, 'package.json'), JSON.stringify({ id: project.id, name: 'assistant-folder-test',
      version: '0.1.0', defaultEntry: entry.entryId, entries: [entry] }));
    await writeFile(path.join(projectDir, 'index.ts'), 'export {};');
    const savedId = randomUUID();
    await seedTestSessions(dataDir, [{ id: savedId, title: 'Saved conversation', workdir: savedWorkdir,
      messages: [{ id: 'old-message', role: 'user', content: 'Inspect saved folder' }] }]);

    const unbound = await start();
    const ready = await unbound({ type: 'ready' });
    expect(ready.messages[0].project.conversation.folderSelection).toMatchObject({ enabled: true, lastWorkdir: savedWorkdir });
    await app!.close();

    const bound = await start(true);
    const boundReady = await bound({ type: 'ready' });
    expect(boundReady.messages[0].project.conversation).not.toHaveProperty('folderSelection');
    expect((await bound({ type: 'set-last-workdir', requestId: 'old-picker', workdir: savedWorkdir })).messages).toEqual([]);

    await bound({ type: 'select', id: savedId });
    await bound({ type: 'send', text: 'Continue', params: {}, attachments: [] });
    await vi.waitFor(() => expect(runtime.run).toHaveBeenCalledWith(expect.objectContaining({ conversationId: savedId, workdir: savedWorkdir }), expect.any(Function)));

    await bound({ type: 'new' });
    const sent = await bound({ type: 'send', text: 'Inspect the editor workspace', params: {}, attachments: [], workdir: savedWorkdir });
    const newId = sent.messages[0].activeId;
    expect(newId).not.toBe(savedId);
    expect(sent.messages[0].sessions.find((session: { id: string }) => session.id === newId)).not.toHaveProperty('workdir');
    await vi.waitFor(() => expect(runtime.run).toHaveBeenCalledWith(expect.objectContaining({ conversationId: newId, workdir: undefined,
      project: expect.objectContaining({ assistant: expect.objectContaining({ workdir }) }) }), expect.any(Function)));
  } finally {
    await app?.close();
    await rm(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
});
