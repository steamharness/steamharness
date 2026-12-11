// Open the workbench without a focus, reveal or toggle command. A tab label alone does not prove the Assistant mounted.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';
import { assertUpstream, ROOT } from '../scripts/distribution.mjs';
import { serveLocalWebviewAssets } from './local-webview-assets.mjs';

const upstream = await assertUpstream();
const directory = await mkdtemp(path.join(os.tmpdir(), 'studio-assistant-startup-'));
const token = randomBytes(24).toString('hex');
let server, browser;
try {
  const fixture = path.join(directory, 'source');
  const extensions = path.join(directory, 'extensions');
  await Promise.all([mkdir(fixture), mkdir(extensions)]);
  const folder = await realpath(process.env.STUDIO_TEST_ASSISTANT_FOLDER || fixture);
  server = spawn(process.execPath, [path.join(upstream.directory, 'scripts/code-server.js'), '--host', '127.0.0.1', '--port', '0',
    '--connection-token', token, '--server-data-dir', path.join(directory, 'server'), '--extensions-dir', extensions,
    '--builtin-extensions-dir', path.join(upstream.directory, 'extensions'), '--disable-workspace-trust', '--force-disable-user-env', '--telemetry-level', 'off'], {
    cwd: upstream.directory, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env,
      NODE_ENV: 'development', VSCODE_DEV: '1', STUDIO_STEAMHARNESS_SOURCE: path.resolve(ROOT, '..'),
      VSCODE_SKIP_BUILTIN_EXTENSIONS: 'vscode.vscode-api-tests,GitHub.copilot,GitHub.copilot-chat',
      STEAMHARNESS_STUDIO_INTERNAL: '', STEAMHARNESS_STUDIO_INTERNAL_MODULE: '',
      STEAMHARNESS_CLI_AUTH_DIR: path.join(directory, 'auth'), STEAMHARNESS_DESKTOP_CONFIG_DIR: path.join(directory, 'desktop'),
    },
  });
  let output = '';
  for (const stream of [server.stdout, server.stderr]) stream.on('data', chunk => { output = (output + chunk).slice(-32_768); });
  let port;
  for (const end = Date.now() + 30_000; !port && Date.now() < end && server.exitCode === null;) {
    port = /Extension host agent listening on (\d+)/.exec(output)?.[1];
    if (!port) await delay(100);
  }
  assert.ok(port, 'The Studio workbench server did not start');
  const origin = `http://127.0.0.1:${port}`;
  const url = `${origin}/?${new URLSearchParams({ tkn: token, folder })}`;
  browser = await chromium.launch({ channel: process.env.STEAMHARNESS_UI_BROWSER ?? 'chrome', headless: true,
    args: ['--disable-features=LocalNetworkAccessChecks'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await serveLocalWebviewAssets(context, upstream);
  const page = await context.newPage();
  const sidebar = page.locator('.part.auxiliarybar[data-active-composite="studio-assistant"]');
  const input = page.frameLocator('iframe.webview').frameLocator('#active-frame').frameLocator('#workflow-frame').locator('body[data-surface=assistant] #message');
  const open = async () => { await page.goto(url, { waitUntil: 'commit' }); };
  const expectAssistant = async () => {
    await sidebar.waitFor({ state: 'visible', timeout: 30_000 });
    await input.waitFor({ state: 'visible', timeout: 60_000 });
    assert.ok(await input.isEditable(), 'The first visible Assistant frame should accept input');
    const bounds = await sidebar.boundingBox();
    const composer = await input.boundingBox();
    assert.ok(bounds && composer);
    assert.ok(composer.x >= bounds.x && composer.y >= bounds.y
      && composer.x + composer.width <= bounds.x + bounds.width + 1 && composer.y + composer.height <= bounds.y + bounds.height + 1,
      'The editable composer must be inside the visible secondary sidebar');
  };
  await open();
  await expectAssistant();
  console.log('[OK] first project open mounts an editable Assistant without toggling the sidebar');

  // Change only the saved layout between launches, while the workbench is closed.
  const bootstrap = `${origin}/__test-sidebar-layout`;
  await context.route(bootstrap, route => route.fulfill({ contentType: 'text/html', body: '<title>Layout fixture</title>' }));
  await page.goto(bootstrap);
  await page.evaluate(async () => {
    const names = (await indexedDB.databases()).map(db => db.name).filter(name => name?.startsWith('vscode-web-state-db-') && !name.startsWith('vscode-web-state-db-global'));
    if (names.length !== 1) throw new Error('Expected a single workspace storage database');
    await new Promise((resolve, reject) => {
      const request = indexedDB.open(names[0]);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const transaction = db.transaction('ItemTable', 'readwrite');
        const state = transaction.objectStore('ItemTable');
        state.put('workbench.panel.chat', 'workbench.auxiliarybar.activepanelid');
        state.put('false', 'workbench.auxiliaryBar.hidden');
        transaction.oncomplete = () => { db.close(); resolve(); };
        transaction.onabort = () => { db.close(); reject(transaction.error); };
      };
    });
  });
  await open();
  await expectAssistant();
  console.log('[OK] a restored empty Chat container yields to the Assistant on first paint');
} finally {
  await browser?.close();
  if (server?.pid && server.exitCode === null && server.signalCode === null) {
    const exited = once(server, 'exit');
    const stop = signal => {
      try { if (process.platform === 'win32') server.kill(signal); else process.kill(-server.pid, signal); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    };
    stop('SIGTERM');
    if (!await Promise.race([exited.then(() => true), delay(10_000, false, { ref: false })])) { stop('SIGKILL'); await exited; }
  }
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
