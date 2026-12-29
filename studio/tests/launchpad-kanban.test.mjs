import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import inventory from '../config/capabilities.json' with { type: 'json' };

const require = createRequire(import.meta.url);
const { outputFiles: [bundle] } = await build({ stdin: {
  resolveDir: fileURLToPath(new URL('../extensions/studio-workstation/src/', import.meta.url)),
  contents: `export { createBotChatRuntime } from './bot-chat-runtime'; export { registerBotChatView } from './bot-chat-view';`,
}, bundle: true, platform: 'node', format: 'cjs', write: false, external: ['vscode'] });

test('Kanban mounts only the trusted board entry without a history worker or a conversation selection', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'studio-launchpad-board-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folderPath = path.join(root, 'project.code-workspace'), projectId = randomUUID();
  await mkdir(path.join(folderPath, 'board'), { recursive: true });
  await writeFile(path.join(folderPath, 'steamharness.json'), JSON.stringify({ id: projectId, name: 'Mixed', version: '1.0.0', defaultEntry: 'agent',
    entries: [{ entryId: 'agent', type: 'bot', name: 'Agent', root: '.', entry: 'index.ts' }, { entryId: 'board', root: 'board' }] }));
  await writeFile(path.join(folderPath, 'board', 'steamharness.json'), JSON.stringify({ name: 'Board', type: 'kanban', webApp: { service: 'example' } }));
  let trusted = true, provider, list, dispose, mount;
  const disposable = { dispose() {} };
  const vscode = { workspace: { isTrusted: true }, Disposable: { from: () => disposable },
    commands: { registerCommand: (id, fn) => { assert.equal(id, 'studio.internalListKanbanBoards'); list = fn; return disposable; } },
    window: { registerWebviewViewProvider: (id, p) => { assert.equal(id, 'studio.launchpadKanban'); provider = p; return disposable; } } };
  const module = { exports: {} };
  runInNewContext(bundle.text, { module, exports: module.exports, Buffer, URL, process, setTimeout, clearTimeout, AbortController, AbortSignal, DOMException,
    require: name => name === 'vscode' ? vscode : require(name) });
  for (const id of ['studio.internalListKanbanBoards', 'studio.launchpadKanban', 'studio.internalKanbanPreview']) assert.ok(inventory.services.includes(id));
  const scope = { data: root, workspace: { owner: 'a' }, lifetime: new AbortController() };
  const runtime = module.exports.createBotChatRuntime('no-history-worker', async () => scope,
    { isBuiltinProjectDirectory: () => false, trusted: async dir => dir === folderPath && trusted }, 'kanban');
  const target = { owner: 'a', uri: pathToFileURL(folderPath).href, projectId, entryId: 'board' };
  const inspect = async () => ({ projects: [{ id: projectId, entryId: 'board', folderPath, projectType: 'kanban' }] });
  module.exports.registerBotChatView({ kanbanWorkbench: runtime, inspect }, async (...args) => {
    mount = args;
    return { closed: new Promise(() => {}), async dispose() {} };
  }, 'kanban');
  const other = { ...target, entryId: 'agent' };
  const catalogue = await list('a', [target, other]);
  assert.equal(catalogue.groups.length, 1);
  assert.equal(catalogue.groups[0].entryId, 'board');
  assert.equal(catalogue.groups[0].sessions.length, 0);
  assert.equal(catalogue.groups[0].kanbanRunning, false);
  const activity = path.join(root, 'projects', projectId, 'entries', 'board', 'activity');
  await mkdir(activity, { recursive: true });
  const file = path.join(activity, randomUUID() + '.json');
  const writeActivity = projectDirectory => writeFile(file, JSON.stringify({
    version: 1, pid: process.pid, updatedAt: Date.now(), projectId, projectDirectory,
    entryId: 'board', projectType: 'kanban', kanbanRunning: true, runs: [],
  }));
  await writeActivity(path.join(root, 'other-copy'));
  assert.equal((await list('a', [target])).groups[0].kanbanRunning, false);
  await writeActivity(folderPath);
  assert.equal((await list('a', [target])).groups[0].kanbanRunning, true);
  await rm(file);
  assert.equal((await list('a', [target])).groups[0].kanbanRunning, false);
  assert.equal(catalogue.blocked[0].entryId, 'agent');
  assert.equal(await list('b', [target]), undefined);
  const signal = new AbortController().signal;
  assert.equal(await runtime.resolve(other, inspect, signal), undefined);
  const resolved = await runtime.resolve(target, inspect, signal);
  assert.equal(await resolved.check(), true);
  const view = { onDidDispose: fn => { dispose = fn; return disposable; } };
  t.after(() => dispose?.());
  await provider.resolveWebviewView(view, { state: { ...target, request: randomUUID(), conversationId: randomUUID(), create: true } },
    { onCancellationRequested: () => disposable });
  assert.equal(mount[0].entryId, 'board');
  assert.equal(mount[3], undefined);
  assert.equal(mount[4], false);
  view.visible = true;
  vscode.commands.executeCommand = async () => 'cancelled';
  await assert.rejects(mount[5]({ kind: 'workbench', target }), { name: 'AbortError' });
  vscode.commands.executeCommand = async () => undefined;
  await assert.rejects(mount[5]({ kind: 'workbench', target }), /Unable to open the resource/);
  vscode.commands.executeCommand = async () => { view.visible = false; return undefined; };
  await assert.rejects(mount[5]({ kind: 'project' }), { name: 'AbortError' });
  trusted = false;
  assert.equal(await resolved.check(), false);
  assert.equal((await list('a', [target])).groups.length, 0);
  trusted = true;
  scope.lifetime.abort();
  assert.equal(await resolved.check(), false);
});
