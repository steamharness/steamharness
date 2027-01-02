import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
const mocks = {
  'localization-host': '',
  'project-icons': 'import * as vscode from "vscode"; export class ProjectIcons { inspect(uri) { return vscode.workspace.testMetadata(uri); } resolveBuiltinProjects(dirs) { return vscode.workspace.testBuiltins(dirs); } onDidChange() { return { dispose() {} }; } get() {} getAvatarUrl() {} getVersion() {} dispose() {} }',
  workflow: 'export async function activateProject() { return {}; }',
  'workflow-auth': 'import * as vscode from "vscode"; export async function activateProjectAccount() { return { setProjectSidebar() {}, workspace: vscode.workspace.testAccount, getConnection() {}, waitForWorkspaceAccount() {}, onDidChange() { return { dispose() {} }; } }; }',
  'document-preview': 'export function activateDocumentPreviews() {}',
  'start-page': 'export class StudioStartController { dispose() {} }',
  'studio-services': 'export async function activateStudioServices() {}',
};
const compiled = await build({ stdin: { contents: `
  export { activate } from './extensions/studio-workstation/src/extension';
  export { openProjectFolder } from './extensions/studio-workstation/src/project-window';
  export { configureLocalization } from './extensions/studio-workstation/src/localization';
`, resolveDir: process.cwd() }, bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], write: false,
  plugins: [{ name: 'unrelated-activation', setup(plugin) {
    plugin.onResolve({ filter: /^\.\// }, args => {
      const name = args.path.slice(2);
      if (args.importer.replaceAll('\\', '/').endsWith('/src/extension.ts') && Object.hasOwn(mocks, name)) { return { path: name, namespace: 'activation-mock' }; }
    });
    plugin.onLoad({ filter: /.*/, namespace: 'activation-mock' }, args => ({ contents: mocks[args.path], loader: 'ts' }));
  } }] });
const chinese = JSON.parse(await readFile(new URL('../extensions/studio-workstation/l10n/bundle.l10n.zh-cn.json', import.meta.url), 'utf8'));
const uri = value => ({ scheme: new URL(value).protocol.slice(0, -1), path: new URL(value).pathname, fsPath: new URL(value).pathname, toString: () => value });

async function fixture(t, language = 'en', browser = false, launcher = {}) {
  const callbacks = new Map(), storage = new Map(), disposable = { dispose() {} };
  const f = { choice: 'new', dialogs: [], opens: [], warnings: [], warningDialogs: [], errors: [], storage, folders: [uri('file:///projects/demo')] };
  const vscode = {
    env: { uiKind: browser ? 2 : 1 }, FileType: { Directory: 2 }, UIKind: { Desktop: 1, Web: 2 },
    EventEmitter: class { event = () => disposable; fire() {} dispose() {} },
    Uri: { parse: uri },
    workspace: { workspaceFolders: [], testAccount: () => f.account, testMetadata: () => f.metadata, testBuiltins: dirs => f.builtins?.(dirs) ?? dirs, getConfiguration: () => ({ get: (_key, fallback) => fallback }),
      onDidChangeWorkspaceFolders: () => disposable, onDidChangeConfiguration: () => disposable,
      fs: { stat: async () => { if (f.statError) { throw f.statError; } if (f.missing) { throw { code: 'FileNotFound' }; } return { type: 2 }; } } },
    window: { onDidChangeWindowState: () => disposable, createOutputChannel: () => ({ appendLine() {}, dispose() {} }), showOpenDialog: async () => f.folders,
      showErrorMessage: async message => { f.errors.push(message); }, showWarningMessage: async (message, options, ...buttons) => {
        f.warnings.push(message); f.warningDialogs.push({ message, options, buttons });
        return f.warningChoice?.(buttons);
      },
      showInformationMessage: async (message, options, ...buttons) => {
        f.dialogs.push({ message, options, buttons });
        return f.select ? f.select(buttons) : f.choice === 'new' ? buttons[0] : f.choice === 'current' ? buttons[1] : undefined;
      } },
    commands: { registerCommand: (name, callback) => { callbacks.set(name, callback); return disposable; },
      executeCommand: async (name, ...args) => name === 'studio.internalIsLaunchpad' ? f.launchpad === true : name === 'vscode.openFolder' ? f.opens.push({ uri: args[0].toString(), options: { ...args[1] } }) : callbacks.get(name)?.(...args) },
  };
  const module = { exports: {} };
  runInNewContext(compiled.outputFiles[0].text, { module, exports: module.exports, require: name => name === 'vscode' ? vscode : require(name), URL, AbortController, clearTimeout, Date });
  module.exports.configureLocalization(language === 'zh-cn' ? chinese : {}, language);
  const context = { extension: { packageJSON: { version: '0.1.0' } }, subscriptions: [],
    globalState: { get: key => storage.get(key), update: async (key, value) => storage.set(key, value) } };
  await module.exports.activate(context, launcher);
  t.after(() => context.subscriptions.forEach(item => item.dispose()));
  return Object.assign(f, { execute: vscode.commands.executeCommand, open: module.exports.openProjectFolder });
}

test('a partial first launch keeps requesting scans until all built-ins are ready, with bounded failure recovery', async t => {
  let listing;
  const f = await fixture(t, 'en', false, { async listBuiltinProjectDirectories() {
    if (!listing) throw new Error('Temporarily unavailable');
    return listing;
  } });
  const read = () => f.execute('studio.internalListBuiltinProjects');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  assert.equal((await read()).pending, true);
  listing = { directories: ['assistant'], incomplete: true };
  const partial = await read();
  assert.equal(partial.pending, true);
  assert.deepEqual(partial.projects, ['assistant']);
  listing = { directories: ['assistant', 'analysis'] };
  f.builtins = () => ['analysis'];
  assert.equal((await read()).pending, true, 'a metadata miss is not a confirmed removal');
  f.builtins = undefined;
  assert.equal((await read()).pending, false);
  listing = { directories: [], incomplete: true };
  assert.equal((await read()).pending, true);
  now += 31_000;
  assert.equal((await read()).pending, false, 'a broken installation must not trap the workbench in startup');
  listing = { directories: [], pending: true };
  assert.equal((await read()).pending, true, 'explicit staging is independent of error recovery');
  listing = { directories: [] };
  assert.equal((await read()).pending, false);
});

test('a built-in scan cannot publish cards from a previous account or forget a preview during recovery', async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const f = await fixture(t, 'en', false, { async listBuiltinProjectDirectories() {
    return { directories: [], incomplete: true };
  } });
  f.account = { owner: 'A' };
  assert.equal(await f.execute('studio.internalResolveLibraryPreviewProject', 'A', 'file:///assistant', true), undefined);
  f.builtins = () => { started.resolve(); return release.promise; };
  const read = f.execute('studio.internalListBuiltinProjects');
  await started.promise;
  f.account = { owner: 'B' };
  release.resolve(['assistant-A']);
  const result = await read;
  assert.equal(result.pending, true);
  assert.equal(result.projects.length, 0);
});

for (const language of ['en', 'zh-cn']) {
  test(`${language}: removing a recent project waits for confirmation and preserves other records and the workspace`, async t => {
    const f = await fixture(t, language);
    const project = { uri: 'file:///projects/demo', label: 'Demo <project>', kind: 'folder', lastOpened: 1 };
    const other = { ...project, uri: 'file:///other/demo' };
    const concurrent = { ...project, uri: 'vscode-remote://ssh-remote+host/projects/demo' };
    f.storage.set('studio.recentProjects', [project, other]);
    const imported = [project, other, concurrent].map(entry => ({ id: '294b1eec-23fa-42cf-9fd3-2417f71c0570', uri: entry.uri, name: entry.label }));
    f.storage.set('studio.importedProjects', imported);
    let answer;
    f.warningChoice = () => new Promise(resolve => { answer = resolve; });
    const removing = f.execute('studio.removeRecentProject', project);
    assert.deepEqual(f.storage.get('studio.recentProjects'), [project, other]);
    const dialog = f.warningDialogs[0];
    assert.deepEqual(dialog.buttons.map(button => button.title), language === 'en' ? ['Remove from Recent Projects', 'Cancel'] : ['从最近项目中移除', '取消']);
    assert.equal(dialog.message, language === 'en' ? 'Remove "Demo <project>" from recent projects?' : '要将“Demo <project>”从最近项目中移除吗？');
    assert.equal(dialog.options.modal, true);
    assert.equal(dialog.options.detail, language === 'en'
      ? 'This only removes the recent entry. The project files and current workspace will not be affected.'
      : '此操作只移除最近记录，不会删除项目文件或关闭当前工作区。');
    answer(undefined); await removing;
    assert.deepEqual(f.storage.get('studio.recentProjects'), [project, other]);
    assert.deepEqual(f.storage.get('studio.importedProjects'), imported);
    const confirmed = f.execute('studio.removeRecentProject', project);
    f.storage.set('studio.recentProjects', [project, other, concurrent]);
    answer(f.warningDialogs.at(-1).buttons[0]); await confirmed;
    assert.deepEqual(JSON.parse(JSON.stringify(f.storage.get('studio.recentProjects'))), [other, concurrent]);
    assert.deepEqual(JSON.parse(JSON.stringify(f.storage.get('studio.importedProjects'))), imported.slice(1));
    assert.deepEqual({ opens: f.opens, errors: f.errors }, { opens: [], errors: [] });
  });

  for (const command of ['studio.openRecentProject', 'studio.openFolder', 'studio.openWorkspace']) {
    for (const choice of ['new', 'current', undefined]) {
      test(`${language}: ${command} respects the ${choice ?? 'cancelled'} window choice`, async t => {
        const f = await fixture(t, language); f.choice = choice;
        const project = { uri: 'vscode-remote://ssh-remote+host/projects/demo.code-workspace', label: 'Remote Project', kind: 'workspace', lastOpened: 1 };
        await f.execute(command, project);
        assert.equal(f.dialogs.length, 1);
        assert.equal(f.dialogs[0].options.modal, true);
        assert.equal(f.dialogs[0].message, language === 'en' ? 'Where would you like to open the project?' : '在何处打开项目？');
        assert.equal(f.dialogs[0].buttons[1], language === 'en' ? 'Open in Current Window' : '在当前窗口打开');
        assert.equal(f.opens.length, choice ? 1 : 0);
        if (choice) {
          assert.deepEqual(f.opens[0], { uri: command === 'studio.openRecentProject' ? project.uri : 'file:///projects/demo',
            options: { forceNewWindow: choice === 'new', forceReuseWindow: choice === 'current' } });
        }
        assert.deepEqual(f.errors, []);
      });
    }
  }
}

test('cancelled pickers and invalid or missing recent projects never show a window-choice dialog', async t => {
  const f = await fixture(t); f.folders = undefined;
  await f.execute('studio.openFolder'); await f.execute('studio.openWorkspace');
  await f.execute('studio.openRecentProject'); await f.execute('studio.openRecentProject', { uri: 'javascript:alert(1)' });
  await f.execute('studio.removeRecentProject'); await f.execute('studio.removeRecentProject', { uri: 'javascript:alert(1)' });
  f.missing = true;
  await f.execute('studio.openRecentProject', { uri: 'file:///missing', label: 'Missing', kind: 'folder', lastOpened: 1 });
  assert.deepEqual(f.opens, []); assert.deepEqual(f.dialogs, []); assert.deepEqual(f.warnings, []);
});

test('opening a deleted recent project silently forgets its imported registration while permission failures retain it', async t => {
  const f = await fixture(t);
  const project = { uri: 'file:///project', label: 'Project', kind: 'folder', lastOpened: 1 };
  const imported = { id: '294b1eec-23fa-42cf-9fd3-2417f71c0570', uri: project.uri, name: project.label };
  f.storage.set('studio.recentProjects', [project]); f.storage.set('studio.importedProjects', [imported]);
  f.statError = { code: 'NoPermissions', message: 'Access denied' };
  await f.execute('studio.openRecentProject', project);
  assert.deepEqual({ recent: f.storage.get('studio.recentProjects'), imported: f.storage.get('studio.importedProjects') },
    { recent: [project], imported: [imported] });
  f.statError = { code: 'FileNotFound' }; f.errors.length = 0;
  await f.execute('studio.openRecentProject', project);
  assert.deepEqual({ recent: [...f.storage.get('studio.recentProjects')], imported: [...f.storage.get('studio.importedProjects')], warnings: f.warnings, errors: f.errors, opens: f.opens },
    { recent: [], imported: [], warnings: [], errors: [], opens: [] });
});

test('clearing recent projects also removes their imported registrations', async t => {
  const f = await fixture(t);
  const project = { uri: 'file:///project', label: 'Project', kind: 'folder', lastOpened: 1 };
  f.storage.set('studio.recentProjects', [project]);
  f.storage.set('studio.importedProjects', [{ id: '294b1eec-23fa-42cf-9fd3-2417f71c0570', uri: project.uri, name: project.label }]);
  f.warningChoice = buttons => buttons[0];
  await f.execute('studio.clearRecentProjects');
  assert.deepEqual({ recent: [...f.storage.get('studio.recentProjects')], imported: [...f.storage.get('studio.importedProjects')] }, { recent: [], imported: [] });
});

test('the library pin command is scoped by owner and handles relocation, clearing and explicit removal', async t => {
  const f = await fixture(t), key = 'studio.recentProjects';
  const a = { uri: 'file:///one/demo', kind: 'folder', label: 'Demo', lastOpened: 1 }, b = { ...a, uri: 'file:///two/demo', lastOpened: 2 };
  f.storage.set(key, [b, a]);
  const pin = (row, next, owner = null, from) => f.execute('studio.internalSetLibraryPinned', owner, row, next, from);
  assert.equal(await pin(a, true, 'other'), false);
  assert.equal(await pin({ ...a, uri: 'command:unknown' }, true), false);
  assert.equal(await pin(a, true), true);
  const stamp = f.storage.get(key)[1].pinnedAt;
  assert.ok(stamp > 0);
  assert.equal(f.storage.get(key)[0].pinnedAt, undefined);
  assert.equal(f.storage.get(key)[1].lastOpened, 1);
  const moved = { ...a, uri: 'file:///moved' };
  assert.equal(await pin(moved, true, null, a.uri), true);
  assert.equal(f.storage.get(key).find(row => row.uri === moved.uri).pinnedAt, stamp);
  assert.equal(f.storage.get(key).find(row => row.uri === a.uri), undefined);
  f.warningChoice = buttons => buttons[0];
  await f.execute('studio.clearRecentProjects');
  assert.deepEqual([...f.storage.get(key)].map(({ uri }) => uri), [moved.uri]);
  await f.execute('studio.removeRecentProject', moved);
  assert.equal(f.storage.get(key).length, 0);
});

test('a disposed project view cannot open a window after the dialog resolves', async t => {
  const f = await fixture(t);
  const dialog = Promise.withResolvers(), selection = Promise.withResolvers();
  let active = true;
  f.select = buttons => { dialog.resolve(buttons); return selection.promise; };
  const opening = f.open(uri('file:///projects/demo'), () => active);
  const [newWindow] = await dialog.promise;
  active = false; selection.resolve(newWindow); await opening;
  assert.deepEqual(f.opens, []);
});

for (const browser of [false, true]) {
  test(`the ${browser ? 'web' : 'desktop'} launchpad opens projects ${browser ? 'in a new tab' : 'in a separate window'} without prompting`, async t => {
    const f = await fixture(t, 'en', browser);
    f.launchpad = true;
    await f.open(uri('file:///projects/demo'));
    assert.deepEqual(f.dialogs, []);
    assert.deepEqual(f.opens, [{ uri: 'file:///projects/demo', options: { forceNewWindow: true, forceReuseWindow: false } }]);
  });
}


test('guest Store imports are recorded against the inspected directory and release', async t => {
  const f = await fixture(t), directory = 'file:///downloads/Bot';
  const evidence = { projectId: 'e8db9313-e95c-4531-835a-cf04a4af3ac8', version: '0.1.3', entryId: 'cd002c6b-3572-433a-9d7f-844709b3aad0', releaseId: '30234525-fbdf-4417-9915-c001ab665812' };
  f.metadata = { projectId: evidence.projectId, projectName: 'Bot', version: evidence.version, distribution: 'download' };
  const record = data => f.execute('studio.internalEditWorkspaceHistory', null, 'import', [directory], data);
  assert.equal(await record({ ...evidence, version: '0.1.4' }), false);
  assert.equal(await record({ ...evidence, entryId: 'invalid' }), false);
  assert.equal(f.storage.has('studio.importedProjects'), false);
  assert.equal(await record(evidence), true); assert.equal(await record(evidence), true);
  assert.deepEqual(JSON.parse(JSON.stringify(f.storage.get('studio.importedProjects'))), [{ uri: directory, id: evidence.projectId, name: 'Bot', version: evidence.version,
    storeRelease: { entryId: evidence.entryId, releaseId: evidence.releaseId } }]);
});
