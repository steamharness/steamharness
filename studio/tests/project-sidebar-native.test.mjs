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
