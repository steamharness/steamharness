import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import inventory from '../config/capabilities.json' with { type: 'json' };

async function load(window, file) {
  const entry = fileURLToPath(new URL(`../upstream/vscode/src/vs/${file}.ts`, import.meta.url));
  const { outputFiles } = await build({ entryPoints: [entry], bundle: true, platform: 'browser', format: 'iife', globalName: 'studio', loader: { '.css': 'empty' }, write: false });
  return window.eval(`${outputFiles[0].text}\nstudio;`);
}

test('downloads show real byte progress and clear account-specific rows', async t => {
  const { window } = new JSDOM('', { runScripts: 'outside-only' });
  const { LaunchpadTransfers } = await load(window, 'workbench/browser/studioLaunchpadTransfers');
  const counts = [];
  const view = new LaunchpadTransfers((en, zh) => zh, undefined, count => counts.push(count));
  const empty = view.element.querySelector('.lp-downloads-empty');
  const rows = () => view.element.querySelectorAll('.lp-transfer');
  t.after(() => { view.dispose(); window.close(); });
  const row = { id: 'one', scope: 'owner', title: 'Folder assistant', version: '0.1.1', total: 1000, received: 0, stage: 'downloading' };
  view.setScope('owner');
  view.update(row);
  const first = rows()[0];
  view.update({ ...row, received: 438 });
  assert.equal(first, rows()[0]);
  assert.deepEqual(counts, [0, 1], 'byte updates leave navigation alone');
  assert.match(view.element.textContent, /Folder assistant · v0.1.1.*下载中 43%/);
  assert.equal(view.element.querySelector('progress').value, 438);
  view.update({ ...row, stage: 'verifying', received: 1000 });
  assert.match(view.element.textContent, /校验/);
  view.update({ ...row, stage: 'preparing', received: 1000 });
  assert.equal(view.element.querySelector('progress').hasAttribute('value'), false);
  assert.match(view.element.textContent, /正在准备运行环境/);
  view.update({ ...row, stage: 'failed', reason: 'example error' });
  assert.match(view.element.textContent, /下载失败 · example error/);
  assert.equal(counts.at(-1), 0);
  assert.equal(empty.hidden, true);
  view.element.querySelector('[title="移除记录"]').click();
  assert.equal(empty.hidden, false);
  view.update(row);
  view.update({ ...row, id: 'two' });
  assert.equal(rows().length, 2);
  assert.equal(counts.at(-1), 2);
  view.setScope('another');
  view.update({ ...row, stage: 'complete' });
  assert.equal(rows().length, 0);
  assert.equal(counts.at(-1), 0);
  assert.equal(empty.hidden, false);
});

test('downloads keep waiting installs active, retry in place and clear only completed history', async t => {
  const { window } = new JSDOM('', { runScripts: 'outside-only' });
  const { LaunchpadTransfers } = await load(window, 'workbench/browser/studioLaunchpadTransfers');
  const actions = [], counts = [];
  const view = new LaunchpadTransfers(en => en, (...args) => { actions.push(args); }, n => counts.push(n));
  t.after(() => { view.dispose(); window.close(); });
  window.document.body.append(view.element);
  const task = { id: 'update', scope: 'owner', title: 'Editor', version: '1.2.0', kind: 'update', total: 1024, received: 0, controllable: true };
  const send = (stage, fields) => view.update({ ...task, stage, ...fields });
  const find = selector => view.element.querySelector(selector);
  send('downloading');
  assert.equal(counts.at(-1), 0, 'pending account is never visible');
  view.setScope('owner');
  assert.equal(counts.at(-1), 1);
  const row = find('.lp-transfer');
  send('ready');
  assert.equal(row.querySelector('progress').hidden, true);
  const primary = row.querySelector('.lp-outline');
  assert.equal(primary.textContent, 'Install');
  primary.click(); primary.click();
  assert.deepEqual(actions, [['update', 'owner', 'install', undefined]]);
  for (const stage of ['confirming', 'installing']) {
    send(stage);
    assert.equal(primary.hidden, true);
    assert.equal(counts.at(-1), 1);
  }
  send('cancelled');
  assert.equal(counts.at(-1), 0);
  primary.click();
  assert.equal(actions.at(-1)[2], 'retry');
  send('downloading');
  assert.equal(find('.lp-transfer'), row);
  send('failed', { reason: 'offline' });
  assert.match(row.textContent, /Update failed · offline/);
  send('downloading', { id: 'new', kind: 'install' });
  const saved = { id: 'saved', kind: 'package' };
  send('downloading', saved);
  send('complete', { ...saved, controllable: false });
  assert.match(find('[data-stage=complete]').textContent, /Package saved/);
  assert.equal(find('[data-stage=complete] .lp-outline').hidden, true);
  find('.lp-clear-downloads').click();
  assert.deepEqual(actions.at(-1), ['saved','owner','dismiss',undefined]);
  assert.equal(view.element.querySelectorAll('.lp-transfer').length, 2);
  assert.equal(counts.at(-1), 1);
  assert.equal(find('.lp-clear-downloads').hidden, true);
  view.setScope(undefined);
  const before = actions.length;
  primary.click();
  assert.equal(actions.length, before, 'detached controls cannot act on another account');
  assert.deepEqual(inventory.launchpadDownloads.actions, ['cancel','install','retry','open','dismiss']);
  assert.equal(inventory.launchpadDownloads.sidebarDownloadAction, true);
  for (const id of ['studio.internalProjectTransfer','studio.internalControlProjectTransfer']) assert.ok(inventory.services.includes(id));
});

test('transfer actions remain bound to the displayed ID and account through preparation, retry and open', async t => {
  const { window } = new JSDOM('', { runScripts: 'outside-only' });
  t.after(() => window.close());
  const { LaunchpadTransfers } = await load(window, 'workbench/browser/studioLaunchpadTransfers');
  const actions = [], view = new LaunchpadTransfers(en => en, (...args) => actions.push(args));
  t.after(() => view.dispose());
  const row = {id:'shared', scope:'owner', title:'Shared project', version:'1.0.0', received:0, total:0, source:'server', controllable:true};
  view.setScope('owner');
  for (const [stage, label, action] of [['downloading','Cancel','cancel'],['preparing','Cancel','cancel'],['failed','Retry','retry'],['complete','Open project','open']]) {
    view.update({...row,stage});
    assert.equal(view.element.querySelector('progress').hidden, true, 'no invented percentage for unknown sizes');
    Array.from(view.element.querySelectorAll('button')).find(button => button.textContent === label).click();
    assert.deepEqual(actions.at(-1), ['shared','owner',action,'server']);
  }
});

test('preview transfers connect an editor to a late launchpad and route controls back only to that editor', async t => {
  const { window } = new JSDOM('', { runScripts: 'outside-only' });
  window.BroadcastChannel = BroadcastChannel;
  const { outputFiles } = await build({ stdin: {
    resolveDir: fileURLToPath(new URL('../upstream/vscode/src/vs/', import.meta.url)),
    contents: `export * from './workbench/browser/studioPreviewTransfers';
      export { CommandsRegistry } from './platform/commands/common/commands';`,
  }, bundle: true, platform: 'browser', format: 'iife', globalName: 'bridge', write: false });
  const { EditorPreviewTransfers, LaunchpadPreviewTransfers, CommandsRegistry, downloadScope } = window.eval(outputFiles[0].text + '\nbridge;');
  const { LaunchpadTransfers } = await load(window, 'workbench/browser/studioLaunchpadTransfers');
  const scope = randomUUID(), id = randomUUID(), controls = [], local = [], counts = [];
  assert.equal(downloadScope({ signedIn: true, scopeKey: 'owner' }), 'owner');
  assert.equal(downloadScope({ signedIn: false, hasAccount: false, storeScopeKey: scope }), scope);
  assert.equal(downloadScope({ signedIn: false, hasAccount: true, scopeKey: 'pending' }), undefined);
  let accountChanged;
  const editor = new EditorPreviewTransfers({ executeCommand: async (...args) => controls.push(args),
    onDidExecuteCommand(fn) { accountChanged = fn; return { dispose() {} }; } });
  const send = CommandsRegistry.getCommand('studio.internalProjectTransfer').handler;
  const receiver = new LaunchpadPreviewTransfers(p => view.update(p), { executeCommand: async (...args) => local.push(args) });
  const view = new LaunchpadTransfers(en => en, (...args) => receiver.control(...args), count => counts.push(count));
  t.after(() => { editor.dispose(); receiver.dispose(); view.dispose(); window.close(); });
  const task = { id, scope, title: 'CAD', version: '1.0.0', source: 'preview', kind: 'install', stage: 'downloading', total: 1000, received: 0, controllable: true };
  const emit = (stage, patch) => send(undefined, { ...task, stage, ...patch });
  assert.equal(emit('downloading', { source: 'server' }), false);
  assert.equal(emit('downloading', { received: 1001 }), false);
  assert.equal(emit('downloading', { received: 340 }), true);
  view.setScope(scope);
  receiver.setScope(scope);
  await t.waitFor(() => assert.equal(counts.at(-1), 1));
  const row = view.element.querySelector('.lp-transfer');
  assert.match(row.textContent, /CAD · v1.0.0.*Preview extension.*Downloading 34%/);
  const primary = row.querySelector('.lp-outline');
  primary.click();
  await t.waitFor(() => assert.deepEqual(controls, [['studio.internalControlPreviewTransfer', id, scope, 'cancel']]));
  emit('cancelled');
  await t.waitFor(() => assert.equal(primary.textContent, 'Retry'));
  primary.click();
  await t.waitFor(() => assert.equal(controls.at(-1)[3], 'retry'));
  emit('downloading');
  emit('installing', { received: 1000, controllable: false });
  await t.waitFor(() => assert.match(row.textContent, /Installing preview extension/));
  assert.equal(primary.hidden, true);
  emit('complete', { received: 1000, controllable: false });
  await t.waitFor(() => assert.match(row.textContent, /Preview installed/));
  assert.equal(primary.hidden, true);
  assert.equal(counts.at(-1), 0);
  assert.deepEqual(local, []);
  const update = { id: randomUUID(), kind: 'update', previousVersion: '0.9.0', received: 240 };
  emit('downloading', update);
  await t.waitFor(() => assert.equal(counts.at(-1), 1));
  const updating = view.element.querySelector('[data-stage=downloading]');
  assert.match(updating.textContent, /CAD · v0.9.0 → v1.0.0.*Preview update.*Downloading 24%/);
  emit('installing', { ...update, received: 1000, controllable: false });
  await t.waitFor(() => assert.match(updating.textContent, /Installing update/));
  emit('complete', { ...update, received: 1000, controllable: false });
  await t.waitFor(() => assert.equal(counts.at(-1), 0));
  assert.match(updating.textContent, /Reload any windows still using the previous version/);
  assert.equal(updating.querySelector('.lp-outline').hidden, true);
  const other = randomUUID();
  emit('downloading', { id: other });
  await t.waitFor(() => assert.equal(counts.at(-1), 1));
  accountChanged({ commandId: 'studio.internalUpdateAccountMenuState', args: [{ scopeKey: 'new-owner' }] });
  await t.waitFor(() => assert.equal(counts.at(-1), 0));
  assert.ok(view.element.querySelector('[data-stage="cancelled"] .lp-outline').hidden);
  receiver.setScope('new-owner');
  view.setScope('new-owner');
  receiver.control(other, scope, 'retry');
  receiver.control(id, 'new-owner', 'cancel');
  assert.deepEqual(local, [['studio.internalControlPreviewTransfer', id, 'new-owner', 'cancel']]);
  assert.equal(view.element.querySelectorAll('.lp-transfer').length, 0);
  assert.ok(inventory.launchpadDownloads.operations.includes('preview'));
  assert.ok(inventory.services.includes('studio.internalControlPreviewTransfer'));
});

test('preview history is localized, cannot open a project, and permits removing a failed install', async t => {
  const { window } = new JSDOM('', { runScripts: 'outside-only' });
  const { LaunchpadTransfers } = await load(window, 'workbench/browser/studioLaunchpadTransfers');
  const events = [], view = new LaunchpadTransfers((en, zh) => zh, (...args) => events.push(args));
  t.after(() => { view.dispose(); window.close(); });
  view.setScope('guest');
  const task = { id: 'preview', scope: 'guest', title: '图纸', source: 'preview', kind: 'install', version: '1.2.0', received: 456, total: 1000, controllable: true };
  for (const [stage, text] of [['downloading', '下载中 45%'], ['verifying', '正在校验安装包'], ['installing', '正在安装预览插件'], ['failed', '预览插件安装失败']]) {
    view.update({ ...task, stage });
    assert.equal(view.element.querySelector('.lp-transfer-kind').textContent, '预览插件');
    assert.equal(view.element.querySelector('.lp-transfer-state').textContent, text);
  }
  view.element.querySelector('[title="移除记录"]').click();
  assert.deepEqual(events, [['preview', 'guest', 'dismiss', 'preview']]);
  view.update({ ...task, stage: 'complete', received: 1000 });
  assert.equal(view.element.querySelector('.lp-transfer-state').textContent, '预览插件已安装');
  assert.ok(view.element.querySelector('.lp-transfer .lp-outline').hidden);
});

test('desktop import accepts only the current channel, Store entry and immutable version', async t => {
  const { window } = new JSDOM('', { runScripts: 'outside-only' });
  t.after(() => window.close());
  const { parseStudioStoreImport } = await load(window, 'platform/url/common/studioStoreImport');
  const id = '5a8475bf-c977-408d-9e97-f35d9ad5b8e8';
  const uri = { scheme: 'steamharness-studio-dev', authority: 'store', path: `/import/${id}/0.1.1`, query: '', fragment: '' };
  assert.equal(parseStudioStoreImport(uri, uri.scheme).entryId, id);
  assert.equal(parseStudioStoreImport(uri, uri.scheme).version, '0.1.1');
  for (const patch of [{scheme:'steamharness-studio'}, {authority:'other'}, {path:`/import/${id}/latest`}, {path:'/import/invalid/0.1.1'}, {query:'url=elsewhere'}, {fragment:'external'}]) {
    assert.equal(parseStudioStoreImport({ ...uri, ...patch }, uri.scheme), undefined);
  }
});
