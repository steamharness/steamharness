import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { register } from 'tsx/esm/api';

register();
const { entryNavigation, revealEntry } = await import('../extensions/studio-workstation/src/entry-navigation.ts');
const { projectEntryCatalog } = await import('../extensions/studio-workstation/src/project-window-appearance.ts');
const [{ parseHostConfiguration }, { configureLocalization, t: localize }, { projectOpeningHtml }] = await Promise.all([
  import('../../cli/src/web/host-config.ts'), import('../extensions/studio-workstation/src/localization.ts'),
  import('../extensions/studio-workstation/src/workflow-webview.ts'),
]);
const chinese = JSON.parse(await readFile(new URL('../extensions/studio-workstation/l10n/bundle.l10n.zh-cn.json', import.meta.url), 'utf8'));

const source = ts.createSourceFile('workflow.ts', await readFile(new URL('../extensions/studio-workstation/src/workflow.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
const initializers = new Map();
let workspaceFolderHandler;
function visit(node) {
  if (ts.isVariableDeclaration(node) && ['findProject', 'findWorkspace', 'currentProject', 'chromeFor', 'syncPanelChrome', 'projectSerializer', 'revealProject', 'createProjectPanel', 'trackProjectOpening', 'createWorkspace', 'openProject', 'openProjectWindow', 'openCard', 'refreshResources', 'resolveProjectTab'].includes(node.name.getText(source))) {
    initializers.set(node.name.getText(source), node.initializer.getText(source));
  }
  if (ts.isIfStatement(node) && node.expression.getText(source).startsWith("message?.type === 'workflow-workspace-folder'")) {
    workspaceFolderHandler = node.getText(source);
  }
  ts.forEachChild(node, visit);
}
visit(source);
function load(name, bindings = {}) {
  assert.ok(initializers.has(name));
  const compiled = ts.transpileModule(`(${initializers.get(name)})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return runInNewContext(compiled, { resourceEpoch: 0, setTimeout, clearTimeout, clearInterval, setInterval: (...args) => setInterval(...args).unref(),
    webviewContextMenuId: (_context, owner) => { assert.ok(owner.webview); return globalThis.crypto.randomUUID(); },
    t: (text, ...args) => text.replace(/\{(\d+)\}/g, (_match, index) => String(args[index])), Error, Promise, AbortController, URL, URLSearchParams, crypto: globalThis.crypto, vscode: { ViewColumn: { One: 1 } }, entryAvatar: (_project, view) => view.avatarUrl, appearance: p => ({ projectId: p.id, name: p.name, avatarUrl: 'data:image/svg+xml,icon' }),
    projectEntryCatalog, usesProjectIdentity: p => !p.assistant && !p.folderBot && !p.builtin, appearanceChanges: { event: () => ({ dispose() {} }) }, projectWindowKey: p => `${p.uri}#entry=${p.entryId}`, provider:{projects:[]},resourceProjectDirectories:async()=>[],context:{}, account: { platform: false }, assistantEntries: new WeakMap(), ...bindings });
}
const revealProject = load('revealProject');

test('importing the Bot working folder leaves the conversation open and returns the chosen path', async () => {
  assert.ok(workspaceFolderHandler);
  const code = ts.transpileModule(`(message => { ${workspaceFolderHandler} })`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const folder = { fsPath: '/projects/selected', toString: () => 'file:///projects/selected' };
  const calledCommands = [], reply = Promise.withResolvers();
  let refreshed = false;
  const receive = runInNewContext(code, {
    project: { projectType: 'bot' }, account: { workspace: () => ({ owner: 'test-owner' }) }, closed: false,
    t: text => text, refreshResources: async () => { refreshed = true; },
    vscode: {
      window: { showOpenDialog: async () => [folder] },
      commands: { executeCommand: async (...args) => { calledCommands.push(args); return true; } },
    },
    panel: { webview: { postMessage: message => reply.resolve(message.workspaceFolder) } },
  });
  receive({ type: 'workflow-workspace-folder', version: 1, requestId: 'folder-request' });
  const result = await reply.promise;
  assert.deepEqual(structuredClone(calledCommands), [
    ['studio.internalEditWorkspaceHistory', 'test-owner', 'import', [folder.toString()]],
    ['studio.internalAddToWorkbench', 'test-owner', folder.toString(), false],
  ]);
  assert.equal(result.requestId, 'folder-request');
  assert.equal(result.path, folder.fsPath);
  assert.equal(refreshed, true);
});

test('running conversations retain imported resources across rescans and reject late or cross-account updates', async () => {
  const owner = {}, updates = [], delayed = Promise.withResolvers();
  let active = owner, read = () => delayed.promise;
  const session = { updateResourceProjects(rows) { updates.push(Array.from(rows)); } };
  const sessionSources = new Map([[session, ['/assistant']]]);
  const refresh = load('refreshResources', { disposed: false, vscode: { workspace: { isTrusted: true } }, launcher: {},
    sessions: new Set([session]), sessionSources, sessionScopes: new WeakMap([[session, owner]]), account: { workspace: () => active },
    provider: { projects: [{ folderPath: '/open' }] }, resourceProjectDirectories: () => read() });
  const first = refresh();
  read = async () => ['/open', '/imported'];
  await refresh();
  delayed.resolve(['/removed']); await first;
  assert.deepEqual(Array.from(sessionSources.get(session)), ['/assistant', '/open', '/imported']);
  read = async () => [];
  await refresh();
  active = {}; read = async () => ['/other-account']; await refresh();
  assert.deepEqual(updates, [['/open', '/imported'], ['/open']]);
});

test('a library selection opens the selected entry from the matching folder and identity only', async () => {
  const uri = { scheme: 'file', fsPath: '/board', toString: () => 'file:///board' };
  const externalProjects = new Map(), candidate = { folderPath: '/board', entryId: 'other', defaultEntry: 'main', id: 'video' };
  let inspected = 0;
  const resolve = load('resolveProjectTab', { findProject: () => undefined, disposed: false, externalProjects,
    launcher: { readLocalProjectId: async () => 'video', inspect: async () => {
      inspected++;
      return { projects: [{ ...candidate, folderPath: '/elsewhere' }, candidate], errors: [] };
    } } });
  await assert.rejects(resolve(uri, 'other', { id: 'video', current: () => false }), /no longer available/);
  await assert.rejects(resolve(uri, 'other', { id: 'stale', current: () => true }), /no longer available/);
  assert.equal(inspected, 0);
  assert.equal(externalProjects.size, 0);
  const selected = await resolve(uri, 'other', { id: 'video', current: () => true });
  assert.equal(selected.folderPath, '/board');
  assert.equal(externalProjects.get('file:///board#entry=other'), selected);
});

test('inspecting another card does not invalidate a library tab while its runtime starts', async () => {
  const uri = { scheme: 'file', fsPath: '/board', toString: () => 'file:///board' };
  const project = { uri: uri.toString(), folderPath: uri.fsPath, entryId: 'pilot', id: 'orbit' };
  const externalProjects = new Map([['file:///board#entry=pilot', project]]);
  const resolve = load('resolveProjectTab', {
    findProject: load('findProject', { externalProjects }), disposed: false, externalProjects,
    findWorkspace: () => undefined, starting: new Map([[new AbortController(), project]]),
    launcher: { inspect: async () => ({ projects: [project, { ...project, entryId: 'atlas' }], errors: [] }) },
  });
  const library = { id: project.id, current: () => true };
  assert.equal((await resolve(uri, 'atlas', library)).entryId, 'atlas');
  assert.equal(await resolve(uri, 'pilot', library), project);
  assert.equal(externalProjects.get('file:///board#entry=pilot'), project);
});

test('Steam targets its primary project while a different tool has focus and restores IDE selection', () => {
  const root = { uri: 'file:///main', entryId: 'default', defaultEntry: 'default' };
  const entry = { ...root, entryId: 'second' }, other = { uri: 'file:///other' };
  const windowChrome = { active: true, projectUri: root.uri };
  const panel = { visible: true, viewType: 'studio.project' };
  const current = load('currentProject', { activeProject: () => other, provider: { projects: [other, root] }, windowChrome,
    workspaces: new Map([[panel, { panel, project: entry }]]) });
  assert.equal(current(), entry);
  panel.visible = false;
  assert.equal(current(), root);
  windowChrome.active = false;
  assert.equal(current(), other);
});

test('only visible primary frames reserve space for Studio window controls', () => {
  const active = [];
  const chromeFor = load('chromeFor', { windowChrome: { active: true, projectUri: 'main' } });
  const sync = load('syncPanelChrome', { chromeFor });
  const panel = { visible: false, viewType: 'studio.project', webview: { postMessage: message => active.push(message.windowChrome.active) } };
  assert.equal(chromeFor('main', panel).active, false);
  sync(panel, 'main'); panel.visible = true; sync(panel, 'main');
  sync(panel, 'other');
  panel.viewType = 'studio.projectTool'; sync(panel, 'main');
  assert.deepEqual(active, [false, true, false, false]);
});

test('Steam preparation selects the main project panel even when a matching tool tab is active', () => {
  const project = { uri: 'file:///project', entryId: 'agent' };
  const tool = { project, running: true, panel: { viewType: 'studio.projectTool', active: true } };
  const primary = { project, running: true, panel: { viewType: 'studio.project', active: false } };
  const workspaces = new Map([['tool', tool], ['primary', primary]]);
  const find = load('findWorkspace', { workspaces });
  assert.equal(find(project), tool);
  assert.equal(find(project, true), primary);
  workspaces.delete('primary');
  assert.equal(find(project, true), undefined);
});

function panelFixture() {
  const changed = new Set(), closed = new Set();
  const subscribe = listeners => callback => { listeners.add(callback); return { dispose: () => listeners.delete(callback) }; };
  const panel = { active: false, viewColumn: 2, viewType: 'studio.project', reveals: [],
    reveal(column) { panel.reveals.push(column); },
    onDidChangeViewState: subscribe(changed), onDidDispose: subscribe(closed) };
  return { panel, changed, closed, change: () => [...changed].forEach(callback => callback()), close: () => [...closed].forEach(callback => callback()) };
}

test('mode preparation waits for the project to activate in its target column', async () => {
  const f = panelFixture(), controller = new AbortController();
  let finished = false;
  const opening = revealProject(f.panel, 1, controller.signal).then(() => { finished = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  f.panel.active = true; f.change();
  assert.equal(finished, false);
  f.panel.viewColumn = 1; f.change(); await opening;
  assert.deepEqual({ reveals: f.panel.reveals, changed: f.changed.size, closed: f.closed.size }, { reveals: [1], changed: 0, closed: 0 });
});

test('canceling delayed activation releases the wait and its subscriptions', async () => {
  const f = panelFixture(), controller = new AbortController();
  const opening = revealProject(f.panel, 1, controller.signal);
  controller.abort();
  await assert.rejects(opening, { name: 'AbortError' });
  assert.deepEqual([f.changed.size, f.closed.size], [0, 0]);
});

test('a new project panel waits for activation without a second reveal', async () => {
  const f = panelFixture();
  const opening = revealProject(f.panel, 1, new AbortController().signal, false);
  f.panel.active = true; f.panel.viewColumn = 1; f.change(); await opening;
  assert.deepEqual(f.panel.reveals, []);
});

test('an already active retained frame is not reopened asynchronously', async () => {
  const f = panelFixture(); f.panel.active = true; f.panel.viewColumn = 1;
  await revealProject(f.panel, 1, new AbortController().signal);
  assert.deepEqual({ reveals: f.panel.reveals, listeners: f.changed.size + f.closed.size }, { reveals: [], listeners: 0 });
});

test('closing the project panel rejects activation and removes its listeners', async () => {
  const f = panelFixture();
  const opening = revealProject(f.panel, 1, new AbortController().signal);
  f.close();
  await assert.rejects(opening, /no longer open/);
  assert.deepEqual([f.changed.size, f.closed.size], [0, 0]);
});

for (const canceled of [true, false]) {
  test(`project startup preserves ${canceled ? 'cancellation even when the CLI wraps its error' : 'a genuine CLI failure'}`, async () => {
    const controller = new AbortController(), starting = new Map(), startingDone = new Map(), startingSources = new Map();
    const failure = new Error('CLI startup failed');
    const createWorkspace = load('createWorkspace', {
      settling: new Map(), starting, startingDone, startingSources,
      projectAvailable: () => true, assertNotUpgrading() {},
      provider: {projects:[]},
      createProjectPanel: () => { const f = panelFixture(); return { ...f.panel, webview: {}, dispose: f.close }; },
      projectDisplayName: () => 'Project', projectOpeningHtml,
      vscode: { ViewColumn: { Active: -1 }, Uri: { parse: value => value }, env: { language: 'en' } },
      launcher: { start: async () => { if (canceled) { controller.abort(); } throw failure; } },
    });
    await assert.rejects(createWorkspace({ uri: 'file:///project', folderPath: '/project' }, undefined, undefined, 1, controller.signal),
      canceled ? { name: 'AbortError' } : error => error === failure);
    assert.deepEqual([starting.size, startingDone.size, startingSources.size], [0, 0, 0]);
  });
}

test('an immediate Steam retry waits for canceled startup cleanup and then opens the project', async () => {
  const project = { uri: 'file:///project',entryId:'main' }, opening = new Map(), workspaces = new Map();
  const controller = new AbortController(); controller.abort();
  const { panel } = panelFixture(); panel.active = true; panel.viewColumn = 1;
  opening.set(`${project.uri}#entry=${project.entryId}`, { panel, ready: Promise.reject(controller.signal.reason) });
  let starts = 0;
  const openProject = load('openProject', {
    provider: { projects: [project] }, configurationProjects: new Map(), settling: new Map(), opening, workspaces,
    findProject:()=>project, findWorkspace: load('findWorkspace', { workspaces }), assertNotUpgrading() {}, revealProject,
    createProjectPanel: () => panel, trackProjectOpening: load('trackProjectOpening', { opening }), projectAvailable: () => true,
    createWorkspace: async () => { starts++; workspaces.set(panel, { panel, project, running: true }); },
  });
  await openProject(project, 1, new AbortController().signal);
  assert.deepEqual({ starts, pending: opening.size, reveals: panel.reveals }, { starts: 1, pending: 0, reveals: [] });
});

test('Start targets open distinct aggregate entries and reuse only the matching entry panel', async () => {
  const uri = 'file:///aggregate', entries = ['agent', 'database', 'minimax'];
  const projects = entries.map(entryId => ({ uri, entryId, folderPath: '/aggregate', defaultEntry: 'agent',
    projectType: entryId === 'agent' ? 'conversation' : 'workflow' }));
  const provider = { projects }, workspaces = new Map(), opening = new Map(), starts = [];
  const findProject = load('findProject', { provider, externalProjects: new Map() });
  const openProject = load('openProject', {
    provider, findProject, findWorkspace: load('findWorkspace', { workspaces }), workspaces, opening, settling: new Map(), assertNotUpgrading() {}, revealProject,
    createProjectPanel: () => Object.assign(panelFixture().panel, { active: true, viewColumn: 1 }),
    trackProjectOpening: load('trackProjectOpening', { opening }), projectAvailable: () => true,
    createWorkspace: async (project, panel) => {
      starts.push(project.entryId);
      workspaces.set(panel, { panel, project, running: true });
    },
  });
  await openProject({ uri, entryId: 'minimax' });
  await openProject({ uri, entryId: 'database' });
  await openProject({ uri });
  await openProject({ uri, entryId: 'minimax' });
  assert.deepEqual({ starts, panels: workspaces.size, pending: opening.size }, { starts: ['minimax', 'database', 'agent'], panels: 3, pending: 0 });
});

function workspaceFixture({ assistant = false, language = 'en' } = {}) {
  configureLocalization(language === 'en' ? {} : chinese, language);
  const uri = assistant ? 'studio-assistant:%2Fworkspace' : 'file:///aggregate', entries = ['agent', 'workflow', 'board'];
  const scope = assistant ? { standalone: true, workdir: '/workspace', roots: [{ uri: 'file:///workspace', folderPath: '/workspace', name: 'Workspace' }] } : undefined;
  const projects = entries.map((entryId, index) => ({ uri, entryId, folderPath: '/aggregate', entryRoot: `/aggregate/${entryId}`,
    id: 'aggregate', defaultEntry: 'agent', name: entryId, entries: entries.map((entryId, i) => ({ entryId, name: entryId, type: ['bot', 'workflow', 'kanban'][i] })),
    projectType: ['bot', 'workflow', 'kanban'][index], ...(scope ? { assistant: scope } : {}) }));
  const workspaces = new Map(), sessions = new Set(), leases = [], panels = [], frames = [], deliveries = [];
  const launches = [], errors = [], logs = [], pathBases = [], browserRequests = [], externalProjects = new Map();
  const provider = { projects: assistant ? [] : projects };
  const disposable = { dispose() {} }, settling = new Map(), opening = new Map();
  const makePanel = (viewType = 'studio.projectTool', _title, showOptions) => {
    const f = panelFixture();
    const receivers=new Set(),posted=[];
    const panel = Object.assign(f.panel, { viewType, showOptions, disposed: false, posted,
      receive: message => { for (const fn of receivers) fn(message); },
      webview: {
      options: {}, postMessage: async message => {posted.push(message);return true;},
      onDidReceiveMessage(fn) {receivers.add(fn);return {dispose:()=>receivers.delete(fn)};},
    }, dispose() { if (!panel.disposed) { panel.disposed = true; f.close(); } } });
    panels.push(panel); return panel;
  };
  const asUri = value => ({ fsPath: value, toString: () => value });
  const vscode = { ViewColumn: { Active: -1, One: 1 }, ProgressLocation: { Window: 10 }, Uri: { parse: asUri, file: asUri }, UIKind: { Desktop: 1, Web: 2 },
    env: { language, uiKind: 1, asExternalUri: async uri => uri }, commands: { executeCommand: async () => undefined },
    workspace: { isTrusted: true }, window: { withProgress: (_options, task) => task(), createWebviewPanel: makePanel,
      onDidChangeActiveColorTheme: () => disposable, showErrorMessage: async message => { errors.push(message); } } };
  const adapter = () => ({ receive: () => false, dispose() {} });
  let createWorkspace;
  const launcher = { available: true, inspect: async () => ({ projects, errors: [] }), start: async (project, surface) => {
    // Validate the real CLI contract rather than accepting any presentation surface.
    launches.push(parseHostConfiguration({ type: 'configure', surface,
      ...(project.assistant ? { assistant: project.assistant, assistantProjectDir: project.folderPath } : {}) }));
    let finish;
    const lease = { ready: { url: `http://127.0.0.1:4567/entries/${project.entryId}/#session=token`, traceProtocolVersion: 1, systemAiConnectionProtocolVersion: 2 },
      closed: new Promise(resolve => { finish = resolve; }), closes: 0,
      close: async () => { lease.closes++; finish(); },
      onExit: callback => { lease.exit = callback; return disposable; } };
    leases.push(lease); return lease;
  } };
  const appearanceListeners = new Set();
  const bindings = {
    appearanceChanges: { event(callback) { appearanceListeners.add(callback); return { dispose: () => appearanceListeners.delete(callback) }; },
      fire() { for (const listener of appearanceListeners) listener(); } },
    vscode, launcher, workspaces, sessions, settling, opening, t: localize, account: { platform: false }, starting: new Map(), startingDone: new Map(), startingSources: new Map(),
    sessionSources: new Map(), sessionScopes: new WeakMap(), resourceEpoch: 0, sessionStops: new Map(), provider, externalProjects, sidebarProjects:new Set(),entryPanels:new Map(),entryNavigation,revealEntry, projectAvailable: () => true,
    assertNotUpgrading() {}, projectDisplayName: project => project.name, theme: () => 'dark',
    trace: { bind: adapter }, fileIcons: { bind: adapter }, bindProjectClipboard: adapter,
    bindProjectPathPicker: webview => ({ ...adapter(), receive: message => {
      if (message.type !== 'workflow-path-picker') return false;
      deliveries.push({ panel: panels.find(panel => panel.webview === webview), request: message.requestId }); return true;
    } }), bindProjectPathOpen: (_webview, baseUri) => { pathBases.push(baseUri.fsPath); return adapter(); },
    bindProjectBrowserOpen: webview => ({ ...adapter(), receive: message => {
      if (message.type !== 'workflow-browser-open') return false;
      browserRequests.push({ panel: panels.find(panel => panel.webview === webview), url: message.url }); return true;
    } }), bindProjectResourceCards: adapter, bindProjectDownload: adapter,
    bindProjectUsage: () => ({ ...adapter(), clear() {}, frame() { return { version: 1, revision: 'fixture', localUsage: false }; } }),
    chromeFor: () => ({ active: false }),
    projectOpeningHtml, revealProject, trackProjectOpening: load('trackProjectOpening', { opening }), findWorkspace: load('findWorkspace', { workspaces }),
    createProjectPanel: load('createProjectPanel', { vscode, projectDisplayName: project => project.name }),
    projectConversationId: id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id),
    projectFrameHtml: (...args) => { frames.push(args); return args[0]; }, output: { appendLine: line => logs.push(line) },
    createWorkspace: (...args) => createWorkspace(...args),
    resolveProjectTab: async (_uri, entryId) => projects.find(project => project.entryId === entryId),
    findProject: load('findProject', { provider, externalProjects }),
    updateEntry() {}, scheduleEntry() {}, windowChrome: { revision: 0 },
  };
  createWorkspace = load('createWorkspace', bindings);
  return { projects, workspaces, leases, panels, frames, deliveries, launches, errors, logs, pathBases, browserRequests, makePanel, bindings, createWorkspace, openProject: load('openProject', bindings) };
}

test('only a compatible pre-launch Kanban CLI uses the bundled adapter and reports page state to it', async () => {
  const f = workspaceFixture(), board = f.projects[2], phases = [];
  const start = f.bindings.launcher.start;
  f.bindings.launcher.start = async (...args) => {
    const lease = await start(...args);
    Object.assign(lease.ready, { studioDetachProtocolVersion: 1, projectAppearanceProtocolVersion: 3,
      studioKanbanLaunchVersion: f.leases.length === 1 ? undefined : 1 });
    return lease;
  };
  let mounted = 0;
  f.bindings.launcher.startLegacyLocalFrame = async (_url, options) => {
    assert.equal(options.kanban, board); mounted++;
    return { port: 12345, setBoardRunning: running => phases.push(running), dispose() { mounted--; } };
  };
  const panel = f.makePanel('studio.project');
  const view = await f.createWorkspace(board, panel);
  assert.equal(new URL(f.frames.at(-1)[0]).port, '12345');
  assert.equal(f.frames.at(-1).at(-1).kanbanLaunch, 'legacy');
  for (const phase of ['starting', 'running', 'open']) panel.receive({ type: 'workflow-kanban', phase });
  assert.deepEqual(phases, [false, true, false]);
  await view.dispose();
  assert.equal(mounted, 0);
  const next = await f.createWorkspace(board, f.makePanel('studio.project'));
  assert.equal(f.frames.at(-1).at(-1).kanbanLaunch, true);
  assert.equal(mounted, 0);
  await next.dispose();
});

test('reopening an assistant tool remembers the selected conversation for that entry, folder, and account', async () => {
  const f = workspaceFixture({ assistant: true });
  const [project] = f.projects;
  const pinnedEntry = new WeakMap(), saved = new Map(), writes = [];
  const firstAccount = { owner: 'first-account' };
  let account = firstAccount;
  f.bindings.assistantEntries = pinnedEntry;
  f.bindings.account.workspace = () => account;
  f.bindings.context = { globalState: {
    get: key => saved.get(key),
    update: async (key, value) => { saved.set(key, value); writes.push(value); },
  } };
  const createWorkspace = load('createWorkspace', f.bindings);
  const open = async (entry, target = project, explicit) => {
    const panel = f.makePanel('studio.tool.assistant');
    delete panel.reveal;
    panel.visible = true;
    pinnedEntry.set(panel, { entry, hasFolder: true });
    const opened = await createWorkspace(target, undefined, panel, undefined, undefined, false, 'new', explicit);
    const select = (id, create = false) => panel.receive({ type: 'workflow-navigation', version: 1, id, create });
    return { panel, opened, select, selection: f.frames.at(-1)[11], options: f.frames.at(-1)[12] };
  };
  const entry = 'project:agent', first = crypto.randomUUID(), last = crypto.randomUUID(), other = crypto.randomUUID();
  const initial = await open(entry);
  assert.equal(initial.selection, undefined);
  assert.equal(initial.options.rememberConversation, true);
  initial.select('invalid');
  initial.select(other, true);
  initial.select(first);
  initial.select(first);
  initial.select(last);
  initial.panel.visible = false;
  initial.select(other);
  initial.panel.visible = true;
  account = { owner: 'different-account' };
  initial.select(other);
  await initial.opened.dispose();
  initial.select(other);
  assert.deepEqual(writes, [first, last]);
  const differentAccount = await open(entry);
  assert.equal(differentAccount.selection, undefined);
  await differentAccount.opened.dispose();
  account = firstAccount;
  const differentEntry = await open('project:workflow');
  assert.equal(differentEntry.selection, undefined);
  await differentEntry.opened.dispose();
  const differentFolder = await open(entry, { ...project, assistant: { ...project.assistant, workdir: '/another-folder',
    roots: [{ uri: 'file:///another-folder', folderPath: '/another-folder', name: 'Another folder' }],
  } });
  assert.equal(differentFolder.selection, undefined);
  await differentFolder.opened.dispose();
  const reopened = await open(entry);
  assert.equal(reopened.selection.id, last);
  assert.equal(reopened.selection.resume, true);
  await reopened.opened.dispose();
  const explicit = await open(entry, project, other);
  assert.equal(explicit.selection.id, other);
  assert.equal(explicit.selection.resume, undefined);
  await explicit.opened.dispose();
});

test('Workbench and Steam editor Kanban use the same launch surface without delaying built-in tools', async () => {
  const f = workspaceFixture();
  const board = f.projects[2];
  const mount = async (project, viewType) => {
    const panel = f.makePanel(viewType);
    const sidebar = viewType !== 'studio.project';
    if (sidebar) delete panel.reveal;
    const view = await f.createWorkspace(project, sidebar ? undefined : panel, sidebar ? panel : undefined);
    const launch = f.frames.at(-1).at(-1).kanbanLaunch;
    await view.dispose();
    return launch;
  };
  assert.deepEqual([
    await mount(board, 'studio.project'), await mount(board, 'studio.launchpadKanban'),
    await mount({ ...board, builtin: 'analysis' }, 'studio.project'), await mount(board, 'studio.sidebar'),
    await mount(f.projects[1], 'studio.project'), await mount(f.projects[0], 'studio.project'),
  ], [true, true, false, false, false, false]);
});

for (const [index, viewType] of ['studio.launchpadBotChat', 'studio.launchpadProjectRuns', 'studio.launchpadKanban'].entries()) {
  test(`${viewType} sends user settings requests only from the visible workbench project`, async () => {
    const f = workspaceFixture(), view = f.makePanel(viewType), opened = [], git = [];
    delete view.reveal;
    const start = f.bindings.launcher.start;
    f.bindings.launcher.start = async (...args) => {
      const lease = await start(...args);
      Object.assign(lease.ready, { studioProjectWorkbenchVersion: 1, studioProjectWorkbenchNewRun: true,
        studioBotChatsVersion: 1, projectAuthorizationProtocolVersion: 1 });
      return lease;
    };
    const mount = load('createWorkspace', { ...f.bindings, openProjectUserSettings: async message => opened.push(message.key),
      bindWorkbenchGit: (_session, entry, _webview, active) => message => { if (active()) git.push([entry, message.action]); } });
    await mount(f.projects[index], undefined, view);
    const request = key => view.receive({ type: 'workflow-user-settings', version: 1, key });
    view.visible = false;
    view.receive({ type: 'workflow-git-action', action: 'pull' });
    request('agent.permissionPolicy');
    view.visible = true;
    view.receive({ type: 'workflow-git-action', action: 'fetch' });
    assert.deepEqual(git, index ? [] : [[f.projects[index].entryId, 'fetch']]);
    request('agent.permissionPolicy');
    request('agent.model');
    view.dispose();
    request('agent.model');
    assert.deepEqual(opened, ['agent.permissionPolicy', 'agent.model']);
  });
}

function folderSidebarFixture(language = 'en') {
  const f = workspaceFixture({ language });
  const view = f.makePanel('studio.developerAssistant');
  delete view.reveal;
  const project = { ...f.projects[0], uri: 'file:///instances/assistant.code-workspace',
    folderBot: { id: crypto.randomUUID(), directory: '/documents', background: false } };
  const timers = new Set();
  const mount = load('createWorkspace', { ...f.bindings,
    setTimeout(callback) { timers.add(callback); return callback; },
    clearTimeout(callback) { timers.delete(callback); },
  });
  const id = crypto.randomUUID();
  const controller = new AbortController();
  const opening = mount(project, undefined, view, undefined, controller.signal, false, 'restore', id);
  return { ...f, view, controller, id, opening, timers, timeout() {
    const [callback] = timers;
    assert.ok(callback, 'the pending folder Bot has a bounded wait');
    callback();
  } };
}

test('opening a folder Bot workspace waits for its actual sidebar frame, recovering a lost first render without starting a second CLI', async () => {
  const f = folderSidebarFixture();
  let mounted = false;
  f.opening.then(() => { mounted = true; }, () => {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.frames.length, 1);
  assert.equal(mounted, false, 'starting the CLI does not mean the sidebar is ready');
  f.timeout();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.frames.length, 2);
  assert.equal(f.launches.length, 1);
  assert.notEqual(f.frames[0][4], f.frames[1][4], 'the webview must receive a new document');
  assert.deepEqual(f.frames.map(args => args[11].id), [f.id, f.id]);
  await f.view.receive({type:'workflow-frame-ready'});
  const running = await f.opening;
  assert.equal(f.timers.size, 0);
  await running.dispose();
  assert.equal(f.leases[0].closes, 1);
});

test('a folder Bot with no frame receipt stops waiting and releases the runtime for Retry', async () => {
  const f = folderSidebarFixture('zh-cn');
  const failed = assert.rejects(f.opening, /无法打开此项目入口/);
  for (let i = 0; i < 2; i++) {
    await new Promise(resolve => setImmediate(resolve));
    f.timeout();
  }
  await failed;
  assert.equal(f.frames.length, 2);
  assert.equal(f.timers.size, 0);
  assert.equal(f.leases[0].closes, 1);
});

test('disposing a pending folder Bot sidebar cancels recovery immediately', async () => {
  const f = folderSidebarFixture();
  await new Promise(resolve => setImmediate(resolve));
  f.view.dispose();
  await assert.rejects(f.opening, { name: 'AbortError' });
  assert.equal(f.timers.size, 0);
  assert.equal(f.frames.length, 1);
  assert.equal(f.leases[0].closes, 1);
});

test('Run Project creates one loading tab before account or CLI startup and mounts the frame in place', async () => {
  const f = workspaceFixture();
  const account = Promise.withResolvers(), cli = Promise.withResolvers();
  const start = f.bindings.launcher.start;
  f.bindings.account.waitForWorkspaceAccount = () => account.promise;
  f.bindings.launcher.start = async (...args) => { await cli.promise; return start(...args); };
  const opening = f.openProject(f.projects[0]);
  assert.equal(f.panels.length, 1, 'The editor tab is created synchronously, even while the account is restoring.');
  const panel = f.panels[0];
  assert.match(panel.webview.html, /Loading project/);
  assert.deepEqual([f.launches.length, f.frames.length], [0, 0]);
  const repeated = f.openProject(f.projects[0]);
  assert.deepEqual(panel.reveals, [undefined], 'Another click immediately reveals the existing loading tab.');
  account.resolve(); cli.resolve(); await Promise.all([opening, repeated]);
  assert.equal(f.panels.length, 1);
  assert.equal(f.frames.length, 1);
  assert.equal(f.workspaces.get(panel).project, f.projects[0]);
  assert.match(panel.webview.html, /\/entries\/agent\//);
  assert.equal(f.frames[0][12].loadingLabel, 'Loading project...');
  assert.deepEqual(panel.reveals, [undefined], 'Finishing startup must not move editor focus again.');
  panel.dispose();
});

test('closing a loading tab releases its reservation immediately, even during account restoration', async () => {
  const f = workspaceFixture({ language: 'zh-cn' }), project = f.projects[0];
  const account = Promise.withResolvers();
  f.bindings.account.waitForWorkspaceAccount = () => account.promise;
  const canceled = f.openProject(project);
  const first = f.panels[0];
  assert.match(first.webview.html, /正在加载项目/);
  first.dispose();
  assert.equal(f.bindings.opening.size, 0);
  const reopened = f.openProject(project);
  assert.equal(f.panels.length, 2);
  await canceled;
  account.resolve(); await reopened;
  assert.deepEqual([f.launches.length, f.workspaces.size, f.frames.length], [1, 1, 1]);
  assert.equal(f.workspaces.has(first), false);
  f.panels[1].dispose();
});

test('closing after CLI launch discards a late lease without mounting a frame', async () => {
  const f = workspaceFixture(), project = f.projects[0];
  const cli = Promise.withResolvers(), called = Promise.withResolvers();
  const start = f.bindings.launcher.start;
  f.bindings.launcher.start = async (...args) => { called.resolve(args[2]); await cli.promise; return start(...args); };
  const canceled = f.openProject(project);
  const signal = await called.promise;
  f.panels[0].dispose();
  assert.equal(signal.aborted, true);
  cli.resolve(); await canceled;
  assert.deepEqual([f.leases[0].closes, f.workspaces.size, f.frames.length], [1, 0, 0]);
});

test('restarting a stopped project shows loading in the same tab while the old session closes', async () => {
  const f = workspaceFixture(), project = f.projects[0];
  await f.openProject(project);
  const [panel] = f.panels, [first] = f.leases;
  first.exit({ code: 1 });
  const retired = Promise.withResolvers(), close = first.close;
  first.close = async () => { await retired.promise; return close(); };
  const restarted = f.openProject(project);
  assert.match(panel.webview.html, /Loading project/);
  assert.deepEqual([f.panels.length, f.launches.length, f.frames.length], [1, 1, 1]);
  retired.resolve(); await restarted;
  assert.equal(f.workspaces.get(panel).session, f.leases[1]);
  assert.deepEqual([f.panels.length, f.frames.length, first.closes], [1, 2, 1]);
  panel.dispose();
});

test('website links use a browser adapter for project entries and steamharness assistant workspaces', async () => {
  for (const assistant of [false, true]) {
    const f = workspaceFixture({ assistant });
    for (const project of f.projects) await f.createWorkspace(project);
    assert.equal(new Set(f.frames.map(args => args.at(-1).contextMenuId)).size, f.projects.length);
    for (const panel of f.panels) panel.receive({ type: 'workflow-browser-open', version: 1, requestId: 'website', url: 'https://example.com/' });
    assert.equal(f.browserRequests.length, f.projects.length);
    for (const [index, opened] of f.browserRequests.entries()) {
      assert.equal(opened.panel, f.panels[index]); assert.equal(opened.url, 'https://example.com/');
    }
  }
});

test('website resource cards use the same browser preference opener as conversation links', async () => {
  const opened = [];
  const open = load('openCard', { openBrowserLink: async url => { opened.push(url); } });
  await open({ action: 'open', card: { kind: 'browser', target: { url: 'https://example.com/' } } }, {}, {}, new URL('http://localhost:3000'));
  assert.deepEqual(opened, ['https://example.com/']);
});

test('file links use the runtime project root or Assistant working directory for every entry', async () => {
  for (const assistant of [false, true]) {
    const f = workspaceFixture({ assistant });
    for (const project of f.projects) await f.createWorkspace(project);
    assert.deepEqual(f.pathBases, f.projects.map(project => assistant ? '/workspace' : project.folderPath));
    for (const { close } of f.workspaces.values()) await close();
  }
});

for (const entryId of ['agent', 'workflow', 'board']) {
  test(`Explorer opens the ${entryId} entry repeatedly in new active native tabs`, async () => {
    const f = workspaceFixture(), project = f.projects.find(project => project.entryId === entryId);
    await f.createWorkspace(project);
    const open = load('openProjectWindow', { ...f.bindings, createWorkspace: f.createWorkspace });
    await Promise.all([open(project), open(project)]);
    assert.equal(f.workspaces.size, 3);
    assert.equal(f.panels.length, 3);
    for (const panel of f.panels.slice(1)) {
      assert.equal(panel.viewType, 'studio.projectTool');
      assert.equal(panel.showOptions.viewColumn, -1);
      assert.equal(panel.showOptions.preserveFocus, false);
      assert.equal(f.workspaces.get(panel).project.entryId, entryId);
    }
    if (entryId === 'agent') assert.equal(f.frames[1][7], 'new');
    f.panels[1].dispose();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.leases.map(lease => lease.closes), [0, 1, 0]);
    for (const panel of f.panels) panel.dispose();
  });
}

for (const language of ['en', 'zh-cn']) {
  test(`${language}: Explorer rejects removed entries, changed identities and untrusted workspaces before startup`, async () => {
    const f = workspaceFixture({ language }), project = f.projects[0];
    const open = load('openProjectWindow', { ...f.bindings, createWorkspace: f.createWorkspace });
    for (const target of [undefined, { ...project, entryId: 'removed' }, { ...project, id: 'new-identity' }, { ...project, uri: 'file:///other' }]) {
      await assert.rejects(open(target), error => error.message === (language === 'en'
        ? 'This project entry is no longer available. Refresh the project windows and try again.' : '此项目入口已不可用。请刷新项目窗口后重试。'));
    }
    f.bindings.vscode.workspace.isTrusted = false;
    await assert.rejects(open(project), error => error.message === (language === 'en' ? 'Trust the current workspace first.' : '请先信任当前工作区。'));
    assert.equal(f.panels.length, 0);
    assert.equal(f.launches.length, 0);
  });
}

test('a workbench preview opens its project dock, waits for the visible run and reuses the tab',async()=>{
  const f=workspaceFixture(), project=f.projects[2];
  const source=f.makePanel('studio.launchpadKanban'); delete source.reveal; source.visible=true;
  const requests=[];
  await f.createWorkspace(project,undefined,source,undefined,undefined,false,undefined,undefined,undefined,
    async resource=>{requests.push(resource.kind);return 3;});
  const message={type:'workflow-open-entry',version:1,projectId:project.id,entryId:'workflow',requestId:crypto.randomUUID(),runId:crypto.randomUUID()};
  const confirmations=()=>source.posted.filter(value=>value.entryOpened);
  try {
    source.receive(message);
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(requests,['project']);
    const target=f.panels[1];target.visible=true;
    assert.equal(target.showOptions.viewColumn,3);
    target.receive({type:'workflow-frame-ready'});
    assert.equal(target.posted.find(m=>m.entryNavigation).entryNavigation.runId,message.runId);
    assert.equal(confirmations().length,0);
    target.receive({...message,type:'workflow-entry-ready'});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(confirmations()[0].entryOpened.error,undefined);
    const again={...message,requestId:crypto.randomUUID()};
    source.receive(again);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(f.panels.length,2);
    target.receive({...again,type:'workflow-entry-ready'});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(confirmations()[1].entryOpened.requestId,again.requestId);
  } finally {for(const panel of f.panels) panel.dispose();}
});

async function boardPreview(t) {
  const f = workspaceFixture({ language: 'zh-cn' }), project = f.projects[2];
  const source = f.makePanel('studio.launchpadKanban');
  delete source.reveal;
  source.visible = true;
  t.after(() => { for (const panel of f.panels) panel.dispose(); });
  await f.createWorkspace(project, undefined, source, undefined, undefined, false, undefined, undefined, undefined, async () => 3);
  const message = { type: 'workflow-open-entry', version: 1, projectId: project.id, entryId: 'agent',
    requestId: crypto.randomUUID(), conversationId: crypto.randomUUID(), turnId: crypto.randomUUID() };
  const results = () => structuredClone(source.posted.filter(m => m.entryOpened).map(m => m.entryOpened));
  const send = async value => { source.receive(value); await new Promise(resolve => setImmediate(resolve)); };
  return { ...f, source, message, send, results };
}

test('closing a side preview before the destination acknowledges it cancels only that navigation', async t => {
  const f = await boardPreview(t);
  await f.send(f.message);
  const target = f.panels[1];
  target.visible = true;
  target.receive({ type: 'workflow-frame-ready' });
  target.dispose();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.results(), [{ requestId: f.message.requestId, cancelled: true }]);
  assert.equal(f.leases[0].closes, 0);
  assert.equal(f.leases[1].closes, 1);
});

test('opening the same card twice supersedes the first receipt without closing the reused tab', async t => {
  const { message: first, send, panels, results } = await boardPreview(t);
  const second = { ...first, requestId: crypto.randomUUID() };
  await send(first);
  const target = panels[1];
  target.visible = true;
  await send(second);
  target.receive({ type: 'workflow-frame-ready' });
  assert.deepEqual(target.posted.filter(m => m.entryNavigation).map(m => m.entryNavigation.requestId), [second.requestId]);
  target.receive({ ...first, type: 'workflow-entry-ready' });
  target.receive({ ...second, type: 'workflow-entry-ready' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(results(), [{ requestId: first.requestId, cancelled: true }, { requestId: second.requestId }]);
  assert.equal(target.disposed, false);
});

test('the latest click still receives a real startup failure on a reused tab', async t => {
  const { message: first, send, panels, results, bindings } = await boardPreview(t);
  const starting = Promise.withResolvers();
  bindings.launcher.start = () => starting.promise;
  const second = { ...first, requestId: crypto.randomUUID() };
  await send(first);
  await send(second);
  assert.equal(panels.length, 2);
  starting.reject(new Error('Runtime unavailable'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(results(), [{ requestId: first.requestId, cancelled: true }, { requestId: second.requestId, error: 'Runtime unavailable' }]);
  assert.equal(panels[1].disposed, true);
});

test('a Bot card restores only the registered conversation and never creates a replacement', async () => {
  const f = workspaceFixture({assistant:true}), project = f.projects[0];
  const sidebar = f.makePanel('studio.developerAssistant'); delete sidebar.reveal;
  await f.createWorkspace(project,undefined,sidebar);
  const conversationId = '4b42523f-f46f-45a5-a424-ec524b153b4c';
  const open = {type:'workflow-open-entry',version:1,projectId:project.id,entryId:'agent',conversationId};
  sidebar.receive({...open,projectId:'other'});
  sidebar.receive({...open,entryId:'workflow'});
  sidebar.receive({...open,conversationId:'../bad'});
  sidebar.receive(open);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.frames.length,2);
  assert.equal(f.frames[1][7],'restore');
  assert.equal(f.frames[1][11].id,conversationId);
  assert.equal(f.frames[1][11].entry,true);
  for (const panel of f.panels) panel.dispose();
});

test('a Bot run card opens only a registered Workflow with the original run selected', async () => {
  const f = workspaceFixture({assistant:true}), project = f.projects[0];
  const sidebar = f.makePanel('studio.developerAssistant'); delete sidebar.reveal;
  await f.createWorkspace(project,undefined,sidebar);
  const runId = '97f394cc-6a14-4998-9648-48ea4acb2ada';
  const open = {type:'workflow-open-entry',version:1,projectId:project.id,entryId:'workflow',runId};
  sidebar.receive({...open,projectId:'other'});
  sidebar.receive({...open,entryId:'board'});
  sidebar.receive({...open,runId:'../bad'});
  sidebar.receive(open);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.frames.length,2);
  assert.equal(f.frames[1][12].showScheduledRun,runId);
  for (const panel of f.panels) panel.dispose();
});

for (const entryId of ['agent', 'workflow']) {
  test(`Assistant sidebar opens the ${entryId} entry repeatedly using the assistant CLI contract`, async () => {
    const f = workspaceFixture({ assistant: true }), project = f.projects[0];
    const sidebar = f.makePanel('studio.developerAssistant');
    delete sidebar.reveal;
    await f.createWorkspace(project, undefined, sidebar);
    for (let index = 0; index < 2; index++) {
      sidebar.receive({ type: 'workflow-open-entry', version: 1, projectId: project.id, entryId });
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.errors, []);
    assert.equal(f.panels.length, 3);
    assert.equal(f.workspaces.size, 2);
    assert.deepEqual(f.launches.map(configuration => configuration.surface), ['assistant', 'assistant', 'assistant']);
    for (const panel of f.panels.slice(1)) {
      assert.equal(panel.viewType, 'studio.projectTool');
      assert.equal(panel.showOptions.preserveFocus, false);
      assert.equal(f.workspaces.get(panel).project.entryId, entryId);
      assert.equal(f.workspaces.get(panel).project.assistant, project.assistant);
    }
    f.panels[1].receive({ type: 'workflow-open-entry', version: 1, projectId: project.id, entryId });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.workspaces.size, 3);
    assert.equal(f.launches.at(-1).surface, 'assistant');
    assert.equal(f.frames[1][7], entryId === 'agent' ? 'new' : undefined);
    for (const panel of f.panels) panel.dispose();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.leases.map(lease => lease.closes), [1, 1, 1, 1]);
  });
}

for (const language of ['en', 'zh-cn']) {
  test(`${language} entry startup failures are visible and leave the Assistant sidebar session running`, async () => {
    const f = workspaceFixture({ assistant: true, language }), project = f.projects[0];
    const sidebar = f.makePanel('studio.developerAssistant');
    delete sidebar.reveal;
    await f.createWorkspace(project, undefined, sidebar);
    f.bindings.launcher.start = async () => { throw new Error('CLI unavailable'); };
    sidebar.receive({ type: 'workflow-open-entry', version: 1, projectId: project.id, entryId: 'agent' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.errors, [language === 'en' ? 'Unable to open the project window: CLI unavailable' : '无法打开项目窗口：CLI unavailable']);
    assert.ok(f.logs.some(line => line.includes('CLI unavailable')));
    assert.deepEqual(f.panels.map(panel => panel.disposed), [false, true]);
    assert.equal(f.leases[0].closes, 0);
    sidebar.dispose();
  });
}

for (const entryId of ['agent', 'workflow', 'board']) {
  test(`the ${entryId} entry opens repeatedly as native tabs with independent lifecycles and host adapters`, async () => {
    const f = workspaceFixture(), project = f.projects.find(project => project.entryId === entryId);
    await f.createWorkspace(project);
    const source = f.panels[0];
    for (let index = 0; index < 2; index++) {
      source.receive({ type: 'workflow-open-entry', version: 1, projectId: project.id, entryId });
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.panels.length, 3); assert.equal(f.workspaces.size, 3);
    assert.equal(f.panels[1].viewType, 'studio.projectTool');
    if (entryId === 'agent') assert.equal(f.frames[1][7], 'new');
    f.panels[1].receive({ type: 'workflow-path-picker', version: 1, requestId: 'second' });
    f.panels[2].receive({ type: 'workflow-path-picker', version: 1, requestId: 'third' });
    assert.deepEqual(f.deliveries.map(({ panel, request }) => [f.panels.indexOf(panel), request]), [[1, 'second'], [2, 'third']]);
    f.panels[1].dispose();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.workspaces.size, 2);
    assert.deepEqual(f.leases.map(lease => lease.closes), [0, 1, 0]);
    f.leases[0].exit({ code: 1 });
    assert.equal(f.workspaces.get(source).running, false);
    assert.equal(f.workspaces.get(f.panels[2]).running, true);
    f.panels[0].dispose(); f.panels[2].dispose();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.workspaces.size, 0);
    assert.deepEqual(f.leases.map(lease => lease.closes), [1, 1, 1]);
  });
}

test('an open project receives the rescanned catalog and can launch a new entry without closing the old lease', async () => {
  const f = workspaceFixture(), original = f.projects[0];
  await f.createWorkspace(original);
  const source = f.panels[0], messages = [];
  source.webview.postMessage = async message => { messages.push(message); return true; };
  const entries = [original.entries[0], { entryId: 'new', name: 'New board', type: 'kanban', root: 'private-path' }];
  f.projects.splice(0, f.projects.length, { ...original, entries }, { ...original, entries, entryId: 'new', projectType: 'kanban' });
  f.bindings.appearanceChanges.fire(); f.bindings.appearanceChanges.fire();
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0].projectAppearance.catalog.entries.map(e => e.entryId), ['agent', 'new']);
  assert.equal(JSON.stringify(messages).includes('private-path'), false);
  const open = entryId => source.receive({ type: 'workflow-open-entry', version: 1, projectId: original.id, entryId });
  open('board'); open('new');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.panels.length, 2); assert.equal(f.workspaces.get(f.panels[1]).project.entryId, 'new');
  assert.equal(f.leases[0].closes, 0); assert.equal(f.errors.length, 1);
  for (const panel of f.panels) panel.dispose();
});

test('restoring multiple native panels for the same entry keeps every panel and its lease', async () => {
  const f = workspaceFixture(), project = f.projects[1];
  const serializer = load('projectSerializer', { ...f.bindings, initialScan: Promise.resolve(), createWorkspace: f.createWorkspace });
  const panels = [f.makePanel(), f.makePanel()];
  await Promise.all(panels.map(panel => serializer.deserializeWebviewPanel(panel, { projectUri: project.uri, entryId: project.entryId })));
  assert.equal(f.workspaces.size, 2); assert.equal(f.leases.length, 2);
  for (const panel of panels) { assert.equal(f.workspaces.get(panel).project.entryId, project.entryId); panel.dispose(); }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.leases.map(lease => lease.closes), [1, 1]);
});

test('concurrent primary panel restoration shares one startup instead of creating a second runtime', async () => {
  const project = { uri: 'file:///project', entryId: 'agent', projectType: 'bot' }, workspaces = new Map(), opening = new Map();
  let release, starts = 0;
  const panels = [0, 1].map(() => ({ viewType: 'studio.project', disposed: false, onDidDispose: () => ({ dispose() {} }), dispose() { this.disposed = true; } }));
  const serializer = load('projectSerializer', { initialScan: Promise.resolve(), findProject: () => project, opening,
    trackProjectOpening: load('trackProjectOpening', { opening }),
    findWorkspace: load('findWorkspace', { workspaces }), createWorkspace: async (_project, panel) => {
      starts++;
      await new Promise(resolve => { release = resolve; });
      workspaces.set(panel, { project, panel, running: true });
    } });
  const restored = panels.map(panel => serializer.deserializeWebviewPanel(panel, { projectUri: project.uri, entryId: project.entryId }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts, 1); release(); await Promise.all(restored);
  assert.deepEqual({ running: workspaces.size, disposed: panels.map(panel => panel.disposed), opening: opening.size }, { running: 1, disposed: [false, true], opening: 0 });
});

test('side resource tabs replace their content and dispose previous session bindings without creating a window',async()=>{
 const closed=new Set(), oldExit=new Set(), newExit=new Set(), columns=[],frames=[],commands=[];
 const subscribe=set=>callback=>{set.add(callback);return{dispose:()=>set.delete(callback)};};
 const preview={webview:{options:{},onDidReceiveMessage:()=>({dispose(){}}),postMessage:async()=>true},onDidDispose:subscribe(closed),dispose(){for(const callback of [...closed])callback();}};
 const resourceBindings=new Map();
 const open=load('openCard',{
   vscode:{ViewColumn:{Active:-1},ThemeIcon:class{},env:{language:'en'},commands:{executeCommand:async name=>commands.push(name)},window:{createWebviewPanel(){throw new Error('must reuse side tab');},onDidChangeActiveColorTheme:()=>({dispose(){}})}},
   sideResourcePreview:{open(title,column){preview.title=title;columns.push(column);return preview;}},resourceBindings,
   bindProjectBrowserOpen:()=>({receive(){},dispose(){}}),
   bindProjectClipboard:()=>({receive(){},dispose(){}}),theme:()=> 'dark',projectFrameHtml:(...args)=>{frames.push(args);return args[0];},
 });
 const session=exits=>({ready:{url:'http://127.0.0.1:3333/#session=trusted'},closed:new Promise(()=>{}),onExit:subscribe(exits)});
 const result={action:'window',url:'/entries/main/resource/first',card:{title:'First',kind:'file',target:{filePath:'notes.md'}}};
 await open(result,{uri:'file:///project'},session(oldExit),new URL('http://127.0.0.1:3333'),1);
 await open({...result,url:'/entries/main/resource/second',card:{...result.card,title:'Second'}},{uri:'file:///project'},session(newExit),new URL('http://127.0.0.1:3333'),1);
 assert.deepEqual(columns,[1,1]);assert.equal(preview.title,'Second');assert.equal(oldExit.size,0);assert.equal(newExit.size,1);assert.equal(resourceBindings.size,1);
 assert.notEqual(frames[0].at(-1).contextMenuId, frames[1].at(-1).contextMenuId);
 assert.match(preview.webview.html,/resource\/second#session=trusted/);assert.deepEqual(commands,[]);
 for(const exit of [...newExit])exit();assert.equal(resourceBindings.size,0);
});
