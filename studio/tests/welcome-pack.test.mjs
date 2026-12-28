import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import zh from '../extensions/studio-workstation/l10n/bundle.l10n.zh-cn.json' with { type: 'json' };

const packEntry = 'extensions/studio-workstation';
const browser = { bundle: true, platform: 'browser', format: 'iife', write: false, loader: { '.css': 'empty' } };
const [host, home, settings] = await Promise.all([
  build({ stdin: { contents: `export { WelcomePack } from './src/welcome-pack'; export { configureLocalization } from './src/localization';`,
    resolveDir: path.resolve(packEntry) }, bundle: true, format: 'cjs', platform: 'node', external: ['vscode'], write: false }),
  build({ ...browser, stdin: { contents: `export { LaunchpadHome } from './studioLaunchpadHome'; export { launchpadAccount } from './studioLaunchpadProfile';`,
    resolveDir: path.resolve('upstream/vscode/src/vs/workbench/browser') }, globalName: 'welcomeHome' }),
  build({ ...browser, entryPoints: [packEntry + '/webview/account.ts'] }),
]);
const require = createRequire(import.meta.url);
const offer = {
  revision: 2, quotaUsd: 10, days: 30, modelName: 'DeepSeek Flash', model: 'deepseek-flash',
  prompted: false, claimBy: new Date(Date.now() + 86_400_000).toISOString(),
};

function fixture(t, fetcher, language = 'en') {
  let scope = 'owner', token = 'test-token', response, refreshes = 0;
  const dialogs = [];
  const module = { exports: {} };
  const vscode = { window: {
    async showInformationMessage(...args) { dialogs.push(args); return response?.(args); },
    async showWarningMessage(message) { dialogs.push([message]); },
  } };
  runInNewContext(host.outputFiles[0].text, {
    module, exports: module.exports, require: id => id === 'vscode' ? vscode : require(id),
    fetch: fetcher, URL, AbortController, AbortSignal, setTimeout, clearTimeout,
  });
  module.exports.configureLocalization(language === 'zh-CN' ? zh : {}, language);
  const pack = new module.exports.WelcomePack({
    getAccountScopeKey: () => scope,
    getConnection: () => ({ serverUrl: 'http://127.0.0.1:7136', accessToken: token }),
    refresh: async model => { assert.equal(model, offer.model); refreshes++; return true; },
    publish() {},
  });
  t.after(() => pack.dispose());
  return {
    pack, dialogs, refreshes: () => refreshes,
    switchAccount() { scope = 'other-owner'; token = 'other-test-token'; },
    onDialog(value) { response = value; },
  };
}
const ok = data => Response.json({ errCode: 0, data });

test('the first visible Bot can claim from its modal and refresh the existing model list', async t => {
  const calls = [];
  const f = fixture(t, async (url, init) => {
    assert.equal(init.headers.Authorization, 'Bearer test-token');
    assert.equal(init.redirect, 'error');
    calls.push(url);
    if (url.endsWith('/prompt')) return ok({ show: true });
    if (url.endsWith('/claim')) {
      assert.deepEqual(JSON.parse(init.body), { revision: 2 });
      return ok({ claimed: true, model: offer.model });
    }
    return ok({ offer });
  }, 'zh-CN');
  f.onDialog(args => args[2]);
  await f.pack.prompt(() => false);
  assert.equal(calls.length, 0);
  await Promise.all([f.pack.prompt(() => true), f.pack.prompt(() => true)]);
  assert.equal(calls.length, 3);
  assert.equal(f.dialogs.filter(args => args[1]?.modal).length, 1);
  assert.match(f.dialogs[0][0], /新人套餐.*DeepSeek Flash.*\$10/);
  assert.match(f.dialogs[0][1].detail, /设置 → 模型.*设置 → 账号/);
  assert.equal(f.dialogs[0][2].title, '免费领取');
  assert.equal(f.pack.banner(), undefined);
  assert.equal(f.refreshes(), 1);
});

test('a popup or banner from a previous account cannot submit a claim', async t => {
  let claims = 0;
  const modal = Promise.withResolvers();
  const shown = Promise.withResolvers();
  const f = fixture(t, async (url, init) => {
    if (url.endsWith('/prompt')) return ok({ show: true });
    if (url.endsWith('/claim')) claims++;
    return ok({ offer: init.headers.Authorization === 'Bearer test-token' ? offer : null });
  });
  f.onDialog(args => { shown.resolve(args[2]); return modal.promise; });
  const prompt = f.pack.prompt(() => true);
  const button = await shown.promise;
  const banner = f.pack.banner();
  f.switchAccount();
  await f.pack.sync();
  modal.resolve(button);
  await prompt;
  assert.equal(await f.pack.claim(banner.scope, banner.revision), false);
  assert.equal(claims, 0);
  assert.equal(f.pack.banner(), undefined);
});

test('the homepage, account settings and model settings render the same offer and submit only scope and revision', t => {
  const dom = new JSDOM('<body data-platform="true"><main id="account-app"></main></body>', { runScripts: 'outside-only' });
  const { window } = dom;
  t.after(() => window.close());
  const messages = [];
  window.acquireVsCodeApi = () => ({ postMessage: data => messages.push(data) });
  const { LaunchpadHome, launchpadAccount } = window.eval(home.outputFiles[0].text + '\nwelcomeHome;');
  window.eval(settings.outputFiles[0].text);
  const clicks = [];
  const noop = () => {};
  const homeView = new LaunchpadHome(en => en, noop, noop, noop, noop, (...args) => clicks.push(args));
  window.document.body.append(homeView.element);
  const banner = {
    scope: 'owner', revision: 2, title: 'Welcome pack · $10 for DeepSeek Flash',
    description: 'Valid for 30 days after claiming.', action: 'Claim for free', busy: false,
  };
  const account = { status: 'authenticated', hasAccount: true, name: 'New user', scopeKey: banner.scope, welcomePack: banner };
  const selected = launchpadAccount(account).welcomePack;
  assert.equal(launchpadAccount({ ...account, scopeKey: 'previous' }).welcomePack, undefined);
  const publish = data => window.dispatchEvent(new window.MessageEvent('message', { data }));
  const signedIn = { status: 'authenticated', serverUrl: 'http://127.0.0.1:7136',
    user: { userId: 'user', email: 'new@example.test', displayName: 'New user' } };
  const navigate = section => publish({ type: 'settings-navigate', state: { section } });
  publish({ type: 'account', state: signedIn });
  publish({ type: 'welcome-pack', banner: selected });
  homeView.update(true, false, true, selected);
  const homePack = homeView.element.querySelector('.lp-home-gift');
  assert.equal(homePack.hidden, false);
  assert.ok(homePack.textContent.includes(banner.title));
  homePack.querySelector('button').click();
  const settingsPacks = ['account', 'models'].map(section => window.document.querySelector(`#settings-${section} .settings-welcome-slot`));
  const descriptionIds = new Set();
  for (const [index, section] of ['account', 'models'].entries()) {
    const surface = settingsPacks[index];
    navigate(section);
    assert.equal(surface.hidden, false);
    assert.equal(settingsPacks[1 - index].hidden, true);
    assert.equal(surface.querySelector('h2').textContent, banner.title);
    const button = surface.querySelector('button');
    const descriptionId = button.getAttribute('aria-describedby');
    descriptionIds.add(descriptionId);
    assert.equal(surface.querySelector(`#${descriptionId}`).textContent, banner.description);
    assert.equal(button.textContent, banner.action);
    button.click();
    assert.deepEqual({ ...messages.at(-1) }, { type: 'welcome-pack-claim', scope: banner.scope, revision: banner.revision });
  }
  assert.equal(descriptionIds.size, 2);
  assert.deepEqual(clicks, [[banner.scope, banner.revision]]);
  const claimMessages = () => messages.filter(message => message.type === 'welcome-pack-claim');
  assert.equal(claimMessages().length, 2);
  const busy = { ...banner, action: 'Claiming…', busy: true };
  homeView.update(true, false, true, busy);
  assert.equal(homePack.querySelector('button').getAttribute('aria-busy'), 'true');
  publish({ type: 'welcome-pack', banner: busy });
  for (const [index, section] of ['account', 'models'].entries()) {
    navigate(section);
    const button = settingsPacks[index].querySelector('button');
    assert.equal(button.disabled, true);
    assert.equal(button.getAttribute('aria-busy'), 'true');
    assert.equal(button.textContent, busy.action);
    button.click();
  }
  assert.equal(claimMessages().length, 2);
  homeView.update(true, false, true);
  assert.equal(homePack.hidden, true);
  publish({ type: 'welcome-pack', banner: undefined });
  for (const [index, section] of ['account', 'models'].entries()) {
    navigate(section);
    assert.equal(settingsPacks[index].hidden, true);
  }
  // A model-list refresh must not replace the banner.
  publish({ type: 'welcome-pack', banner });
  publish({ type: 'settings-models', state: { revision: 1, entries: [], systemAvailable: false } });
  assert.equal(settingsPacks[1].isConnected && !settingsPacks[1].hidden, true);
  publish({ type: 'account', state: { ...signedIn, user: { ...signedIn.user, userId: 'another-user' } } });
  assert.equal(settingsPacks[1].hidden, true);
  navigate('account');
  assert.equal(settingsPacks[0].hidden, true);
  publish({ type: 'account', state: { status: 'signed-out', serverUrl: signedIn.serverUrl } });
  publish({ type: 'welcome-pack', banner });
  assert.ok(settingsPacks.every(surface => surface.hidden));
});
