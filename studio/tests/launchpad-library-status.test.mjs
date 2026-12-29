import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import inventory from '../config/capabilities.json' with { type: 'json' };

const kernel = new URL('../upstream/vscode/src/vs/workbench/browser/', import.meta.url);
const { outputFiles } = await build({ entryPoints: [fileURLToPath(new URL('studioLaunchpadLibrary.ts', kernel))],
  bundle: true, platform: 'browser', format: 'iife', globalName: 'studio', loader: { '.css': 'empty' }, write: false });

function fixture(t, language = 'en', actions = {}) {
  const { window } = new JSDOM('', { runScripts: 'outside-only' });
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () {
    if (this.open) { this.open = false; this.dispatchEvent(new window.Event('close')); }
  };
  const { LaunchpadLibrary } = window.eval(`${outputFiles[0].text}\nstudio;`);
  const project = (name, extra) => ({ uri: `file:///${name}`, kind: 'folder', path: `/${name}`, name, ...extra });
  let read = async () => [];
  const guide = {};
  const hoverService = {
    setupDelayedHover(target, options) {
      Object.assign(guide, { target, options });
      return { dispose() { guide.disposed = true; } };
    },
    showInstantHover(options, focus) { guide.activation = { options, focus }; },
  };
  const library = new LaunchpadLibrary((en, zh) => language === 'zh-cn' ? zh : en, { hoverService, readActivity: projects => read(projects), ...actions });
  t.after(() => { library.dispose(); window.close(); });
  window.document.body.append(library.element);
  const row = p => library.element.querySelector(`.lp-index-row[data-key="index:${p.uri}"]`);
  const status = p => [...row(p).querySelectorAll('.lp-index-dot')].map(dot => dot.title);
  return { library, guide, project, row, status, window, reader: impl => { read = impl; } };
}

test('an open Workbench board has the same blue/green precedence as an editor window', async t => {
  const boards = new Map();
  const f = fixture(t, 'en', { workbenchBoards: () => new Map(boards) });
  const board = f.project('board', { projectType: 'kanban', projectId: 'local' });
  f.library.update([board], [], true, 'owner');
  boards.set(board.uri, 'open');
  f.library.setVisible(true);
  assert.deepEqual(f.status(board), ['Open']);
  f.reader(async () => [board.uri]);
  await f.library.refreshActivity();
  assert.deepEqual(f.status(board), ['Task running']);
  f.reader(async () => []);
  await f.library.refreshActivity();
  assert.deepEqual(f.status(board), ['Open']);
  boards.set(board.uri, 'running');
  await f.library.refreshActivity();
  assert.deepEqual(f.status(board), ['Task running']);
  boards.clear();
  await f.library.refreshActivity();
  assert.deepEqual(f.status(board), []);
});

test('remote boards follow their live Workbench pages even without local activity files', async t => {
  const boards = new Map();
  const f = fixture(t, 'en', { workbenchBoards: () => new Map(boards) });
  const remote = f.project('remote', { uri: 'https://example.test/projects/board', projectType: 'kanban', projectId: 'board', remote: true });
  f.library.update([remote], [], true, 'owner');
  const filter = f.library.element.querySelector('.lp-library-title [data-id="running"]');
  filter.click();
  assert.equal(f.row(remote), null);
  boards.set(remote.uri, 'running');
  await f.library.refreshActivity();
  assert.deepEqual(f.status(remote), ['Task running']);
  boards.set(remote.uri, 'open');
  await f.library.refreshActivity();
  assert.equal(f.row(remote), null);
  filter.click();
  assert.deepEqual(f.status(remote), ['Open']);
});

for (const language of ['en', 'zh-cn']) {
  test(`library type, copy and status filters compose with search and match every entry (${language})`, async t => {
    let menu;
    const f = fixture(t, language, { contextMenu: { showContextMenu(options) { menu = options.getActions(); } } });
    const zh = language === 'zh-cn';
    const mixed = f.project('mixed', { projectType: 'workflow', distribution: 'source', projectId: 'mixed',
      entries: [{ type: 'workflow', primary: true }, { type: 'bot' }, { type: 'bot' }] });
    const app = f.project('installed', { projectType: 'bot', distribution: 'download', projectId: 'installed' });
    const remote = f.project('remote', { remote: true, entryTypes: ['kanban', 'workflow'] });
    const cached = f.project('preview', { previewOnly: true, entryTypes: ['kanban', 'bot'] });
    const folder = f.project('directory'), workspace = f.project('editor', { kind: 'workspace' });
    const bot = f.project('assistant', { kind: 'workspace', managed: true, parentUri: folder.uri, projectType: 'bot' });
    const builtin = f.project('built-in', { builtin: true, projectType: 'kanban' });
    const projects = [mixed, app, remote, cached, folder, workspace, bot];
    f.library.update(projects, [], true, 'owner', { label: 'IM', projectUris: [mixed.uri, bot.uri] }, [builtin]);
    const el = f.library.element, control = id => el.querySelector(`.lp-library-title [data-id="${id}"]`);
    const select = id => control(id).click();
    const cards = () => [...el.querySelectorAll('.lp-library-card')].map(card => card.title);
    const pressed = () => [...el.querySelectorAll('.lp-library-filters [aria-pressed=true]')].map(b => b.dataset.id);
    const search = el.querySelector('.lp-query');
    const find = value => { search.value = value; search.dispatchEvent(new f.window.Event('input')); };
    const { types, copies, statuses } = inventory.launchpadLibrary.filters;
    for (const [group, ids] of [['types', ['all', ...types]], ['copies', copies], ['statuses', statuses]]) {
      assert.deepEqual([...el.querySelectorAll(`.lp-filter-${group}[role=group] button`)].map(b => b.dataset.id), ids);
    }
    assert.deepEqual([...el.querySelectorAll('.lp-filter-types button')].map(b => b.textContent),
      zh ? ['全部类型', 'Bot', '工作流', '看板', '普通文件夹'] : ['All types', 'Bot', 'Workflow', 'Kanban', 'Plain folders']);
    assert.ok(control('bot').querySelector('.codicon-steamharness-bot'));
    select('bot');
    assert.deepEqual(cards(), [mixed.path, app.path, cached.path, bot.path]);
    assert.equal(f.row(folder), null);
    assert.ok(f.row(bot));
    select('workflow'); assert.deepEqual(cards(), [mixed.path, remote.path]);
    select('kanban'); assert.deepEqual(cards(), [remote.path, cached.path, builtin.path]);
    select('installed'); assert.deepEqual(cards(), [builtin.path]);
    select('bot'); assert.deepEqual(cards(), [app.path]);
    select('source'); assert.deepEqual(cards(), [mixed.path]);
    select('running'); assert.deepEqual(cards(), []);
    f.reader(async () => [mixed.uri, app.uri, bot.uri]); await f.library.refreshActivity();
    select('product'); assert.deepEqual(cards(), [mixed.path]);
    assert.deepEqual(pressed(), ['bot', 'source', 'running', 'product']);
    select('all'); assert.deepEqual(pressed(), ['all', 'source', 'running', 'product']);
    select('source'); assert.deepEqual(cards(), [mixed.path, bot.path]);
    find('assistant'); assert.deepEqual(cards(), [bot.path]);
    el.querySelector('.lp-quick-filter').click();
    assert.deepEqual(Array.from(menu).filter(item => item.checked).map(item => item.id),
      ['studio.library.filter.all', 'studio.library.filter.running', 'studio.library.filter.product']);
    const stale = menu.find(item => item.id === 'studio.library.filter.kanban');
    f.library.update(projects, [], true, 'next', undefined, [builtin]);
    await stale.run();
    assert.deepEqual(pressed(), ['all', 'running']);
    select('folder'); assert.deepEqual(pressed(), ['folder']);
    assert.equal(search.value, 'assistant');
    assert.equal(el.querySelector('.lp-refinements').hidden, true);
    find(''); assert.deepEqual(cards(), [folder.path]);
    const reset = el.querySelector('.lp-filter-reset');
    find('mixed'); reset.focus(); reset.click();
    assert.equal(f.window.document.activeElement, control('all'));
    assert.equal(reset.hidden, true);
    assert.deepEqual(pressed(), ['all']);
    assert.equal(search.value, '');
    assert.equal(cards().length, projects.length + 1);
  });

  test(`update count and batch action follow the filtered copies while the sidebar stays global (${language})`, async t => {
    const installs = [], counts = [];
    assert.equal(inventory.launchpadLibrary.filters.updateMatchingOnly, true);
    const f = fixture(t, language, {
      readStoreUpdate: async () => '2.0.0',
      storeUpdateCountChanged: count => counts.push(count),
      installStoreUpdate: async project => { installs.push(project.uri); },
    });
    const project = (path, projectType) => f.project(path, { name: 'Example', projectType, version: '1.0.0', distribution: 'release', storeImported: true });
    const bot = project('first', 'bot'), other = project('second', 'bot'), board = project('third', 'kanban');
    const el = f.library.element, select = id => el.querySelector(`[data-id="${id}"]`).click();
    const count = () => el.querySelector('.lp-filter-count').textContent;
    const search = el.querySelector('.lp-query');
    f.library.update([bot, other, board], [], true, 'owner');
    select('bot'); select('installed');
    f.library.setVisible(true);
    await t.waitFor(() => assert.equal(counts.at(-1), 3));
    assert.equal(count(), '2');
    select('updates');
    const batch = () => el.querySelector('.lp-shelf-head .lp-primary');
    const stale = batch();
    assert.equal(stale.textContent, language === 'zh-cn' ? '更新 2 个项目' : 'Update 2 projects');
    search.value = 'first'; search.dispatchEvent(new f.window.Event('input'));
    assert.equal(count(), '1');
    assert.equal(batch().textContent, language === 'zh-cn' ? '更新 1 个项目' : 'Update 1 project');
    stale.click(); batch().click();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(installs, [bot.uri]);
    el.querySelector('.lp-variants-toggle').click();
    assert.equal(batch(), null, 'an unfiltered group must not offer a scoped batch action');
    f.library.back();
    assert.equal(el.querySelectorAll('.lp-library-card').length, 1);
    f.library.leaveUpdates();
    assert.equal(el.querySelector('[data-id=bot]').getAttribute('aria-pressed'), 'true');
    assert.equal(search.value, 'first');
    f.library.showUpdates();
    assert.equal(search.value, '');
    assert.equal(count(), '3');
    assert.equal(el.querySelectorAll('.lp-library-card').length, 3);
    assert.deepEqual(counts, [3]);
  });

  test(`Store updates publish a count and filter only eligible installations (${language})`, async t => {
    assert.equal(inventory.launchpadLibrary.sidebarUpdateAction, true);
    assert.equal(inventory.launchpadLibrary.updateFilter, true);
    assert.equal(inventory.launchpadLibrary.updateAll, true);
    const updates = new Map(), counts = [], reads = [], installs = [];
    const f = fixture(t, language, {
      readStoreUpdate: async project => { reads.push(project.uri); return updates.get(project.uri); },
      storeUpdateCountChanged: count => counts.push(count),
      installStoreUpdate: async (project, ready) => { installs.push([project.uri, ready]); return false; },
    });
    const installed = f.project('installed', { name: 'Installed', distribution: 'download', storeImported: true, version: '1.0.0' });
    const source = f.project('source', { name: 'Source', distribution: 'source', version: '1.0.0' });
    const missing = f.project('missing', { name: 'Missing', distribution: 'download', storeImported: true, version: '1.0.0', missing: true });
    updates.set(installed.uri, '1.1.0');
    const projects = [installed, source, missing, {...installed, uri:'file:///preview',previewOnly:true}, {...installed, uri:'file:///remote',remote:true}];
    f.library.update(projects, [installed], true, 'account');
    const card = f.library.element.querySelector('.lp-library-card');
    f.library.setVisible(true);
    await t.waitFor(() => assert.equal(counts.at(-1), 1));
    assert.deepEqual(reads, [installed.uri]);
    assert.equal(f.library.element.querySelector('.lp-library-card'), card);
    assert.match(card.querySelector('.lp-card-update').textContent, /v1\.1\.0/);
    const updateFilter = f.library.element.querySelector('[data-id="updates"]');
    assert.equal(updateFilter.hidden, false);
    assert.equal(updateFilter.querySelector('.lp-filter-count').textContent, '1');
    assert.equal(updateFilter.querySelector('.lp-filter-count').hidden, false);
    assert.equal(updateFilter.getAttribute('aria-label'), language === 'zh-cn' ? '有更新，1 个项目' : 'Updates, 1 project');
    f.library.showUpdates();
    const updateAll = f.library.element.querySelector('.lp-shelf-head .lp-primary');
    assert.equal(updateAll.textContent, language === 'zh-cn' ? '全部更新' : 'Update all');
    updateAll.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(installs, [[installed.uri, false]]);
    assert.deepEqual([...f.library.element.querySelectorAll('.lp-library-card .lp-project-name')].map(node => node.textContent), ['Installed']);
    updates.delete(installed.uri);
    f.library.refreshStoreUpdates();
    await t.waitFor(() => assert.equal(counts.at(-1), 0));
    assert.equal(updateFilter.querySelector('.lp-filter-count').hidden, true);
    assert.equal(f.library.element.querySelector('.lp-empty').textContent, language === 'zh-cn' ? '暂无需要更新的项目。' : 'No project updates available.');
    assert.equal(updateFilter.getAttribute('aria-pressed'), 'true');
    f.library.leaveUpdates();
    assert.equal(updateFilter.hidden, true);
  });

  test(`library layouts share the same copies, full paths and filters (${language})`, t => {
    assert.deepEqual(inventory.launchpadLibrary.layouts, ['cards', 'list']);
    const saved = [];
    const f = fixture(t, language, { listView: true, setListView: list => saved.push(list), inWorkbench: p => p.distribution === 'download' });
    const el = f.library.element;
    const source = f.project('dev/sample', { name: 'Sample', distribution: 'source', path: 'C:\\Development\\Long directory name\\sample' });
    const installed = f.project('apps/sample', { name: 'Sample', distribution: 'download', path: 'C:\\Applications\\Long directory name\\sample', version: '2.1.0' });
    f.library.update([source, installed], [], true, 'account');
    const [cards, list] = el.querySelectorAll('.lp-library-views button');
    const projects = () => [...el.querySelectorAll('.lp-library-grid .lp-library-card')];
    assert.equal(list.getAttribute('aria-pressed'), 'true');
    assert.deepEqual(projects().map(p => p.title), [installed.path, source.path]);
    assert.deepEqual(projects().map(p => p.querySelector('.lp-full-path').textContent), [installed.path, source.path]);
    assert.equal(projects()[0].querySelector('.lp-card-version').textContent, 'v2.1.0');
    const query = el.querySelector('.lp-query');
    query.value = 'Applications';
    query.dispatchEvent(new f.window.Event('input'));
    const match = projects()[0];
    cards.click();
    assert.equal(cards.getAttribute('aria-pressed'), 'true');
    assert.equal(projects().length, 1);
    assert.equal(projects()[0], match, 'switching layouts retains the filtered card and its decoded artwork');
    assert.equal(match.title, installed.path);
    list.click();
    assert.deepEqual(saved, [false, true]);
  });

  test(`project actions follow the open copy, not its name or running state (${language})`, async t => {
    let menu;
    const calls = [], f = fixture(t, language, {
      contextMenu: { showContextMenu: options => { menu = options.getActions(); } },
      project: p => calls.push(['focus', p.uri, p.windowId]),
      runProject: (p, entryId) => calls.push(['run', p.uri, entryId]),
      openInNewWindow: p => calls.push(['new', p.uri]),
    });
    const source = f.project('source/demo', { name: 'Demo', distribution: 'source', windowId: 7, dirty: true });
    const release = f.project('release/demo', { name: 'Demo', distribution: 'release' });
    const primary = () => f.library.element.querySelector('.lp-detail-actions .lp-primary');
    const actions = () => {
      f.library.element.querySelector('.lp-detail-actions .lp-tool').click();
      return menu.filter(item => inventory.projectWindowActions.includes(item.id));
    };
    f.library.update([source, release], [], true, 'scope');
    f.library.show(source.uri);
    const switchLabel = language === 'zh-cn' ? '切换到项目窗口' : 'Switch to window';
    assert.equal(primary().textContent, switchLabel);
    primary().click();
    const [focus, another] = actions();
    assert.equal(focus.label, switchLabel);
    assert.equal(another.label, language === 'zh-cn' ? '在新窗口中打开' : 'Open in new window');
    await another.run();
    f.library.show(release.uri);
    assert.equal(primary().textContent, language === 'zh-cn' ? '运行项目（Steam）' : 'Run project (Steam)');
    assert.equal(actions().length, 1);
    primary().click();
    f.library.update([source, { ...release, windowId: 12 }], [], true, 'scope');
    assert.equal(primary().textContent, switchLabel);
    primary().click();
    f.library.update([source, release], [], true, 'scope');
    assert.equal(primary().textContent, language === 'zh-cn' ? '运行项目（Steam）' : 'Run project (Steam)');
    f.library.update([source, release], [], true, 'other');
    await another.run();
    assert.deepEqual(calls, [['focus', source.uri, 7], ['new', source.uri], ['run', release.uri, undefined], ['focus', release.uri, 12]]);
  });

  test(`same-name copies share a collapsible heading and retain their version, location and URI (${language})`, t => {
    const pinned = [], f = fixture(t, language, {
      setPinned: project => pinned.push(project.uri), inWorkbench: p => p.projectId === 'separate' || p.builtin,
    });
    const name = 'test-bot';
    const copy = (path, version, distribution, more = {}) => f.project(path, { name, version, distribution, projectType: 'bot', ...more });
    const source = copy('dev/test-bot', '0.1.0', 'source', { projectId: 'original' });
    const release = copy('build/test-bot', '0.1.0', 'release', { projectId: 'original', windowId: 4 });
    const imported = copy('test-bot-import', '0.1.0', 'source', { projectId: 'separate' });
    const next = copy('download', '0.2.0', 'download');
    const other = f.project('another-bot'), builtIn = f.project('built-in', { builtin: true });
    const rows = [source, other, release, imported, next];
    f.library.update(rows, [], true, '', undefined, [builtIn]);
    const index = f.library.element.querySelector('.lp-index'), group = () => index.querySelector('.lp-variants-toggle');
    const names = () => [...index.querySelectorAll('.lp-index-children .lp-index-row')].map(row => row.getAttribute('aria-label'));
    const toggle = () => index.querySelector('.lp-index-toggle');
    assert.equal(toggle().getAttribute('aria-expanded'), 'false');
    assert.equal(group().querySelector('.lp-project-name').textContent, name);
    assert.equal(group().querySelector('.lp-purpose').textContent, 'Bot');
    assert.equal(f.row(other).getAttribute('aria-label'), other.name);
    assert.equal(f.row(builtIn).getAttribute('aria-label'), builtIn.name);
    assert.equal(index.lastElementChild.className, 'lp-index-builtin');
    assert.ok(f.row(builtIn).closest('[hidden]'));
    assert.ok(group().querySelector('.lp-index-dot-open'));
    group().click();
    assert.equal(new Set(names()).size, 4);
    assert.ok(names().every(text => text.includes(name)));
    const groupCards = () => [...f.library.element.querySelectorAll('.lp-group .lp-library-card')];
    assert.deepEqual(groupCards().map(card => card.dataset.key), [source, release, imported, next].map(p => 'group:' + p.uri));
    assert.equal(f.library.element.querySelector('.lp-recent'), null);
    for (const p of [source, release, imported, next]) {
      const caption = f.row(p).querySelector('.lp-index-caption');
      assert.notEqual(caption.querySelector('.lp-project-name').textContent, name);
      assert.equal(caption.querySelector('.lp-purpose'), null);
      assert.equal(caption.querySelector('.lp-card-version').textContent, `v${p.version}`);
    }
    const card = p => groupCards().find(c => c.dataset.key === 'group:' + p.uri);
    assert.equal(f.row(release).querySelector('.lp-edition').textContent, card(release).querySelector('.lp-edition').textContent);
    assert.equal(f.row(imported).querySelector('.lp-variant-location').textContent, 'test-bot-import');
    assert.equal(f.row(release).querySelector('.lp-variant-location'), null);
    assert.equal(card(release).querySelector('.lp-edition').textContent, language === 'zh-cn' ? '发行包' : 'Release package');
    assert.notEqual(card(source).querySelector('.lp-variant-location').textContent, card(release).querySelector('.lp-variant-location').textContent);
    assert.equal(f.row(release).querySelectorAll('.lp-index-dot-open').length, 1);
    f.row(release).nextElementSibling.click(); assert.deepEqual(pinned, [release.uri]);
    toggle().click();
    card(release).click();
    assert.equal(toggle().getAttribute('aria-expanded'), 'true');
    assert.equal(f.row(release).getAttribute('aria-current'), 'page');
    assert.equal(f.library.element.querySelector('.lp-detail-title').dataset.key, 'detail:' + release.uri);
    assert.equal(f.library.element.querySelector('[data-key="back:group"]'), null);
    f.library.back();
    assert.equal(groupCards().length, 4);
    toggle().click();
    assert.equal(f.library.element.querySelector('[data-key="back:library"]'), null);
    f.library.show();
    assert.equal(groupCards().length, 0);
    const query = f.library.element.querySelector('.lp-query');
    const search = value => { query.value = value; query.dispatchEvent(new f.window.Event('input')); };
    search('v0.1.0'); assert.equal(toggle().getAttribute('aria-expanded'), 'true'); assert.equal(names().length, 3);
    search('v0.2.0'); assert.equal(names().length, 1); assert.ok(f.row(next).textContent.includes('v0.2.0'));
    search(''); assert.equal(toggle().getAttribute('aria-expanded'), 'false');
    const recent = [...f.library.element.querySelectorAll('.lp-recent .lp-library-card')];
    assert.deepEqual(recent.map(card => card.dataset.key), [imported, builtIn].map(p => 'recent:' + p.uri));
    assert.match(recent.find(card => card.dataset.key.endsWith(imported.uri)).textContent, /v0.1.0.*test-bot-import/);
    const split = rows.map(p => p === next || p === release ? { ...p, pinnedAt: 1 } : p);
    f.library.update(split, [], true, '', undefined, [builtIn]);
    assert.equal(index.querySelectorAll('.lp-variants-toggle').length, 1);
    assert.equal(index.querySelectorAll(`[data-key="index:${release.uri}"]`).length, 1);
    assert.ok(f.row(release).closest('.lp-index-children'));
    assert.equal(index.querySelectorAll('.lp-index-pinned .lp-index-row').length, 2);
  });

  test(`one flat project group keeps copy actions, instance shortcuts and live filters separate (${language})`, async t => {
    let menu;
    const f = fixture(t, language, { contextMenu: { showContextMenu(options) { menu = options.getActions(); } } });
    const copy = (path, version, distribution) => f.project(path, { name: 'supervisor', projectType: 'bot', projectId: 'app', version, distribution });
    const dev = copy('dev', '0.1.0', 'source'), imported = copy('inbox', '0.1.0', 'download');
    const old = copy('snap1', '1.2.3', 'release'), next = copy('snap2', '1.10.0', 'release');
    const bot = f.project('instance', { name: 'supervisor · Assistant', parentUri: dev.uri, managed: true, projectId: 'other', projectType: 'bot', pinnedAt: 1 });
    const other = f.project('other', { projectId: 'other', projectType: 'bot' });
    const el = f.library.element, find = selector => el.querySelector(selector);
    f.library.update([old, dev, other, bot, imported, next], [], true, 'owner', { label: 'IM', projectUris: [bot.uri] });
    const title = () => find('.lp-variants-toggle'), arrow = () => find('.lp-index-toggle');
    const shortcut = () => find('.lp-index-pinned .lp-index-row');
    assert.equal(shortcut().querySelector('.lp-project-name').textContent, 'Assistant');
    assert.equal(shortcut().querySelector('small').textContent, dev.name);
    assert.equal(shortcut().getAttribute('aria-label'), bot.name);
    assert.equal(find('.lp-index-children .lp-index-children'), null);
    assert.deepEqual([...el.querySelectorAll('.lp-index-children .lp-index-row')].map(b => b.dataset.key), [dev, imported, next, old, bot].map(p => 'index:' + p.uri));
    f.reader(async () => [bot.uri]); await f.library.refreshActivity();
    assert.ok(title().querySelector('.lp-index-dot-running'));
    assert.ok(title().querySelector('.lp-index-dot-linked'));
    assert.ok(shortcut().querySelector('.lp-index-dot-running'));
    title().click(); assert.equal(title().querySelector('.lp-index-dot'), null);
    assert.equal(f.row(bot).querySelector('.lp-project-name').textContent, 'Assistant');
    assert.equal(f.row(dev).querySelector('.lp-variant-location'), null);
    f.row(dev).click();
    const detail = find('.lp-detail-title'); assert.equal(detail.dataset.key, 'detail:' + dev.uri);
    arrow().click(); assert.equal(find('.lp-detail-title'), detail);
    shortcut().click(); assert.equal(find('.lp-detail-title').dataset.key, 'detail:' + bot.uri);
    assert.equal(arrow().getAttribute('aria-expanded'), 'true');
    const filter = id => { find('.lp-quick-filter').click(); menu.find(item => item.id === 'studio.library.filter.' + id).run(); };
    filter('instances');
    assert.equal(find('.lp-instance-context small').textContent, 'supervisor');
    assert.equal(el.querySelectorAll('.lp-index-row').length, 1);
    filter('running');
    assert.equal(el.querySelectorAll('.lp-index-row').length, 1);
    f.row(bot).click();
    const botDetails = find('.lp-detail-title');
    f.reader(async () => []); await f.library.refreshActivity();
    assert.equal(find('.lp-index-row'), null); assert.equal(find('.lp-detail-title'), botDetails);
    filter('reset'); assert.equal(arrow().getAttribute('aria-expanded'), 'true');
    assert.equal(f.row(bot).querySelector('.lp-index-dot-running'), null);
  });

  test(`group filters use all and only this group's card tags (${language})`, t => {
    const f = fixture(t, language);
    const text = (en, zh) => language === 'zh-cn' ? zh : en;
    const copy = (path, distribution, extra = {}) => f.project(path, { name: 'alpha', projectType: 'bot', version: '1.0.0', distribution, ...extra });
    const dev = copy('dev', 'source'), listed = copy('listed', 'source', { published: true });
    const installed = copy('release', 'release', { windowId: 7, version: '1.2.0' });
    const imported = copy('download', 'download', { storeImported: true });
    const other = f.project('other', { projectType: 'workflow', version: '9.0.0' });
    const pinned = copy('pinned', 'release', { version: '8.0.0', pinnedAt: 1 });
    const beta = [f.project('b1', { name: 'beta', distribution: 'source' }), f.project('b2', { name: 'beta' })];
    const update = (source = listed) => f.library.update([dev, source, installed, imported, other, pinned, ...beta], [], true, 'account', { label: 'IM', emptyLabel: '', projectUris: [other.uri] });
    update();
    const el = f.library.element, warehouse = el.querySelector('.lp-library-title .lp-filters');
    const source = warehouse.querySelector('[data-id="source"]'); source.click();
    const group = name => el.querySelector(`[data-key="variants:library:${name}"]`);
    const cards = () => [...el.querySelectorAll('.lp-group .lp-library-card')].map(card => card.dataset.key.slice(6));
    const filters = () => [...el.querySelectorAll('.lp-group-filters button')];
    const choose = label => filters().find(b => b.textContent === label).click();
    const active = () => filters().find(b => b.getAttribute('aria-pressed') === 'true')?.textContent;
    const all = text('All', '全部'), store = text('Listed in Store', '商店已上架'), release = text('Release package', '发行包');
    group('alpha').click();
    assert.ok(warehouse.hidden);
    assert.equal(el.querySelector('[data-key="back:library"]'), null);
    assert.deepEqual(cards(), [dev, listed, installed, imported, pinned].map(p => p.uri));
    assert.deepEqual(filters().map(b => b.textContent), [all, 'Bot', text('Development source', '开发源码'), release, text('Store import · source', '商店导入 · 源码'), store, 'v1.0.0', 'v1.2.0', 'v8.0.0', text('Open', '已打开')]);
    choose('v1.2.0'); assert.deepEqual(cards(), [installed.uri]);
    choose(release); assert.deepEqual(cards(), [installed.uri, pinned.uri]);
    el.querySelector('.lp-group .lp-library-card').click();
    assert.equal(el.querySelector('.lp-detail-title').dataset.key, 'detail:' + installed.uri);
    f.library.back(); assert.equal(active(), release);
    assert.equal(el.querySelector('.lp-group .lp-shelf-head small').textContent, '2');
    choose(store); assert.deepEqual(cards(), [listed.uri]);
    update({ ...listed, published: false }); assert.equal(active(), all); assert.equal(cards().length, 5);
    assert.ok(!filters().some(b => b.textContent === store));
    choose(release); group('beta').click(); assert.equal(active(), all); assert.deepEqual(cards(), beta.map(p => p.uri));
    f.library.show(); assert.equal(warehouse.hidden, false); assert.equal(source.getAttribute('aria-pressed'), 'true');
  });

  test(`pins add a shortcut above the intact group without changing shelf order (${language})`, t => {
    let rows, menu;
    const f = fixture(t, language, { setPinned(project, pinned) {
      rows = rows.map(p => p.uri === project.uri ? { ...p, pinnedAt: pinned ? 42 : undefined } : p);
      update();
    }, contextMenu: { showContextMenu(options) { menu = options.getActions(); } } });
    const folder = f.project('docs'), source = f.project('other', { name: 'docs', projectType: 'bot', distribution: 'source' });
    const instance = f.project('instance', { kind:'workspace', managed:true, parentUri:folder.uri, projectType:'bot' });
    const builtin = f.project('starter', { builtin:true });
    rows = [source, folder, instance];
    const update = (scope = 'account', preview = false) => f.library.update(rows, [], true, scope, undefined, [builtin], false, preview);
    const index = f.library.element.querySelector('.lp-index');
    const pin = p => index.querySelector(`[data-key="pin:${p.uri}"]`);
    const group = () => index.querySelector('.lp-index-pinned');
    const shelf = () => [...f.library.element.querySelectorAll('.lp-library-card')].map(card => card.dataset.key);
    const context = p => { f.row(p).dispatchEvent(new f.window.KeyboardEvent('keydown', {key:'F10', shiftKey:true, bubbles:true})); };
    update(); const cards = shelf(); assert.equal(group(), null); assert.equal(pin(builtin), null);
    f.library.show(folder.uri);
    f.row(folder).focus(); context(folder); menu.find(action => action.id === 'studio.library.pin').run();
    assert.equal(group().previousElementSibling, null);
    assert.equal(group().querySelector('h3').textContent, language === 'zh-cn' ? '已固定' : 'Pinned');
    assert.deepEqual([...group().querySelectorAll('.lp-index-row')].map(row => row.dataset.key), ['shortcut:' + folder.uri]);
    assert.equal(f.row(folder).getAttribute('aria-current'), 'page');
    assert.equal(f.window.document.activeElement, f.row(folder));
    assert.equal(index.querySelectorAll(`[data-key="index:${folder.uri}"]`).length, 1);
    assert.ok(!group().contains(f.row(source)) && !group().contains(f.row(instance)));
    context(folder); assert.equal(menu.find(action => action.id === 'studio.library.unpin').label, language === 'zh-cn' ? '取消固定' : 'Unpin');
    f.library.show(); assert.deepEqual(shelf(), cards);
    const search = f.library.element.querySelector('input'); search.value = 'other'; search.dispatchEvent(new f.window.Event('input'));
    assert.equal(group(), null); assert.ok(f.row(source)); search.value = ''; search.dispatchEvent(new f.window.Event('input'));
    context(folder); const stale = menu.find(action => action.id === 'studio.library.unpin');
    update('other-account', true); assert.equal(pin(folder), null); stale.run(); assert.ok(group());
    context(folder); assert.equal(menu.some(action => action.id === 'studio.library.unpin'), false);
    update(); context(folder); menu.find(action => action.id === 'studio.library.unpin').run();
    assert.equal(group(), null); assert.ok(f.row(folder)); assert.deepEqual(shelf(), cards);
    assert.ok(f.row(instance).closest('.lp-index-children'), 'unpin restores the original parent branch');
  });

  test(`schedules are a secondary action of each local Workflow entry (${language})`, t => {
    const calls = [], f = fixture(t, language, { openProjectSchedules: (project, entry) => calls.push([project.uri, entry]) });
    const entries = [{ type: 'workflow', entryId: 'build', name: 'Build' }, { type: 'workflow', entryId: 'review', name: 'Review' }, { type: 'bot', entryId: 'chat', name: 'Chat' }];
    const source = f.project('source', { distribution: 'source', projectType: 'aggregate', entries });
    const release = f.project('release', { distribution: 'release', projectType: 'aggregate', entries });
    f.library.update([source, release], [], true, '');
    f.library.show(source.uri);
    assert.equal(f.library.element.querySelectorAll('.lp-detail-secondary').length, 1);
    const controls = [...f.library.element.querySelectorAll('.lp-detail-secondary button[data-key^="workflow-schedules:"]')];
    const title = language === 'zh-cn' ? 'Workflow 定时计划' : 'Workflow schedules';
    assert.deepEqual(controls.map(button => button.textContent.trim()), [`${title} · Build`, `${title} · Review`]);
    assert.equal(f.library.element.querySelector('.lp-detail-actions button[data-key^="workflow-schedules:"]'), null);
    controls[1].click();
    assert.deepEqual(calls, [[source.uri, 'review']]);
    f.library.show(release.uri);
    assert.equal(f.library.element.querySelector('button[data-key^="workflow-schedules:"]'), null);
  });

  test(`the artifact library is a secondary action for the chosen Bot entry (${language})`, t => {
    const calls = [], f = fixture(t, language, { mountBotManagement: (kind, p, entry) => calls.push([kind, p.uri, entry]) });
    const bot = f.project('aggregate', { projectType: 'workflow', entries: [
      { type: 'workflow', entryId: 'build', name: 'Build', primary: true },
      { type: 'bot', entryId: 'ops', name: 'Ops' }, { type: 'bot', entryId: 'qa', name: 'QA' },
    ] });
    f.library.update([bot], [], true, '');
    f.library.show(bot.uri);
    const secondary = f.library.element.querySelector('.lp-detail-secondary');
    const controls = [...secondary.querySelectorAll('button[data-key^="bot-artifacts:"]')];
    assert.ok(!secondary.hidden);
    assert.deepEqual(controls.map(button => button.textContent.trim()), language === 'zh-cn' ? ['产物库 · Ops', '产物库 · QA'] : ['Artifact library · Ops', 'Artifact library · QA']);
    assert.equal(f.library.element.querySelector('.lp-detail-actions button[data-key^="bot-artifacts:"]'), null);
    controls[1].click();
    assert.ok(f.library.element.querySelector('.lp-bot-modal[open]'));
    f.library.element.querySelector('.lp-bot-modal button').click();
    assert.equal(f.window.document.activeElement, controls[1]);
    const memory = [...secondary.querySelectorAll('button[data-key^="bot-memory:"]')];
    assert.deepEqual(memory.map(button => button.textContent.trim()), language === 'zh-cn' ? ['记忆管理 · Ops', '记忆管理 · QA'] : ['Memory management · Ops', 'Memory management · QA']);
    assert.equal(f.library.element.querySelector('.lp-detail-actions button[data-key^="bot-memory:"]'), null);
    memory[0].click();
    assert.deepEqual(calls, [['artifacts', bot.uri, 'qa'], ['memory', bot.uri, 'ops']]);
  });

  test(`only inspected plain folders with a local Bot action suggest opening with a Bot (${language})`, async t => {
    const local = Promise.withResolvers();
    let storeAvailable = false;
    const f = fixture(t, language, {
      detailActions: (_project, source) => source === 'local' ? local.promise : undefined,
      storeAvailable: () => storeAvailable, openStore: () => {},
    });
    const folder = f.project('Empty', { artwork: { files: [] } });
    const others = [{ artwork: undefined }, { missing: true }, { kind: 'workspace' }, { managed: true },
      { remote: true }, { projectType: 'bot' }, { distribution: 'source' }, { distribution: 'release' }, { distribution: 'download' }]
      .map((extra, i) => f.project(`Other${i}`, { artwork: {}, ...extra }));
    f.library.update([folder, ...others], [], true, '');
    const hint = () => f.library.element.querySelector('.lp-folder-bot-hint:not([hidden])');
    f.library.show(folder.uri);
    assert.equal(hint(), null);
    local.resolve([{ id: 'create-folder-bot', label: 'Open with Bot' }]);
    await new Promise(resolve => setImmediate(resolve));
    assert.match(hint().textContent, language === 'zh-cn' ? /整理文件/ : /organize files/);
    assert.equal(hint().querySelector('a'), null);
    storeAvailable = true;
    for (const project of others) {
      f.library.show(project.uri);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(hint(), null, project.name);
    }
  });

  test(`the header promotes Workbench while folder Bot creation stays with the selected folder (${language})`, async t => {
    const stale = Promise.withResolvers(), current = Promise.withResolvers(), pending = Promise.withResolvers();
    const joined = new Set();
    const calls = [], f = fixture(t, language, {
      workbenchActions: project => [
        { id: 'workbench', glyph: 'layout', label: 'Workbench', open: () => { joined.add(project.uri); f.library.refreshWorkbench(); } },
        ...(joined.has(project.uri) ? [{ id: 'removeWorkbench', glyph: 'close', label: 'Remove', open: () => { joined.delete(project.uri); f.library.refreshWorkbench(); } }] : []),
      ],
      detailActions: (project, source) => source === 'local' ? (project.name === 'Old' ? stale : current).promise : undefined,
      runDetailAction: (project, id) => { calls.push([project.uri, id]); return pending.promise; },
    });
    const old = f.project('Old', { distribution: 'source' }), project = f.project('Current', { artwork: {} });
    f.library.update([old, project], [], true, '');
    f.library.show(old.uri);
    f.library.show(project.uri);
    const header = f.library.element.querySelector('.lp-detail-actions');
    const [workbench, run, more] = header.children;
    run.focus();
    stale.resolve([{ id: 'create-folder-bot', label: 'Stale' }]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([...header.children], [workbench, run, more]);
    const label = language === 'zh-cn' ? '用 Bot 打开…' : 'Open with Bot…';
    current.resolve([{ id: 'create-folder-bot', label }]);
    await new Promise(resolve => setImmediate(resolve));
    const bot = f.library.element.querySelector('.lp-detail-secondary [data-detail-action="create-folder-bot"]');
    assert.deepEqual([...header.children], [workbench, run, more]);
    assert.ok(workbench.classList.contains('lp-primary'));
    assert.ok(!run.classList.contains('lp-primary'));
    assert.equal(bot.textContent, label);
    assert.equal(f.window.document.activeElement, run);
    assert.ok(!f.library.element.querySelector('.lp-detail-secondary').hidden);
    bot.click(); bot.click();
    assert.ok(bot.disabled);
    assert.deepEqual(calls, [[project.uri, 'create-folder-bot']]);
    pending.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(f.library.element.querySelector('.lp-detail-secondary [data-detail-action="create-folder-bot"]:enabled'));
    f.library.element.querySelector('.lp-detail-actions .lp-primary').click();
    assert.ok(joined.has(project.uri));
    f.library.element.querySelector('[data-key^="removeWorkbench:"]').click();
    assert.equal(joined.size, 0);
    assert.equal(f.library.element.querySelector('[data-key^="removeWorkbench:"]'), null);
  });

  test(`folder Bot actions join the existing toolbar without moving focus (${language})`, async t => {
    let resolveLocal;
    const local = new Promise(resolve => { resolveLocal = resolve; });
    const calls = [], f = fixture(t, language, {
      mountBotManagement: (_kind, project, entry) => calls.push([project.uri, entry]),
      openBotCredentials: () => {},
      detailActions: (_project, source) => source === 'local' ? local : undefined,
      runDetailAction: async (project, id) => { calls.push([project.uri, id]); },
    });
    const bot = f.project('folder-bot', { kind: 'workspace', projectType: 'bot', managed: true,
      entries: [{ type: 'bot', entryId: 'agent', name: 'Agent', primary: true }] });
    f.library.update([bot], [], true, '');
    f.library.show(bot.uri);
    const group = f.library.element.querySelector('.lp-detail-action-group[aria-label="' + (language === 'zh-cn' ? 'Bot 管理' : 'Bot management') + '"]');
    const toolbar = group.querySelector('.lp-detail-group-actions');
    const initial = [...toolbar.children];
    initial[0].focus();
    resolveLocal([{ id: 'profile', label: 'Profile' }, { id: 'clone', label: 'Clone' }]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(group.querySelectorAll('.lp-detail-group-actions').length, 1);
    assert.ok(initial.some(button => button.dataset.key?.startsWith('bot-settings:')));
    assert.deepEqual([...toolbar.children].slice(0, initial.length), initial);
    assert.deepEqual([...toolbar.children].slice(initial.length).map(button => button.dataset.detailAction), ['profile', 'clone']);
    assert.equal(f.window.document.activeElement, initial[0]);
    initial[0].click();
    f.library.closeBotModal();
    toolbar.lastElementChild.click();
    assert.deepEqual(calls, [[bot.uri, 'agent'], [bot.uri, 'clone']]);
    await new Promise(resolve => setImmediate(resolve));
  });

  test(`credentials share one modal and keep the chosen Bot entry (${language})`, t => {
    const calls = [];
    const f = fixture(t, language, { openBotCredentials: (p, entry) => calls.push([p.uri, entry]), project: () => assert.fail('Credentials opened a project') });
    const project = f.project('credential-aggregate', { entries: [
      { type: 'bot', entryId: 'ops', name: 'Ops' }, { type: 'bot', entryId: 'qa', name: 'QA' }, { type: 'workflow', entryId: 'flow', name: 'Flow' },
    ] });
    const other = f.project('credential-other', { projectType: 'workflow' });
    f.library.update([project, other], [], true, '');
    f.library.show(project.uri);
    const controls = () => [...f.library.element.querySelectorAll('[data-key^="bot-credentials:"]')];
    const title = language === 'zh-cn' ? '凭据管理' : 'Credential management';
    assert.deepEqual(controls().map(button => button.textContent.trim()), [`${title} · Ops`, `${title} · QA`]);
    assert.equal(f.library.element.querySelector('.lp-detail-actions [data-key^="bot-credentials:"]'), null);
    assert.deepEqual(calls, []);
    controls()[0].click();
    assert.equal(controls()[0].getAttribute('aria-haspopup'), 'dialog');
    assert.equal(f.library.element.querySelectorAll('dialog[open]').length, 1);
    controls()[1].click();
    assert.deepEqual(calls, [[project.uri, 'ops']]);
    f.library.closeBotModal();
    assert.equal(f.window.document.activeElement, controls()[0]);
    controls()[1].click();
    assert.deepEqual(calls, [[project.uri, 'ops'], [project.uri, 'qa']]);
    f.library.show(other.uri);
    assert.equal(f.library.element.querySelector('dialog'), null);
    assert.equal(controls().length, 0);
  });

  test(`the library heading opens a localized status guide by hover or activation (${language})`, t => {
    const { library, guide } = fixture(t, language);
    const help = library.element.querySelector('.lp-rail-heading > h2 + button');
    const zh = language === 'zh-cn';
    assert.equal(help.getAttribute('aria-label'), zh ? '项目状态说明' : 'Project status guide');
    assert.equal(guide.target, help);
    const items = [...guide.options.content.querySelectorAll('li')];
    assert.deepEqual(items.map(li => [li.firstElementChild.classList[1], li.querySelector('strong').textContent]),
      zh ? [['lp-index-dot-open', '蓝点：项目已打开'], ['lp-index-dot-running', '绿点：任务正在运行'], ['lp-index-dot-linked', '橙点：已加入对话的 Bot']]
        : [['lp-index-dot-open', 'Blue: project is open'], ['lp-index-dot-running', 'Green: a task is running'], ['lp-index-dot-linked', 'Orange: Bot linked to chat']]);
    assert.match(items[1].textContent, zh ? /替代蓝点/u : /replaces the blue dot/iu);
    assert.match(items[2].textContent, zh ? /IM 通讯录.+不代表在线.+本机运行.+关闭 Studio 后会离线/u : /IM contacts.+does not indicate online status.+runs locally.+offline when Studio is closed/u);
    assert.equal(guide.options.persistence.hideOnHover, false);
    help.click();
    assert.equal(guide.activation.options.content, guide.options.content);
    assert.equal(guide.activation.focus, true);
    library.dispose();
    assert.equal(guide.disposed, true);
  });

  test(`repository statuses are independent and live updates do not rebuild the rows (${language})`, async t => {
    const f = fixture(t, language);
    const bot = f.project('bot', { windowId: 12, projectId: 'bot-id', projectType: 'bot' });
    const idle = f.project('idle');
    const off = f.project('offline', { managed: true, projectType: 'bot' });
    const zh = language === 'zh-cn';
    const open = zh ? '已打开' : 'Open', linked = zh ? 'Bot 已加入对话' : 'Bot linked to chat', running = zh ? '任务正在运行' : 'Task running';
    const category = { label: 'Bot', emptyLabel: '', projectUris: [bot.uri, off.uri] };
    f.library.update([bot, idle, off], [], true, 'account', category);
    assert.deepEqual(f.status(bot), [open, linked]);
    assert.deepEqual(f.status(off), [linked]);
    assert.deepEqual(f.status(idle), []);
    f.library.show(bot.uri);
    const row = f.row(bot), detail = f.library.element.querySelector('.lp-project-details');
    row.focus();
    f.reader(async projects => {
      assert.deepEqual(Array.from(projects, p => p.uri), [bot.uri, off.uri]);
      return [bot.uri, off.uri];
    });
    await f.library.refreshActivity();
    assert.deepEqual(f.status(bot), [running, linked]);
    assert.deepEqual(f.status(off), [running, linked], 'an IM run is active without a native window');
    assert.equal(row.querySelector('.lp-index-dot-open'), null);
    assert.equal(row.getAttribute('aria-description'), `${running} · ${linked}`);
    assert.equal(f.row(bot), row);
    assert.equal(f.window.document.activeElement, row);
    assert.equal(f.library.element.querySelector('.lp-project-details'), detail);
    f.reader(async () => []);
    await f.library.refreshActivity();
    assert.deepEqual(f.status(bot), [open, linked]);
    assert.deepEqual(f.status(off), [linked]);
    f.library.update([bot, idle, off], [], true, '');
    assert.deepEqual(f.status(bot), [open]);
    assert.deepEqual(f.status(off), []);
  });
}

test('sidebar checks run before the first library visit and reject stale results for a different owner or version', async t => {
  assert.ok(inventory.services.includes('studio.internalGetStoreProjectUpdate'));
  const reads = [], counts = [];
  const f = fixture(t, 'en', {
    readStoreUpdate: async () => {
      const request = Promise.withResolvers();
      reads.push(request);
      return request.promise;
    },
    storeUpdateCountChanged: count => counts.push(count),
  });
  const copy = f.project('example', { storeImported: true, distribution: 'download', version: '1.0.0', projectId: 'original' });
  const library = f.library;
  library.setVisible(false, true);
  library.watchStoreUpdates([copy], JSON.stringify(['A','A']));
  await t.waitFor(() => assert.equal(reads.length, 1));
  assert.equal(library.element.querySelector('.lp-library-card'), null);
  library.update([copy], [], true, 'B', undefined, [], false, false, 'B');
  library.setVisible(true);
  await t.waitFor(() => assert.equal(reads.length, 2));
  reads[1].resolve('1.1.0');
  await t.waitFor(() => assert.equal(counts.at(-1), 1));
  reads[0].resolve('1.5.0');
  await new Promise(resolve => setImmediate(resolve));
  const version = () => library.element.querySelector('.lp-card-update')?.textContent;
  assert.equal(version(), 'Update available · v1.1.0');
  library.refreshStoreUpdates();
  await t.waitFor(() => assert.equal(reads.length, 3));
  library.update([{ ...copy, version: '1.1.0' }], [], true, 'B', undefined, [], false, false, 'B');
  assert.equal(counts.at(-1), 0);
  reads[2].resolve('1.1.0');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(version(), '');
  await t.waitFor(() => assert.equal(reads.length, 4));
  library.dispose();
  reads[3].resolve('1.2.0');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(counts, [1, 0]);
});

test('do not show a delayed running snapshot after the project identity changes', async t => {
  const f = fixture(t), bot = f.project('bot', { projectId: 'previous', windowId: 1 });
  f.library.update([bot], [], true, '');
  const pending = Promise.withResolvers();
  let reads = 0;
  f.reader(() => { reads++; return pending.promise; });
  const first = f.library.refreshActivity();
  await f.library.refreshActivity();
  assert.equal(reads, 1, 'status reads cannot overlap');
  f.library.update([{ ...bot, projectId: 'replacement' }], [], true, '');
  pending.resolve([bot.uri]);
  await first;
  assert.deepEqual(f.status(bot), ['Open']);
});

test('a search-matched Bot branch retains its pinned instance in the full overview', t => {
  const f = fixture(t);
  const parent = f.project('work');
  const bot = (name, extra = {}) => f.project(name, { projectType: 'bot', managed: true, parentUri: parent.uri, ...extra });
  const match = bot('target'), other = bot('other'), pinned = bot('pinned', { pinnedAt: 1, version: '9.1.0' });
  f.library.update([parent, match, other, pinned], [], true, 'account');
  const el = f.library.element, query = el.querySelector('.lp-query');
  query.value = 'target'; query.dispatchEvent(new f.window.Event('input'));
  el.querySelector('.lp-variants-toggle').click();
  const cards = () => [...el.querySelectorAll('.lp-group .lp-library-card')].map(card => card.dataset.key.slice(6));
  assert.deepEqual(cards(), [parent.uri, match.uri, other.uri, pinned.uri]);
  const tags = [...el.querySelectorAll('.lp-group-filters button')];
  assert.deepEqual(tags.map(b => b.textContent), ['All', 'Folder', 'Bot instance', 'v9.1.0']);
  tags[2].click(); assert.deepEqual(cards(), [match.uri, other.uri, pinned.uri]);
  assert.equal(query.value, 'target');
});

test('listing artwork and origin belong to the specific cards and details as the lookup changes', async t => {
  let result = { shared: { name: 'Bot demo', developerName: '河流工作室', avatarUrl: 'data:image/png;base64,YQ==', accentColor: '#0075ff' } };
  const f = fixture(t, 'zh-cn', { readPublished: async () => result });
  const base = { name: 'Bot demo', projectId: 'shared', projectType: 'bot', version: '0.1.3' };
  const dev = f.project('dev', { ...base, distribution: 'source' });
  const old = f.project('old', { ...base, distribution: 'download' });
  const installed = f.project('installed', { ...base, distribution: 'download', storeImported: true });
  const pkg = f.project('release', { ...base, distribution: 'release', storeImported: true });
  const rows = [dev, old, installed, pkg];
  const update = async (scope, records = rows) => { f.library.update(records, [], true, scope); await new Promise(resolve => setImmediate(resolve)); };
  await update('first');
  const index = f.library.element.querySelector('.lp-index');
  index.querySelector('.lp-variants-toggle').click();
  const card = p => f.library.element.querySelector(`[data-key="group:${p.uri}"]`);
  assert.equal(index.querySelector('.lp-variants-toggle .lp-project-name').textContent, base.name);
  for (const [p, label] of [[dev,'开发源码'],[old,'下载副本'],[installed,'商店导入 · 源码'],[pkg,'商店导入 · 发行包']]) {
    assert.equal(card(p).querySelector('.lp-edition').textContent, label);
    assert.equal(f.row(p).querySelector('.lp-edition').textContent, label);
    assert.equal(f.row(p).querySelector('.lp-published-badge'), null);
    assert.equal(card(p).querySelector('.lp-card-developer').textContent, '开发者 河流工作室');
    const badge = card(p).querySelector('.lp-published-badge');
    assert.equal(badge.textContent, '');
    assert.equal(badge.getAttribute('aria-label'), '商店已上架');
  }
  f.row(installed).click();
  const fact = kind => f.library.element.querySelector('.lp-detail-' + kind)?.textContent;
  assert.equal(fact('listing'), '商店已上架'); assert.equal(fact('copy'), '商店导入 · 源码');
  const developer = () => [...f.library.element.querySelectorAll('.lp-detail-facts dt')].find(dt => dt.textContent === '开发者')?.nextElementSibling.textContent;
  assert.equal(developer(), '河流工作室');
  result = { shared: { ...result.shared, developerName: 'river_dev' } };
  await update('renamed'); f.row(installed).click();
  assert.equal(developer(), 'river_dev');
  result = {}; await update('delisted'); f.row(installed).click(); assert.equal(fact('listing'), '未上架');
  assert.equal(developer(), undefined);
  result = undefined; await update('offline'); f.row(installed).click(); assert.equal(fact('listing'), '暂未确认'); assert.equal(fact('copy'), '商店导入 · 源码');
  const different = f.project('other', { ...base, projectId: 'other', distribution: 'source', entries: [{type:'bot'},{type:'workflow'}] });
  result = { shared: { name: base.name, avatarUrl: '', accentColor: '#0075ff' } }; await update('online', [dev, different]);
  assert.equal(index.querySelector('.lp-variants-toggle .lp-published-badge'), null);
  index.querySelector('.lp-variants-toggle').click();
  assert.equal(card(dev).querySelector('.lp-published-badge').title, '商店已上架');
  assert.equal(f.row(different).querySelector('.lp-published-badge'), null);
  assert.equal(card(different).querySelector('.lp-purpose').textContent, 'Bot + 工作流');
  assert.equal(card(different).querySelector('.lp-published-badge'), null);
});
