import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import inventory from '../config/capabilities.json' with { type: 'json' };
import { createStoreUpdateDetector, registerStoreProjectUpdates } from '../extensions/studio-workstation/src/store-project-updates.mts';

const entryId = '11111111-1111-4111-8111-111111111111';
const origin = 'https://store-server.example';

const ui = await build({ stdin: { contents: `
  export { WorkbenchHome } from './studioLaunchpadHome';
  export { projectDetails, storeUpgradeControl } from './studioProjectDetails';
  export { CommandsRegistry } from '../../platform/commands/common/commands';
`, resolveDir: path.resolve(import.meta.dirname, '../upstream/vscode/src/vs/workbench/browser') },
  bundle: true, platform: 'browser', format: 'iife', globalName: 'storeUi', loader: { '.css': 'empty' }, write: false });

for (const zh of [false, true]) test(`Workbench and details share versioned Store actions without opening the row (${zh ? 'zh' : 'en'})`, async t => {
  assert.equal(inventory.launchpadWorkbench.workbenchStoreUpdates, true);
  const dom = new JSDOM('<main></main>', { runScripts: 'outside-only' });
  const { window } = dom, { document } = window;
  const { WorkbenchHome, projectDetails, storeUpgradeControl, CommandsRegistry } = window.eval(ui.outputFiles[0].text + '\nstoreUi;');
  const label = (en, cn) => zh ? cn : en;
  const uri = 'file:///store-copy';
  const project = { kind: 'folder', projectType: 'bot', name: 'Example', path: '/store-copy', uri, version: '0.1.0', storeImported: true };
  const checks = [], installs = [];
  let opens = 0;
  const home = new WorkbenchHome(label, () => {}, () => {}, { executeCommand(name, target) {
    if (name === 'studio.internalGetStoreProjectUpdate') return new Promise(resolve => checks.push({ uri: target.uri, resolve }));
    assert.equal(name, 'studio.upgradeStoreInstallation');
    return new Promise(resolve => installs.push({ ...target, resolve }));
  } });
  const control = storeUpgradeControl(label, uri, () => assert.fail('wrong action'));
  t.after(() => { control.dispose(); home.dispose(); window.close(); });
  const details = projectDetails(project, label, { actions: [], versionAction: control.element });
  document.body.append(home.element, details);
  home.element.hidden = false;
  const row = (key, overrides = {}) => ({ key, project: { ...project, ...overrides }, detail: 'v0.1.0', open() { opens++; }, bindMenu() {} });
  const items = [row('chat'), row('board', { projectType: 'kanban' }), row('source', { uri: 'file:///source', storeImported: false }),
    row('current', { uri: 'file:///current' }), row('builtin', { builtin: true }), row('preview', { previewOnly: true })];
  const buttons = () => home.element.querySelectorAll('.studio-project-store-upgrade:not([hidden]) [role=button]');
  home.update(items, false, true, false);
  assert.equal(checks.length, 0);
  home.setStoreUpdatesEnabled(true);
  home.update(items, false, true, false);
  assert.deepEqual(checks.map(check => check.uri), [uri, 'file:///current']);
  checks[0].resolve('0.2.0'); checks[1].resolve(undefined);
  await Promise.resolve();
  assert.equal(buttons().length, 2);
  const update = buttons()[0];
  assert.equal(update.closest('button'), null);
  assert.ok(update.querySelector('.codicon-cloud-download'));
  assert.equal(update.textContent, label('Update v0.2.0', '更新 v0.2.0'));
  control.update('0.2.0');
  assert.equal(details.querySelector('.studio-project-version-value > span').textContent, '0.1.0');
  const detailAction = details.querySelector('.studio-project-store-upgrade-icon');
  assert.equal(detailAction.textContent, update.textContent);
  update.click(); update.click();
  assert.equal(installs.length, 1);
  assert.equal(installs[0].uri, uri);
  assert.equal(installs[0].waitForInstall, true);
  assert.equal(installs[0].install, false);
  assert.equal(update.getAttribute('aria-busy'), 'true');
  const changed = CommandsRegistry.getCommand('studio.internalStoreProjectUpgradeChanged').handler;
  changed({}, uri, { phase: 'ready', version: '0.2.0' });
  assert.equal(detailAction.textContent, label('Install v0.2.0', '安装 v0.2.0'));
  buttons()[1].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
  assert.equal(installs[1].install, true);
  assert.equal(opens, 0);
  changed({}, uri, { phase: 'installing', version: '0.2.0' });
  assert.equal(detailAction.getAttribute('aria-disabled'), 'true');
  changed({}, uri, null);
  installs[1].resolve(false); installs[0].resolve(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(buttons().length, 0);
  home.element.querySelector('.lp-workbench-project').click();
  assert.equal(opens, 1);
  home.update([row('late')], false, true, false);
  const late = checks.at(-1);
  home.setStoreUpdatesEnabled(false);
  late.resolve('0.3.0');
  await Promise.resolve();
  assert.equal(buttons().length, 0);
});

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'studio-store-updates-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const write = (version, installation = { origin, entryId }) => writeFile(path.join(directory, 'steamharness.json'), JSON.stringify({ version, storeInstall: installation }));
  return { directory, write };
}

test('Store update detection reads the installed binding, compares numerically and reuses catalog lookups', async t => {
  const { directory, write } = await fixture(t);
  await write('1.9.0');
  let calls = 0;
  const detect = createStoreUpdateDetector(() => origin, async (url, options) => {
    assert.equal(url.href, `${origin}/api/store/entries/${entryId}`);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    calls++;
    return Response.json({ errCode: 0, data: { id: entryId, version: '1.10.0' } });
  });
  assert.deepEqual(await Promise.all([detect(directory), detect(directory)]), ['1.10.0','1.10.0']);
  await write('1.10.0');
  assert.equal(await detect(directory), undefined);
  await write('1.11.0');
  assert.equal(await detect(directory), undefined);
  await write('1.0.0', { origin: 'https://other.example', entryId });
  assert.equal(await detect(directory), undefined);
  assert.equal(calls, 1);
});

test('Store update detection hides paused versions and disregards catalog responses from a previous server', async t => {
  const { directory, write } = await fixture(t);
  await write('1.0.0');
  const paused = createStoreUpdateDetector(() => origin, async () => Response.json({ errCode: 0,
    data: { id: entryId, version: '1.0.1', downloadsEnabled: false } }));
  assert.equal(await paused(directory), undefined);
  let server = origin;
  const changed = createStoreUpdateDetector(() => server, async () => {
    server = 'https://other.example';
    return Response.json({ errCode: 0, data: { id: entryId, version: '1.0.1' } });
  });
  assert.equal(await changed(directory), undefined);
});

test('Store upgrades publish progress and wait for a separate install action', async () => {
  const commands = new Map();
  const published = [];
  const target = { uri: 'file:///project', waitForInstall: true };
  let attempts = 0;
  const controller = new AbortController();
  registerStoreProjectUpdates({
    getServer: () => origin,
    directory: input => input?.uri === target.uri ? '/project' : undefined,
    signedIn: () => true,
    signIn: async () => assert.fail('Should already be signed in'),
    upgrade: async (_directory, { report, waitForInstall }) => {
      attempts++;
      report('ready', '1.0.1');
      await waitForInstall(controller.signal);
      report('confirming', '1.0.1');
      report('installing', '1.0.1');
      return true;
    },
    warn: error => assert.fail(error),
    publish: (_target, status) => published.push(status?.phase ?? null),
    register: (name, run) => commands.set(name, run),
  });
  const status = commands.get('studio.internalGetStoreProjectUpgradeStatus');
  const upgrade = commands.get('studio.upgradeStoreInstallation');
  const operation = upgrade(target);
  assert.deepEqual(status(target), { phase: 'ready', version: '1.0.1' });
  assert.equal(await upgrade(target), false);
  assert.equal(await upgrade({ uri: 'file:///other', install: true }), false);
  assert.equal(attempts, 1);
  assert.deepEqual(published, ['downloading', 'ready']);
  await upgrade({ ...target, install: true });
  assert.equal(await operation, true);
  assert.deepEqual(published, ['downloading', 'ready', 'confirming', 'installing', null]);
  assert.equal(status(target), undefined);
});
