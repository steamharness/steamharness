import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';
import { settingsFixture, settingsThemeCss } from './settings-ui-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extension = path.join(root, 'extensions/studio-workstation');
const output = path.join(root, '.studio/login-ui');
await mkdir(output, { recursive: true });
const [js, css, icons, font, chinese, accountJs, accountCss] = await Promise.all([
  readFile(path.join(extension, 'dist/login-ui.js'), 'utf8'), readFile(path.join(extension, 'dist/login-ui.css'), 'utf8'),
  readFile(path.join(extension, 'dist/codicons/codicon.css'), 'utf8'), readFile(path.join(extension, 'dist/codicons/codicon.ttf')),
  readFile(path.join(extension, 'l10n/bundle.l10n.zh-cn.json'), 'utf8'),
  readFile(path.join(extension, 'dist/account-ui.js'), 'utf8'), readFile(path.join(extension, 'dist/account-ui.css'), 'utf8'),
]);
const iconCss = icons.replace(/url\([^)]+\)/g, `url(data:font/ttf;base64,${font.toString('base64')})`);
const browser = await chromium.launch({ channel: process.env.STEAMHARNESS_UI_BROWSER ?? 'chrome', headless: true });
const page = await browser.newPage();
const errors = [], checks = [], screenshots = [];
page.on('pageerror', error => errors.push(error.message));
await page.route('**/*', route => route.abort());
const signedOut = { status: 'signed-out', serverUrl: 'https://server.example.test', revision: 0 };
const send = message => page.evaluate(message => window.dispatchEvent(new MessageEvent('message', { data: message })), message);
const countLogins = () => page.evaluate(() => window.messages.filter(message => message.type === 'login').length);

async function fits() {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'Login must fit the editor width');
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('button,input,h1,h2,p,label')].filter(node => node.getClientRects().length).filter(node => {
    const box = node.getBoundingClientRect(); return box.left < -1 || box.right > innerWidth + 1 || node.scrollWidth > node.clientWidth + 2;
  }).map(node => node.outerHTML.slice(0, 160))), []);
}

try {
  for (const language of ['en', 'zh-cn']) {
    for (const theme of ['light', 'dark', 'contrast']) {
      for (const width of theme === 'contrast' ? [640] : [1440, 640, 360, 280]) {
        await page.goto('about:blank'); await page.setViewportSize({ width, height: 900 });
        const bundle = language === 'en' ? {} : JSON.parse(chinese);
        await page.setContent(`<!doctype html><html lang="${language}"><head><meta charset="utf-8"><style>${settingsThemeCss(theme)}\n${iconCss}\n${css}</style></head><body><main id="login-app"></main><script id="studio-localization" type="application/json">${JSON.stringify({ locale: language, bundle }).replace(/</g, '\\u003c')}</script></body></html>`);
        await page.evaluate(() => {
          window.messages = []; window.savedState = { password: 'do-not-restore' };
          window.acquireVsCodeApi = () => ({ postMessage: message => window.messages.push(message), setState: state => { window.savedState = state; }, getState: () => { throw new Error('Login must not restore form state'); } });
        });
        await page.addScriptTag({ content: js });
        await send({ type: 'account', state: signedOut });
        assert.equal(await page.locator('h1').textContent(), language === 'en' ? 'Sign in to SteamHarness' : '登录 SteamHarness');
        assert.equal(await page.locator('input, #server-url, #login-email').count(), 0);
        assert.match(await page.locator('.sign-in-logo').evaluate(node => getComputedStyle(node).backgroundImage), /data:image\/svg\+xml/);
        assert.equal(await page.locator('#login-status').textContent(), language === 'en' ? 'Sign in with browser' : '在浏览器中登录');
        assert.ok(!(await page.locator('body').innerText()).includes(signedOut.serverUrl));
        assert.deepEqual(await page.evaluate(() => window.savedState), {});
        await send({ type: 'account', state: { ...signedOut, revision: 1 } });
        await page.keyboard.press('Tab');
        assert.equal(await page.locator('#login-submit').evaluate(node => node === document.activeElement), true);
        await fits();
        if (width === 1440 && theme !== 'contrast') {
          const filename = `login-${language}-${theme}.png`;
          await page.screenshot({ path: path.join(output, filename), fullPage: true }); screenshots.push(filename);
        }
        await page.locator('#login-submit').press('Enter'); assert.equal(await countLogins(), 1);
        assert.deepEqual(await page.evaluate(() => window.messages.find(message => message.type === 'login')), { type: 'login' });
        assert.equal(await page.locator('#login-submit').isDisabled(), true);
        await page.locator('#login-form').evaluate(form => form.dispatchEvent(new Event('submit', { cancelable: true })));
        assert.equal(await countLogins(), 1, 'Pending requests must not submit twice');
        await send({ type: 'account', busy: true, loginUrl: 'https://server.example.test/login/device?user_code=ABCD-1234', state: { ...signedOut, status: 'checking' } });
        assert.equal(await page.locator('#login-link').isVisible(), true);
        assert.equal(await page.locator('#login-link').getAttribute('href'), 'https://server.example.test/login/device?user_code=ABCD-1234');
        assert.equal(await page.locator('#login-submit').getAttribute('aria-busy'), 'true');
        assert.equal(await page.locator('#login-status').textContent(), language === 'en' ? 'Waiting for browser confirmation' : '等待浏览器确认');
        await fits();
        await page.locator('#login-cancel').click();
        assert.equal(await page.evaluate(() => window.messages.at(-1).type), 'cancel-login');
        await send({ type: 'account', busy: true, loginUrl: 'https://evil.example.test/login/device', state: signedOut });
        assert.equal(await page.locator('#login-link').isVisible(), false);
        await send({ type: 'login-result', state: { ...signedOut, status: 'error' }, message: 'Fixture request failed' });
        assert.equal(await page.locator('#login-error').textContent(), 'Fixture request failed');
        assert.equal(await page.locator('#login-link').getAttribute('href'), null);
        assert.equal(await page.locator('#login-status').textContent(), language === 'en' ? 'Retry sign-in' : '重试登录');
        assert.equal(await page.locator('#login-submit').isEnabled(), true);
        await send({ type: 'account', state: { ...signedOut, serverUrl: 'https://new.example.test' } });
        assert.ok(!(await page.locator('body').innerText()).includes('https://new.example.test'));
        await send({ type: 'account', state: { ...signedOut, status: 'expired' } });
        assert.equal(await page.locator('#login-error').textContent(), language === 'en' ? 'Sign-in expired. Sign in again.' : '登录已失效，请重新登录。');
        await fits();
        const local = { ...signedOut, serverUrl: 'http://localhost:7126' };
        await send({ type: 'account', state: local });
        await page.locator('#login-submit').click();
        assert.equal(await page.locator('#login-cancel').isVisible(), true, 'Cancellation is available before the host responds');
        assert.equal(await page.locator('#login-submit').isDisabled(), true);
        await send({ type: 'account', busy: true, loginUrl: 'http://127.0.0.1:7126/login/device?user_code=ABCD-1234', state: { ...local, status: 'checking' } });
        assert.equal(await page.locator('#login-link').isVisible(), true);
        await send({ type: 'account', busy: true, loginUrl: 'http://user:secret@127.0.0.1:7126/login/device', state: local });
        assert.equal(await page.locator('#login-link').isVisible(), false, 'Fallback links must not contain credentials');
        await send({ type: 'account', busy: true, loginUrl: 'https://server.example.test/login/device', state: local });
        assert.equal(await page.locator('#login-link').isVisible(), false, 'Fallback links must stay on the host Server');
        await page.locator('#login-cancel').click();
        await send({ type: 'login-result', state: signedOut });
        await send({ type: 'account', state: { ...signedOut, status: 'authenticated', user: { userId: 'user', email: null, displayName: 'User' } } });
        assert.equal(await page.locator('#login-form').isVisible(), false);
        assert.equal(await page.locator('#login-success').isVisible(), true);
        await page.locator('#open-account').click(); assert.equal(await page.evaluate(() => window.messages.at(-1).type), 'open-account');
        assert.deepEqual(await page.evaluate(() => window.savedState), {});
        await fits();
        checks.push(`${language}/${theme}/${width}: layout, localization, browser authorization, cancellation, recovery link, expiry, account navigation`);
      }
    }
  }
  // In the launchpad the whole device flow stays in Settings → Account.
  for (const language of ['en', 'zh-cn']) {
    const zh = language === 'zh-cn';
    const bundle = zh ? JSON.parse(chinese) : {};
    const settings = settingsFixture(language, [{ id: 'system-ai', title: 'AI' }], 'user', true);
    for (const [theme, width] of [['light', 1160], ['dark', 1160], ['light', 701], ['contrast', 640], ['dark', 360], ['light', 280]]) {
      await page.goto('about:blank'); await page.setViewportSize({ width, height: 800 });
      await page.setContent(`<!doctype html><html lang="${language}"><head><meta charset="utf-8"><style>${settingsThemeCss(theme)}\n${iconCss}\n${accountCss}</style></head>
        <body data-platform="true" data-launchpad="true"><main id="account-app"></main>
        <script id="studio-localization" type="application/json">${JSON.stringify({ locale: language, bundle }).replace(/</g, '\\u003c')}</script></body></html>`);
      await page.evaluate(() => {
        window.messages = [];
        window.acquireVsCodeApi = () => ({ postMessage: message => window.messages.push(message), setState() {} });
      });
      await page.addScriptTag({ content: accountJs });
      await send({ type: 'settings', state: settings });
      await send({ type: 'account', state: signedOut });
      await send({ type: 'settings-navigate', state: { section: 'account' } });
      const submit = page.locator('#open-login');
      const snapshot = async label => {
        await fits();
        if (width !== 1160 && label !== 'start') return;
        const filename = `account-${label}-${language}-${theme}-${width}.png`;
        await page.screenshot({ path: path.join(output, filename), fullPage: true }); screenshots.push(filename);
      };
      assert.equal(await submit.innerText(), zh ? '在浏览器中登录' : 'Sign in with browser');
      await snapshot('start');
      await submit.click();
      await submit.evaluate(button => button.click());
      assert.equal(await page.evaluate(() => window.messages.filter(m => m.type === 'open-login').length), 1);
      const fail = zh ? '无法连接本机账号服务。请确认服务已启动，然后重试。' : 'Cannot connect to the local account server. Try again.';
      const failed = { ...signedOut, status: 'error', error: fail };
      await send({ type: 'account', state: failed, busy: false });
      await send({ type: 'error', message: fail });
      assert.equal(await page.locator('#settings-account [role=alert]:visible').count(), 1);
      assert.equal(await page.locator('#login-error').innerText(), fail);
      assert.equal(await page.locator('#settings-account-billing').isVisible(), false);
      assert.equal(await submit.innerText(), zh ? '重试登录' : 'Retry sign-in');
      await snapshot('error');
      await submit.click();
      assert.equal(await page.locator('#login-error').isVisible(), false);
      const loginUrl = signedOut.serverUrl + '/login/device?user_code=ABCD-1234';
      await send({ type: 'account', busy: true, state: { ...signedOut, status: 'checking' }, loginUrl });
      assert.equal(await page.locator('#login-link').getAttribute('href'), loginUrl);
      assert.equal(await submit.isDisabled(), true);
      await snapshot('waiting');
      await page.locator('#login-cancel').click();
      assert.equal(await page.evaluate(() => window.messages.at(-1).type), 'cancel-login');
      await send({ type: 'account', state: signedOut, busy: false });
      assert.equal(await page.locator('#login-link').getAttribute('href'), null);
      assert.equal(await submit.isEnabled(), true);
      await send({ type: 'account', state: { ...signedOut, status: 'authenticated', user: { displayName: 'User', userId: 'user', email: null } } });
      assert.equal(await page.locator('#account-sign-in').isVisible(), false);
      assert.equal(await page.locator('#profile').isVisible(), true);
      checks.push(`${language}/${theme}/${width}: launchpad settings, single error, retry, cancel and profile`);
    }
  }
  assert.deepEqual(errors, []);
  console.log(`Login UI: ${checks.length} scenarios passed. Screenshots: ${output}`);
} finally {
  await writeFile(path.join(output, 'proof.json'), JSON.stringify({ checks, screenshots, errors }, null, 2));
  await browser.close();
}
