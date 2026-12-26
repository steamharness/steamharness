import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const root = new URL('../upstream/vscode/src/vs/workbench/', import.meta.url);
const compile = async file => ts.transpileModule(await readFile(new URL(file, root), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const [model, registration] = await Promise.all([compile('common/studioSidebar.ts'), compile('browser/parts/auxiliarybar/studioSidebarTabs.ts')]);
const ids = values => Array.from(values, value => value.id);
const tab = (id, icon = 'layout') => ({ id, viewId: `studio.${id}`, title: id, icon });
const assistant = { ...tab('studio-assistant', 'steamharness-bot'), viewId: 'studio.developerAssistant', title: 'steamharness assistant' };
const board = tab('studio-sidebar.board'), bot = tab('studio-sidebar.bot', 'steamharness-bot');

function fixture({ visible = true, saved, active, emptyContainer, whenRestored = Promise.resolve(), studio = true, assistantTitle = assistant.title } = {}) {
  const commands = new Map(), containers = new Map(), views = new Map(), opens = [], registered = [], events = new Set();
  const parts = { AUXILIARYBAR_PART: 'workbench.parts.auxiliarybar' };
  const registry = {
    get: id => containers.get(id),
    registerViewContainer(container, location) {
      assert.equal(location, 2);
      containers.set(container.id, container); registered.push(container.id); return container;
    },
    deregisterViewContainer(container) {
      containers.delete(container.id);
      if (active === container.id) active = undefined;
      if (!containers.size) visible = false;
    },
  };
  const viewRegistry = {
    getView: id => [...views.values()].flat().find(view => view.id === id),
    getViews: container => views.get(container.id),
    registerViews(descriptors, container) { views.set(container.id, descriptors); },
    deregisterViews(_descriptors, container) { views.delete(container.id); },
  };
  let shownView;
  const services = {
    IViewsService: {
      isViewContainerActive: id => id !== emptyContainer,
      isViewVisible: id => visible && shownView === id && views.get(active)?.some(view => view.id === id),
      openView: async (id, focus) => {
        opens.push({ id, focus });
        active = [...views].find(([, descriptors]) => descriptors.some(view => view.id === id))?.[0];
        shownView = id;
      },
    },
    IWorkbenchLayoutService: { isVisible: part => part === parts.AUXILIARYBAR_PART && visible, whenRestored,
      setPartHidden(hidden, part) { assert.equal(part, parts.AUXILIARYBAR_PART); visible = !hidden; } },
    IPaneCompositePartService: {
      getLastActivePaneCompositeId: () => active ?? saved,
      getActivePaneComposite: () => active ? { getId: () => active } : undefined,
    },
  };
  const models = {}, globals = {
    Emitter: class { event = listener => events.add(listener); fire() { for (const listener of events) listener(); } },
    default: studio ? { studioVersion: '0.1.17' } : {},
    studioBotIcon: assistant.icon, studioLocaleStrings: { projectAssistant: assistantTitle },
    CommandsRegistry: { registerCommand: (id, run) => commands.set(id, run) },
    Registry: { as: extension => extension === 'containers' ? registry : viewRegistry },
    Extensions: { ViewContainersRegistry: 'containers', ViewsRegistry: 'views' },
    ViewContainerLocation: { AuxiliaryBar: 2 },
    onUnexpectedError: assert.fail,
    ThemeIcon: { fromId: id => ({ id }) }, Parts: parts,
    ExtensionIdentifier: class { constructor(value) { this.value = value; } },
    SyncDescriptor: class {}, ViewPaneContainer: class {}, WebviewViewPane: class {},
    ...Object.fromEntries(Object.keys(services).map(service => [service, service])),
  };
  runInNewContext(model, { exports: models, require: () => globals });
  runInNewContext(registration, { exports: {}, require: id => id.endsWith('/studioSidebar.js') ? models : globals });
  return {
    hideSidebar() { visible = false; },
    sync(tabs) { commands.get('studio.internalSyncSidebarTabs')({ get: service => services[service] }, tabs); },
    listed: () => models.applyStudioSidebarOrder([{ id: 'other-view', pinned: false }, ...[...containers.keys()].map(id => ({ id, pinned: false }))]),
    opens, containers, views, registered,
  };
}

test('Studio exposes the bundled Assistant before its extension registers a provider', async () => {
  const manifest = JSON.parse(await readFile(new URL('../extensions/studio-workstation/package.json', import.meta.url), 'utf8'));
  assert.ok(manifest.activationEvents.includes(`onView:${assistant.viewId}`));
  for (const assistantTitle of ['steamharness assistant', 'steamharness 助手']) {
    const f = fixture({ visible: false, assistantTitle });
    const container = f.containers.get(assistant.id);
    const [view] = f.views.get(assistant.id);
    assert.equal(container.title.value, assistantTitle);
    assert.deepEqual(ids(f.listed()), [assistant.id, 'other-view']);
    assert.equal(view.id, assistant.viewId);
    assert.equal(view.type, 'webview');
    assert.deepEqual(f.opens, []);

    await f.sync([{ ...assistant, title: assistantTitle }, board]);
    assert.equal(f.containers.get(assistant.id), container);
    assert.equal(f.views.get(assistant.id)[0], view);
    assert.deepEqual(f.registered, [assistant.id, board.id]);
    assert.deepEqual(f.opens, []);
  }
  assert.deepEqual(ids(fixture({ studio: false }).listed()), ['other-view']);
});

test('native project tabs restore the previous selection and reorder without recreating the views', async () => {
  const f = fixture({ saved: board.id });
  await f.sync([assistant, board, bot]);
  assert.deepEqual(f.opens, [{ id: board.viewId, focus: false }]);
  assert.deepEqual(Array.from(f.views.get(board.id), view => [view.type, view.canMoveView, view.canToggleVisibility]), [['webview', false, false]]);
  await f.sync([bot, assistant, board]);
  assert.deepEqual(f.registered, [assistant.id, board.id, bot.id]);
  assert.deepEqual(Array.from(f.listed(), value => [value.id, value.pinned]), [[bot.id, true], [assistant.id, true], [board.id, true], ['other-view', false]]);
  await f.sync([bot, assistant]);
  assert.deepEqual(f.opens, [{ id: board.viewId, focus: false }, { id: assistant.viewId, focus: false }]);
  assert.deepEqual(ids(f.listed()), [bot.id, assistant.id, 'other-view']);
});

test('renaming the sole sidebar view keeps the current visibility', async () => {
  const f = fixture();
  await f.sync([assistant]);
  await f.sync([{ ...assistant, title: 'Renamed' }]);
  assert.deepEqual(f.opens.map(item => item.id), [assistant.viewId, assistant.viewId]);
  f.hideSidebar();
  await f.sync([assistant]);
  assert.equal(f.opens.length, 2);
});

test('native project tab registration does not reopen a collapsed sidebar', async () => {
  const f = fixture({ visible: false, saved: board.id });
  await f.sync([assistant, board, bot]);
  assert.deepEqual(f.opens, []);
  assert.deepEqual(ids(f.listed()), [assistant.id, board.id, bot.id, 'other-view']);
});

test('a restored Assistant tab expands its view even when the container is already active', async () => {
  const restore = Promise.withResolvers();
  const f = fixture({ active: assistant.id, whenRestored: restore.promise });
  await f.sync([assistant, board]);
  assert.deepEqual(f.opens, []);

  restore.resolve();
  await restore.promise;
  assert.deepEqual(f.opens, [{ id: assistant.viewId, focus: false }]);

  await f.sync([board, assistant]);
  assert.equal(f.opens.length, 1, 'Reordering does not reopen the mounted Assistant');
});

test('pending restoration respects a sidebar closed during startup', async () => {
  const restore = Promise.withResolvers();
  const f = fixture({ active: assistant.id, whenRestored: restore.promise });
  await f.sync([assistant]);
  f.hideSidebar();
  restore.resolve();
  await restore.promise;
  assert.deepEqual(f.opens, []);
});

test('opening a project selects the Assistant when the restored Chat container has no views', async () => {
  const chat = 'workbench.panel.chat';
  const f = fixture({ active: chat, emptyContainer: chat });
  await f.sync([assistant]);
  assert.deepEqual(f.opens, [{ id: assistant.viewId, focus: false }]);
});

test('syncing Studio tabs leaves an active non-Studio view selected', async () => {
  const f = fixture({ active: 'other-view' });
  await f.sync([assistant]);
  assert.deepEqual(f.opens, []);
});

test('native workspace projects keep their supplied order and fall back to the assistant after removal', async () => {
  const first = { ...tab('studio-sidebar.workspace-first', 'steamharness-bot'), title: 'First Bot' };
  const second = { ...tab('studio-sidebar.workspace-second', 'steamharness-bot'), title: 'Second Bot' };
  const f = fixture({ saved: second.id });
  await f.sync([assistant, first, second]);
  assert.deepEqual(ids(f.listed()), [assistant.id, first.id, second.id, 'other-view']);
  assert.deepEqual(f.opens, [{ id: second.viewId, focus: false }]);
  await f.sync([assistant, first]);
  assert.deepEqual(ids(f.listed()), [assistant.id, first.id, 'other-view']);
  assert.deepEqual(f.opens.at(-1), { id: assistant.viewId, focus: false });
  assert.deepEqual(f.registered, [assistant.id, first.id, second.id]);
});

test('initial layout does not replace a saved tab before projects register', async () => {
  const text = await readFile(new URL('browser/layout.ts', root), 'utf8');
  const source = ts.createSourceFile('layout.ts', text, ts.ScriptTarget.Latest, true);
  const findRestore = node => {
    if (ts.isArrowFunction(node) && ts.isBlock(node.body) && node.body.statements.some(statement => statement.getText(source) === "mark('code/willRestoreAuxiliaryBar');")) return node.body;
    return ts.forEachChild(node, findRestore);
  };
  const body = findRestore(source).getText(source);
  const opens = [];
  for (const [id, registered, visible] of [[board.id, false, true], [board.id, true, false], [board.id, true, true], ['other-view', false, true]]) {
    await runInNewContext(`(async () => ${body})()`, {
      state: { initialization: { views: { containerToRestore: { auxiliaryBar: id } } } },
      Parts: { AUXILIARYBAR_PART: 'workbench.parts.auxiliarybar' }, ViewContainerLocation: { AuxiliaryBar: 2 },
      restoreDefaultViewsPromise: Promise.resolve(), isVisible: () => visible,
      isStudioSidebarTab: key => key === board.id, viewDescriptorService: { getViewContainerById: () => registered ? { id } : null },
      mark() {}, restoreViewContainer: (_, key) => opens.push(key),
    });
  }
  assert.deepEqual(opens, [board.id, 'other-view']);
});

test('a sidebar webview pane disposed during extension activation never resolves a zombie view or leaks pending revival', async () => {
  const vsRoot = new URL('../upstream/vscode/src/vs/', import.meta.url);
  const compileVs = async file => ts.transpileModule(await readFile(new URL(file, vsRoot), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, experimentalDecorators: true },
  }).outputText;
  const [cancellationCode, serviceCode, paneCode, mainThreadCode] = await Promise.all([
    compileVs('base/common/cancellation.ts'),
    compileVs('workbench/contrib/webviewView/browser/webviewViewService.ts'),
    compileVs('workbench/contrib/webviewView/browser/webviewViewPane.ts'),
    compileVs('workbench/api/browser/mainThreadWebviewViews.ts'),
  ]);
  const toDisposable = fn => ({ dispose: fn });
  class DisposableStore {
    #items = new Set();
    add(item) { this.#items.add(item); return item; }
    clear() { for (const item of [...this.#items]) { this.#items.delete(item); item.dispose(); } }
    dispose() { this.clear(); }
  }
  class MutableDisposable {
    #value;
    get value() { return this.#value; }
    set value(next) { if (this.#value !== next) { this.#value?.dispose(); this.#value = next; } }
    clear() { this.value = undefined; }
    dispose() { this.clear(); }
  }
  class Disposable {
    _store = new DisposableStore();
    _register(item) { return this._store.add(item); }
    dispose() { this._store.dispose(); }
  }
  class DisposableMap {
    #map = new Map();
    set(key, value) { this.#map.get(key)?.dispose(); this.#map.set(key, value); }
    get(key) { return this.#map.get(key); }
    has(key) { return this.#map.has(key); }
    deleteAndDispose(key) { const value = this.#map.get(key); this.#map.delete(key); value?.dispose(); }
    dispose() { for (const value of this.#map.values()) value.dispose(); this.#map.clear(); }
  }
  class Emitter {
    #listeners = new Set();
    event = listener => { this.#listeners.add(listener); return toDisposable(() => this.#listeners.delete(listener)); };
    fire(value) { for (const listener of [...this.#listeners]) listener(value); }
    dispose() { this.#listeners.clear(); }
  }
  const Event = { None: () => toDisposable(() => {}) };
  const lifecycle = { Disposable, DisposableStore, MutableDisposable, DisposableMap, toDisposable };
  const errors = { CancellationError: class CancellationError extends Error {}, onUnexpectedError: assert.fail };
  const cancellation = {};
  runInNewContext(cancellationCode, {
    exports: cancellation, setTimeout, clearTimeout, AbortController, AbortSignal,
    require: id => id.endsWith('/errors.js') ? errors : id.endsWith('/event.js') ? { Emitter, Event } : lifecycle,
  });

  const decorator = () => {};
  const serviceMod = {};
  runInNewContext(serviceCode, {
    exports: serviceMod,
    require: id => id.endsWith('/async.js') ? { promiseWithResolvers: () => Promise.withResolvers() }
      : id.endsWith('/cancellation.js') ? cancellation
      : id.endsWith('/event.js') ? { Emitter, Event }
      : id.endsWith('/lifecycle.js') ? lifecycle
      : id.endsWith('/instantiation.js') ? { createDecorator: () => decorator }
      : {},
  });

  class StubViewPane extends Disposable {
    constructor(options) {
      super();
      this.id = options.id;
      this.title = options.title;
      this.element = {};
      this.dropTargetElement = { dispatchEvent() {} };
      this._bodyVisibility = this._register(new Emitter());
      this.onDidChangeBodyVisibility = this._bodyVisibility.event;
      this._visible = true;
    }
    isBodyVisible() { return this._visible; }
    updateTitle(value) { this.title = value; }
  }
  const paneMod = {};
  runInNewContext(paneCode, {
    exports: paneMod,
    require: id => id.endsWith('/dom.js') ? { addDisposableListener: () => toDisposable(() => {}), EventType: {}, findParentWithClass: () => undefined, getWindow: () => ({}) }
      : id.endsWith('/cancellation.js') ? cancellation
      : id.endsWith('/event.js') ? { Emitter, Event }
      : id.endsWith('/lifecycle.js') ? lifecycle
      : id.endsWith('/webviewViewService.js') ? serviceMod
      : id.endsWith('/viewPane.js') ? { ViewPane: StubViewPane, ViewPaneShowActions: { WhenExpanded: 1 } }
      : id.endsWith('/memento.js') ? { Memento: class { getMemento() { return {}; } saveMemento() {} } }
      : id.endsWith('/webview.js') ? { IWebviewService: decorator, WebviewContentPurpose: { WebviewView: 'webviewView' }, ExtensionKeyedWebviewOriginStore: class { getOrigin() { return 'origin'; } } }
      : id.endsWith('/webviewWindowDragMonitor.js') ? { WebviewWindowDragMonitor: class { dispose() {} } }
      : id.endsWith('/actions.js') ? { MenuId: { ViewTitle: 'view/title' } }
      : id.endsWith('/storage.js') ? { IStorageService: decorator, StorageScope: { WORKSPACE: 1 }, StorageTarget: { MACHINE: 1 } }
      : new Proxy({}, { get: () => decorator }),
  });

  const mainThreadMod = {};
  let uuidSeq = 0;
  runInNewContext(mainThreadCode, {
    exports: mainThreadMod,
    require: id => id.endsWith('/cancellation.js') ? cancellation
      : id.endsWith('/errors.js') ? errors
      : id.endsWith('/lifecycle.js') ? lifecycle
      : id.endsWith('/uuid.js') ? { generateUuid: () => `handle-${++uuidSeq}` }
      : id.endsWith('/mainThreadWebviews.js') ? { reviveWebviewExtension: ext => ext }
      : id.endsWith('/extHost.protocol.js') ? { ExtHostContext: { ExtHostWebviewViews: 'ExtHostWebviewViews' } }
      : new Proxy({}, { get: () => decorator }),
  });

  const makeOverlay = label => ({
    label, disposed: false, container: {},
    onDidUpdateState: Event.None,
    claim() {}, release() {}, setAnchorElement() {}, focus() {},
    setHtml() {},
    dispose() { this.disposed = true; },
  });
  const makePane = (viewService, activateByEvent, label) => {
    const webview = makeOverlay(label);
    const pane = new paneMod.WebviewViewPane(
      { id: assistant.viewId, title: label },
      {}, {}, {}, {}, {}, {}, {}, {}, {},
      { showViewActivity: () => toDisposable(() => {}) },
      { activateByEvent },
      { withProgress: (_options, task) => task() },
      {},
      { openView() {} },
      { createWebviewOverlay: () => webview },
      viewService,
    );
    return { pane, webview };
  };

  // Scenario 1: Pane #1 is disposed while activateByEvent is pending (e.g. tab rename during
  // startup), then Pane #2 replaces it. Neither settle order may resolve disposed Pane #1.
  for (const settleFirst of ['live', 'disposed']) {
    const viewService = new serviceMod.WebviewViewService();
    const resolved = [];
    const activations = [];
    const activateByEvent = () => { const d = Promise.withResolvers(); activations.push(d); return d.promise; };

    const first = makePane(viewService, activateByEvent, 'placeholder');
    viewService.register(assistant.viewId, {
      resolve: async (webviewView, token) => {
        resolved.push({ label: webviewView.webview.label, disposed: webviewView.webview.disposed, cancelled: token.isCancellationRequested });
      },
    });
    first.pane.dispose();
    const second = makePane(viewService, activateByEvent, 'supervisor');
    assert.equal(activations.length, 2);

    if (settleFirst === 'live') {
      activations[1].resolve();
      await Promise.resolve();
      activations[0].resolve();
    } else {
      activations[0].resolve();
      await Promise.resolve();
      activations[1].resolve();
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(resolved, [{ label: 'supervisor', disposed: false, cancelled: false }]);
    second.pane.dispose();
    viewService.dispose();
  }

  // Scenario 2: Pane #1 enters _awaitingRevival before a provider registers and is then disposed.
  // Its cancellation token must drop the pending revival so Pane #2 revives cleanly.
  {
    const viewService = new serviceMod.WebviewViewService();
    const first = makePane(viewService, async () => {}, 'placeholder');
    await new Promise(resolve => setImmediate(resolve));
    first.pane.dispose();

    const second = makePane(viewService, async () => {}, 'supervisor');
    await new Promise(resolve => setImmediate(resolve));

    const resolved = [];
    viewService.register(assistant.viewId, {
      resolve: async (webviewView, token) => {
        resolved.push({ label: webviewView.webview.label, disposed: webviewView.webview.disposed, cancelled: token.isCancellationRequested });
      },
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(resolved, [{ label: 'supervisor', disposed: false, cancelled: false }]);
    second.pane.dispose();
    viewService.dispose();
  }

  // Scenario 3: WebviewViewService.resolve and MainThreadWebviewsViews both ignore an already
  // cancelled token when a resolver is registered, without allocating handles or calling ExtHost.
  {
    const viewService = new serviceMod.WebviewViewService();
    let resolverCalls = 0;
    viewService.register(assistant.viewId, { resolve: async () => { resolverCalls++; } });
    await viewService.resolve(assistant.viewId, { webview: makeOverlay('cancelled'), onDidChangeVisibility: Event.None, onDispose: Event.None }, cancellation.CancellationToken.Cancelled);
    assert.equal(resolverCalls, 0);
    viewService.dispose();

    const extHostCalls = [], addedWebviews = [];
    let registeredResolver;
    const mainThread = new mainThreadMod.MainThreadWebviewsViews(
      { getProxy: () => ({ $resolveWebviewView: (...args) => extHostCalls.push(args), $disposeWebviewView() {}, $onDidChangeWebviewViewVisibility() {} }) },
      { addWebview: handle => addedWebviews.push(handle), getWebviewResolvedFailedContent: () => '' },
      { publicLog2() {} },
      { register: (_viewType, resolver) => { registeredResolver = resolver; return toDisposable(() => {}); } },
    );
    mainThread.$registerWebviewViewProvider({ id: { value: 'studio.studio-workstation' } }, assistant.viewId, { serializeBuffersForPostMessage: false });
    await registeredResolver.resolve({ webview: makeOverlay('cancelled'), onDidChangeVisibility: Event.None, onDispose: Event.None }, cancellation.CancellationToken.Cancelled);
    assert.deepEqual([extHostCalls.length, addedWebviews.length], [0, 0]);
    mainThread.dispose();
  }
});
