import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { createRequire } from 'node:module';
import path from 'node:path';
import { build } from 'esbuild';
import ts from 'typescript';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);
const workflow = await readFile(new URL('../extensions/studio-workstation/src/workflow.ts', import.meta.url), 'utf8');
const parsed = ts.createSourceFile('workflow.ts', workflow, ts.ScriptTarget.Latest, true);
let releaseAction, updateEntry;
function find(node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(parsed) === 'updateEntry') updateEntry = node.initializer;
  if (ts.isCallExpression(node) && node.arguments[0]?.text === 'studio.openProjectRelease') releaseAction = node.arguments[1];
  ts.forEachChild(node, find);
}
find(parsed);
assert.ok(releaseAction);
const actionCode = ts.transpileModule(`globalThis.action = ${releaseAction.getText(parsed)}`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

test('release run opens only the prepared directory in a separate window', async () => {
  const calls = [], source = { uri: 'file:///source', folderPath: '/source', entryId: 'map', aggregateName: 'Demo' };
  const context = {
    projectScanReady: true, lockedWindow: false,
    currentProject: () => source,
    launcher: {
      prepareDistribution: async (project, snapshot) => { assert.equal(project, source); assert.equal(snapshot, true); return { mode: 'release', directory: '/source/dist/steamharness/release/snapshots/build/map', entries: ['agent', 'map'] }; },
      inspect: () => { throw new Error('The source window must not mount the release.'); },
    },
    openReleaseProjectWindow: (...args) => calls.push(args),
    vscode: { ProgressLocation: { Notification: 15 }, workspace: { isTrusted: true, textDocuments: [] },
      window: { withProgress: async (_options, run) => run({ report() {} }, { onCancellationRequested: () => ({ dispose() {} }) }) } },
    t: value => value, AbortController, Error,
  };
  runInNewContext(actionCode, context); await context.action();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/source/dist/steamharness/release/snapshots/build/map');
  assert.equal(calls[0][1], source.uri);
  context.lockedWindow = true; await context.action();
  context.lockedWindow = false; context.projectScanReady = false; await context.action();
  assert.equal(calls.length, 1, 'neither a downloaded root nor a pending root may start a release build');
});

const folderCode = await build({ stdin: { contents: `
  export { openReleaseProjectWindow } from './extensions/studio-workstation/src/project-window';
  export { URI } from './upstream/vscode/src/vs/base/common/uri';
`, resolveDir: process.cwd() }, bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], write: false });
test('release folder opening forces a new window without prompting or replacing the source folder', async () => {
  const calls = [];
  const vscode = { Uri: undefined, commands: { executeCommand: (...args) => calls.push(args) },
    window: { showInformationMessage: () => { throw new Error('Release launch does not ask to reuse the source window.'); } } };
  const module = { exports: {} };
  runInNewContext(folderCode.outputFiles[0].text, { exports: module.exports, module, process, require: name => name === 'vscode' ? vscode : require(name) });
  vscode.Uri = module.exports.URI;
  const directory = path.resolve('release', 'project with spaces');
  await module.exports.openReleaseProjectWindow(directory, 'file:///source', new AbortController().signal);
  assert.equal(calls[0][0], 'vscode.openFolder');
  assert.equal(calls[0][1].toString(), vscode.Uri.file(directory).toString());
  assert.equal(calls[0][2].forceNewWindow, true); assert.equal(calls[0][2].forceReuseWindow, false);
  await module.exports.openReleaseProjectWindow('/release/project', 'vscode-remote://ssh-remote+host/source', new AbortController().signal);
  assert.equal(calls[1][1].scheme, 'vscode-remote');
  assert.equal(calls[1][1].authority, 'ssh-remote+host');
  assert.equal(calls[1][1].path, '/release/project');
  const abort = new AbortController(); abort.abort();
  await assert.rejects(module.exports.openReleaseProjectWindow('/release/project', 'file:///source', abort.signal));
  assert.equal(calls.length, 2);
});

test('release chrome displays project identity and filters authoring tools', async () => {
  const source = await readFile(new URL('../upstream/vscode/src/vs/workbench/browser/parts/studioMode.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, experimentalDecorators: true } }).outputText;
  const dom = new JSDOM('<div class="monaco-workbench"><div id="left"></div><div id="right"></div><div id="tools"></div></div>');
  const { document } = dom.window;
  const style = document.createElement('style'); style.textContent = await readFile(new URL('../upstream/vscode/src/vs/workbench/browser/parts/media/studioMode.css', import.meta.url), 'utf8'); document.head.append(style);
  class Emitter { listeners = new Set(); event = listener => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; }; fire(value) { for (const listener of this.listeners) listener(value); } }
  class Disposable { items = []; _register(item) { this.items.push(item); return item; } dispose() { for (const item of this.items.reverse()) item.dispose(); } }
  class DisposableStore extends Disposable { add(item) { return this._register(item); } clear() { this.dispose(); this.items = []; } }
  const event = () => ({ dispose() {} });
  const element = (selector, attributes, ...children) => {
    const [tag, ...classes] = selector.split('.'), node = document.createElement(tag || 'div'); node.className = classes.join(' ');
    for (const [key, value] of Object.entries(attributes ?? {})) { if (key === 'hidden') node.hidden = value; else node.setAttribute(key, value); }
    for (const child of children) node.append(child); return node;
  };
  dom.window.ResizeObserver = class { observe() {} disconnect() {} };
  const registered = new Map();
  const common = { Disposable, DisposableStore, Emitter, $: element, append: (parent, child) => parent.appendChild(child), clearNode: node => node.replaceChildren(),
    icon: name => element(`span.codicon.codicon-${name}`, { 'aria-hidden': 'true' }), studioBotIcon: 'steamharness-bot',
    addDisposableListener: event, getWindow: () => dom.window, toDisposable: dispose => ({ dispose }),
    CommandsRegistry: { registerCommand: (id, fn) => { registered.set(id, fn); return { dispose() { registered.delete(id); } }; } }, getDefaultHoverDelegate: () => ({}), onDidChangeFullscreen: event, onDidChangeZoomLevel: event,
    studioLocaleStrings: { sidebar: 'Toggle Side Bar', remoteExecution: 'Runs remotely' }, Parts: { AUXILIARYBAR_PART: 'tools' }, StudioStartInput: class {} };
  const module = { exports: {} }, service = () => {};
  runInNewContext(code, { module, exports: module.exports, require: () => new Proxy(common, { get: (value, key) => key in value ? value[key] : service }) });
  const native = module.exports;
  const layout = { mainContainer: document.querySelector('.monaco-workbench'), isVisible: () => false, getContainer: () => undefined,
    onDidChangePartVisibility: event, onDidChangePanelPosition: event, onDidChangePanelAlignment: event, onDidLayoutMainContainer: event };
  const commands = { executeCommand: async () => {} }, notifications = { error: error => { throw error; } }, hover = { setupManagedHover: () => ({ update() {}, dispose() {} }) };
  const caption = new native.StudioModeSwitcher(document.querySelector('#left'), document.querySelector('#right'), commands, notifications, layout, hover);
  const tools = new native.StudioSteamTools(document.querySelector('#tools'), commands, notifications);
  assert.equal(document.querySelector('.studio-project-search'), null, 'Files & Commands search bar must be removed');
  assert.equal(caption.accountDock.hidden, true, 'Steam account dock stays hidden in IDE mode');
  const before = [...tools.element.querySelectorAll('[data-tool]')].map(node => node.dataset.tool);
  assert.ok(before.includes('editor')); assert.ok(before.includes('assistant'));
  assert.ok(tools.element.querySelector('[data-tool="assistant"] .codicon-steamharness-bot'));
  native.studioWindowChrome.projectUri = 'file:///release';
  native.studioModeState.state = { available: true, releaseOnly: true, projectUri: 'file:///release', project: { name: 'Demo <project>', avatarUrl: 'data:image/svg+xml;base64,PHN2Zy8+' }, labels: {} };
  native.studioModeState.setMode(true, false);
  assert.equal(caption.accountDock.hidden, true, 'Steam account dock stays hidden when the conversation list is collapsed');
  registered.get('studio.internalProjectMenuWidth')({}, 'file:///release', 264);
  await new Promise(resolve => dom.window.setTimeout(resolve, 10));
  assert.equal(caption.accountDock.hidden, false);
  assert.equal(caption.accountDock.style.height, '52px');
  registered.get('studio.internalProjectMenuWidth')({}, 'file:///release', 0);
  await new Promise(resolve => dom.window.setTimeout(resolve, 10));
  assert.equal(caption.accountDock.hidden, true, 'Collapsing the conversation list hides the Steam account dock');
  // State updates are normally published by the extension through the registered command.
  native.studioModeState.state = { ...native.studioModeState.state };
  tools.render();
  assert.equal(document.querySelector('.studio-mode-toggle').hidden, true);
  assert.equal(dom.window.getComputedStyle(document.querySelector('.studio-mode-toggle')).display, 'none');
  assert.equal(document.querySelector('.studio-release-project-name').textContent, 'Demo <project>');
  assert.equal(document.querySelector('.studio-release-project-logo').getAttribute('src'), 'data:image/svg+xml;base64,PHN2Zy8+');
  assert.equal(document.querySelector('.studio-release-project').hidden, false);
  const marker = document.querySelector('.studio-remote-execution');
  assert.equal(marker.hidden, true, 'Installed projects also use the Steam shell but run locally');
  assert.equal(document.querySelector('.studio-release-caption').getAttribute('aria-label'), 'Demo <project>');
  const after = [...tools.element.querySelectorAll('[data-tool]')].map(node => node.dataset.tool);
  assert.ok(!after.includes('editor')); assert.ok(!after.includes('assistant')); assert.ok(!after.includes('versions')); assert.ok(after.includes('trace'));
  native.studioModeState.state = { ...native.studioModeState.state, platform: true };
  tools.render(); assert.equal(tools.element.querySelector('[data-tool="versions"]'), null);
  native.studioModeState.state.project.builtinAssistant = true;
  tools.render();
  assert.ok(tools.element.querySelector('[data-tool="assistant"] .codicon-steamharness-bot'));
  assert.equal(native.isStudioSteamToolAvailable('assistant'), true);
  assert.equal(native.isStudioSteamToolAvailable('editor'), false);
  native.initializeStudioReleaseProject({ projectUri: 'steamharness-remote:/test', name: 'Remote Bot', avatarUrl: '' }, false, undefined, true);
  registered.get('studio.internalUpdateModeState')({}, { available: true, projectUri: 'steamharness-remote:/test', platform: true, labels: {} });
  registered.get('studio.internalProjectMenuWidth')({}, 'steamharness-remote:/test', 264);
  await new Promise(resolve => dom.window.setTimeout(resolve, 10));
  assert.equal(native.studioModeState.steam, true);
  assert.equal(document.querySelector('.studio-release-project-name').textContent, 'Remote Bot');
  assert.equal(marker.hidden, false);
  assert.equal(marker.textContent, 'Runs remotely');
  assert.equal(marker.querySelector('.codicon-remote').getAttribute('aria-hidden'), 'true');
  assert.equal(document.querySelector('.studio-release-caption').getAttribute('aria-label'), 'Remote Bot · Runs remotely');
  assert.equal(document.querySelector('.studio-release-project').title, 'Remote Bot · Runs remotely');
  registered.get('studio.internalUpdateModeState')({}, { available: false, projectUri: 'steamharness-remote:/test', releaseIssue: { message: 'Offline' }, labels: {} });
  assert.equal(marker.hidden, false, 'Execution location is independent of connection status');
  assert.equal(document.querySelectorAll('.studio-remote-execution').length, 1);
  assert.equal(caption.accountDock.hidden, true, 'The remote viewer already displays the signed-in account');
  assert.equal(native.studioWindowChrome.footerHeight, 0);
  assert.equal(native.isStudioSteamToolAvailable('settings'), true);
  for (const tool of ['terminal', 'trace', 'project', 'editor', 'assistant']) assert.equal(native.isStudioSteamToolAvailable(tool), false);
  caption.dispose(); tools.dispose(); dom.window.close();
});


test('a single ordinary folder can use Steam independently of project commands, without elevating workspace trust', () => {
  const noop = () => {}, updates = [], flags = new Map();
  const root = { uri: 'file:///documents' }, nested = { uri: 'file:///documents/demo' };
  const workspace = { isTrusted: true, workspaceFolders: [root] };
  const provider = { projects: [] };
  const context = { remoteWindow: undefined, sidebarProjects:new Set(),externalProjects:new Map(),usesProjectIdentity:()=>true,projectWindowKey:project=>project.uri+'#'+project.entryId,lockedWindow: false, launcher: {}, disposed: false, entryTimer: undefined, clearTimeout: noop, provider,
    currentProject: () => provider.projects[0], activeProject: () => provider.projects[0], findWorkspace: noop,
    projectWindows: { update: noop }, trace: { update: noop }, toolInstances: { update: noop }, updateRuntimeDependencyStatus: undefined,
    projectScanReady: true, mode: { update: (...args) => updates.push(args) }, account: { platform: false }, appearanceChanges: { fire: noop },
    appearance: project => ({ name: project.uri }), vscode: { workspace, commands: { executeCommand: (_cmd, key, value) => flags.set(key, value) } } };
  runInNewContext(ts.transpileModule(`globalThis.update = ${updateEntry.getText(parsed)}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
  context.update(); assert.equal(flags.get('studio.steamAvailable'), true); assert.equal(flags.get('studio.projectAvailable'), false);
  assert.equal(flags.get('studio.projectReleaseAvailable'), false); assert.equal(updates.at(-1)[6], 'folder');
  provider.projects = [nested]; context.update();
  assert.equal(updates.at(-1)[6], 'folder'); assert.equal(updates.at(-1)[1], undefined); assert.equal(flags.get('studio.projectAvailable'), true);
  workspace.isTrusted = false; context.update(); assert.equal(flags.get('studio.steamAvailable'), false);
  workspace.isTrusted = true; workspace.workspaceFolders.push(nested); context.update(); assert.equal(updates.at(-1)[6], 'project');
  workspace.workspaceFolders = [root]; provider.projects = [root]; context.update(); assert.equal(updates.at(-1)[6], 'project');
  workspace.workspaceFolders = []; provider.projects = []; context.update(); assert.equal(flags.get('studio.steamAvailable'), false);
});

for (const distribution of ['release', 'download']) test(`${distribution} window identity and tool policy follow its root when another project tab is active`, () => {
  const root = { uri: 'file:///release', entryId: 'agent', defaultEntry: 'agent', distribution: distribution === 'download' ? 'source' : 'release', aggregateName: 'Release App', projectType: 'bot', aggregateProjectCard: { icon: 'boxes' } };
  const target = { uri: 'file:///other-source', distribution: 'source', name: 'Other' };
  const calls = [], flags = new Map(), noop = () => {};
  const context = { remoteWindow: undefined, sidebarProjects:new Set(),externalProjects:new Map(),usesProjectIdentity:()=>true,projectWindowKey:project=>project.uri+'#'+project.entryId,lockedWindow: distribution === 'download', launcher: { prepareDistribution() {} }, disposed: false, entryTimer: undefined, clearTimeout: noop, provider: { projects: [root] }, currentProject: () => target, activeProject: () => target,
    projectWindows: { update: noop }, trace: { update: noop }, versions: { update: noop }, info: { update: noop }, toolInstances: { update: noop }, updateVersionEntry: noop, updateRuntimeDependencyStatus: undefined,
    findWorkspace: () => ({ running: true, loaded: true }), projectScanReady: true, mode: { update: (...args) => calls.push(args) },
    account: { platform: false }, appearanceChanges: { fire: noop }, appearance: project => ({ name: project.aggregateName, avatarUrl: project.aggregateProjectCard.icon }), status: { show: noop, hide: noop }, projectDisplayName: project => project.name, t: value => value,
    vscode: { workspace: { isTrusted: true, workspaceFolders: [{ uri: { toString: () => root.uri } }] }, commands: { executeCommand: (_cmd, key, value) => flags.set(key, value) } } };
  const code = ts.transpileModule(`globalThis.update = ${updateEntry.getText(parsed)}`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  runInNewContext(code, context); context.update();
  assert.equal(calls[0][1], root.uri); assert.equal(calls[0][3], true);
  assert.equal(calls[0][4].name, 'Release App'); assert.equal(calls[0][4].avatarUrl, 'boxes');
  assert.equal(flags.get('studio.projectReleaseAvailable'), false);
});
