import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { copyFile, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { register } from 'tsx/esm/api';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';
import { writeProjectFixture } from '../../cli/scripts/test-project-fixture.mjs';

register();
const { startWebServer } = await import('../../cli/src/web/server.ts');
const { projectFrameHtml } = await import('../extensions/studio-workstation/src/workflow-webview.ts');
const { startLegacyLocalFrame } = await import('../extensions/studio-workstation/src/workflow-legacy-frame.ts');
const { readRunningLibraryProjects } = await import('../extensions/studio-workstation/src/library-activity.ts');
const root = await realpath(await mkdtemp(path.join(tmpdir(), 'studio-kanban-launch-')));
const projectDir = path.join(root, 'board'), dataDir = path.join(root, 'data');
const projectId = randomUUID(), uri = pathToFileURL(projectDir).href;
const entry = { type: 'kanban', entryId: 'main', root: '.', entry: 'index.html', configuration: 'configuration.json', name: 'Studio Kanban' };
let app, browser, adapter;
const shells = new Map();
const shell = createServer((request, response) => {
  const html = shells.get(request.url);
  if (!html) { response.writeHead(404).end(); return; }
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
});
const errors = [];
const screenshot = process.env.STEAMHARNESS_BOARD_SCREENSHOT;

async function checkActivity(count) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const instances = app.kanbanController.methods.list().filter(instance => instance.ready);
    const active = await readRunningLibraryProjects(dataDir, [{ projectId, uri }]);
    if (instances.length === count && (count ? active[0] === uri : !active.length)) return;
    await delay(50);
  }
  assert.fail('Unexpected number of running Kanban pages, expected ' + count);
}

async function openPage(locale, workbench, legacyUrl) {
  const page = await browser.newPage({ viewport: { width: 1120, height: 720 } });
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(10_000);
  const chrome = { active: true, height: 52, left: workbench ? 0 : 82, right: 36, toolsOnly: workbench };
  const html = projectFrameHtml(legacyUrl ?? app.url, entry.name, uri, workbench ? 'light' : 'dark', randomUUID(), locale,
    chrome, undefined, false, false, true, undefined, { kanbanLaunch: legacyUrl ? 'legacy' : true });
  shells.set('/' + locale, html);
  await page.addInitScript(() => {
    if (window !== window.top) return;
    window.phases = [];
    window.acquireVsCodeApi = () => ({ setState() {}, postMessage(message) {
      if (message.type === 'workflow-kanban') window.phases.push(message.phase);
    } });
  });
  let requests = 0;
  page.on('request', request => { if (new URL(request.url()).pathname.includes('/kanban/')) requests++; });
  await page.goto(`http://127.0.0.1:${shell.address().port}/${locale}`);
  const project = page.frameLocator('#workflow-frame');
  const phase = value => project.locator('#app[data-kanban-state=' + value + '][data-connection=connected]').waitFor();
  await phase('open');
  await project.locator('#kanban-launch').waitFor();
  assert.equal(requests, 0);
  assert.equal(await project.locator('#kanban-preview').count(), 0);
  assert.equal(await project.locator('#start-kanban').innerText(), workbench ? '启动看板' : 'Start Kanban');
  assert.equal(await project.locator('#stop-kanban').isVisible(), false);
  const snapshot = async label => {
    for (const width of [1120, 680, 390, 320]) {
      await page.setViewportSize({ width, height: width < 480 ? 640 : 720 });
      const visible = await project.locator('#app').evaluate(app => {
        const toolbar = app.querySelector('.toolbar').getBoundingClientRect();
        return document.documentElement.scrollWidth <= innerWidth && [...app.querySelectorAll('.toolbar button, #kanban-launch button')]
          .filter(button => button.getClientRects().length).every(button => {
            const rect = button.getBoundingClientRect();
            return rect.left >= 0 && rect.right <= innerWidth && (!button.closest('.toolbar') || rect.bottom <= toolbar.bottom);
          });
      });
      assert.ok(visible, locale + ' ' + label + ' at ' + width);
      if (!legacyUrl && screenshot && (width === 1120 || width === 390)) await page.screenshot({ path: `${screenshot}-${locale}-${label}-${width}.png` });
    }
    await page.setViewportSize({ width: 1120, height: 720 });
  };
  const start = async () => {
    await project.locator('#start-kanban').press('Enter');
    await phase('running');
    await project.frameLocator('#kanban-preview').locator('#board .column').first().waitFor();
    await page.waitForFunction(() => window.phases.at(-1) === 'running');
  };
  const stop = async () => {
    await project.locator('#stop-kanban').click();
    await phase('open');
    await page.waitForFunction(() => window.phases.at(-1) === 'open');
    assert.equal(await project.locator('#kanban-preview').count(), 0);
  };
  await snapshot('open');
  await project.locator('#kanban-configuration').click();
  await project.locator('#project-information-dialog[open] [data-tab=configurations][aria-selected=true]').waitFor();
  await project.locator('#project-configurations-dialog .configuration-list li').first().waitFor();
  await page.keyboard.press('Escape');
  await project.locator('#project-information-dialog').waitFor({ state: 'hidden' });
  assert.equal(requests, 0);
  return { page, project, snapshot, start, stop };
}

try {
  process.env.HOME = process.env.USERPROFILE = root;
  process.env.STEAMHARNESS_CLI_AUTH_DIR = path.join(root, 'auth');
  await writeProjectFixture(path.join(projectDir, 'package.json'), JSON.stringify({
    id: projectId, name: entry.name, version: '1.0.0', entries: [entry], defaultEntry: entry.entryId,
  }));
  for (const file of [entry.entry, 'board.css', 'board.js', entry.configuration]) {
    await copyFile(new URL('../examples/kanban/' + file, import.meta.url), path.join(projectDir, file));
  }
  const project = { id: projectId, entryId: entry.entryId, name: entry.name, aggregateName: entry.name, defaultEntry: entry.entryId,
    entries: [entry], projectType: 'kanban', entryRoot: projectDir, folderPath: projectDir, uri, fields: [], entrypoints: [] };
  const runtime = { available: true, inspect: async () => ({ projects: [project], errors: [] }), dispose() {} };
  app = await startWebServer({ projectDir, dataDir, runtime, host: { surface: 'editor' } });
  await new Promise(resolve => shell.listen(0, '127.0.0.1', resolve));
  browser = await chromium.launch({ headless: true, executablePath: process.env.STEAMHARNESS_TEST_CHROMIUM });
  const workbench = await openPage('zh-CN', true);
  const editor = await openPage('en', false);
  await checkActivity(0);
  await workbench.start();
  await checkActivity(1);
  assert.equal(app.beginRuntimeRefresh(), false, 'an automatic runtime replacement must wait for an active board');
  const [first] = app.kanbanController.methods.list();
  const readBoard = () => app.kanbanController.methods.invoke({
    instanceId: first.instanceId, configurationId: first.configurationId, method: 'tasks.list', args: {},
  }, { readOnly: true });
  assert.ok(Array.isArray((await readBoard()).tasks));
  await editor.project.locator('#kanban-elsewhere').waitFor();
  await workbench.snapshot('running');
  await editor.start();
  await checkActivity(2);
  await editor.snapshot('running');
  await workbench.stop();
  await checkActivity(1);
  await assert.rejects(readBoard(), { code: 'KANBAN_METHOD_INSTANCE_UNAVAILABLE' });
  await workbench.project.locator('#kanban-elsewhere').waitFor();
  assert.equal(await editor.project.locator('#stop-kanban').isVisible(), true);
  await workbench.start();
  await checkActivity(2);
  await editor.page.close();
  await checkActivity(1);
  await workbench.stop();
  await checkActivity(0);
  await workbench.project.locator('#kanban-help').waitFor();
  const legacy = new URL(app.url);
  const asset = suffix => readFile(new URL('../extensions/studio-workstation/dist/kanban-launch-ui.' + suffix, import.meta.url));
  adapter = await startLegacyLocalFrame(legacy, false, undefined, {
    kanban: { project, storage: dataDir, signal: new AbortController().signal },
    script: await asset('js'), style: await asset('css'),
  });
  legacy.port = String(adapter.port);
  const compatible = await openPage('en', false, legacy.href);
  const unsupported = [], departures = [];
  compatible.page.on('request', req => {
    if (req.url().endsWith('/api/message') && req.postDataJSON()?.type === 'kanban-page-close') unsupported.push(req.method());
    if (req.url().endsWith('/api/conversation-page') && req.postDataJSON()?.action === 'leave') departures.push(req.postDataJSON().clientId);
  });
  await compatible.start();
  await checkActivity(1);
  await compatible.stop();
  await checkActivity(0);
  assert.equal(departures.length, 1);
  await compatible.start();
  await checkActivity(1);
  await compatible.page.close();
  await checkActivity(0);
  assert.equal(app.beginRuntimeRefresh(), true, 'a stopped board must not block an idle runtime replacement');
  assert.deepEqual(unsupported, []);
  assert.deepEqual(errors, []);
  console.log('PASS Kanban launch, configuration, activity, two independent windows, stop, restart, close and narrow layouts');
} finally {
  await browser?.close();
  adapter?.dispose();
  if (shell.listening) await new Promise(resolve => shell.close(resolve));
  await app?.close();
  await rm(root, { recursive: true, force: true });
}
