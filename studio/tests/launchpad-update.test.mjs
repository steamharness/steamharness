import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

const directory = fileURLToPath(new URL('../upstream/vscode/src/vs/workbench/browser/', import.meta.url));
const { outputFiles } = await build({
  entryPoints: [`${directory}studioLaunchpadUpdate.ts`], bundle: true, platform: 'browser', format: 'iife', globalName: 'studio', write: false,
});

const idle = { type: 'idle' };
const disabled = { type: 'disabled', reason: 6 };
const update = { version: 'build', productVersion: '0.1.4' };
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, zh, { withUpdates = true, version = '0.1.3', initialState = idle } = {}) {
  const { window } = new JSDOM('', { runScripts: 'outside-only' });
  const { StudioLaunchpadUpdate } = window.eval(`${outputFiles[0].text}\nstudio;`);
  const calls = [];
  let listener, download = () => {};
  const updater = {
    state: initialState,
    onStateChange(fn) { listener = fn; return { dispose() { listener = undefined; } }; },
    async checkForUpdates(explicit) { calls.push(['check', explicit]); },
    async downloadUpdate(explicit) { calls.push(['download', explicit]); await download(); },
    async applyUpdate() { calls.push(['apply']); },
    async quitAndInstall() { calls.push(['restart']); },
  };
  const view = new StudioLaunchpadUpdate((en, cn) => zh ? cn : en, { version: version ?? undefined,
    openAbout: () => calls.push(['about']), updater: withUpdates ? updater : undefined });
  window.document.body.append(view.element);
  t.after(() => { view.dispose(); window.close(); });
  return { calls, select: selector => view.element.querySelector(selector), stubDownload: fn => { download = fn; },
    visibleLabels: () => [...view.element.children].filter(node => !node.hidden).map(node => node.textContent),
    setState: state => { updater.state = state; listener?.(state); } };
}

for (const [lang, zh] of [['en', false], ['zh-cn', true]]) {
  test(`Studio Launchpad hides status until an update is found in ${lang}`, t => {
    const f = fixture(t, zh, { initialState: { type: 'uninitialized' } });
    for (const state of [
      { type: 'uninitialized' }, idle, { type: 'checking for updates', explicit: false },
      { type: 'checking for updates', explicit: true }, { ...idle, notAvailable: true },
      { ...idle, error: 'network error' }, disabled, { type: 'cancelling' },
    ]) {
      f.setState(state);
      assert.deepEqual(f.visibleLabels(), ['v0.1.3']);
      f.select('.lp-update-action').click();
    }
    assert.deepEqual(f.calls, []);
  });

  test(`Studio Launchpad follows native update actions and retry in ${lang}`, async t => {
    const f = fixture(t, zh), tLabel = (en, cn) => zh ? cn : en;
    const action = f.select('.lp-update-action'), status = f.select('[role=status]'), progress = f.select('progress');
    const version = f.select('.lp-release-version');
    assert.equal(version.getAttribute('aria-label'), tLabel('About SteamHarness Studio (v0.1.3)', '关于 SteamHarness Studio (v0.1.3)'));

    f.setState({ type: 'available for download', update, canInstall: false });
    assert.deepEqual(f.visibleLabels(), ['v0.1.3', tLabel('Download installer (v0.1.4)', '下载安装包 (v0.1.4)'), tLabel('Run the installer after downloading.', '下载后运行安装包。')]);
    action.click(); await flush();

    f.setState({ type: 'available for download', update });
    assert.deepEqual(f.visibleLabels(), ['v0.1.3', tLabel('Download update (v0.1.4)', '下载更新 (v0.1.4)')]);
    f.stubDownload(() => { throw new Error('private detail'); });
    action.click(); action.click(); await flush();
    assert.deepEqual(f.calls, [['download', true], ['download', true]]);
    assert.ok(!action.disabled && !action.hidden && !status.hidden);
    assert.equal(status.textContent, tLabel('Update failed. Try again.', '更新失败，请重试。'));
    f.stubDownload(() => {});
    action.click(); await flush();
    assert.ok(status.hidden);

    f.setState({ type: 'downloading', update, totalBytes: 100, downloadedBytes: 42 });
    assert.deepEqual(f.visibleLabels(), ['v0.1.3', tLabel('Downloading update…', '正在下载更新…'), '']);
    assert.deepEqual([progress.value, progress.hidden], [42, false]);
    f.setState({ type: 'updating', update });
    assert.deepEqual(f.visibleLabels(), ['v0.1.3', tLabel('Preparing installation…', '正在准备安装…'), '']);
    assert.ok(!progress.hidden && !progress.hasAttribute('value'));
    f.setState({ type: 'updating', update, currentProgress: 2, maxProgress: 5 });
    assert.deepEqual([progress.value, progress.hidden], [40, false]);
    for (const maxProgress of [0, -1, Infinity, NaN]) {
      f.setState({ type: 'updating', update, currentProgress: 2, maxProgress });
      assert.ok(!progress.hidden && !progress.hasAttribute('value'));
    }
    f.setState({ type: 'downloaded', update });
    assert.deepEqual(f.visibleLabels(), ['v0.1.3', tLabel('Install update (v0.1.4)', '安装更新 (v0.1.4)')]);
    action.click(); await flush();
    f.setState({ type: 'ready', update });
    assert.deepEqual(f.visibleLabels(), ['v0.1.3', tLabel('Restart to install (v0.1.4)', '重启并安装 (v0.1.4)'),
      tLabel('Studio will close and reopen automatically after installation.', 'Studio 将关闭，安装完成后自动重新打开。')]);
    action.click(); action.click();
    assert.equal(status.textContent, tLabel('Preparing to restart…', '正在准备重启…'));
    assert.ok(action.disabled && !progress.hidden && !progress.hasAttribute('value'));
    await flush();
    assert.deepEqual(f.calls.slice(2), [['download', true], ['apply'], ['restart']]);
    f.setState({ type: 'restarting', update });
    assert.deepEqual(f.visibleLabels(), ['v0.1.3', tLabel('Closing Studio to install the update…', '正在关闭 Studio 以安装更新…'), '']);
    assert.ok(!progress.hidden && !progress.hasAttribute('value') && action.hidden);
    f.setState({ ...idle, error: 'installer terminated' });
    assert.deepEqual(f.visibleLabels(), ['v0.1.3', tLabel('Check for updates', '检查更新'), tLabel('Update failed. Try again.', '更新失败，请重试。')]);
    action.click(); await flush();
    assert.deepEqual(f.calls.at(-1), ['check', true]);
    f.setState(idle);
    assert.deepEqual(f.visibleLabels(), ['v0.1.3']);
  });
}

test('an old action rejection cannot replace the status of a newer updater state', async t => {
  const f = fixture(t, false);
  let rejectDownload;
  f.stubDownload(() => new Promise((_, reject) => { rejectDownload = reject; }));
  f.setState({ type: 'available for download', update });
  f.select('.lp-update-action').click();
  f.setState({ type: 'ready', update });
  rejectDownload(new Error('private detail'));
  await flush();
  assert.deepEqual(f.visibleLabels(), ['v0.1.3', 'Restart to install (v0.1.4)', 'Studio will close and reopen automatically after installation.']);
});

test('a deployment without a native updater still shows the Studio version', t => {
  const f = fixture(t, false, { withUpdates: false });
  assert.deepEqual(f.visibleLabels(), ['v0.1.3']);
});

test('the version button opens About instead of checking for an update', t => {
  const f = fixture(t, false);
  f.select('.lp-release-version').click();
  assert.deepEqual(f.calls, [['about']]);
});

test('missing product metadata shows a link to About, not a kernel version', t => {
  const f = fixture(t, false, { withUpdates: false, version: null });
  const button = f.select('.lp-release-version');
  assert.equal(button.textContent, 'About');
  button.click();
  assert.deepEqual(f.calls, [['about']]);
});
