import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';
import { settingsFixture, settingsThemeCss, selectSettingsOption } from './settings-ui-fixture.mjs';
import { usageCatalog } from './account-usage-fixture.mjs';
import inventory from '../config/capabilities.json' with { type: 'json' };
const { accountBillingSections } = await import('../extensions/studio-workstation/src/services/account-billing.ts');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extension = path.join(root, 'extensions/studio-workstation');
const assets = process.env.STEAMHARNESS_STUDIO_TEST_SETTINGS_ASSETS ?? path.join(extension, 'dist');
const output = path.join(root, '.studio/settings-ui');
await mkdir(output, { recursive: true });
const [js, css, icons, font, chinese] = await Promise.all([
  readFile(path.join(assets, 'account-ui.js'), 'utf8'), readFile(path.join(assets, 'account-ui.css'), 'utf8'),
  readFile(path.join(assets, 'codicons/codicon.css'), 'utf8'), readFile(path.join(assets, 'codicons/codicon.ttf')),
  readFile(path.join(extension, 'l10n/bundle.l10n.zh-cn.json'), 'utf8'),
]);
const iconCss = icons.replace(/url\([^)]+\)/g, `url(data:font/ttf;base64,${font.toString('base64')})`);
const browser = await chromium.launch({ channel: process.env.STEAMHARNESS_UI_BROWSER ?? 'chrome', headless: true });
const page = await browser.newPage();
const errors = [], checks = [], screenshots = [];
page.on('pageerror', error => errors.push(error.message));
await page.route('**/*', route => route.abort());
const send = (type, data) => page.evaluate(message => window.dispatchEvent(new MessageEvent('message', { data: message })), { type, ...data });
const setting = key => page.locator(`[data-setting-input="${key}"]`);
const category = id => page.locator(`#settings-navigation [data-section="${id}"]`);
const last = type => page.evaluate(type => window.messages.filter(message => message.type === type).at(-1), type);
const account = { status: 'authenticated', revision: 1, aiConfigured: true, serverUrl: 'https://server.example.test', expiresAt: '2027-02-12T15:00:00Z', user: { userId: 'user-id', displayName: 'SteamHarness Admin', email: 'admin@steamharness.local' } };
const grantRows = Array.from({ length: 80 }, (_, index) => ({
  id: index.toString(16).padStart(64, '0'), name: index < 3 ? 'Notes' : `Project ${index}`,
  directory: `/projects/${'a'.repeat(160)}/build-${Math.max(index, 1)}/project`,
  capability: ['system', 'account', 'custom', 'background'][index % 4], temporary: index % 4 === 1,
}));

async function checkProjectAccess(language, theme, width) {
  const zh = language === 'zh-cn';
  const grants = page.locator('#settings-grants');
  const manage = grants.getByRole('button', { name: zh ? '管理授权' : 'Manage access' });
  const dialog = grants.getByRole('dialog', { name: zh ? '项目授权' : 'Project access' });
  const search = dialog.getByRole('searchbox');
  const projects = dialog.locator('details:visible');
  const filter = async value => {
    await search.fill(value);
    await search.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  };
  const position = () => page.locator('.settings-radio-choice').first().evaluate(node => node.getBoundingClientRect().top);
  const status = grants.locator('> [role=status]');
  assert.equal(await status.textContent(), zh ? '加载中...' : 'Loading...');
  await send('project-grants', {});
  assert.equal(await status.textContent(), zh ? '无法读取项目授权。' : 'Cannot read project permissions.');
  await grants.getByRole('button', { name: zh ? '重试' : 'Retry' }).click();
  assert.deepEqual(await last('refresh-project-grants'), { type: 'refresh-project-grants' });
  await send('project-grants', { rows: grantRows.slice(0, 1) });
  const top = await position();
  await send('project-grants', { rows: grantRows });
  assert.equal(await status.textContent(), zh ? '始终允许 60 项 · 本次会话 20 项' : '60 always allowed · 20 this session');
  assert.equal(await position(), top, 'Adding grants must not push the permission policy down');
  assert.ok(top < 680, 'The first permission option stays in view');
  assert.equal(await grants.locator('details').count(), 0, 'Do not build the list until opened');
  await manage.click();
  assert.equal(await search.evaluate(input => document.activeElement === input), true);
  assert.equal(await projects.count(), grantRows.length - 1);
  const list = dialog.locator('.settings-grant-list');
  assert.ok(await list.evaluate(node => node.scrollHeight > node.clientHeight && node.scrollWidth <= node.clientWidth));
  await list.evaluate(node => { node.scrollTop = 200; });
  await send('project-grants', { rows: grantRows.slice(0, -1) });
  assert.equal(await list.evaluate(node => node.scrollTop), 200, 'Background updates keep the list position');
  await send('project-grants', { rows: grantRows });
  assert.equal(await search.evaluate(input => document.activeElement === input), true);
  await filter('NOTES');
  assert.equal(await projects.count(), 2, 'Same name in different folders must remain distinguishable');
  await filter('missing');
  assert.equal(await dialog.getByText(zh ? '无匹配结果' : 'No matching results').isVisible(), true);
  await filter(zh ? '项目账号' : 'Project account');
  assert.equal(await projects.first().locator('.grant-capabilities > span:visible').count(), 1);
  assert.equal(await dialog.getByRole('status').textContent(), zh ? '20 / 80' : '20 of 80');
  await filter('build-1/');
  assert.equal(await projects.count(), 1);
  await projects.locator('summary').press('Enter');
  const directory = projects.locator('.grant-directory');
  assert.equal(await directory.textContent(), grantRows[0].directory);
  assert.ok(await directory.evaluate(node => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight + 1));
  assert.equal(await projects.locator('.grant-permission').count(), 2);
  assert.match(await projects.innerText(), zh ? /项目账号 · 本次会话/ : /Project account · This session/);
  await fits();
  if ([1440, 360].includes(width)) {
    await filter('');
    const name = `settings-grants-${language}-${theme}-${width}.png`;
    await page.screenshot({ path: path.join(output, name) }); screenshots.push(name);
    await filter('build-1/');
  }
  const revoke = projects.getByRole('button', { name: zh ? '撤销授权' : 'Revoke access' }).last();
  await revoke.click();
  assert.deepEqual(await last('revoke-project-grant'), { type: 'revoke-project-grant', id: grantRows[1].id });
  await send('project-grants', { rows: grantRows });
  assert.equal(await projects.locator('button').last().isDisabled(), true, 'Refreshing must not resubmit a revoke');
  await send('project-grant-revoke-failed', { id: grantRows[1].id });
  await revoke.click();
  await send('project-grants', { rows: grantRows.filter((_, index) => index !== 1) });
  assert.equal(await search.inputValue(), 'build-1/');
  assert.equal(await projects.locator('button:visible').count(), 1, 'Keep the expanded project and remaining grant');
  await filter(zh ? '自定义模型' : 'Custom models');
  assert.equal(await projects.count(), 20);
  await dialog.locator('summary:visible').first().press('Escape');
  assert.equal(await manage.evaluate(el => document.activeElement === el), true);
  await manage.click();
  assert.equal(await search.inputValue(), '');
  await send('project-grants-reset', {});
  assert.equal(await dialog.isVisible(), false, 'A new account never sees the previous list');
  await send('project-grants', { rows: grantRows.slice(0, 1) });
  await manage.click();
  assert.equal(await projects.getAttribute('open'), '', 'A single project opens directly to the permission controls');
  await revoke.click();
  await send('project-grants', { rows: [] });
  assert.equal(await dialog.isVisible(), false);
  assert.equal(await manage.isVisible(), false);
  assert.equal(await status.textContent(), zh ? '暂无已授权的项目。' : 'No project permissions granted.');
}
async function checkBilling(language, theme, width, provider) {
  const zh = language === 'zh-cn';
  const root = page.locator('#billing-sections');
  const catalog = { ...usageCatalog(language), checkoutEnabled: false, sources: [{ balanceAvailable: true }] };
  const names = zh ? ['双模型月包', 'DeepSeek 轻量额度包', ''] : ['Two-model subscription', 'DeepSeek starter', ''];
  const orders = { orderCount: 18, paymentCount: 15, recent: names.map((name, index) => ({
    name, kind: ['subscription', 'pack', 'balance_recharge'][index], currency: 'CNY',
    amountCents: [3000, 500, 2500][index], status: ['pending', 'completed', 'expired'][index], createdAt: '2026-12-01T10:25:00Z',
  })) };
  const summary = { totalRequests: 352, totalTokens: 1234567, totalActualCostUsd: 6.53 };
  const update = async () => send('account-sections', { states: [{ ...provider, sections:
    accountBillingSections({ catalog, summary, orders, failures: [], stale: false }, zh) }] });
  if (theme === 'light' && [360, 1440].includes(width)) {
    const reveal = id => send('settings-navigate', { state: { section: 'account', reveal: id } });
    const assertRevealed = async id => {
      const offset = await root.locator('[data-section="' + id + '"]').evaluate(card => {
        const pane = card.closest('#settings-main').getBoundingClientRect();
        return (card.querySelector('h3').getBoundingClientRect().top - pane.top) / pane.height;
      });
      assert.ok(offset >= 0 && offset < 0.9, `The ${id} heading is in view after opening its notification`);
    };
    await send('account-sections', { states: [{ ...provider, loading: true, updatedAt: undefined, sections: [] }] });
    await reveal('orders');
    await update();
    await assertRevealed('orders');
    await reveal('plans');
    await assertRevealed('plans');
    await reveal('overview');
    await assertRevealed('overview');
    assert.equal(await page.evaluate(() => window.savedState.reveal), undefined);
    const main = page.locator('#settings-main');
    await main.evaluate(node => { node.scrollTop = 0; });
    await update();
    assert.equal(await main.evaluate(node => node.scrollTop), 0, 'A background refresh does not scroll back to the receipt');
  } else {
    await update();
  }
  const topUp = root.getByRole('button', { name: zh ? '充值' : 'Top up', exact: true });
  assert.ok(await topUp.isVisible() && await topUp.isDisabled());
  assert.ok(await root.getByText(zh ? '当前服务暂未开放充值。' : 'Top-ups are unavailable on this server.').isVisible());
  assert.equal(await root.getByRole('button', { name: zh ? '选购套餐' : 'Browse plans' }).count(), 0);
  assert.equal(await root.getByRole('progressbar').count(), 4);
  assert.match(await root.innerText(), /\$8\.75/);
  assert.ok(await root.getByText(zh ? '显示最近 3 笔，共 18 笔' : 'Showing the latest 3 of 18').isVisible());
  assert.equal(await root.getByRole('listitem').count(), 3);
  await fits();
  if (theme !== 'contrast' && [1440, 360].includes(width)) {
    await page.locator('#settings-main').evaluate(node => { node.scrollTop = 0; });
    const name = `billing-${language}-${theme}-${width}.png`;
    await page.screenshot({ path: path.join(output, name) }); screenshots.push(name);
  }
  const long = 'long-name-'.repeat(15);
  orders.recent[0].name = long;
  catalog.entitlements[0].product.name = long;
  catalog.checkoutEnabled = true;
  await update();
  assert.equal(await root.locator('.order-description strong').first().getAttribute('title'), long);
  assert.ok(await root.locator('li, li *, [data-kind], .metrics, .section-heading').evaluateAll(nodes =>
    nodes.every(node => node.scrollWidth <= node.clientWidth + 1 && node.scrollHeight <= node.clientHeight + 1)), 'Keep the entire order readable');
  await root.getByRole('button', { name: zh ? '查看全部订单' : 'View all orders' }).click();
  assert.equal((await last('section-action')).action, 'orders');
  await topUp.click();
  assert.equal((await last('section-action')).action, 'balance');
  orders.recent = []; orders.orderCount = 0; catalog.entitlements = [];
  await update();
  assert.ok(await root.getByText(zh ? '暂无订单。' : 'No orders yet.').isVisible());
  assert.ok(await root.getByText(zh ? '暂无生效中的套餐。' : 'No active plans.').isVisible());
  assert.equal(await root.locator('.billing-summary').count(), 0);
}

async function fits() {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'Settings must fit the editor width');
  const overflow = await page.evaluate(() => [...document.querySelectorAll('button,input,select,h1,h2,.setting-label')].filter(node => node.getClientRects().length).filter(node => {
    const box = node.getBoundingClientRect(); return box.left < -1 || box.right > innerWidth + 1 || node.scrollWidth > node.clientWidth + 2;
  }).map(node => node.outerHTML.slice(0, 160)));
  assert.deepEqual(overflow, [], 'Controls and labels must fit');
}

try {
  assert.deepEqual(inventory.projectAccess, { groupBy: ['name', 'directory'], searchableDialog: true, revokeIndividual: true });
  for (const language of ['en', 'zh-cn']) {
    for (const theme of ['light', 'dark', 'contrast']) {
      for (const width of theme === 'contrast' ? [701, 700, 640] : [1440, 960, 640, 360, 280]) {
        await page.goto('about:blank'); await page.setViewportSize({ width, height: 1000 });
        const bundle = language === 'en' ? {} : JSON.parse(chinese);
        await page.setContent(`<!doctype html><html lang="${language}"><head><meta charset="utf-8"><style>${settingsThemeCss(theme)}\n${iconCss}\n${css}</style></head><body data-platform="true"><main id="account-app"></main><script id="studio-localization" type="application/json">${JSON.stringify({ locale: language, bundle }).replace(/</g, '\\u003c')}</script></body></html>`);
        await page.evaluate(() => { window.messages = []; window.acquireVsCodeApi = () => ({ postMessage: message => window.messages.push(message), setState: state => { window.savedState = state; } }); });
        await page.addScriptTag({ content: js });
        let state = { ...settingsFixture(language, [], 'user', true), projectGrantsAvailable: true, sidebar: { items: [], canAdd: true },
          desktopNotificationStatus: { platform: 'macos', permission: 'unknown', appName: 'SteamHarness Dev' } };
        await send('settings', { state });
        await send('account', { state: { status: 'signed-out', serverUrl: account.serverUrl, revision: 0 } });
        await send('settings-navigate', { state: { section: 'general' } });
        assert.equal(await category('general').getAttribute('aria-current'), 'page');
        assert.deepEqual(await page.locator('#settings-navigation button').evaluateAll(buttons => buttons.map(button => button.dataset.section)),
          ['account', 'general', 'editor', 'sidebar', 'models', 'permissions', 'notifications', 'about']);
        assert.equal(await last('settings-previews'), undefined);
        await category('editor').click();
        const panel = page.locator('#settings-editor > #settings-previews');
        assert.equal(await panel.locator('h2').innerText(), language === 'en' ? 'File previews' : '文件预览');
        assert.doesNotMatch(await panel.locator('.setting-row').first().innerText(), /LaTeX/);
        const reply = async result => send('settings-previews-result', { requestId: (await last('settings-previews')).requestId, result });
        assert.equal((await last('settings-previews')).action, 'list');
        await reply({ items: [] });
        assert.equal(await panel.getByRole('status').innerText(), language === 'en' ? 'No professional previews configured.' : '暂无已配置的专业预览。');
        await panel.getByRole('button').click();
        const vsix = { extensionId: 'steamharness.visio-preview', title: language === 'en' ? 'SteamHarness Visio Preview' : 'SteamHarness Visio 预览', formats: ['.vsdx'], entryId: 'entry-a', releaseId: 'release-b', version: '0.1.0', size: 1543361 };
        const installed = { ...vsix, title: 'SteamHarness CAD', extensionId: 'steamharness.cad-preview', formats: ['.dxf'], installed: '0.1.0', size: 206315 };
        await reply({ items: [vsix, installed, { ...vsix, title: 'SteamHarness MATLAB', extensionId: 'steamharness.matlab-preview', formats: ['.mat'], installed: '0.2.0', size: 226293 },
          { ...vsix, title: 'SteamHarness LaTeX', extensionId: 'steamharness.latex-preview', formats: ['.tex', '.latex'], size: 24 * 1024 ** 2 }] });
        assert.match(await panel.innerText(), /\.tex · \.latex.*24\.0 MB/);
        if (await panel.evaluate(group => group.clientWidth >= 540)) {
          assert.ok(await panel.locator('.setting-copy').evaluateAll(copies => copies.every(copy => {
            const text = copy.getBoundingClientRect(), controls = copy.nextElementSibling.getBoundingClientRect();
            return controls.left >= text.right && controls.top < text.bottom && controls.bottom > text.top;
          })), 'Preview actions stay beside their descriptions when space permits');
        }
        await fits();
        if (width === 1440 && theme !== 'contrast') {
          const name = `previews-${language}-${theme}.png`;
          await panel.scrollIntoViewIfNeeded();
          await page.screenshot({ path: path.join(output, name), fullPage: true }); screenshots.push(name);
        }
        await panel.locator('.setting-controls button').first().click();
        assert.equal((await last('settings-previews')).action, 'preview');
        assert.equal((await last('settings-previews')).releaseId, vsix.releaseId);
        await reply({ items: [installed], error: 'offline' });
        assert.equal(await panel.getByRole('status').innerText(), 'offline');
        await panel.locator('.setting-controls button').click();
        assert.equal((await last('settings-previews')).action, 'uninstall');
        assert.equal((await last('settings-previews')).extensionId, installed.extensionId);
        const latex = { ...vsix, title: language === 'en' ? 'LaTeX Preview' : 'LaTeX 预览', extensionId: 'steamharness.latex-preview',
          formats: ['.tex', '.latex'], size: 66676693, installed: '0.1.0', version: '0.2.0', updateAvailable: true };
        await reply({ items: [latex, installed] });
        const previewRow = panel.locator('.setting-row').filter({ hasText: latex.title });
        await previewRow.getByRole('button', { name: language === 'en' ? 'Update to 0.2.0' : '更新至 0.2.0' }).click();
        const requestId = (await last('settings-previews')).requestId;
        const label = language === 'en' ? 'Downloading preview 61%' : '正在下载预览插件 61%';
        await send('settings-previews-progress', { requestId, label });
        await send('settings-previews-progress', { requestId: requestId - 1, label: 'stale' });
        assert.equal(await previewRow.getByRole('status').innerText(), label);
        assert.ok(await previewRow.getByRole('button').first().isDisabled());
        await fits();
        if (width === 1440 && theme !== 'contrast') {
          await panel.screenshot({ path: path.join(output, `preview-updating-${language}-${theme}.png`) });
        }
        await reply({ items: [{ ...latex, installed: latex.version, loadedVersion: latex.installed, updateAvailable: false }, installed] });
        assert.equal(await previewRow.getByRole('button').count(), 1);
        assert.match(await previewRow.innerText(), /v0\.1\.0.*v0\.2\.0/);
        await fits();
        if (width === 1440 && theme !== 'contrast') {
          await panel.screenshot({ path: path.join(output, `preview-reload-${language}-${theme}.png`) });
        }
        assert.equal(await category('notifications').textContent(), language === 'en' ? 'Notifications' : '通知');
        await category('notifications').click();
        assert.equal(await page.locator('#settings-notification-status').textContent(), language === 'en' ? 'Check permission in system settings' : '授权状态需在系统设置中确认');
        for (const [permission, en, zh] of [['granted', 'System notifications allowed', '已允许系统通知'], ['denied', 'System notifications blocked', '系统通知已被禁止'], ['not-determined', 'Notification permission not requested', '尚未请求系统通知权限']]) {
          await send('settings', { state: { ...state, desktopNotificationStatus: { ...state.desktopNotificationStatus, permission } } });
          assert.equal(await page.locator('#settings-notification-status').textContent(), language === 'en' ? en : zh);
        }
        const desktop = setting('studio.notifications.desktop'), workbench = setting('studio.notifications.workbench');
        await desktop.uncheck();
        assert.deepEqual(await last('settings-update'), { type: 'settings-update', key: 'studio.notifications.desktop', value: false, reset: false, target: 'user' });
        assert.equal(await workbench.isChecked(), true);
        await page.locator('[data-settings-action="notification-settings"]').click();
        assert.deepEqual(await last('settings-action'), { type: 'settings-action', action: 'notification-settings' });
        await fits();
        await category('general').click();
        if (width > 700) {
          const modelDivider = await category('models').evaluate(button => {
            const previous = button.previousElementSibling.getBoundingClientRect();
            const divider = getComputedStyle(button, '::before');
            return { gap: button.getBoundingClientRect().top - previous.bottom, border: divider.borderTopWidth, borderColor: divider.borderTopColor };
          });
          assert.ok(modelDivider.gap >= 16, 'The wide sidebar separates the Models category');
          assert.equal(modelDivider.border, '1px'); assert.notEqual(modelDivider.borderColor, 'rgba(0, 0, 0, 0)');
          if (theme === 'contrast') {
            await category('models').click();
            const borders = await category('models').evaluate(button => {
              const style = getComputedStyle(button);
              return [style.borderTopColor, style.borderRightColor, style.borderBottomColor, style.borderLeftColor];
            });
            assert.deepEqual(borders, Array(4).fill('rgb(243, 133, 24)'), 'The category divider never covers the high-contrast selection border');
            await category('general').click();
          }
        } else {
          const provider = { id: 'system-ai', title: language === 'en' ? 'System AI' : '系统 AI', icon: 'sparkle' };
          await send('settings', { state: { ...state, remoteAccess: true, providers: [provider] } });
          const navigation = page.locator('#settings-navigation');
          const layout = () => navigation.locator('button').evaluateAll(buttons => buttons.map(button => {
            const { left, right, top, height } = button.getBoundingClientRect();
            return { section: button.dataset.section, left, top, height, radius: getComputedStyle(button).borderRadius,
              start: button.firstElementChild.getBoundingClientRect().left - left, end: right - button.lastElementChild.getBoundingClientRect().right };
          }));
          const tabs = await layout();
          await category('models').click();
          assert.equal(await category('models').getAttribute('aria-current'), 'page');
          assert.deepEqual(await layout(), tabs, 'Selecting Models does not change the tab layout');
          await category('models').press('ArrowRight');
          assert.equal(await category('permissions').getAttribute('aria-current'), 'page');
          assert.equal(await category('permissions').evaluate(button => button === document.activeElement), true);
          await category('permissions').press('ArrowLeft');
          assert.equal(await category('models').getAttribute('aria-current'), 'page');
          for (const [index, tab] of tabs.entries()) {
            const previous = tabs[index - 1];
            if (previous && tab.left > previous.left) assert.equal(tab.top, previous.top, `${tab.section} aligns with other tabs on its row`);
            assert.equal(tab.height, tabs[0].height, `${tab.section} uses the standard compact height`);
            assert.equal(tab.radius, tabs[0].radius, `${tab.section} uses the standard compact corners`);
          }
          assert.ok(tabs.every(tab => Math.abs(tab.start - tab.end) <= 1), 'A wrapped row does not stretch its tabs');
          if (language === 'zh-cn' && theme === 'dark' && width === 640) {
            const name = 'settings-navigation-zh-cn-dark-640.png';
            await navigation.screenshot({ path: path.join(output, name) }); screenshots.push(name);
          }
          await send('settings', { state });
          await category('general').click();
        }
        const browserKey = 'studio.browser.linkTarget', browserChoice = setting(browserKey);
        assert.match(await browserChoice.innerText(), language === 'en' ? /Built-in browser/ : /内置浏览器/);
        await selectSettingsOption(page, browserChoice, 'external');
        assert.deepEqual(await last('settings-update'), { type: 'settings-update', key: browserKey, value: 'external', reset: false, target: 'user' });
        state = { ...state, items: state.items.map(item => item.key === browserKey ? { ...item, value: 'external', configured: true } : item) };
        await send('settings-saved', { key: browserKey, target: 'user', state });
        assert.match(await browserChoice.innerText(), language === 'en' ? /System default browser/ : /系统默认浏览器/);
        await selectSettingsOption(page, browserChoice, 'internal');
        assert.equal((await last('settings-update')).value, 'internal');
        state = { ...state, items: state.items.map(item => item.key === browserKey ? { ...item, value: 'internal', configured: false } : item) };
        await send('settings-saved', { key: browserKey, target: 'user', state });
        await fits();
        assert.equal(await page.locator('#settings-general select, #settings-editor select, #settings-scope select').count(), 0, 'General and editor settings must use page menus, including language and scope');
        await selectSettingsOption(page, setting('workbench.colorTheme'), 'Light');
        assert.equal((await last('settings-update')).value, 'Light');
        await send('settings-saved', { key: 'workbench.colorTheme', target: 'user' });
        const languageChoice = page.locator('#settings-language-choice');
        assert.equal(await page.locator('#settings-language-current').textContent(), language === 'en'
          ? 'Current display language: English. Changes take effect after restarting Studio.'
          : '当前显示语言：简体中文。切换语言需重启 Studio 后生效。');
        assert.equal(await page.locator('#settings-language-pending').isVisible(), false);
        await languageChoice.click();
        const menu = page.locator('.settings-dropdown-menu:popover-open');
        assert.deepEqual(await menu.locator('[role="option"]').evaluateAll(nodes => nodes.map(node => node.dataset.value)), ['system', 'zh-cn', 'en']);
        assert.deepEqual(await menu.locator('[role="option"] > span:last-child').allTextContents(), [language === 'en' ? 'Follow system' : '跟随系统', '简体中文', 'English']);
        const menuBounds = await menu.boundingBox();
        assert.ok(menuBounds.x >= 0 && menuBounds.x + menuBounds.width <= width + 1);
        assert.ok(menuBounds.y >= 0 && menuBounds.y + menuBounds.height <= 1001);
        await languageChoice.press('Escape');
        await selectSettingsOption(page, languageChoice, 'zh-cn');
        assert.equal((await last('settings-language')).value, 'zh-cn');
        assert.equal(await languageChoice.isDisabled(), true);
        await send('settings', { state });
        assert.equal(await languageChoice.evaluate(node => node.value), 'zh-cn', 'A settings refresh cannot overwrite the pending language');
        await send('settings-language-result', { value: 'system' });
        assert.equal(await languageChoice.evaluate(node => node.value), 'system', 'Canceling restart restores the saved mode');
        await selectSettingsOption(page, languageChoice, 'en');
        await send('settings-language-result', { value: 'system', message: 'Fixture locale failure' });
        assert.equal(await page.locator('#settings-language-error').textContent(), 'Fixture locale failure');
        assert.equal(await languageChoice.isEnabled(), true);
        await selectSettingsOption(page, languageChoice, 'zh-cn');
        await send('settings-language-result', { value: 'zh-cn' });
        assert.equal(await page.locator('#settings-language-error').isVisible(), false);
        assert.equal(await page.locator('#settings-language-pending').isVisible(), language === 'en');
        await fits();
        if (language === 'en' && width === 1440) {
          const name = `settings-${language}-${theme}-pending-language.png`;
          await page.screenshot({ path: path.join(output, name), fullPage: true }); screenshots.push(name);
        }
        await page.locator('[data-language-reset]').click();
        assert.equal((await last('settings-language')).value, 'system');
        await send('settings-language-result', { value: 'system' });
        await setting('studio.recentProjects.limit').fill('22');
        assert.equal((await last('settings-update')).key, 'workbench.colorTheme', 'Text/number controls save on confirmation');
        await setting('studio.recentProjects.limit').press('Enter');
        assert.equal((await last('settings-update')).value, 22);
        await send('settings-saved', { key: 'studio.recentProjects.limit', target: 'user' });
        await setting('studio.terminal.name').fill('Draft terminal');
        await send('settings', { state });
        assert.equal(await setting('studio.terminal.name').inputValue(), 'Draft terminal');
        assert.equal(await setting('studio.terminal.name').evaluate(node => document.activeElement === node), true);
        await category('editor').click();
        await send('settings-saved', { key: 'studio.terminal.name', target: 'user' });
        await setting('editor.fontSize').fill('18'); await setting('editor.fontSize').press('Enter');
        assert.equal((await last('settings-update')).target, 'user');
        await send('settings-error', { key: 'editor.fontSize', target: 'user', message: 'Fixture write failure' });
        assert.equal(await setting('editor.fontSize').getAttribute('aria-invalid'), 'true');
        assert.equal(await setting('editor.fontSize').inputValue(), '18');
        await setting('editor.fontSize').fill('20'); await setting('editor.fontSize').press('Enter');
        await send('settings-saved', { key: 'editor.fontSize', target: 'user' });
        assert.equal(await setting('editor.fontSize').getAttribute('aria-invalid'), 'false');
        await page.locator('[data-reset="editor.fontSize"]').click();
        assert.equal((await last('settings-update')).reset, true);
        await send('settings-saved', { key: 'editor.fontSize', target: 'user' });
        await selectSettingsOption(page, setting('editor.wordWrap'), 'bounded');
        await selectSettingsOption(page, page.locator('#settings-target'), 'workspace');
        assert.equal((await last('settings-target')).target, 'workspace');
        state = { ...state, target: 'workspace' }; await send('settings', { state });
        await selectSettingsOption(page, setting('editor.wordWrap'), 'on');
        assert.equal((await last('settings-update')).target, 'workspace');
        await send('settings-saved', { key: 'editor.wordWrap', target: 'user' });
        assert.equal(await setting('editor.wordWrap').isDisabled(), true, 'A user save cannot acknowledge a pending workspace save');
        await send('settings-saved', { key: 'editor.wordWrap', target: 'workspace' });
        assert.equal(await setting('editor.wordWrap').isDisabled(), false);
        await fits();
        await category('permissions').click();
        const permissionKey = 'studio.agent.permissionPolicy';
        const permissions = page.locator('#settings-permissions');
        const radios = permissions.locator('input[type="radio"]');
        const radio = value => permissions.locator(`input[type="radio"][value="${value}"]`);
        assert.equal(await permissions.isVisible(), true);
        await checkProjectAccess(language, theme, width);
        assert.equal(await page.locator('#settings-title').textContent(), language === 'en' ? 'Permissions' : '权限');
        assert.equal(await page.locator('#settings-scope').isVisible(), false);
        assert.equal(await radios.count(), 3);
        assert.equal(await permissions.getByText(language === 'en'
          ? 'Sensitive permissions, including the use of saved credentials, require approval.'
          : '使用已保存的凭据等敏感权限需授权。').isVisible(), true);
        assert.equal(await permissions.locator('.settings-radio-choice').evaluateAll(choices => choices.every(choice => {
          const input = choice.querySelector('input').getBoundingClientRect(), copy = choice.querySelector('.settings-radio-copy').getBoundingClientRect();
          return copy.left > input.right && Math.abs(copy.top - input.top) < 6;
        })), true, 'Radio controls align beside their wrapping labels at every width');
        assert.equal(await radio('auto').isChecked(), true);
        await radio('auto').focus(); await radio('auto').press('ArrowUp');
        assert.deepEqual(await last('settings-update'), { type: 'settings-update', key: permissionKey, value: 'workspace', reset: false, target: 'user' });
        assert.equal(await radio('workspace').isChecked(), true);
        assert.equal(await radio('workspace').isDisabled(), true);
        await send('settings', { state });
        assert.equal(await radio('workspace').isChecked(), true, 'Refresh preserves a pending permission change');
        await send('settings-error', { key: permissionKey, target: 'user', message: 'Fixture permission failure' });
        assert.equal(await radio('workspace').getAttribute('aria-invalid'), 'true');
        assert.equal(await radio('workspace').isEnabled(), true);
        await radio('read-only').check();
        state = { ...state, items: state.items.map(item => item.key === permissionKey ? { ...item, value: 'read-only', configured: true } : item) };
        await send('settings', { state }); await send('settings-saved', { key: permissionKey, target: 'user' });
        assert.equal(await radio('read-only').getAttribute('aria-invalid'), 'false');
        assert.equal(await radio('read-only').isChecked(), true);
        await page.locator(`[data-reset="${permissionKey}"]`).click();
        assert.equal((await last('settings-update')).reset, true);
        assert.equal((await last('settings-update')).target, 'user');
        state = { ...state, items: state.items.map(item => item.key === permissionKey ? { ...item, value: 'auto', configured: false } : item) };
        await send('settings', { state }); await send('settings-saved', { key: permissionKey, target: 'user' });
        assert.equal(await radio('auto').isChecked(), true);
        await fits();
        if ([1440, 360].includes(width)) {
          const name = `settings-permissions-${language}-${theme}-${width}.png`;
          await page.screenshot({ path: path.join(output, name), fullPage: true }); screenshots.push(name);
        }
        await page.locator('#settings-search').fill(permissionKey);
        assert.equal(await page.locator('#settings-grants').isVisible(), false, 'Unrelated results exclude project access');
        assert.equal(await page.locator('#settings-search').evaluate(el=>getComputedStyle(el).outlineStyle),'none');
        assert.equal(await permissions.isVisible(), true); assert.equal(await page.locator('#settings-editor').isVisible(), false);
        await page.locator('#settings-search').fill(state.items.find(item => item.key === permissionKey).options.find(option => option.value === 'read-only').label);
        assert.equal(await permissions.isVisible(), true, 'Permission option labels are searchable');
        await page.locator('#settings-search').fill('editor.fontSize');
        assert.equal(await permissions.isVisible(), false);
        assert.equal(await setting('editor.fontSize').isVisible(), true); assert.equal(await setting('editor.tabSize').isVisible(), false);
        await page.locator('#settings-search').fill('no-such-setting');
        assert.equal(await page.locator('#settings-no-results').isVisible(), true);
        await page.locator('#settings-search').press('Escape');
        await send('account', { state: account }); await category('account').click();
        for (const [id, value] of [['settings-account-name', account.user.displayName], ['settings-account-label', account.user.email]]) {
          const node = page.locator(`#${id}`);
          assert.equal(await node.getAttribute('title'), value);
          if (await node.isVisible()) {
            if (width === 1440) { assert.equal(await node.evaluate(node => node.scrollWidth <= node.clientWidth), true, 'The standard account name and email fit the desktop sidebar'); }
            assert.equal(await node.evaluate(node => node.getBoundingClientRect().height <= parseFloat(getComputedStyle(node).lineHeight) + 1), true, 'Sidebar identity stays on one line');
            assert.equal(await node.evaluate(node => {
              const selection = window.getSelection(), range = document.createRange(); range.selectNodeContents(node);
              selection.removeAllRanges(); selection.addRange(range); const value = selection.toString(); selection.removeAllRanges(); return value;
            }), value, 'Truncated identity remains fully selectable without the system clipboard');
          }
        }
        assert.equal(await page.locator('#profile').isVisible(), true);
        assert.equal(await page.locator('#account-status').isVisible(), false);
        assert.equal(await page.locator('#profile-expiry, #profile-remaining, .account-session').count(), 0);
        assert.ok(await page.locator('#manage-sessions').isVisible());
        assert.ok(await page.locator('#verify-login').isVisible());
        assert.equal(await page.locator('#profile-server, #profile-transport, #account-server, [data-copy="serverUrl"]').count(), 0);
        assert.ok(!(await page.locator('#settings-account').innerText()).includes(account.serverUrl));
        await page.locator('[data-copy="userId"]').click(); assert.equal((await last('copy')).field, 'userId');
        await fits();
        await category('about').click();
        assert.equal(await page.locator('#settings-studio-version').textContent(), '0.1.0');
        const updatePanel = page.locator('#settings-studio-update');
        assert.equal((await last('settings-update-watch')).active, true);
        assert.equal(await updatePanel.isVisible(), false, 'About stays version-only until a native updater publishes state');
        if (theme !== 'contrast' && [280, 1440].includes(width)) {
          const action = page.locator('#settings-studio-update-action');
          const status = page.locator('#settings-studio-update-status');
          const progress = page.locator('#settings-studio-update-progress');
          const percent = page.locator('#settings-studio-update-percent');
          const label = (en, zh) => language === 'en' ? en : zh;
          const check = { action: { id: 'check', label: label('Check for updates', '检查更新') } };
          await send('settings-update', { state: check });
          assert.equal(await updatePanel.isVisible(), true);
          await action.click();
          assert.equal((await last('settings-update-action')).action, 'check');
          assert.equal(await action.isDisabled(), true);
          await send('settings-update-action-completed', { completed: false });
          assert.equal(await action.isEnabled(), true);
          assert.equal(await status.textContent(), label('Update failed. Try again.', '更新失败，请重试。'));
          await action.click();
          await send('settings-update', { state: { status: label('Checking for updates…', '正在检查更新…') } });
          await send('settings-update-action-completed', { completed: true });
          assert.equal(await action.isVisible(), false);
          assert.equal(await status.textContent(), label('Checking for updates…', '正在检查更新…'));
          await send('settings-update', { state: { status: label('Downloading update…', '正在下载更新…'), progress: 50 } });
          assert.equal(await progress.isVisible(), true);
          assert.equal(await progress.getAttribute('aria-label'), label('Update progress', '更新进度'));
          assert.equal(await progress.getAttribute('value'), '50');
          assert.equal(await percent.textContent(), '50%');
          await fits();
          const preparing = label('Preparing installation…', '正在准备安装…');
          await send('settings-update', { state: { status: preparing, progress: null } });
          assert.equal(await status.textContent(), preparing);
          assert.equal(await progress.isVisible(), true);
          assert.equal(await progress.getAttribute('value'), null);
          assert.equal(await progress.evaluate(bar => getComputedStyle(bar).appearance), 'auto');
          assert.equal(await percent.isVisible(), false);
          await send('settings-update', { state: { status: preparing, progress: 35 } });
          assert.equal(await progress.getAttribute('value'), '35');
          assert.equal(await percent.textContent(), '35%');
          await fits();
          await send('settings-update', { state: { action: { id: 'restart', label: label('Restart to install (v0.1.4)', '重启并安装 (v0.1.4)') } } });
          assert.equal(await progress.isVisible(), false);
          await fits();
          await action.click();
          assert.equal((await last('settings-update-action')).action, 'restart');
          await category('general').click();
          assert.equal((await last('settings-update-watch')).active, false);
          await send('settings-update-action-completed', { completed: true });
          await category('about').click();
          assert.equal((await last('settings-update-watch')).active, true);
        }
        assert.equal(await page.locator('#settings-core-version').textContent(), '0.2.7');
        assert.equal(await page.locator('#settings-cli-version').textContent(), '0.2.8');
        assert.equal(await page.locator('#settings-vscode-version').textContent(), '1.141.0');
        assert.equal(await page.locator('#settings-vscode-version').locator('xpath=preceding-sibling::dt[1]').textContent(), language === 'en' ? 'VS Code engine version' : 'VS Code 内核版本');
        const logo = page.locator('#settings-studio-logo');
        assert.equal(await logo.isVisible(), true);
        assert.equal(await logo.getAttribute('src'), state.studioLogo);
        await logo.evaluate(image => image.decode());
        await page.locator('[data-settings-action="documentation"]').click(); assert.equal((await last('settings-action')).action, 'documentation');
        await fits();
        const billing = { id: 'system-ai', title: language === 'en' ? 'System AI' : '系统 AI', icon: 'sparkle' };
        await send('settings', {state: {...state, providers: [billing]}});
        await send('account', {state: { ...account, status: 'checking', aiConfigured: false }});
        await send('settings-navigate', {state:{ section: 'provider:system-ai' }});
        const placeholders = page.locator('#billing-sections .billing-placeholder');
        assert.equal(await placeholders.count(), 4, 'Reserve the whole account layout while verifying the saved profile');
        assert.equal(await page.locator('#billing-sections [data-section-action]').count(), 0);
        assert.ok(await page.locator('#account-status').isHidden());
        const profileTop = await page.locator('#profile').evaluate(node => node.offsetTop);
        await send('account', {state: account});
        assert.equal(await page.locator('#profile').evaluate(node => node.offsetTop), profileTop);
        assert.equal(await page.locator('#billing-status').isVisible(), false, 'Connected accounts never show a temporary loading card');
        const billingRefresh = page.locator('#billing-sections .section-heading .icon-button');
        assert.ok(await billingRefresh.isVisible(), 'Show the real billing header even before the first section snapshot');
        await send('account-sections', { states: [{ ...billing, loading: true, failed: false, sections: [] }] });
        assert.equal(await billingRefresh.isDisabled(), true);
        assert.equal(await billingRefresh.getAttribute('aria-busy'), 'true');
        assert.doesNotMatch(await page.locator('#settings-account').innerText(), /Loading|加载中/);
        assert.equal(await placeholders.count(), 4);
        assert.equal(await page.locator('#billing-sections .metric-value').count(), 0, 'Never invent a zero balance');
        await fits();
        if (language === 'zh-cn' && theme === 'dark' && width === 1440) {
          await page.screenshot({ path: path.join(output, 'account-pending.png') });
        }
        const headingTop = await billingRefresh.evaluate(button => button.offsetTop);
        const currentBilling = { ...billing, updatedAt: '2026-12-23T09:00:00Z', loading: false, failed: false, sections: [
          { id: 'overview', title: 'Balance', metrics: [{ label: 'Balance', value: '$12.45' }] },
          { id: 'orders', title: 'Orders', actions: [{ id: 'orders', label: 'Browse orders' }] },
        ] };
        await send('account-sections', { states: [{ ...billing, loading: true, failed: false, sections: [currentBilling.sections[0]] }] });
        assert.equal(await placeholders.count(), 3, 'A balance can be shown before order history');
        const earlyBalance = await page.locator('#billing-sections .metric-value').elementHandle();
        await send('account-sections', { states: [currentBilling] });
        assert.ok(await earlyBalance.evaluate(node => node.isConnected), 'Do not redraw a settled balance');
        assert.equal(await placeholders.count(), 0);
        assert.equal(await billingRefresh.evaluate(button => button.offsetTop), headingTop);
        assert.equal(await category('provider:system-ai').count(), 0);
        assert.equal(await category('account').getAttribute('aria-current'), 'page');
        assert.equal(await page.locator('#settings-account .metric-value').textContent(), '$12.45');
        assert.equal(await page.locator('#billing-account').count(), 0);
        await page.getByRole('button', {name:'Browse orders'}).click();
        assert.deepEqual(await last('section-action'), { type: 'section-action', providerId: 'system-ai', action: 'orders' });
        const ordersButton = page.getByRole('button', { name: 'Browse orders' });
        await ordersButton.focus();
        const accountScroll = await page.locator('#settings-main').evaluate(el => el.scrollTop);
        const previousMetric = await page.locator('#settings-account .metric-value').elementHandle();
        const beforeBilling = await previousMetric.evaluate(el => el.getBoundingClientRect().top);
        await send('account', { state: { ...account, status: 'checking' } });
        assert.equal(await page.locator('#verify-login').getAttribute('aria-busy'), 'true');
        assert.equal(await previousMetric.evaluate(el => el.getBoundingClientRect().top), beforeBilling);
        await send('account', { state: account });
        await send('account-sections', { states: [{ ...currentBilling, loading: true }] });
        assert.equal(await placeholders.count(), 0);
        assert.ok(await previousMetric.evaluate(el => el.isConnected));
        assert.equal(await previousMetric.evaluate(el => el.getBoundingClientRect().top), beforeBilling);
        assert.ok(await ordersButton.evaluate(el => el === document.activeElement));
        await send('account-sections', { states: [{ ...currentBilling, updatedAt: '2026-12-23T19:36:00Z', sections: [
          { id: 'overview', title: 'Balance', metrics: [{ label: 'Balance', value: '$13.45' }] },
          { id: 'orders', title: 'Orders', actions: [{ id: 'orders', label: 'Browse orders' }], message: 'New order' },
        ] }] });
        assert.equal(await page.locator('#settings-account .metric-value').textContent(), '$13.45');
        assert.ok(await ordersButton.evaluate(el => el === document.activeElement), 'An order update keeps keyboard focus');
        assert.equal(await page.locator('#settings-main').evaluate(el => el.scrollTop), accountScroll);
        await checkBilling(language, theme, width, currentBilling);
        await send('account', {state:{ ...account, aiConfigured: false, user: undefined, status:'signed-out' }});
        assert.equal(await page.locator('#billing-sections .metric-value').count(), 0);
        assert.equal(await page.locator('#billing-account').count(), 0);
        const provider = { id: 'plugin', title: language === 'en' ? 'Plugin Information' : '扩展信息', icon: 'sparkle' };
        state = { ...state, providers: [provider] }; await send('settings', { state });
        await send('account-sections', { states: [{ ...provider, loading: false, failed: false, sections: [{ id: 'details', title: 'Details', metrics: [{ label: 'Requests', value: '42' }] }] }] });
        await send('account', { state: { ...account, aiConfigured: false, status: 'signed-out', user: undefined } });
        assert.equal(await page.locator('#settings-provider-sign-in').textContent(), language === 'en' ? 'Sign In' : '登录');
        await send('account', { state: account });
        await send('account-sections', { states: [{ ...provider, loading: false, failed: false, sections: [{ id: 'details', title: 'Details', metrics: [{ label: 'Requests', value: '42' }] }] }] });
        await category('provider:plugin').click(); assert.equal(await page.locator('.metric-value').textContent(), '42');
        await send('account', { state: { status: 'expired', serverUrl: account.serverUrl, user: account.user, revision: 2 } });
        assert.equal(await page.locator('[data-provider]').count(), 0); assert.equal(await page.locator('#settings-sign-in').isVisible(), true);
        await page.locator('#settings-provider-sign-in').click(); assert.equal((await last('open-login')).type, 'open-login');
        await category('account').click();
        assert.equal(await page.locator('#login-form, #login-email, #login-password').count(), 0);
        assert.equal(await page.locator('#account-sign-in').isVisible(), true);
        assert.ok(!(await page.locator('#settings-account').innerText()).includes(account.serverUrl));
        await page.locator('#open-login').click(); assert.equal((await last('open-login')).type, 'open-login');
        await page.locator('#settings-identity').click(); assert.equal((await last('open-login')).type, 'open-login');
        await category('general').click(); await fits();
        assert.equal(await page.evaluate(() => Object.keys(window.savedState).sort().join(',')), 'query,scroll,section,target');
        if ((width === 1440 && theme !== 'contrast') || (width === 360 && theme === 'light')) {
          const name = `settings-${language}-${theme}-${width}.png`;
          await page.screenshot({ path: path.join(output, name), fullPage: true }); screenshots.push(name);
          if (width === 1440) {
            await languageChoice.click();
            const menuName = `settings-${language}-${theme}-language.png`;
            await page.screenshot({ path: path.join(output, menuName), fullPage: true }); screenshots.push(menuName);
            await languageChoice.press('Escape');
          }
        }
        await send('settings',{state:{...state,archiveAvailable:true}});
        await send('settings-navigate',{state:{section:'archive'}});
        await category('archive').waitFor();
        const answer = async result => send('settings-archive-result',{requestId:(await last('settings-archive')).requestId,result});
        const archive = page.locator('#settings-archive');
        const scope = 'local';
        const rows = [{groupId:'group',id:'chat',title:'Review the project settings',name:'Workspace',archived:Date.now()}];
        await answer({scope,rows,policy:{keep:30,purge:0}});
        assert.ok(await archive.locator('#archive-keep').isChecked());
        assert.equal(await archive.locator('#archive-keep-count').inputValue(),'30');
        assert.equal(await archive.locator('#archive-purge').isChecked(),false);
        assert.equal(await archive.locator('#archive-purge-count').isDisabled(),true);
        await fits();
        if(language==='zh-cn' && theme==='dark' && width===1440) await page.screenshot({path:path.join(output,'archived-chats.png')});
        await archive.locator('#archive-purge').check();
        await archive.locator('#archive-purge-count').fill('50');
        await archive.locator('button[type=submit]').click();
        assert.equal((await last('settings-archive')).purge,50);
        await answer({scope,rows,policy:{keep:30,purge:50}});
        await archive.locator('input[type=search]').fill('nothing');
        assert.equal(await archive.locator('li button').count(),0);
        await archive.locator('input[type=search]').fill('Workspace');
        await archive.locator('li button').click();
        assert.equal((await last('settings-archive')).action,'restore');
        assert.equal((await last('settings-archive')).id,'chat');
        await answer({scope,rows:[],policy:{keep:30,purge:50}});
        assert.equal(await archive.locator('li button').count(),0);
        await archive.locator('[data-kind=workflow]').click();
        assert.equal((await last('settings-archive')).kind,'workflow');
        const runs=[{groupId:'workflow',id:'run-id',title:language==='zh-cn'?'每周报告':'Weekly report',name:'Build',archived:Date.now()}];
        await answer({scope,kind:'workflow',rows:runs,policy:{keep:30,purge:0}});
        assert.equal(await archive.locator('#archive-keep-count').inputValue(),'30');
        assert.equal(await archive.locator('#archive-purge').isChecked(),false);
        assert.equal(await archive.locator('li button').textContent(),language==='zh-cn'?'恢复运行记录':'Restore run');
        await fits();
        if (language==='zh-cn') await page.screenshot({path:path.join(output,'archived-runs-'+theme+'-'+width+'.png')});
        await archive.locator('#archive-keep-count').fill('15');
        await archive.locator('button[type=submit]').click();
        const edit=await last('settings-archive');
        assert.deepEqual([edit.kind,edit.keep,edit.purge],['workflow',15,0]);
        await answer({scope,kind:'workflow',rows:runs,policy:{keep:15,purge:0}});
        await archive.locator('input[type=search]').fill('run-id');
        await archive.locator('li button').click();
        const restore=await last('settings-archive');
        assert.deepEqual([restore.kind,restore.action,restore.groupId,restore.id],['workflow','restore','workflow','run-id']);
        await answer({scope,kind:'workflow',rows:[],policy:{keep:15,purge:0}});
        await archive.locator('[data-kind=bot]').click();
        await answer({scope,kind:'bot',rows:[],policy:{keep:30,purge:50}});
        assert.ok(await archive.locator('#archive-purge').isChecked());
        checks.push(`${language}/${theme}/${width}: navigation, scopes, saves, reset, search, account, providers, expiry, archive policy, restore, layout`);
      }
    }
  }
  assert.deepEqual(errors, []);
  console.log(`Settings UI: ${checks.length} scenarios passed. Screenshots: ${output}`);
} finally {
  await writeFile(path.join(output, 'proof.json'), JSON.stringify({ checks, screenshots, errors }, null, 2));
  await browser.close();
}
