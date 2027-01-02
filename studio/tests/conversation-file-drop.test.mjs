import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { kernelLock } from './helpers/kernel-lock.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const patch = path.join(root, 'patches/0050-studio-conversation-file-drop.patch');
const localBridgePatch = path.join(root, 'patches/0184-studio-local-file-path-bridge.patch');
const toolsPatch = path.join(root, 'patches/0344-studio-bot-tools-file-drop.patch');
const helper = await readFile(path.join(root, 'upstream/vscode/src/vs/workbench/contrib/webview/browser/studioWebviewDrop.ts'), 'utf8');

function fixture() {
  const listeners = new Map(), messages = [];
  const code = ts.transpileModule(helper.replace(/^import .*;\r?\n/gm, '').replace('export class StudioWebviewDrop', 'class StudioWebviewDrop') + '\nglobalThis.Drop = StudioWebviewDrop;', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  class Disposable {
    items = []; _register(item) { this.items.push(item); return item; }
    dispose() { for (const item of this.items) item.dispose(); }
  }
  const context = {
    Disposable, EventType: { DRAG_START: 'dragstart', DRAG_OVER: 'dragover', DROP: 'drop' },
    addDisposableListener: (_window, type, listener, capture) => { assert.equal(capture, type !== 'dragstart'); listeners.set(type, listener); return { dispose: () => listeners.delete(type) }; },
    containsDragType: event => event.supported !== false, extractEditorsDropData: event => event.editors ?? [],
    isAbsolute: path.isAbsolute, getPathForFile: file => file.nativePath,
    URI: { parse: value => ({ scheme: new URL(value).protocol.slice(0, -1), toString: () => value }), file: pathToFileURL },
  };
  runInNewContext(code, context);
  const drop = new context.Drop(message => messages.push(JSON.parse(JSON.stringify(message))));
  let visible = true, blocked = 0;
  drop.mount({ closest: () => null, checkVisibility: () => visible,
    getBoundingClientRect: () => ({ left: 20, top: 30, right: 220, bottom: 330, width: 200, height: 300 }) }, {}, () => blocked++);
  const dispatch = (type = 'drop', extra = {}) => {
    const event = { clientX: 100, clientY: 100, prevented: false, stopped: false,
      preventDefault() { this.prevented = true; }, stopImmediatePropagation() { this.stopped = true; },
      dataTransfer: { getData: () => '' }, ...extra };
    listeners.get(type)(event); return event;
  };
  return { drop, messages, dispatch, listeners, hide: () => { visible = false; }, get blocked() { return blocked; } };
}

test('only an active, visible conversation lets a file drag from outside the frame pass over its iframe', () => {
  const f = fixture();
  f.dispatch('dragstart');
  f.drop.update('bot:current');
  f.dispatch('dragstart', { supported: false });
  f.dispatch('dragstart', { defaultPrevented: true });
  assert.equal(f.blocked, 0);
  const start = f.dispatch('dragstart', { clientX: 350 });
  assert.equal(start.prevented || start.stopped, false);
  assert.equal(f.blocked, 1);
  assert.equal(f.dispatch('dragover', { clientX: 350 }).prevented, false);
  assert.equal(f.dispatch('dragover').dataTransfer.dropEffect, 'copy');
  f.hide();
  f.dispatch('dragstart');
  assert.equal(f.blocked, 1);
});

test('native VS Code and external file paths reach only the currently enabled project frame', () => {
  const f = fixture();
  assert.equal(f.dispatch().prevented, false); f.drop.update('project:conversation:1');
  assert.equal(f.dispatch('dragover').prevented, true);
  const resource = value => ({ scheme: 'file', toString: () => value });
  const event = f.dispatch('drop', { editors: [{ resource: resource('file:///Desktop/folder') }, { resource: resource('file:///work/a%20b.ts') }, { resource: resource('file:///Desktop/folder') }] });
  assert.equal(event.stopped, true);
  assert.deepEqual(f.messages, [{ type: 'workflow-host', drop: { target: 'project:conversation:1', paths: ['file:///Desktop/folder', 'file:///work/a%20b.ts'] } }]);
  assert.equal(f.dispatch('drop', { clientX: 300 }).prevented, false);
  assert.equal(f.dispatch('drop', { supported: false }).prevented, false);
  f.hide(); assert.equal(f.dispatch().prevented, false);
  f.drop.update(undefined); assert.equal(f.dispatch().prevented, false);
  f.drop.dispose(); assert.equal(f.listeners.size, 0);
});

test('native URI drops preserve encoded names and exclude remote resources', () => {
  const f = fixture(); f.drop.update('new-target');
  f.dispatch('drop', { editors: [{ resource: { scheme: 'https' } }], dataTransfer: { getData: () => '# comment\r\nfile:///tmp/a%23.txt\r\nhttps://example.com' } });
  assert.deepEqual(f.messages[0].drop, { target: 'new-target', paths: ['file:///tmp/a%23.txt'] });
});

test('resolves native-backed Files by path only for the currently advertised conversation', () => {
  const f = fixture(), nativePath = path.resolve('desktop file #.zip');
  const request = { target: 'assistant:one', requestId: 'drop', files: [{ nativePath }] };
  f.drop.resolveLocalFiles(request);
  assert.equal(f.messages.length, 0);
  f.drop.update(request.target);
  f.drop.resolveLocalFiles({ ...request, target: 'other' });
  f.drop.resolveLocalFiles({ ...request, files: Array(33).fill(request.files[0]) });
  assert.equal(f.messages.length, 0);
  f.drop.resolveLocalFiles(request);
  assert.deepEqual(f.messages.at(-1), { type: 'workflow-host', localFilePaths: { version: 1, target: request.target, requestId: request.requestId, paths: [pathToFileURL(nativePath).href] } });
  f.drop.resolveLocalFiles({ ...request, files: [...request.files, { path: nativePath }] });
  assert.deepEqual(f.messages.at(-1).localFilePaths.paths, []);
});

test('the integrated drag bridge patch reverses and reapplies against the pinned kernel without modifying the active checkout', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'studio-drop-patch-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const config = await kernelLock();
  const files = ['src/vs/workbench/contrib/webview/browser/webviewElement.ts', 'src/vs/workbench/contrib/webview/browser/studioWebviewDrop.ts',
    'src/vs/workbench/browser/studioFolderBrowser.ts', 'src/vs/workbench/contrib/webview/test/browser/webviewElement.test.ts'];
  const original = files.map(filename => execFileSync('git', ['show', `${config.commit}:${filename}`], { cwd: path.join(root, config.path) }));
  for (const [index, filename] of files.entries()) {
    await mkdir(path.dirname(path.join(directory, filename)), { recursive: true });
    await writeFile(path.join(directory, filename), original[index]);
  }
  const apply = async (filename, ...flags) => {
    const input = (await readFile(filename, 'utf8')).replace(/\r\n/g, '\n');
    for (const check of [['--check'], []]) {
      execFileSync('git', ['-c', 'core.autocrlf=false', 'apply', ...flags, ...check, '-'], { cwd: directory, input });
    }
  };
  const series = [patch, localBridgePatch, toolsPatch];
  for (const filename of series.toReversed()) await apply(filename, '--reverse');
  for (const filename of series) await apply(filename);
  assert.deepEqual(await Promise.all(files.map(filename => readFile(path.join(directory, filename)))), original);
});
