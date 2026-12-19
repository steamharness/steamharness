import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { register } from 'tsx/esm/api';
import { build } from 'esbuild';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';
import inventory from '../config/capabilities.json' with { type: 'json' };

// Run separately from unit tests after building Core, CLI and the example.
register();
const home = await mkdtemp(path.join(tmpdir(), 'kanban-bot-ui-'));
process.env.HOME = process.env.USERPROFILE = home;
process.env.STEAMHARNESS_CLI_AUTH_DIR = path.join(home, 'auth');
const { startWebServer } = await import('../../cli/src/__tests__/web-test-storage.ts');
const { offlineModel } = await import('../../cli/src/__tests__/offline-model.ts');
const projectDir = path.resolve(import.meta.dirname, '../examples/kanban-bot');
let requests = 0, browser, app;
const model = await offlineModel(() => `Reply ${++requests}`);
try {
  app = await startWebServer({ projectDir, entryId: 'main', dataDir: home, host: { surface: 'editor', userSettings: model.settings } });
  browser = await chromium.launch({ headless: true, executablePath: process.env.STEAMHARNESS_TEST_CHROMIUM });
  const context = await browser.newContext({ viewport: { width: 1380, height: 820 } });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const errors = [];
  page.on('response', async response => {
    if (!response.url().endsWith('/api/message')) return;
    const call = response.request().postDataJSON()?.call;
    if (!call) return;
    const result = await response.json().catch(() => undefined);
    for (const reply of result?.messages ?? []) if (reply.ok === false) console.error('Bridge rejection:', call.operation, call.input.message?.type, reply.error?.code);
  });
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', msg => { if (msg.type() === 'error') console.error(msg.text().slice(0, 240)); });
  await page.goto(app.url);
  const board = page.frameLocator('#kanban-preview'), chat = board.frameLocator('#native iframe');
  const input = chat.locator('#message');
  try {
    await input.fill('Native request');
    assert.deepEqual(await board.locator('[data-mode]').evaluateAll(buttons => buttons.map(button => button.dataset.mode)),
      [...inventory.kanbanBot.layouts, ...(inventory.kanbanBot.headless ? ['api'] : [])]);
    await input.press('Enter');
    await chat.getByText('Reply 1', { exact: true }).first().waitFor();
    await board.locator('#text').fill('Saved draft');
    await board.locator('#draft').click();
    await chat.locator('#message').evaluate(node => node.dataset.probe = 'mounted');
    await board.locator('[data-mode=workspace]').click();
    await chat.locator('#session-list').waitFor();
    assert.equal(await input.getAttribute('data-probe'), 'mounted');
    assert.equal(await input.inputValue(), 'Saved draft');
    // This fixture declares no tools. Exercise the trusted frame's own channel without granting any access.
    const nativeReply = page.waitForResponse(response => response.url().endsWith('/api/message')
      && response.request().postDataJSON()?.type === 'kanban-native');
    await input.evaluate(() => window.acquireVsCodeApi().postMessage({ type: 'tool-policy', policies: {}, sessionId: 'kanban-bot' }));
    const result = await nativeReply;
    assert.equal(result.status(), 200);
    assert.equal((await result.json()).messages[0].type, 'kanban-native-result');
    await board.locator('#text').fill('SDK request');
    await board.locator('#send').click();
    await chat.getByText('Reply 2', { exact: true }).first().waitFor();
    if (process.env.STEAMHARNESS_BOT_TEST_SCREENSHOT) await page.screenshot({ path: process.env.STEAMHARNESS_BOT_TEST_SCREENSHOT + '.workspace.png' });
    await chat.locator('#new').click();
    const frame = page.frames().find(item => item.url().includes('/kanban/') && !item.url().includes('/.bot/'));
    await frame.waitForFunction(() => document.querySelector('#sessions').value && document.querySelector('#sessions').value !== 'kanban-bot');
    await board.locator('#sessions').selectOption('kanban-bot');
    await chat.getByText('Reply 2', { exact: true }).first().waitFor();
    await board.locator('[data-mode=api]').click();
    await board.locator('#output pre').waitFor();
    assert.equal(await board.locator('#native iframe').count(), 0);
    await board.locator('#text').fill('Headless request');
    await board.locator('#send').click();
    await frame.waitForFunction(() => document.querySelector('#output pre').textContent.includes('Reply 3'));
    await board.locator('[data-mode=conversation]').click();
    await chat.getByText('Reply 3', { exact: true }).first().waitFor();
    await chat.locator('#parameter-status').waitFor({ state: 'hidden' });
    assert.equal(requests, 3);
    assert.equal(await chat.locator('#project-menu').isVisible(), false);
    await page.setViewportSize({ width: 390, height: 760 });
    await board.locator('#side').waitFor({ state: 'hidden' });
    assert.ok(await input.isVisible());
    await page.locator('html').evaluate(element => element.dataset.theme = 'dark');
    await chat.locator('html[data-theme=dark]').waitFor({ state: 'attached' });
    if (process.env.STEAMHARNESS_BOT_TEST_SCREENSHOT) await page.screenshot({ path: process.env.STEAMHARNESS_BOT_TEST_SCREENSHOT + '.mobile.png' });
    const bot = await page.context().newPage();
    const native = new URL('/entries/assistant/', app.url); native.hash = new URL(app.url).hash;
    await bot.goto(native.href);
    await bot.locator('#session-list .session').filter({ hasText: 'Native request' }).first().click({ timeout: 6000 });
    await bot.getByText('Reply 3', { exact: true }).first().waitFor({ timeout: 6000 });
    await bot.close();
    assert.deepEqual(errors, []);
    console.log('PASS native and SDK sends, trusted input, shared history, draft, history navigation, headless control, remount and dark mobile');
    await page.setViewportSize({ width: 1360, height: 780 });
    for (const framework of ['vue', 'react']) {
      const contents = `import { BotChat } from './adapters/${framework}';
        const root = document.getElementById('native');
        document.getElementById('notice').hidden = true;
        const props = { entryId: 'assistant', conversationId: 'kanban-bot', mode: 'workspace' };
        ${framework === 'vue' ? `import { createApp } from 'vue';
          const app = createApp(BotChat, props); app.mount(root); window.unmount = () => app.unmount();`
        : `import { createRoot } from 'react-dom/client'; import { createElement, StrictMode } from 'react';
          const app = createRoot(root); app.render(createElement(StrictMode, null, createElement(BotChat, props))); window.unmount = () => app.unmount();`}`;
      const script = await build({ stdin: { contents, resolveDir: projectDir }, bundle: true, write: false, format: 'esm', platform: 'browser' });
      await page.route('**/board.js', route => route.fulfill({ contentType: 'text/javascript', body: script.outputFiles[0].text }), { times: 1 });
      await page.reload();
      await chat.getByText('Reply 3', { exact: true }).first().waitFor();
      await chat.locator('#session-list').waitFor();
      await chat.locator('#parameter-status').waitFor({ state: 'hidden' });
      await board.locator('#native').evaluate(() => window.unmount());
      await board.locator('#native iframe').waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
      console.log(`PASS ${framework}: mounted native workspace, read persisted conversation and unmounted`);
    }
  } catch (error) {
    console.error('Page errors:', errors, 'Frames:', page.frames().length);
    for (const frame of page.frames()) console.error((await frame.locator('body').innerText({ timeout: 1500 }).catch(() => '')).slice(0, 450));
    throw error;
  } finally {
    if (process.env.STEAMHARNESS_BOT_TEST_SCREENSHOT) await page.screenshot({ path: process.env.STEAMHARNESS_BOT_TEST_SCREENSHOT });
  }
} finally {
  await browser?.close(); await app?.close(); await model.close();
  await rm(home, { recursive: true, force: true });
}
