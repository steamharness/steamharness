import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';
import { checkUsageCard, usageFixture } from './account-usage-fixture.mjs';

const { accountMenuState } = await import('../extensions/studio-workstation/src/account-menu-state.ts');
const { configureLocalization } = await import('../extensions/studio-workstation/src/localization.ts');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.join(root, '.studio/account-menu-ui');
await mkdir(output, { recursive: true });
const bundle = await build({
  stdin: { contents: `
    import { AccountController } from './extensions/studio-workstation/src/workflow-auth.ts';
    import { AccountsActivityActionViewItem, SimpleAccountActivityActionViewItem } from './upstream/vscode/src/vs/workbench/browser/parts/globalCompositeBar.ts';
    import { Event } from './upstream/vscode/src/vs/base/common/event.ts';
    import { StudioAccountMenu } from './upstream/vscode/src/vs/workbench/browser/parts/studioAccountMenu.ts';
    import { URI } from './upstream/vscode/src/vs/base/common/uri.ts';
    import { ContextView, ContextViewDOMPosition, AnchorAlignment, AnchorAxisAlignment } from './upstream/vscode/src/vs/base/browser/ui/contextview/contextview.ts';
    import { CommandsRegistry } from './upstream/vscode/src/vs/platform/commands/common/commands.ts';
    const anchor = document.querySelector('#avatar');
    const context = new ContextView(document.body, ContextViewDOMPosition.FIXED);
    let state, refreshDone, snapshotDone;
    let snapshot;
    const commands = [], errors = [];
    const application = { executeCommand: async (command, ...args) => {
      if (command === 'studio.internalGetAccountMenuState') { return snapshot ?? state; }
      if (command === 'studio.internalGetAccountBilling') {
        window.usageReads.push(args);
        if (window.holdUsage) return new Promise(resolve => window.finishUsage = resolve);
        return window.usage;
      }
      commands.push(command);
      if (command === 'studio.refreshAccount') { await new Promise(resolve => { refreshDone = resolve; }); }
    } };
    const menu = new StudioAccountMenu(application, { getContextKeyValue: () => true }, {
      showContextView: delegate => { context.show(delegate); return { close: () => context.hide() }; },
      layout: () => context.layout(),
    }, { error: error => errors.push(String(error)) });
    let project;
    window.fixture = {
      commands, errors,
      project() {
        window.usageReads = [];
        const services = { createInstance: (ctor, ...args) => ctor === StudioAccountMenu ? menu : new ctor(...args) };
        const theme = { onDidColorThemeChange: Event.None, getColorTheme: () => ({ getColor: () => undefined }) };
        const auth = { onDidRegisterAuthenticationProvider: Event.None, onDidUnregisterAuthenticationProvider: Event.None, onDidChangeSessions: Event.None };
        const hover = { setupDelayedHover: (target, options) => { window.hoverLabel = () => options().content; return { dispose() {} }; } };
        project = new SimpleAccountActivityActionViewItem({ position: () => 0 }, { pinned: true }, theme, { when: () => new Promise(() => {}) },
          hover, {}, {}, { getContextKeyValue: () => true }, auth, {}, {}, { getValue: () => false, onDidChangeConfiguration: Event.None },
          { onDidUpdateKeybindings: Event.None }, {}, {}, {}, { onDidChangeActivity: Event.None, getActivity: () => [] },
          services, application, {}, { onDidChangeDefaultAccount: Event.None });
        project.render(anchor);
        anchor.tabIndex = 0;
      },
      nativeAvatar(user) {
        const session = AccountController.prototype.authenticationSession.call({ account: { getSession: () => user && { user } } });
        const icon = URI.revive(session?.account.icon?.toJSON());
        AccountsActivityActionViewItem.prototype.updateAvatar.call({ label: anchor, avatarImg: anchor.querySelector('img'), studioAccountMenu: menu,
          configurationService: { getValue: () => true }, getDefaultAccountAvatarIcon: () => undefined,
          groupedAccounts: new Map([['steamharness', icon ? [{ icon }] : []]]) });
      },
      open: side => menu.toggle(anchor, side ? { anchorAlignment: side === 'right' ? AnchorAlignment.LEFT : AnchorAlignment.RIGHT, anchorAxisAlignment: AnchorAxisAlignment.HORIZONTAL } : undefined),
      push: value => { state = value; CommandsRegistry.getCommand('studio.internalUpdateAccountMenuState').handler(undefined, value); },
      finishRefresh: () => { refreshDone(); },
      holdSnapshot: () => { snapshot = new Promise(resolve => { snapshotDone = resolve; }); },
      finishSnapshot: value => { snapshotDone(value); snapshot = undefined; },
      dispose: () => { project?.dispose(); menu.dispose(); context.dispose(); },
    };
  `, loader: 'ts', resolveDir: root },
  outfile: 'account-menu.js', bundle: true, platform: 'browser', format: 'iife', write: false,
  tsconfig: path.join(root, 'upstream/vscode/src/tsconfig.json'), logLevel: 'silent',
  plugins: [{ name: 'native-avatar-uri', setup(b) {
    b.onResolve({ filter: /^vscode$/ }, () => ({ path: 'vscode', namespace: 'fixture' }));
    b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ resolveDir: root,
      contents: `module.exports = { Uri: require('./upstream/vscode/src/vs/base/common/uri.ts').URI };` }));
  } }],
});
const javascript = bundle.outputFiles.find(file => file.path.endsWith('.js')).text;
const stylesheet = bundle.outputFiles.find(file => file.path.endsWith('.css')).text;
const workbenchStyles = await readFile(path.join(root, 'upstream/vscode/src/vs/workbench/browser/media/style.css'), 'utf8');
const iconDirectory = path.join(root, 'node_modules/@vscode/codicons/dist');
const font = await readFile(path.join(iconDirectory, 'codicon.ttf'));
const icons = (await readFile(path.join(iconDirectory, 'codicon.css'), 'utf8')).replace(/url\([^)]+\)/g, `url(data:font/ttf;base64,${font.toString('base64')})`);
const chinese = JSON.parse(await readFile(path.join(root, 'extensions/studio-workstation/l10n/bundle.l10n.zh-cn.json'), 'utf8'));
const browser = await chromium.launch({ channel: process.env.STEAMHARNESS_UI_BROWSER ?? 'chrome', headless: true });
const page = await browser.newPage();
const errors = [];
page.on('pageerror', error => errors.push(error.message));
await page.route('**/*', route => route.abort());
const checks = [];
const account = { status: 'authenticated', revision: 1, serverUrl: 'http://127.0.0.1:7126',
  user: { userId: 'user', displayName: 'SteamHarness Admin', email: 'admin@example.test',
    avatarUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==' } };
const push = value => page.evaluate(value => window.fixture.push(value), value);
const command = id => page.locator(`[data-command="${id}"]`);
const menu = page.locator('.studio-account-menu');
async function fits() {
  const overflow = await page.evaluate(() => [...document.querySelectorAll('.studio-account-menu, .studio-account-menu button, .studio-account-name, .studio-account-email, .studio-account-action-label')]
    .filter(node => node.getClientRects().length).filter(node => {
      const rect = node.getBoundingClientRect();
      return rect.left < -1 || rect.top < -1 || rect.right > innerWidth + 1 || rect.bottom > innerHeight + 1 || node.scrollWidth > node.clientWidth + 1;
    }).map(node => node.className));
  assert.deepEqual(overflow, [], 'Menu, account fields and actions must fit');
}
try {
  for (const language of ['en', 'zh-cn']) {
    configureLocalization(language === 'en' ? {} : chinese, language);
    const initial = accountMenuState(account);
    for (const theme of ['light', 'dark']) {
      const dark = theme === 'dark';
      for (const width of [1440, 360, 280]) {
        await page.setViewportSize({ width, height: 700 });
        await page.setContent(`<!doctype html><html lang="${language}"><head><style>
          :root { color-scheme:${theme}; --vscode-menu-background:${dark ? '#252526' : '#fff'}; --vscode-menu-foreground:${dark ? '#ddd' : '#222'};
          --vscode-descriptionForeground:${dark ? '#aaa' : '#616161'}; --vscode-widget-border:${dark ? '#454545' : '#dedede'}; --vscode-widget-shadow:#0002;
          --vscode-menu-separatorBackground:${dark ? '#454545' : '#e6e6e6'}; --vscode-toolbar-hoverBackground:${dark ? '#ffffff18' : '#0000000d'};
          --vscode-list-hoverBackground:${dark ? '#323232' : '#f2f2f2'}; --vscode-focusBorder:#0078d4; --vscode-testing-iconPassed:#238636;
          --vscode-errorForeground:${dark ? '#f48771' : '#a1260d'}; --vscode-editorWarning-foreground:#b58800; --vscode-progressBar-background:#0078d4;
          --vscode-scrollbarSlider-background:#79797966; }
          body { margin:0; height:100vh; background:${dark ? '#1f1f1f' : '#f6f6f6'}; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif; }
          #avatar { position:fixed; right:8px; top:12px; width:28px; height:28px; padding:0; border:0; background:transparent; color:inherit; font-size:24px; }
          ${workbenchStyles}\n${icons}\n${stylesheet}
        </style></head><body class="monaco-workbench mac"><div class="monaco-action-bar"><button class="action-label codicon codicon-account" id="avatar" aria-label="Account"><img class="accounts-avatar" alt=""></button></div></body></html>`);
        await page.addScriptTag({ content: javascript });
        await push(initial);
        await page.evaluate(() => window.fixture.open());
        assert.deepEqual(await menu.evaluate(node => ({
          focused: document.activeElement === node,
          focusedButtons: node.querySelectorAll('button:focus').length,
          outline: getComputedStyle(node).outlineStyle,
        })), { focused: true, focusedButtons: 0, outline: 'none' }, 'Opening the menu must not highlight an action');
        await fits();
        assert.equal(await command('studio.openAccount').textContent(), language === 'en' ? 'Personal Information' : '个人信息');
        assert.doesNotMatch(await menu.textContent(), /Manage Trusted|Manage Extension|Manage Language|AI|余额|套餐|用量/);
        assert.equal(await menu.locator('.studio-account-server').count(), 0);
        assert.ok(!(await menu.innerText()).includes(account.serverUrl));
        const withoutPhoto = { ...account.user, avatarUrl: undefined };
        for (const user of [withoutPhoto, account.user]) {
          await push(accountMenuState({ ...account, user }));
          await page.evaluate(user => window.fixture.nativeAvatar(user), user);
          const rail = page.locator('#avatar img');
          for (const img of [rail, menu.locator('img')]) {
            await img.evaluate(image => image.decode());
            assert.ok(await img.isVisible());
          }
          assert.equal(await rail.getAttribute('src'), await menu.locator('img').getAttribute('src'));
          assert.equal(await page.locator('#avatar').evaluate(button => getComputedStyle(button,'::before').display), 'none');
        }
        await page.screenshot({ path: path.join(output, `menu-${language}-${theme}-${width}.png`) });
        await page.keyboard.press('Tab');
        assert.equal(await page.locator('.studio-account-close').evaluate(node => document.activeElement === node && node.matches(':focus-visible')), true);
        await page.keyboard.press('ArrowDown');
        assert.equal(await command('studio.openAccount').evaluate(node => document.activeElement === node && node.matches(':focus-visible')), true);
        await page.keyboard.press('ArrowDown');
        assert.equal(await command('studio.refreshAccount').evaluate(node => document.activeElement === node), true);
        await page.keyboard.press('End');
        assert.equal(await command('studio.logout').evaluate(node => document.activeElement === node), true);
        await page.keyboard.press('Home');
        assert.equal(await page.locator('.studio-account-close').evaluate(node => document.activeElement === node), true);
        await page.keyboard.press('Tab');
        assert.equal(await command('studio.openAccount').evaluate(node => document.activeElement === node), true);
        await command('studio.refreshAccount').click();
        assert.equal(await command('studio.refreshAccount').getAttribute('aria-disabled'), 'true');
        assert.equal(await menu.isVisible(), true);
        assert.equal(await command('studio.refreshAccount').getAttribute('aria-busy'), 'true');
        await command('studio.refreshAccount').evaluate(node => node.click());
        assert.deepEqual(await page.evaluate(() => window.fixture.commands), ['studio.refreshAccount']);
        const updated = accountMenuState({ ...account, user: { ...account.user, displayName: 'Updated Admin' } });
        await push(updated);
        assert.equal(await menu.locator('.studio-account-name').textContent(), 'Updated Admin');
        assert.equal(await command('studio.refreshAccount').evaluate(node => document.activeElement === node), true);
        await page.evaluate(() => window.fixture.finishRefresh());
        await command('studio.refreshAccount').waitFor({ state: 'visible' });
        await page.waitForFunction(() => document.querySelector('[data-command="studio.refreshAccount"]').getAttribute('aria-disabled') === 'false');
        await page.keyboard.press('Escape');
        assert.equal(await menu.isVisible(), false);
        assert.equal(await page.locator('#avatar').evaluate(node => document.activeElement === node), true);
        await page.evaluate(() => window.fixture.open('right'));
        await fits();
        await page.keyboard.press('ArrowUp');
        assert.equal(await command('studio.logout').evaluate(node => document.activeElement === node), true);
        await command('studio.openAccount').click();
        assert.equal(await menu.isVisible(), false);
        assert.deepEqual(await page.evaluate(() => window.fixture.commands), ['studio.refreshAccount', 'studio.openAccount']);
        await page.evaluate(() => window.fixture.open());
        await page.mouse.click(8, 8);
        assert.equal(await menu.isVisible(), false);
        const long = accountMenuState({ ...account, user: { ...account.user, displayName: 'A'.repeat(80), email: `${'account'.repeat(12)}@example.test` } });
        await push(long);
        await page.evaluate(() => window.fixture.open());
        await fits();
        await push(accountMenuState({ status: 'expired', serverUrl: account.serverUrl, revision: 2, error: language === 'en' ? 'Sign in again.' : '请重新登录。' }));
        assert.equal(await command('studio.refreshAccount').isVisible(), false);
        assert.equal(await command('studio.logout').isVisible(), false);
        assert.equal(await command('studio.openAccount').textContent(), language === 'en' ? 'Sign In' : '登录');
        assert.equal(await menu.locator('img').getAttribute('src'), null);
        await page.evaluate(() => window.fixture.nativeAvatar());
        assert.equal(await page.locator('#avatar img').getAttribute('src'), null);
        assert.equal(await menu.evaluate(node => document.activeElement === node), true, 'Account updates must preserve the neutral initial focus');
        await fits();
        await page.evaluate(() => window.fixture.dispose());
        assert.deepEqual(await page.evaluate(() => window.fixture.errors), []);
        checks.push(`${language}/${theme}/${width}: neutral initial focus, layout, avatar, public data, refresh, profile, expiry, keyboard and outside dismissal`);
      }
    }
  }
  // A stale snapshot must not reopen a dismissed menu or replace a later account update.
  await page.addScriptTag({ content: javascript });
  configureLocalization({}, 'en');
  await push(accountMenuState(account));
  await page.evaluate(() => { window.fixture.holdSnapshot(); window.pendingOpen = window.fixture.open(); });
  await page.evaluate(() => window.fixture.open());
  await page.evaluate(state => { window.fixture.finishSnapshot(state); return window.pendingOpen; }, accountMenuState(account));
  assert.equal(await menu.isVisible(), false);
  await page.evaluate(() => { window.fixture.holdSnapshot(); window.pendingOpen = window.fixture.open(); });
  await push(accountMenuState({ ...account, user: { ...account.user, displayName: 'New Account' } }));
  await page.evaluate(state => { window.fixture.finishSnapshot(state); return window.pendingOpen; }, accountMenuState(account));
  assert.equal(await menu.locator('.studio-account-name').textContent(), 'New Account');
  await command('studio.logout').click();
  assert.equal(await menu.isVisible(), false);
  assert.deepEqual(await page.evaluate(() => window.fixture.commands), ['studio.logout']);
  await page.evaluate(() => window.fixture.dispose());
  for (const language of ['en', 'zh-cn']) for (const width of [1152, 360, 280]) {
    const zh = language === 'zh-cn';
    configureLocalization(zh ? chinese : {}, language);
    page.setDefaultTimeout(4500);
    await page.goto('about:blank');
    await page.setViewportSize({ width, height: width < 350 ? 340 : 720 });
    await page.setContent(`<!doctype html><html lang="${language}"><head><style>
      ${workbenchStyles}\n${icons}\n${stylesheet}
      body { margin:0; height:100vh; color-scheme:${zh ? 'light' : 'dark'}; font-family:system-ui;
        --vscode-foreground:${zh ? '#262626' : '#ccc'}; --vscode-editor-background:${zh ? '#fff' : '#1f1f1f'};
        --vscode-menu-background:var(--vscode-editor-background); --vscode-menu-foreground:var(--vscode-foreground);
        --vscode-descriptionForeground:${zh ? '#575757' : '#aaa'}; --vscode-contrastBorder:${zh ? '#ddd' : '#444'};
        --vscode-textLink-foreground:${zh ? '#005fb8' : '#75beff'}; --vscode-focusBorder:#007acc; --vscode-editorWarning-foreground:#b58800;
        background:var(--vscode-editor-background); color:var(--vscode-foreground); }
      .studio-project-account {position:fixed;top:8px;right:12px;height:28px;display:flex;align-items:center;gap:10px}
      #prior {width:24px;height:24px;border:0;background:transparent}
      #avatar {display:grid;place-items:center;width:28px;height:28px;cursor:pointer}
      #avatar img {width:24px;height:24px;border-radius:50%}
      iframe {display:block;width:100%;height:calc(100vh - 48px);border:none;margin-top:48px;}
    </style></head><body class="monaco-workbench studio-project-window">
      <div class="studio-project-account monaco-action-bar"><button id="prior" aria-label="Tools"></button><div id="avatar"></div></div>
      <iframe title="CLI Web" srcdoc="<textarea>Draft</textarea>"></iframe>
    </body></html>`);
    await page.evaluate(language => { window._VSCODE_NLS_LANGUAGE = language; }, language);
    await page.addScriptTag({ content: javascript });
    await page.evaluate(data => { window.usage = data; window.fixture.project(); }, await usageFixture(language));
    const identity = { ...accountMenuState({ ...account, user: { ...account.user, avatarUrl: undefined } }, true), billingScope: 'verified' };
    await push(identity);
    const avatar = page.locator('#avatar');
    const draft = page.frameLocator('iframe').locator('textarea');
    await draft.focus();
    await avatar.hover(); await page.mouse.move(8, 80);
    await page.waitForTimeout(360);
    assert.equal(await page.evaluate(() => window.usageReads.length), 0, 'Passing over the avatar must not request billing');
    assert.equal(await page.evaluate(() => window.hoverLabel()), '', 'Do not overlap the native Accounts tooltip');
    const card = await checkUsageCard(page, avatar, false, language);
    assert.ok(await draft.evaluate(el => el === document.activeElement && document.hasFocus()), 'Do not blur CLI Web');
    await page.screenshot({ path: path.join(output, `project-usage-${language}-${width}.png`) });
    const refresh = card.locator('.studio-usage-refresh');
    await page.evaluate(() => { window.holdUsage = true; });
    await refresh.click();
    assert.equal(await refresh.getAttribute('aria-disabled'), 'true');
    await refresh.evaluate(button => button.click());
    assert.deepEqual(await page.evaluate(() => window.usageReads), [['verified', false], ['verified', true]]);
    assert.equal(await card.locator('.studio-usage-balance strong').textContent(), '$26.75');
    assert.equal(await refresh.getAttribute('aria-busy'), 'true');
    await page.evaluate(() => { window.holdUsage = false; window.finishUsage({ ...window.usage, balance: '$7.55' }); });
    await card.getByText('$7.55').waitFor();
    if (width === 1152) {
      const firstPlan = await card.locator('.studio-usage-plan').first().elementHandle();
      await page.evaluate(() => { window.usage.balance = '$7.55'; });
      await refresh.click();
      assert.ok(await firstPlan.evaluate(node => node.isConnected), 'Identical refresh keeps the same rows');
      await page.evaluate(() => {
        window.usage.balance = '$9.973554';
        window.usage.plans[0].meters[0].max = null;
        window.usage.plans[0].meters[0].text = '—';
        window.usage.plans[0].meters[0].detail = '';
      });
      await refresh.click();
      await card.locator('.studio-usage-precision').waitFor();
      assert.equal(await card.locator('.studio-usage-balance strong').textContent(), '$9.973554');
      assert.equal(await card.locator('.studio-usage-uncapped progress').count(), 0);
      await page.evaluate(() => { window.usage = { unavailable: true }; });
      await refresh.click();
      await card.locator('.studio-usage-warning').waitFor();
      assert.doesNotMatch(await card.innerText(), /7\.55|26\.75/);
      await page.evaluate(() => { window.usage = { balance: '$0.00', plans: [], separateAccount: true, empty: 'Empty' }; });
      await refresh.click();
      await card.getByText('$0.00').waitFor();
      await card.getByText(zh ? '独立 AI 账户余额' : 'Separate AI account balance').waitFor();
      assert.equal(await card.getByRole('progressbar').count(), 0);
    }
    await avatar.click();
    await menu.waitFor();
    assert.equal(await card.count(), 0);
    assert.doesNotMatch(await menu.innerText(), /7\.55|26\.75/);
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'hidden' });
    if (width === 1152) {
      await page.waitForTimeout(400);
      assert.equal(await card.count(), 0, 'Closing the account menu must not reopen the usage card');
    }
    await page.mouse.move(10, 80);
    await avatar.hover(); await card.waitFor();
    await card.locator('.studio-usage-account').click();
    await card.waitFor({ state: 'detached' });
    assert.deepEqual(await page.evaluate(() => window.fixture.commands), ['studio.openAccount']);
    await page.mouse.move(8, 100);
    await page.locator('#prior').focus();
    await page.keyboard.press('Tab');
    assert.ok(await avatar.evaluate(el => el === document.activeElement));
    await card.waitFor();
    await page.keyboard.press('Tab');
    assert.ok(await refresh.evaluate(el => el === document.activeElement));
    await page.keyboard.press('Shift+Tab');
    assert.ok(await avatar.evaluate(el => el === document.activeElement));
    await page.keyboard.press('Tab');
    await page.keyboard.press('Escape');
    assert.ok(await avatar.evaluate(el => el === document.activeElement));
    await card.waitFor({ state: 'detached' });
    if (width === 1152) {
      await avatar.evaluate(el => { el.blur(); el.focus(); });
      await page.waitForTimeout(400);
      assert.equal(await card.count(), 0, 'Restoring focus is not a new hover');
    }
    await page.mouse.move(8, 100);
    await avatar.hover();
    await card.waitFor();
    await push({ ...identity, hasAccount: false, status: 'expired' });
    await card.waitFor({ state: 'detached' });
    assert.ok(await page.evaluate(() => window.hoverLabel()));
    await page.evaluate(() => window.fixture.dispose());
    checks.push(`${language}/${width}: project avatar preview, retained draft focus, refresh, click and expiry`);
  }
  assert.deepEqual(errors, []);
  await writeFile(path.join(output, 'results.json'), JSON.stringify({ checks, races: 'dismissed and replaced snapshots ignored', errors }, null, 2));
  console.log(`${checks.length} account menu UI cases passed; snapshot races passed. Screenshots: ${output}`);
} finally {
  configureLocalization({}, 'en');
  await browser.close();
}
