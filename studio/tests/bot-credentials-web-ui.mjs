// Run with a built Core, CLI, Studio extension, and the real Studio Web workbench.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';
import { writeProjectFixture } from '../../cli/scripts/test-project-fixture.mjs';
import { ROOT, assertUpstream } from '../scripts/distribution.mjs';
import { webConfig } from '../scripts/web/config.mjs';
import { listen } from '../scripts/web/gateway.mjs';
import { runManagedWeb, webBuiltins } from '../scripts/web/launcher.mjs';
import { ProjectProcessManager } from '../extensions/studio-workstation/src/workflow-process-client.ts';

const kernel = process.env.STEAMHARNESS_TEST_STUDIO_KERNEL ?? (await assertUpstream()).directory;
const root = await mkdtemp(path.join(os.tmpdir(), 'studio-web-bot-credentials-'));
const home = path.join(root, 'home'), project = path.join(root, 'project'), serverData = path.join(root, 'server');
const cli = path.resolve(ROOT, '../cli'), core = path.resolve(ROOT, '../harness'), extension = path.join(ROOT, 'extensions/studio-workstation');
const secret = `fixture-only-${randomUUID()}`, digest = createHash('sha256').update(secret).digest('hex');
const projectId = randomUUID(), slot = { name: 'fixture-service', kind: 'structured', fields: ['token'] };
const list = { connector: 'host', operation: 'vault.list', args: {} };
const run = { name: slot.name, connector: 'host', operation: 'command.run', args: { kind: slot.kind, program: process.execPath,
  argv: ['-e', `if (require('crypto').createHash('sha256').update(process.env.FIXTURE_TOKEN || '').digest('hex') !== '${digest}') process.exit(1); console.log('fixture-command-ok');`],
  env: { FIXTURE_TOKEN: 'Token' } } };
let browser, runner, origin, startupError;
const until = async (read, message, timeout = 30_000) => {
  for (const deadline = Date.now() + timeout; Date.now() < deadline;) {
    const result = await read(); if (result) return result;
    await delay(100);
  }
  assert.fail(message);
};
const checkFiles = async directory => {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) await checkFiles(file);
    else if (entry.isFile()) assert.ok(!(await readFile(file)).includes(secret), `Plain credential written to ${entry.name}`);
  }
};
try {
  await mkdir(path.join(project, 'node_modules/@steamharness'), { recursive: true });
  await mkdir(path.join(home, '.steamharness/studio/User'), { recursive: true });
  await mkdir(path.join(serverData, 'extensions'), { recursive: true });
  Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local/share'), STEAMHARNESS_SERVER_URL: '', STEAMHARNESS_SERVER_ADMIN_KEY: '', STEAMHARNESS_CLI_AUTH_DIR: path.join(home, 'auth'),
    STEAMHARNESS_STUDIO_INTERNAL: '', STEAMHARNESS_STUDIO_INTERNAL_MODULE: '' });
  for (const [source, name] of [[cli, '@steamharness/cli'], [core, 'steamharness']]) {
    await symlink(source, path.join(project, 'node_modules', name), process.platform === 'win32' ? 'junction' : 'dir');
  }
  const version = JSON.parse(await readFile(path.join(core, 'package.json'), 'utf8')).version;
  await writeProjectFixture(path.join(project, 'package.json'), JSON.stringify({ id: projectId, name: 'credential-fixture', type: 'module',
    devDependencies: { steamharness: version, '@steamharness/cli': version }, defaultEntry: 'main',
    entries: [{ entryId: 'main', name: 'Credential fixture', type: 'bot', root: '.', entry: 'index.ts', folderContext: true }] }));
  await writeFile(path.join(project, 'index.ts'), `
    import * as steamharness from 'steamharness';
    import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from ${JSON.stringify(pathToFileURL(path.join(core, 'node_modules/@earendil-works/pi-ai/dist/index.js')).href)};
    const model = fauxProvider({ models: [{ id: 'fixture', contextWindow: 20000, maxTokens: 400 }] });
    const models = createModels(); models.setProvider(model.provider);
    const capture = ${JSON.stringify(slot)}, list = ${JSON.stringify(list)}, run = ${JSON.stringify(run)};
    const step = request => {
      if (JSON.stringify(request.messages).includes('fixture-only-')) throw new Error('Secret entered model context');
      const last = request.messages.at(-1), user = request.messages.findLast(message => message.role === 'user');
      if (last.role === 'toolResult') {
        const result = JSON.parse(last.content[0].text);
        const value = result.structure?.fields?.map(field => field.name).join(',') ?? result.data?.stdout?.trim() ?? result.data?.credentials?.map(row => row.name).join(',');
        return fauxAssistantMessage('Fixture: ' + result.status + (value ? ':' + value : ''));
      }
      const text = JSON.stringify(user), tool = text.includes('Save the fixture') ? 'bot_credentials_request' : 'bot_credentials_use';
      if (!getCurrentTools(request.messages).some(item => item.name === tool)) return fauxAssistantMessage('Fixture: tool unavailable');
      const args = tool === 'bot_credentials_request' ? capture : text.includes('List credentials') ? list : run;
      return fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: 'toolUse' });
    };
    model.setResponses(Array.from({ length: 24 }, () => step));
    export const executor = steamharness.defineBot({ engine: 'agent', agent: {
      models, resolvedModel: models.getModel('faux', 'fixture'), tools: ['bash'], paramOptions: { fields: { provider: false, model: false } },
    } }); export default executor;
  `);
  await writeFile(path.join(home, '.steamharness/studio/User/settings.json'), JSON.stringify({ 'studio.agent.permissionPolicy': 'auto', 'git.enabled': false, 'workbench.startupEditor': 'none' }));
  const probe = createServer();
  const port = await listen(probe, '127.0.0.1');
  await new Promise(resolve => probe.close(resolve));
  origin = `http://127.0.0.1:${port}`;
  runner = runManagedWeb({ directory: serverData, config: await webConfig({}, String(port)), prepare: async () => ({ upstream: kernel, args: [
    '--server-data-dir', serverData, '--extensions-dir', path.join(serverData, 'extensions'), '--default-folder', project,
    '--builtin-extensions-dir', await webBuiltins(serverData, kernel, extension), '--disable-workspace-trust', '--telemetry-level', 'off',
  ] }) }).catch(error => { startupError = error; });
  await until(async () => { if (startupError) throw startupError; return readFile(path.join(serverData, 'instance.json')).catch(() => undefined); }, 'Studio Web fixture did not start.');
  browser = await chromium.launch({ channel: process.env.STEAMHARNESS_UI_BROWSER ?? 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: 'en-US' });
  page.setDefaultTimeout(25_000);
  const traffic = [], states = [], errors = [], requests = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', async response => {
    if (!response.url().includes('/api/message')) return;
    const body = await response.json().catch(() => ({}));
    for (const message of body.messages ?? []) if (message.type === 'state') states.push({ credentials: message.botCredentials,
      turns: message.sessions?.flatMap(session => session.messages?.map(item => [item.status, item.error, item.content])) });
    if (!response.ok()) errors.push(body.message);
  });
  page.on('request', request => {
    if (request.url().includes('/p/')) traffic.push(request.postData() ?? '', JSON.stringify(request.headers()));
    if (request.url().includes('/api/message')) requests.push(request.postDataJSON()?.type);
  });
  await page.goto(`${origin}/?folder=${encodeURIComponent(project)}`, { waitUntil: 'domcontentloaded' });
  await page.locator('.studio-titlebar-primary-run').click({ timeout: 60_000 });
  const botFrame = async () => until(async () => {
    for (const frame of page.frames()) {
      if (frame.url().includes('/entries/main/') && await frame.locator('#message:enabled').isVisible().catch(() => false)) return frame;
    }
  }, 'The fixture Bot did not open.');
  let frame = await botFrame();
  const manage = async () => {
    await frame.locator('#project-info').click();
    await frame.getByRole('button', { name: 'Credential management', exact: true }).click();
    return page.getByRole('dialog', { name: 'Credential management', exact: true });
  };
  const send = async text => { const composer = frame.locator('#message:enabled'); await composer.fill(text); await composer.press('Enter'); };
  let vault = await manage();
  await vault.getByText('No saved credentials.', { exact: true }).waitFor();
  await vault.getByRole('button', { name: 'Close' }).click();
  await frame.locator('#project-information-dialog').press('Escape');
  await frame.locator('#project-information-dialog').waitFor({ state: 'hidden' });
  await send('Save the fixture');
  await frame.getByRole('button', { name: 'Open secure input' }).click().catch(async error => {
    const state = await frame.locator('#app').innerText();
    throw new Error(`The fixture Bot did not request secure input: ${JSON.stringify({ state: state.slice(-1500), requests, states: states.slice(-3), errors })}`, { cause: error });
  });
  const capture = page.getByRole('dialog', { name: 'Save credential', exact: true });
  await capture.locator('input[type=password]').fill(JSON.stringify({ Token: secret, extra: 'arbitrary fixture' }));
  await capture.getByRole('button', { name: 'Save credential', exact: true }).click();
  await frame.getByText('Fixture: saved:Token,extra', { exact: true }).waitFor();
  const cards = frame.locator('.result-card[aria-label="Credential saved securely"]');
  assert.equal(await cards.count(), 1);
  await send('List credentials');
  await frame.getByText(`Fixture: ok:${slot.name}`, { exact: true }).waitFor();
  await send('Run fixture command');
  await frame.getByText('Fixture: ok:fixture-command-ok', { exact: true }).waitFor();
  assert.equal(await cards.count(), 1);
  assert.equal(await page.getByText('Allow once', { exact: true }).count(), 0);
  const previous = frame.url();
  await page.reload({ waitUntil: 'domcontentloaded' });
  frame = await botFrame();
  assert.notEqual(frame.url(), previous);
  vault = await manage();
  await vault.getByText(slot.name, { exact: true }).waitFor();
  assert.ok(!traffic.some(record => record.includes(secret) || record.includes('x-steamharness-preview-credential')));
  await checkFiles(path.join(home, '.steamharness/accounts'));
  console.log('Studio Web credential management, secure capture, masked receipt, list, automatic command, and reload passed.');
} finally {
  await browser?.close();
  if (origin && runner && !startupError) await fetch(`${origin}/_studio/web/manage`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'stop' }), signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
  await runner;
  await new ProjectProcessManager(path.join(home, '.steamharness/accounts/local'), path.join(extension, 'dist/workflow-process-service.cjs')).stop(AbortSignal.timeout(10_000)).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
}
