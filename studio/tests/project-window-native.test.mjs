import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ROOT, applyPatches } from '../scripts/distribution.mjs';
import { kernelLock } from './helpers/kernel-lock.mjs';

const compiled = await build({ stdin: { contents: `
  export { URI } from './upstream/vscode/src/vs/base/common/uri';
  export * from './upstream/vscode/src/vs/platform/window/common/studioProjectWindow';
  export * from './upstream/vscode/src/vs/platform/windows/electron-main/studioProjectWindow';
`, resolveDir: process.cwd() }, bundle: true, platform: 'node', format: 'cjs', write: false,
  plugins: [{ name: 'window-types', setup(plugin) {
    plugin.onResolve({ filter: /^\.\/window\.js$/ }, args => args.importer.endsWith('/window/common/studioProjectWindow.ts') ? { path: 'window', namespace: 'window-mock' } : undefined);
    plugin.onLoad({ filter: /.*/, namespace: 'window-mock' }, () => ({ contents: `
      export const isFolderToOpen = value => !!value.folderUri;
      export const isWorkspaceToOpen = value => !!value.workspaceUri;
      export const isFileToOpen = value => !!value.fileUri;
    ` }));
  } }] });

function fixture(language = 'en') {
  const module = { exports: {} };
  runInNewContext(compiled.outputFiles[0].text, { module, exports: module.exports, _VSCODE_NLS_LANGUAGE: language,
    performance, setTimeout, clearTimeout, setInterval, clearInterval, TextDecoder, TextEncoder, URL, crypto: globalThis.crypto });
  const f = { choice: 0, dialogs: [], opens: [], destroyed: false };
  const window = { id: 7, win: { isDestroyed: () => f.destroyed } };
  const windows = { getWindowById: id => id === 7 ? window : undefined, getFocusedWindow: () => window, getLastActiveWindow: () => window,
    open: async config => { f.opens.push(config); return [window]; } };
  return Object.assign(f, module.exports, {
    open: config => module.exports.openWithProjectWindowChoice(config, windows, async (windowId, options) => {
      f.dialogs.push({ windowId, options }); await f.beforeChoice?.(); return { response: f.choice };
    }),
  });
}

for (const language of ['en', 'zh-cn', 'fr']) {
  for (const response of [0, 1, 2]) {
    test(`${language}: native project opening respects choice ${response} and preserves the remote target`, async () => {
      const f = fixture(language); f.choice = response;
      const config = { urisToOpen: [{ workspaceUri: 'vscode-remote://host/demo.code-workspace' }], remoteAuthority: 'ssh-remote+host', contextWindowId: 7 };
      const opened = await f.open(config);
      assert.equal(f.dialogs.length, 1); assert.equal(f.dialogs[0].windowId, 7);
      assert.equal(f.dialogs[0].options.buttons[1], language === 'zh-cn' ? '在当前窗口打开' : 'Open in Current Window');
      assert.equal(f.dialogs[0].options.cancelId, 2);
      assert.equal(f.opens.length, response === 2 ? 0 : 1);
      if (response === 2) { assert.equal(opened, undefined); }
      else {
        assert.equal(opened.length, 1);
        assert.equal(f.opens[0].forceNewWindow, response === 0); assert.equal(f.opens[0].forceReuseWindow, response === 1);
        assert.equal(f.opens[0].remoteAuthority, config.remoteAuthority); assert.equal(f.opens[0].contextWindowId, 7);
      }
      assert.equal(config.forceReuseWindow, undefined);
    });
  }
}

test('explicit window choices, file opens and workspace-folder edits never ask twice', async () => {
  const f = fixture();
  for (const config of [
    { urisToOpen: [{ folderUri: '/project' }], forceNewWindow: true },
    { urisToOpen: [{ folderUri: '/project' }], forceReuseWindow: true },
    { urisToOpen: [{ folderUri: '/project' }], addMode: true },
    { urisToOpen: [{ folderUri: '/project' }], removeMode: true },
    { urisToOpen: [{ fileUri: { path: '/file.txt' } }] }, { urisToOpen: [] },
  ]) { await f.open(config); }
  assert.deepEqual(f.dialogs, []); assert.equal(f.opens.length, 6);
  assert.equal(f.shouldChooseProjectWindow([{ folderUri: '/project' }], { forceNewWindow: false, forceReuseWindow: false }), true);
  assert.equal(f.shouldChooseProjectWindow([{ fileUri: { path: '/demo.code-workspace' } }]), true);
});

test('closing the source window during a native dialog cancels the project open', async () => {
  const f = fixture(); f.beforeChoice = () => { f.destroyed = true; };
  assert.equal(await f.open({ urisToOpen: [{ folderUri: '/project' }] }), undefined);
  assert.deepEqual(f.opens, []);
});

test('switching projects only selects a ready native window for the same account and URI', () => {
  const { URI, findStudioProjectWindow } = fixture();
  const uri = URI.file('/projects/report');
  const botUri = URI.file('/profile/report.code-workspace');
  const owner = 'a'.repeat(64), otherOwner = 'b'.repeat(64);
  const owners = new WeakMap();
  const window = (id, workspace, owner, options = {}) => {
    const window = { id, openedWorkspace: workspace, isReady: true, ...options };
    if (owner !== undefined) owners.set(window, owner);
    return window;
  };
  const project = { id: 'source', uri };
  const first = window(1, project, owner), second = window(2, project, owner);
  const other = window(3, project, otherOwner), restoring = window(4, project, null);
  const reloading = window(5, project, owner, { isReady: false });
  const sameName = window(6, { id: 'another', uri: URI.file('/another/report') }, owner);
  const bot = window(7, { id: 'bot', configPath: botUri }, owner);
  const local = window(8, project, undefined), launchpad = window(9, project, owner, { isStudioLaunchpad: true });
  const windows = [other, restoring, reloading, sameName, first, second, bot, local, launchpad];
  assert.deepEqual([
    findStudioProjectWindow(windows, owners, uri, owner, 3)?.id,
    findStudioProjectWindow(windows, owners, uri, owner, 2)?.id,
    findStudioProjectWindow(windows, owners, uri, undefined)?.id,
    findStudioProjectWindow(windows, owners, botUri, owner)?.id,
    findStudioProjectWindow(windows, owners, botUri, otherOwner)?.id,
    findStudioProjectWindow(windows.filter(w => w !== first && w !== second), owners, uri, owner)?.id,
  ], [1, 2, 8, 7, undefined, undefined]);
});

test('the native launch request is scoped to the single project folder rather than another window', () => {
  const f = fixture();
  const folder = f.URI.parse('vscode-remote://ssh-remote+host/projects/aggregate');
  const other = f.URI.parse('vscode-remote://ssh-remote+other/projects/aggregate');
  const run = { studioProjectEntry: { entryId: 'board' }, forceNewWindow: true };
  const explicit = f.studioEntryForOpenables([{ folderUri: folder.toJSON() }], run);
  assert.equal(explicit.uri, folder.toString());
  assert.equal(f.studioEntryForFolder(explicit, folder).entryId, 'board');
  assert.equal(f.studioEntryForFolder(explicit, other), undefined);
  assert.equal(f.studioEntryForFolder(explicit, undefined), undefined);
  assert.equal(f.studioEntryForOpenables([{ folderUri: folder }, { folderUri: other }], run), undefined);
  assert.equal(f.studioEntryForOpenables([{ workspaceUri: folder }], run), undefined);
  assert.equal(f.studioEntryForOpenables([{ folderUri: folder }], { ...run, addMode: true }), undefined);
  const defaultEntry = f.studioEntryForOpenables([{ folderUri: folder }], { studioProjectEntry: {} });
  assert.equal(f.studioEntryForFolder(defaultEntry, folder).entryId, undefined);
});

test('Bot conversation launches keep the default entry and route to the exact folder or managed workspace', () => {
  const f = fixture();
  const conversationId = '11aabbcc-1234-1234-1234-abc012345678';
  const folder = f.URI.file('/projects/chat');
  const workspace = f.URI.file('/studio/instances/bot.code-workspace');
  const options = { studioProjectEntry: { conversationId } };
  const assistantNotice = 'local-' + conversationId;
  const handoff = { studioProjectEntry: { conversationId, assistantNotice } };
  const ide = f.studioEntryForOpenables([{ folderUri: folder }], handoff);
  assert.equal(f.studioEntryForWorkspace(ide, { id: 'project', uri: folder }).assistantNotice, assistantNotice);
  assert.equal(f.studioEntryForOpenables([{ workspaceUri: workspace }], handoff).assistantNotice, assistantNotice);
  for (const invalid of [{ assistantNotice }, { assistantNotice: 'bad', conversationId }, { assistantNotice, conversationId, botMemory: true }]) {
    assert.equal(f.studioEntryForOpenables([{ folderUri: folder }], { studioProjectEntry: invalid }), undefined);
  }
  const project = f.studioEntryForOpenables([{ folderUri: folder }], options);
  assert.equal(project.entryId, undefined);
  assert.equal(f.studioEntryForWorkspace(project, { id: 'project', uri: folder }).conversationId, conversationId);
  const managed = f.studioEntryForOpenables([{ workspaceUri: workspace }], options);
  assert.equal(f.studioEntryForWorkspace(managed, { id: 'managed', configPath: workspace }).conversationId, conversationId);
  assert.equal(f.studioEntryForWorkspace(managed, { id: 'different', configPath: f.URI.file('/another.code-workspace') }), undefined);
  assert.equal(f.studioEntryForOpenables([{ workspaceUri: workspace }], { studioProjectEntry: { conversationId: 'malformed' } }), undefined);
});

test('artifact library launches once for the selected Bot folder or managed instance', () => {
  const f = fixture();
  const folder = f.URI.file('/projects/chat');
  const instance = f.URI.file('/studio/instances/bot.code-workspace');
  const options = { studioProjectEntry: { entryId: 'assistant', botArtifacts: true } };
  const bot = f.studioEntryForOpenables([{ folderUri: folder }], options);
  assert.equal(f.studioEntryForWorkspace(bot, { id: 'bot', uri: folder }).botArtifacts, true);
  assert.equal(bot.entryId, 'assistant');
  const managed = f.studioEntryForOpenables([{ workspaceUri: instance }], options);
  assert.deepEqual({ ...f.studioEntryForWorkspace(managed, { id: 'copy', configPath: instance }) }, { uri: instance.toString(), botArtifacts: true });
  assert.equal(f.studioEntryForWorkspace(managed, { id: 'another', configPath: f.URI.file('/studio/instances/different.code-workspace') }), undefined);
  assert.equal(f.studioEntryForOpenables([{ folderUri: folder }], { studioProjectEntry: { botArtifacts: 'true' } }), undefined);
});

test('memory management carries only the selected Bot entry or managed workspace', () => {
  const f = fixture(), folder = f.URI.file('/projects/chat'), workspace = f.URI.file('/studio/instances/bot.code-workspace');
  const options = { studioProjectEntry: { entryId: 'assistant', botMemory: true } };
  assert.deepEqual({ ...f.studioEntryForOpenables([{ folderUri: folder }], options) }, { uri: folder.toString(), entryId: 'assistant', botMemory: true });
  const managed = f.studioEntryForOpenables([{ workspaceUri: workspace }], options);
  assert.deepEqual({ ...f.studioEntryForWorkspace(managed, { id: 'copy', configPath: workspace }) }, { uri: workspace.toString(), botMemory: true });
  assert.equal(f.studioEntryForWorkspace(managed, { id: 'copy', configPath: f.URI.file('/unrelated.code-workspace') }), undefined);
  assert.equal(f.studioEntryForOpenables([{ folderUri: folder }], { studioProjectEntry: { botMemory: 'true' } }), undefined);
  assert.equal(f.studioEntryForOpenables([{ folderUri: folder }], { studioProjectEntry: { botMemory: true, botArtifacts: true } }), undefined);
});

test('the project-window patch reproduces the kernel changes repeatedly without changing the index', async t => {
  const fixture = await mkdtemp(path.join(tmpdir(), 'studio-project-window-patch-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const kernel = path.join(fixture, 'vscode');
  const upstream = await kernelLock();
  const hostFiles = ['src/vs/platform/window/common/studioProjectWindow.ts', 'src/vs/platform/windows/electron-main/studioProjectWindow.ts',
    'src/vs/platform/native/electron-main/nativeHostMainService.ts', 'src/vs/platform/menubar/electron-main/menubar.ts',
    'src/vs/workbench/services/host/browser/browserHostService.ts'];
  const files = [...hostFiles, 'src/vs/workbench/browser/parts/media/studioMode.css',
    'src/vs/workbench/browser/parts/auxiliarybar/auxiliaryBarPart.ts', 'src/vs/workbench/browser/parts/auxiliarybar/auxiliaryBarActions.ts',
    'src/vs/workbench/browser/parts/sidebar/sidebarPart.ts', 'src/vs/workbench/browser/parts/studioMode.ts'];
  const source = path.join(ROOT, upstream.path);
  const present = execFileSync('git', ['ls-tree', '-r', '--name-only', upstream.commit, '--', ...files], { cwd: source, encoding: 'utf8' }).trim().split('\n');
  for (const file of present.filter(Boolean)) {
    await mkdir(path.dirname(path.join(kernel, file)), { recursive: true });
    await writeFile(path.join(kernel, file), execFileSync('git', ['show', `${upstream.commit}:${file}`], { cwd: source }));
  }
  const git = args => execFileSync('git', args, { cwd: kernel, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-q']);
  const patchDirectory = path.join(ROOT, 'patches');
  const fixturePatches = path.join(fixture, 'patches');
  await mkdir(fixturePatches);
  // The 1.150 port replaces the old window-host and rail histories on the new base.
  const patches = [];
  for (const name of (await readdir(patchDirectory)).filter(name => name >= '0252-' && name.endsWith('.patch')).sort()) {
    const content = (await readFile(path.join(patchDirectory, name), 'utf8')).replaceAll('\r\n', '\n');
    const relevant = content.split(/(?=^diff --git )/m).filter(part => files.some(file => part.startsWith(`diff --git a/${file} b/${file}\n`))).join('');
    if (!relevant) continue;
    const patch = path.join(fixturePatches, name);
    await writeFile(patch, relevant);
    patches.push(patch);
  }
  const sources = directory => Promise.all(files.map(async file => (await readFile(path.join(directory, file), 'utf8')).replaceAll('\r\n', '\n')));
  const expected = await sources(source);
  assert.ok(patches.length > 0);
  for (const patch of patches.reverse()) {
    try { git(['apply', '--reverse', '--check', patch]); }
    catch {
      // A new, uncommitted patch may not yet be present in the pinned kernel.
      git(['apply', '--check', patch]);
      continue;
    }
    git(['apply', '--reverse', patch]);
  }
  git(['add', '--all']);
  git(['-c', 'user.name=Studio Test', '-c', 'user.email=studio@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', `core.hooksPath=${path.join(fixture, 'hooks')}`, 'commit', '--quiet', '-m', 'kernel fixture']);
  const index = git(['write-tree']);
  for (let attempt = 0; attempt < 2; attempt++) {
    await applyPatches(fixture, kernel);
    assert.deepEqual(await sources(kernel), expected);
    assert.equal(git(['write-tree']), index);
  }
});
