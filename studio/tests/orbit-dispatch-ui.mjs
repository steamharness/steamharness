import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { register } from 'tsx/esm/api';
import inventory from '../config/capabilities.json' with { type: 'json' };
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';

register();
const home = await mkdtemp(path.join(tmpdir(), 'orbit-dispatch-'));
process.env.HOME = process.env.USERPROFILE = home;
process.env.STEAMHARNESS_CLI_AUTH_DIR = path.join(home, 'auth');
process.env.STEAMHARNESS_STUDIO_RUNTIME = '1';
const { initI18n } = await import('../../shared/i18n/index.ts');
const { projectFrameHtml } = await import('../extensions/studio-workstation/src/workflow-webview.ts');
const hosted = process.argv.includes('--studio');
const { startWebServer } = await import('../../cli/src/web/server.ts');
const { offlineModel } = await import('../../cli/src/__tests__/offline-model.ts');
const projectDir = process.env.STEAMHARNESS_TEST_PROJECT || path.resolve(import.meta.dirname, '../examples/orbit-dispatch');
const screenshot = process.env.STEAMHARNESS_BOARD_SCREENSHOT;
const calls = [], errors = [];
const locale = process.env.STEAMHARNESS_TEST_LOCALE || 'zh-CN';
const model = await offlineModel(body => {
  const system = body.messages.find(item => item.role === 'system')?.content ?? '';
  const prompt = body.messages.findLast(item => item.role === 'user')?.content;
  calls.push({ system, prompt });
  if (system.includes('Caller:')) return prompt.includes('HAL') ? 'Pilot · 36 + 4 t' : 'Pilot · 12 + 4 t';
  return system.includes('你是') ? '计划分两次靠泊，第一航次装载 12 吨，第二航次装载 4 吨。建议提前确认 C-12 泊位。' : 'Schedule two visits to berth C-12, carrying 12 t and 4 t.';
});

let app, browser, page;
try {
  initI18n({ preference: locale });
  app = await startWebServer({ projectDir, entryId: 'main', dataDir: home, host: { surface: 'editor', userSettings: model.settings } });
  browser = await chromium.launch({ headless: true, executablePath: process.env.STEAMHARNESS_TEST_CHROMIUM });
  const context = await browser.newContext({ viewport: { width: 1360, height: 850 } });
  context.setDefaultTimeout(12000);
  page = await context.newPage();
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => { if (msg.type() === 'error') console.error(msg.text().slice(0, 180)); });
  if (hosted) {
    // Use Studio's real Webview wrapper. Only the editor API is a test double.
    const shell = new URL('/studio-test', app.origin).href;
    const bootstrap = `<script nonce="orbit">window.opened=[];
      window.acquireVsCodeApi=()=>({getState(){},setState(){},postMessage(message){
        if(message.type==='workflow-open-entry')window.opened.push(message);
      }});</script>`;
    const html = projectFrameHtml(app.url, 'Orbit', projectDir, 'light', 'orbit', locale);
    await page.route(shell, route => route.fulfill({ contentType: 'text/html', body: html.replace('</head>', bootstrap + '</head>') }));
    await page.goto(shell);
  } else {
    await page.goto(app.url);
  }
  const project = hosted ? page.frameLocator('#workflow-frame') : page;
  const board = project.frameLocator('#kanban-preview');
  const atlas = board.frameLocator('#atlas iframe');
  const el = id => board.locator('#' + id);
  const cell = id => board.locator(`[data-route="${id}"]`);
  const snapshot = async name => {
    if (screenshot) await page.screenshot({ path: screenshot + '.' + name + '.png' });
  };
  const waitIdle = () => board.locator('#one:enabled').waitFor({ timeout: 30000 });
  await board.locator('[data-route][data-status]').first().waitFor();
  await waitIdle();
  await snapshot('initial');
  assert.equal(await board.locator('html').getAttribute('lang'), locale);
  assert.equal(await board.locator('h1').innerText(), locale === 'en' ? 'Orbit Dispatch' : '星港调度台');
  assert.equal(await board.locator('[data-route]').count(), 9);
  assert.equal(await cell('kanban-kanban').getAttribute('data-status'), 'success');
  assert.equal(await atlas.locator('#berth').innerText(), 'A-07');
  assert.equal(await el('atlas').locator('iframe').getAttribute('sandbox'), 'allow-scripts');
  await el('port').selectOption('EMB');
  await waitIdle();
  assert.equal(await atlas.locator('#trips').innerText(), '2');
  const history = () => el('console').evaluate(async () => {
    const { entries } = window.steamHarnessKanban;
    return Promise.all(['planner', 'navigation'].map(async id => (await entries.workflow(id).list()).total));
  });
  assert.deepEqual(await history(), [0, 0], 'the automatic lookup is a call, not a saved run');
  await el('local').click();
  await waitIdle();
  await snapshot('local');
  assert.equal(await board.locator('[data-status=success][data-route]').count(), 4);
  assert.equal(calls.length, 0);
  assert.deepEqual(await history(), [2, 2]);
  await el('all').click();
  await waitIdle();
  await snapshot('all');
  assert.equal(calls.length, 6);
  assert.equal(context.pages().length, 1);
  assert.deepEqual(await history(), [5, 5]);
  assert.deepEqual(calls.map(call => /Caller: (\w+)/.exec(call.system)?.[1]).filter(Boolean), ['main', 'planner', 'captain']);
  assert.match(calls[2].system, /C-12/);
  assert.match(calls[3].system, /70/);
  assert.match(calls[5].system, /Pilot · 12 \+ 4 t/);
  const native = board.frameLocator('#native iframe');
  const opened = new Set();
  for (const id of ['kanban-kanban', 'kanban-workflow', 'workflow-kanban', 'workflow-workflow', 'workflow-bot', 'kanban-bot', 'bot-kanban', 'bot-workflow', 'bot-bot']) {
    await cell(id).click();
    assert.equal(await cell(id).getAttribute('data-status'), 'success', await el('output').innerText());
    const ref = JSON.parse(await el('payload').textContent());
    const [from, to] = id.split('-');
    await el('open').click();
    if (ref.kind === 'kanban') {
      assert.equal(ref.result.caller, 'main');
      await native.locator('#berth').filter({ hasText: 'C-12' }).waitFor();
    } else if (ref.kind === 'workflow') {
      assert.ok(ref.runId);
      await native.locator('#run-output').filter({ hasText: to === 'bot' ? 'Pilot' : 'C-12' }).waitFor();
    } else {
      assert.ok(ref.conversationId && ref.requestId);
      await native.locator('#message').waitFor();
      await native.locator('body').filter({ hasText: ref.result.prompt }).waitFor();
    }
    await snapshot(id);
    if (from !== 'kanban') {
      const card = native.locator('.resource-card .resource-target');
      await card.waitFor();
      assert.equal(await card.isEnabled(), true, id);
      assert.equal(await native.locator('.resource-inline').count(), 0);
      const cardId = await native.locator('.resource-card').getAttribute('data-card-id');
      const entry = { kanban: 'atlas', workflow: 'navigation', bot: 'pilot' }[to];
      assert.equal(context.pages().length, 1);
      if (hosted) {
        assert.equal(await page.evaluate(() => window.opened.length), opened.size);
        await native.locator('.resource-card .icon-button').click();
        await page.waitForFunction(count => window.opened.length > count, opened.size);
        assert.deepEqual(await page.evaluate(() => window.opened.at(-1)), {
          type: 'workflow-open-entry', version: 1, projectId: app.project.id, entryId: entry,
          ...(to === 'workflow' && { runId: cardId.slice(4) }),
          ...(to === 'bot' && { conversationId: cardId.slice(4) }),
        });
      } else {
        const [tab] = await Promise.all([context.waitForEvent('page'), card.click()]);
        try {
          if (to === 'kanban') await tab.frameLocator('#kanban-preview').locator('#berth').waitFor();
          if (to === 'workflow') await tab.locator('#run-output').filter({ hasText: '70' }).waitFor();
          if (to === 'bot') await tab.getByText('Pilot · 12 + 4 t', { exact: true }).first().waitFor();
          const url = new URL(tab.url());
          assert.equal(url.pathname, `/entries/${entry}/`);
          if (to === 'workflow') assert.equal(cardId, 'run:' + url.searchParams.get('projectRun'));
          if (to === 'bot') assert.equal(cardId, 'bot:' + url.searchParams.get('conversationId'));
        } finally { await tab.close(); }
      }
      assert.equal(context.pages().length, 1);
      opened.add(id);
      await el('targetView').click();
      if (to === 'kanban') await native.locator('#berth').filter({ hasText: 'C-12' }).waitFor();
      if (to === 'workflow') {
        await native.locator('#run-output').filter({ hasText: '70' }).waitFor();
        const caller = from === 'bot' ? 'captain' : 'planner';
        assert.match(await native.locator('#run-output').innerText(), new RegExp(caller));
        if (ref.target) assert.equal(cardId, 'run:' + ref.target.runId);
      }
      if (to === 'bot') {
        await native.locator('body').filter({ hasText: 'Pilot · 12 + 4 t' }).waitFor();
        const chatId = await native.locator('meta[name="steamharness-conversation-view"]').getAttribute('content');
        assert.equal(cardId, 'bot:' + chatId);
      }
      assert.equal(await el('targetView').getAttribute('aria-pressed'), 'true');
    }
    await el('back').click();
    await board.locator('#native iframe').waitFor({ state: 'detached' });
  }
  const { sources, targets, action } = inventory.embeddedEntryCards;
  assert.equal(action, 'open');
  assert.deepEqual(opened, new Set(sources.flatMap(from => targets.map(to => `${from}-${to}`))));
  assert.equal(calls.length, 6);
  assert.deepEqual(await history(), [5, 5]);
  await page.setViewportSize({ width: 390, height: 800 });
  await project.locator('html').evaluate(html => html.dataset.theme = 'dark');
  await board.locator('html[data-theme=dark]').waitFor({ state: 'attached' });
  await snapshot('narrow');
  assert.ok(await el('console').evaluate(node => node.scrollWidth <= innerWidth));
  await el('port').selectOption('HAL');
  await waitIdle();
  await el('tons').selectOption('40');
  await waitIdle();
  assert.equal(await atlas.locator('#trips').innerText(), '2');
  assert.equal(await board.locator('[data-route][data-status=idle]').count(), 8);
  assert.equal(calls.length, 6);
  await app.setHostUserSettings({ agent: { models: [], permissionPolicy: 'workspace' } });
  await cell('kanban-bot').click();
  await el('one').click();
  await waitIdle();
  assert.equal(await cell('kanban-bot').getAttribute('data-status'), 'failed');
  assert.match(await el('output').innerText(), /模型授权|model access/);
  assert.equal(calls.length, 6);
  await app.setHostUserSettings(model.settings);
  await el('one').click();
  await waitIdle();
  assert.equal(await cell('kanban-bot').getAttribute('data-status'), 'success');
  assert.equal(calls.length, 7);
  assert.match(calls[6].prompt, /HAL.*40/);
  await el('open').click();
  await el('back').click();
  await board.locator('#native iframe').waitFor({ state: 'detached' });
  // Stop as the first Workflow starts, even if it finishes between two polls.
  await cell('kanban-workflow').evaluate(cell => {
    const observer = new MutationObserver(() => {
      if (cell.dataset.status !== 'running') return;
      observer.disconnect();
      document.getElementById('stop').click();
    });
    observer.observe(cell, { attributes: true, attributeFilter: ['data-status'] });
  });
  await el('all').click();
  await waitIdle();
  assert.equal(await cell('kanban-workflow').getAttribute('data-status'), 'aborted');
  assert.equal(await board.locator('[data-route][data-status=idle]').count(), 7);
  assert.equal(calls.length, 7);
  assert.deepEqual(errors, []);
  console.log('PASS', locale, hosted ? 'Studio Webview' : 'CLI Web', 'nine routes, six card links, native views, history, model access, retry and stop');
} catch (error) {
  if (page && screenshot) await page.screenshot({ path: screenshot + '.error.png' }).catch(() => {});
  for (const frame of page?.frames() ?? []) {
    console.error((await frame.locator('body').innerText({ timeout: 500 }).catch(() => '')).slice(0, 900));
  }
  throw error;
} finally {
  await browser?.close();
  await app?.close();
  await model.close();
  await rm(home, { recursive: true, force: true, maxRetries: 5 });
}
