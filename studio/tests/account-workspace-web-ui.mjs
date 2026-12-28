// Run after building Core, CLI, the Studio extension and the Code OSS workbench.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { checkUsageCard, usageCatalog } from './account-usage-fixture.mjs';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';
import { ROOT, assertUpstream } from '../scripts/distribution.mjs';
import { webConfig } from '../scripts/web/config.mjs';
import { listen } from '../scripts/web/gateway.mjs';
import { runManagedWeb, webBuiltins } from '../scripts/web/launcher.mjs';

const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'studio-account-workspace-ui-')));
const home = path.join(temp, 'home'), state = path.join(temp, 'web'), project = path.join(temp, 'workflow');
const root = path.dirname(ROOT), studioExtension = path.join(ROOT, 'extensions/studio-workstation');
const close = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
const until = async (read, message) => {
  for (const deadline = Date.now() + 45_000; Date.now() < deadline;) {
    const result = await read(); if (result) return result;
    await delay(100);
  }
  throw new Error(message);
};
const popup = async (page, click) => (await Promise.all([page.waitForEvent('popup'), click()]))[0];
let origin, browser, desktop, runner, startupError, selectedUser = 'A';
let processManager;
const logins = new Map(), credentials = new Map();
const billingReads = [];
const profile = userId => ({ userId, displayName: `Fixture ${userId}`, email: null });
let serverOrigin;
const issuer = http.createServer((request, response) => {
  request.resume();
  const { pathname, searchParams } = new URL(request.url, serverOrigin);
  const json = (data, status = 200) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  const ok = data => json({ errCode: 0, data });
  if (pathname === '/api/auth/device/start') {
    const deviceCode = randomUUID(); logins.set(deviceCode, { user: selectedUser });
    return ok({ deviceCode, userCode: 'ABCD-1234', verificationUriComplete: `${serverOrigin}/login/device?device=${deviceCode}`,
      expiresAt: new Date(Date.now() + 60_000).toISOString(), intervalSeconds: 1 });
  }
  if (pathname === '/login/device') {
    const login = logins.get(searchParams.get('device'));
    if (login && request.method === 'POST') {
      login.token = randomUUID(); credentials.set(login.token, login.user);
    }
    return response.writeHead(200, { 'Content-Type': 'text/html' }).end(login?.token ? 'Approved' : '<form method="post"><button>Approve fixture</button></form>');
  }
  if (pathname === '/api/auth/device/token') {
    // Each test login completes before the next begins.
    const login = [...logins.values()].at(-1);
    return login?.token ? ok({ accessToken: login.token, user: profile(login.user), apiKey: { id: login.token } }) : json({ errCode: 409, errMessage: 'authorization_pending' }, 409);
  }
  const token = String(request.headers.authorization ?? '').replace(/^Bearer /, ''), user = credentials.get(token);
  if (!user) return json({ errCode: 401 }, 401);
  if (pathname === '/api/ai/usage' && request.method === 'GET') {
    billingReads.push(user);
    return ok(user === 'A' ? usageCatalog('en') : { balance: 3.25, entitlements: [] });
  }
  if (pathname === '/api/auth/me') return ok({ profile: profile(user), principal: { apiKeyId: token } });
  if (pathname === '/api/auth/logout') { credentials.delete(token); return ok({ revoked: true }); }
  return json({ errCode: 404 }, 404);
});

try {
  serverOrigin = `http://127.0.0.1:${await listen(issuer, '127.0.0.1')}`;
  const { directory: kernel } = await assertUpstream();
  const storeFile = path.join(temp, 'store.cjs');
  Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'),
    XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local/share'), XDG_CACHE_HOME: path.join(home, '.cache'),
    STEAMHARNESS_STUDIO_INTERNAL_SERVER_URL: serverOrigin });
  await mkdir(home);
  await build({
    stdin: {
      contents: `
        export { NodeAccountWorkspace } from './account-workspace-data-node';
        export { LocalNotifications, recordRun } from './notification-store';
        export { ProjectProcessManager } from './workflow-process-client';
      `,
      loader: 'ts',
      resolveDir: path.join(studioExtension, 'src'),
    },
    bundle: true, platform: 'node', format: 'cjs', outfile: storeFile,
  });
  const { NodeAccountWorkspace, LocalNotifications, recordRun, ProjectProcessManager } = (await import(pathToFileURL(storeFile).href)).default;
  const store = new NodeAccountWorkspace(createHash('sha256').update(JSON.stringify([serverOrigin, 'A'])).digest('hex'));
  processManager = new ProjectProcessManager(store.runs, '');
  await cp(path.join(ROOT, 'examples/workflow'), project, { recursive: true, filter: file => !['node_modules', '.data', 'dist'].includes(path.basename(file)) });
  const manifestFile = path.join(project, 'steamharness.json'), manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  Object.assign(manifest, { id: randomUUID(), name: 'Shared Workflow', projectInfo: { ...manifest.projectInfo, localizedNames: { en: 'Shared Workflow', 'zh-CN': '共享工作流' } } });
  await writeFile(manifestFile, JSON.stringify(manifest));
  const source = path.join(project, 'index.ts');
  const started = path.join(temp, 'refresh-started'), released = path.join(temp, 'refresh-released');
  const originalSource = await readFile(source, 'utf8');
  const echoBody = 'async run(input, context) { return (await steamharness.runStreamNode(previewNode, input, context)).output!; }';
  assert.ok(originalSource.includes(echoBody));
  await writeFile(source, `import { existsSync, appendFileSync } from 'node:fs';\n${originalSource.replace(echoBody, `async run(input, context) {
    if (input.subject === 'Survives refresh') {
      appendFileSync(${JSON.stringify(started)}, process.pid + '\\n');
      while (!existsSync(${JSON.stringify(released)})) {
        context.abortSignal.throwIfAborted();
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    return (await steamharness.runStreamNode(previewNode, input, context)).output!;
  }`)}`);
  const dependencies = path.join(project, 'node_modules');
  await mkdir(path.join(dependencies, '@steamharness'), { recursive: true });
  const packageFile = path.join(project, 'package.json'), packageJson = JSON.parse(await readFile(packageFile, 'utf8'));
  for (const [target, folder] of [['@steamharness/cli', 'cli'], ['steamharness', 'core'], ['esbuild', 'studio/node_modules/esbuild']]) {
    await symlink(path.join(root, folder), path.join(dependencies, target), process.platform === 'win32' ? 'junction' : 'dir');
    if (target !== 'esbuild') packageJson.devDependencies[target] = JSON.parse(await readFile(path.join(root, folder, 'package.json'), 'utf8')).version;
  }
  await writeFile(packageFile, JSON.stringify(packageJson));
  store.prepare();
  store.updateHistory(history => ({ ...history, recent: [{ uri: pathToFileURL(project).href, label: 'Shared Workflow', kind: 'folder', lastOpened: Date.now() }] }));
  const inbox=new LocalNotifications(store.runs);
  desktop = spawn(process.execPath, [path.join(root, 'cli/dist/index.js'), 'web', project, '--entry', 'main', '--host-account', store.owner, '--no-open', '--host-stdio', '--json'],
    { env: { ...process.env, STEAMHARNESS_CLI_AUTH_DIR: path.join(temp, 'cli-auth'), STEAMHARNESS_WEB_HOST: 'studio' }, stdio: ['pipe', 'pipe', 'inherit'] });
  desktop.stdin.write(`${JSON.stringify({ type: 'configure', surface: 'editor', platform: true })}\n`);
  const cli = createInterface({ input: desktop.stdout });
  let ready;
  cli.on('line', line => { try { const value = JSON.parse(line); if (value.type === 'ready') ready = value; } catch { /* Ignore log lines. */ } });
  await until(() => ready || (desktop.exitCode !== null && Promise.reject(new Error(`Desktop CLI exited: ${desktop.exitCode}`))), 'Desktop CLI failed to start.');
  const endpoint = new URL(ready.url), token = new URLSearchParams(endpoint.hash.slice(1)).get('session');
  const message = async (type, input = {}) => {
    const response = await fetch(new URL('/entries/main/api/message', endpoint), { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ type, ...input }) });
    if (!response.headers.get('content-type')?.includes('application/json')) {
      const retry = await fetch(new URL('/entries/main/api/retry', endpoint), { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
      throw new Error(`Workflow entry failed to start: ${await retry.text()}`);
    }
    const payload = await response.json(); assert.ok(response.ok, JSON.stringify(payload)); return payload.messages;
  };
  await message('workflow-run', { entrypointId: 'echo', params: { subject: 'From desktop' } });
  const first = await until(async () => (await message('ready'))[0].runs.find(run => run.status === 'success'), 'Desktop Workflow did not persist its output.');
  await message('workflow-rename', { id: first.id, title: 'Desktop run receipt' });
  recordRun(store.runs, manifest.id, project, { id: first.id, projectId: manifest.id, entryId: 'main', status: 'success' },
    { project: manifest.name, entries: manifest.entries, scope: '' });
  const noticeId = inbox.summary().latest.id;
  const listener = http.createServer(), port = await listen(listener, '127.0.0.1'); await close(listener);
  origin = `http://127.0.0.1:${port}`;
  runner = runManagedWeb({ directory: state, config: await webConfig({}, port),
    prepare: async () => ({ upstream: kernel, bundleClient: true, args: ['--server-data-dir', state, '--extensions-dir', path.join(temp, 'extensions'),
      '--disable-workspace-trust', '--telemetry-level', 'off', '--builtin-extensions-dir', await webBuiltins(state, kernel, studioExtension)] }) })
    .catch(error => { startupError = error; });
  await until(async () => { if (startupError) throw startupError; return (await fetch(origin).catch(() => undefined))?.ok; }, 'Studio Web failed to start.');
  browser = await chromium.launch({ headless: true, executablePath: process.env.STUDIO_START_TEST_BROWSER_PATH, args: ['--no-proxy-server'] });
  const open = async () => {
    const context = await browser.newContext({ locale: 'en-US' });
    await context.route(/^https:\/\/[^/]+\.vscode-cdn\.net\//u, route => route.abort());
    const page = await context.newPage(); await page.goto(origin, { waitUntil: 'domcontentloaded' });
    await page.locator('.studio-launchpad #lp-tab-library').waitFor({ timeout: 60_000 });
    return page;
  };
  const launchpad = page => page.locator('.studio-launchpad');
  const card = page => launchpad(page).locator('.lp-library-card').filter({ hasText: 'Shared Workflow' }).first();
  const login = async (page, user) => {
    selectedUser = user;
    await launchpad(page).locator('#lp-tab-profile').click();
    const view = launchpad(page).locator('#lp-page-profile');
    const approval = await popup(page, () => view.getByRole('button', { name: 'Sign in', exact: true }).click());
    await approval.getByRole('button', { name: 'Approve fixture' }).click();
    await launchpad(page).locator('.lp-account').getByText(`Fixture ${user}`, { exact: true }).waitFor();
    await approval.close();
    return view;
  };
  const page = await open();
  const view = await login(page, 'A');
  const footer = launchpad(page).locator('.lp-account');
  const preview = await checkUsageCard(page, footer, true, 'en');
  await page.mouse.move(520, 180);
  await preview.waitFor({ state: 'detached', timeout: 2500 });
  assert.deepEqual(billingReads, ['A']);
  await launchpad(page).locator('#lp-tab-notifications').click();
  const row = launchpad(page).locator('.lp-notice-main').filter({ has: page.locator('.lp-notice-title').getByText('Shared Workflow', { exact: true }) });
  await launchpad(page).locator('.lp-notice-main').first().waitFor();
  assert.match(await launchpad(page).locator('.lp-notice-list').textContent(), /Desktop run receipt/);
  await row.getByRole('img', { name: 'Unread' }).waitFor();
  await row.getByText('Desktop run receipt · Run completed', { exact: true }).waitFor();
  await row.locator('.lp-notice-mark[data-icon=success] img').evaluate(img => img.decode());
  assert.equal(await launchpad(page).locator('#lp-page-notifications').getByRole('checkbox').count(), 0);
  await row.click();
  await until(()=>inbox.get(noticeId)?.read,'Web did not persist the desktop notice acknowledgement.');
  await row.getByRole('img', { name: 'Unread' }).waitFor({ state: 'detached' });
  await launchpad(page).locator('.lp-notice-history').getByText('Desktop run receipt', { exact: true }).waitFor();
  inbox.change({action:'archive',ids:[noticeId]});
  await row.waitFor({ state: 'detached', timeout: 20_000 });
  console.log('[OK] The Web inbox reads, acknowledges and observes archival of a desktop notice.');
  await page.keyboard.press('Escape');
  await launchpad(page).locator('#lp-tab-library').click();
  await card(page).click();
  const details = launchpad(page).locator('.lp-project-details');
  const tab = await popup(page, () => details.getByRole('button', { name: 'Run project (IDE)', exact: true }).click());
  const workflowFrame = () => until(async () => {
    for (const candidate of tab.frames()) {
      if (await candidate.locator('#app[data-connection="connected"] #run-list .session').first().isVisible().catch(() => false)) return candidate;
    }
  }, 'Studio did not open the Workflow history.');
  const frame = await workflowFrame();
  await frame.getByRole('heading', { name: 'From desktop' }).waitFor();
  await frame.locator('#new').click();
  const echo = frame.locator('.workflow-entry[data-entrypoint="echo"]');
  if (!await echo.isVisible()) await frame.locator('.workflow-group').filter({ has: echo }).locator('summary').first().click();
  await echo.locator('summary').click();
  const draft = echo.locator('input[type="text"]');
  await draft.fill('From Web');
  const avatar = tab.locator('.studio-project-account .studio-profile-item:visible');
  const usage = await checkUsageCard(tab, avatar, false, 'en');
  const input = await draft.boundingBox();
  assert.ok(input);
  const overDraft = () => tab.mouse.move(input.x + 20, input.y + input.height / 2);
  // Jump directly from each hover target into the real cross-origin CLI Web frame.
  await overDraft();
  await usage.waitFor({ state: 'detached', timeout: 2500 });
  await avatar.hover();
  await usage.hover({ timeout: 3500 });
  await overDraft();
  await usage.waitFor({ state: 'detached', timeout: 2500 });
  assert.equal(await draft.inputValue(), 'From Web');
  assert.ok(await draft.evaluate(el => el === document.activeElement && document.hasFocus()));
  assert.deepEqual(await draft.boundingBox(), input);
  assert.deepEqual(billingReads, ['A', 'A'], 'Re-entering the same account uses the short-lived preview cache');
  console.log('[OK] Both native account previews read the signed-in usage and release the CLI Web frame without losing draft focus.');
  await frame.locator('#run').click();
  await frame.getByRole('heading', { name: 'From Web' }).waitFor();
  const runs = await until(async () => {
    const runs = (await message('ready'))[0].runs;
    return runs.length === 2 && runs.every(run => run.status === 'success') && runs;
  }, 'The desktop runner did not see the completed Web run.');
  assert.equal(runs[1].id, first.id);
  const foreground = await until(() => inbox.history(noticeId).items.find(item => item.target?.id === runs[0].id),
    'The foreground run was not recorded in notification history.');
  assert.equal(foreground.read, true);
  assert.equal(inbox.summary().unread, 0);
  console.log('[OK] Both CLI hosts saw the completed Web run, and its foreground notification was saved as read.');
  if (await frame.locator('#menu-toggle').isVisible()) await frame.locator('#menu-toggle').click();
  await frame.locator('#new').click();
  await echo.locator('input[type="text"]').fill('Survives refresh');
  await frame.locator('#run').click();
  await until(() => readFile(started, 'utf8').catch(() => ''), 'The refresh fixture did not start.');
  const live = await until(async () => (await message('ready'))[0].runs.find(run => run.status === 'running'), 'The live run was not persisted.');
  await tab.reload({ waitUntil: 'domcontentloaded' });
  const reopened = await workflowFrame();
  await reopened.locator('#app[data-run-state="running"]').waitFor({ timeout: 10_000 });
  assert.equal((await message('ready'))[0].runs.find(run => run.id === live.id)?.status, 'running');
  await writeFile(released, 'continue');
  await reopened.getByRole('heading', { name: 'Survives refresh' }).waitFor();
  await until(async () => (await message('ready'))[0].runs.find(run => run.id === live.id)?.status === 'success', 'The running task did not finish after refresh.');
  assert.equal((await readFile(started, 'utf8')).trim().split('\n').length, 1, 'Refresh must not start the task a second time.');
  console.log('[OK] Reloading the workbench reattaches to the same running Workflow; it finishes once.');
  // The IDE assistant shares its build with the library, but not its conversation storage.
  const { createLocalRuntimePersistence, emptyRuntimeRecord } = await import('../../core/dist/runtime-storage.js');
  const assistantId = 'a3aca697-b086-459b-84e4-d357ad2d9fb2';
  const buildRoot = path.join(store.runs, 'projects', assistantId, 'builds');
  const stamp = (await readdir(buildRoot)).find(name => /^[a-f0-9]{24}$/.test(name));
  assert.ok(stamp, 'The bundled assistant should be ready after the IDE has opened');
  const scope = 'workspaces/' + createHash('sha256').update(process.platform === 'win32' ? project.toLowerCase() : project).digest('hex');
  const persistence = createLocalRuntimePersistence({ directory: path.join(store.runs, 'projects', assistantId, scope, 'entries', 'main', 'runtime') });
  const sessionId = randomUUID(), turn = randomUUID(), messageId = 'assistant-' + turn;
  try {
    const lease = await persistence.acquire(sessionId);
    const record = emptyRuntimeRecord('conversation', sessionId);
    record.state = { id: sessionId, title: 'Exact assistant task', createdAt: Date.now(), updatedAt: Date.now() };
    record.messages = [{ id: messageId, value: { id: messageId, sessionRequestId: turn, role: 'assistant', status: 'success',
      content: 'Exact assistant response', createdAt: Date.now() } }];
    await lease.write(record);
  } finally { await persistence.close(); }
  recordRun(store.runs, assistantId, path.join(buildRoot, stamp, 'project'),
    { id: messageId, projectId: assistantId, sessionId, entryId: 'main', status: 'success' },
    { project: 'Assistant', entries: [{ entryId: 'main', name: 'Assistant' }], scope, assistant: { folder: pathToFileURL(project).href } });
  await launchpad(page).locator('#lp-tab-notifications').click();
  const receipt = launchpad(page).locator('.lp-notice-main').filter({hasText:'Exact assistant task'});
  await receipt.getByText(/workflow · Exact assistant task/).waitFor();
  await receipt.click();
  const history = launchpad(page).locator('.lp-notice-history');
  const ide = await popup(page, () => history.getByRole('button', { name: 'Open run' }).click());
  await ide.locator('.part.auxiliarybar[data-active-composite="studio-assistant"]').waitFor({timeout:45000});
  await until(async () => {
    for (const candidate of ide.frames()) {
      if (await candidate.locator('body[data-surface=assistant] [data-entry-turn="' + turn + '"]').isVisible().catch(() => false)) return true;
    }
  }, 'Notification did not reveal its assistant turn');
  await ide.close();
  console.log('[OK] Notification history reopens the exact assistant turn in the IDE sidebar.');
  assert.equal(inbox.change({ action: 'restore', ids: [noticeId + '-archived'] }), 1);
  await row.waitFor();
  await row.click();
  await history.locator('li').filter({ hasText: 'Desktop run receipt' }).getByRole('button', { name: 'Open run' }).click();
  await until(async () => {
    for (const candidate of page.frames()) {
      if (await candidate.getByRole('heading', { name: 'From desktop', exact: true }).isVisible().catch(() => false)) return true;
    }
  }, 'The notification history entry did not select its original Workflow run.');
  console.log('[OK] Notification history opens the original Workflow record, even with newer runs present.');
  const other = await open(); const otherView = await login(other, 'B');
  await launchpad(other).locator('.lp-account').hover();
  const otherUsage = other.locator('.studio-account-usage');
  await otherUsage.getByText('$3.25', { exact: true }).waitFor({ timeout: 3500 });
  assert.equal(await otherUsage.locator('.studio-usage-plan').count(), 0);
  assert.equal(billingReads.at(-1), 'B');
  await other.mouse.move(520, 180);
  await otherUsage.waitFor({ state: 'detached', timeout: 2500 });
  await launchpad(other).locator('#lp-tab-notifications').click();
  assert.equal(await launchpad(other).getByText('Desktop run receipt', { exact: true }).count(), 0);
  await launchpad(other).locator('#lp-tab-library').click();
  await launchpad(other).locator('.lp-library-loading').waitFor({ state: 'hidden' });
  assert.equal(await card(other).count(), 0);
  console.log('[OK] A separate account cannot see the shared project or notification.');
} finally {
  await browser?.close();
  if (desktop && desktop.exitCode === null && desktop.signalCode === null) {
    const exited = once(desktop, 'exit'); desktop.stdin.end();
    const kill = setTimeout(() => desktop.kill(), 5000);
    try { await exited; } finally { clearTimeout(kill); }
  }
  if (origin) await fetch(`${origin}/_studio/web/manage`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'stop' }) }).catch(() => undefined);
  await runner;
  if (processManager) await processManager.stop(AbortSignal.timeout(12_000));
  await close(issuer);
  await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
