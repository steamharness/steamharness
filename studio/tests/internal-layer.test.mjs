import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';

async function fixture(t, source, env = { uiKind: 1 }) {
  const directory = await mkdtemp(path.join(tmpdir(), 'studio-layer-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const original = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
  });
  delete process.env.STEAMHARNESS_STUDIO_INTERNAL;
  delete process.env.STEAMHARNESS_STUDIO_INTERNAL_MODULE;
  delete process.env.STEAMHARNESS_STUDIO_NODE_RUNTIME;
  delete process.env.STEAMHARNESS_STUDIO_PROFILE;
  if (source) {
    const layer = path.join(directory, 'layer.mjs');
    await writeFile(layer, source);
    process.env.STEAMHARNESS_STUDIO_INTERNAL = '1';
    process.env.STEAMHARNESS_STUDIO_INTERNAL_MODULE = pathToFileURL(layer).href;
  }
  const entry = path.resolve('extensions/studio-workstation/src/extension-node.ts');
  const stubs = {
    './localization-host': '',
    './extension': `import * as vscode from 'vscode'; export async function activate(context, _runtime, account, activateServices) {
      const provider = id => ({id, dispose() {}});
      account.registerModelCatalogProvider = () => provider('models');
      account.registerSectionProvider = section => provider(section.id);
      if (context.subscriptions) await activateServices({context, vscode, account, output:{ appendLine() {} }});
      return process.env.STEAMHARNESS_STUDIO_NODE_RUNTIME;
    }`,
    './workflow-runtime-node': 'export function createProjectRuntime() { return {}; }',
    './workflow-auth': `export async function activateProjectAccount(context, writeLock, _platform, server, _digest, _remote, sessions, _workspace, device, modelStorage, grantStorage, storageOptions) {
        context.usesLocalSessions = !!sessions;
        context.sessionDirectory = sessions?.directory;
        context.grantStorageDirectory = grantStorage?.directory;
        context.modelStorageDirectory = modelStorage?.directory;
        context.migrateLegacyModels = storageOptions?.migrateLegacyModels;
        if (context.readDeviceIdentity && device) context.deviceIdentity = (await device(server)).instanceId;
        if (context.globalStorageUri) context.modelLockDirectory = await writeLock(() => undefined);
        return { onDidChange() {return {dispose(){}}}, getConnection() {}, getState() { return { status: 'signed-out' }; } };
      }`,
    './user-models-node': `export class LocalUserModelStorage { constructor(directory) { this.directory = directory; } }
      export class LocalProjectGrantStorage extends LocalUserModelStorage {}
      export function withUserModelWriteLock(directory) { return directory; }`,
    './node-runtime-host': `export async function activateNodeRuntime() {}`,
    'profile-os': `import os from 'node:os'; export default { ...os, homedir: () => ${JSON.stringify(directory)} };`,
  };
  const outfile = path.join(directory, 'entry.mjs');
  await build({ entryPoints: [entry], outfile, bundle: true, platform: 'node', format: 'esm', banner:{js:'import {createRequire} from "node:module";const require=createRequire(import.meta.url);'}, plugins: [{
    name: 'host-fixture', setup(builder) {
      builder.onResolve({ filter: /^vscode$/ }, () => ({ path: 'vscode', namespace: 'fixture' }));
      builder.onResolve({ filter: /^@vscode\/l10n$/ }, () => ({ path: 'l10n', namespace: 'fixture' }));
      builder.onResolve({ filter: /^node:os$/ }, args => {
        if (args.importer.endsWith(path.join('project-manifest', 'filesystem.mjs'))) return { path: 'profile-os', namespace: 'fixture' };
      });
      builder.onResolve({ filter: /^\.\// }, args => {
        if (args.importer === entry && args.path in stubs) return { path: args.path, namespace: 'fixture' };
      });
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: args.path === 'l10n' ? 'export function config() {} export function t(value) { return value; }' : args.path === 'vscode'
          ? `export const env = ${JSON.stringify({ language: 'en', ...env })}; export const UIKind = { Desktop: 1 }; export class EventEmitter {};
            export const workspace = {}; export const Uri = {};
            export const extensions = { onDidChange() { return { dispose() {} }; } };
            export const languages = { registerCodeLensProvider() { return { dispose() {} }; } };
            export const window = { async showWarningMessage() {}, registerWebviewViewProvider(id, provider) { return { id, provider, dispose() {} }; } };
            export const commands = { async executeCommand() { return false; }, registerCommand(id, run) { return { id, run, dispose() {} }; } };`
          : stubs[args.path] ?? '' }));
    },
  }] });
  return { directory, host: await import(pathToFileURL(outfile).href) };
}

test('standalone startup registers both AI providers and the Store before sign-in', async t => {
  const { host } = await fixture(t);
  const context = { subscriptions: [] };
  assert.equal(await host.activate(context), undefined);
  assert.equal(process.env.STEAMHARNESS_STUDIO_NODE_RUNTIME, undefined);
  assert.ok(context.subscriptions.some(command => command.id === 'studio.internalImportStoreVersion'));
  assert.ok(context.subscriptions.some(command => command.id === 'studio.internalControlProjectTransfer'));
  assert.ok(context.subscriptions.some(command => command.id === 'studio.openStoreInBrowser'));
  const store = context.subscriptions.find(entry => entry.id === 'studio.launchpadStore');
  assert.ok(store?.provider, 'Store must have a provider');
  for (const id of ['system-ai','models','studio.connectSystemAi','studio.internalNotifications']) assert.equal(context.subscriptions.filter(item => item.id === id).length, 1);
  let receive, reply;
  const view = {
    visible: true,
    webview: {
      onDidReceiveMessage(callback) { receive = callback; return { dispose() {} }; },
      async postMessage(value) { reply = value; return true; },
    },
    onDidChangeVisibility() {}, onDidDispose() {},
  };
  store.provider.resolveWebviewView(view, undefined, { isCancellationRequested: false });
  assert.match(view.webview.html, /surface=studio/);
  const fetcher = t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.credentials, 'omit');
    return Response.json({ errCode: 0, data: { items: [] } });
  });
  await receive({ type: 'store-request', requestId: '11111111-1111-4111-8111-111111111111', method: 'GET', path: '/api/store/entries' });
  assert.equal(reply.status, 200);
  const requestId = '11111111-1111-4111-8111-111111111111';
  for (const path of ['/api/store/ai-plans?q=sample&kind=pack&page=2', '/api/store/ai-plans/42']) {
    await receive({ type: 'store-request', requestId, method: 'GET', path });
    assert.equal(reply.status, 200);
  }
  for (const path of ['/api/store/ai-plans/42/pay', '/api/store/ai-plans?target=test', '/api/store/ai-plans/1#x',
    '/api/store/ai-plans?q=x&q=y', '/api/store/ai-plans/1?detail=1', '/api/store/orders', '/api/store/payments']) {
    await receive({ type: 'store-request', requestId, method: 'GET', path });
    assert.equal(reply.status, 403);
  }
  await receive({ type: 'store-request', requestId, method: 'POST', path: '/api/store/ai-plans' });
  assert.equal(reply.status, 403);
  assert.equal(fetcher.mock.callCount(), 3);
  assert.match(view.webview.html, /store-open-account/);
});

test('workspace startup keeps a single Store import handler', async t => {
  const { host } = await fixture(t, 'export const platform = true; export function prepare() { process.env.STEAMHARNESS_STUDIO_NODE_RUNTIME = "prepared"; }');
  const context = { subscriptions: [] };
  await host.activate(context);
  for (const id of ['studio.internalImportStoreVersion','studio.launchpadStore','system-ai','models']) assert.equal(context.subscriptions.filter(item => item.id === id).length, 1);
});

for (const [label, env, expectLocal] of [
  ['local desktop', { uiKind: 1 }, true],
  ['browser with Node host', { uiKind: 2 }, false],
  ['remote desktop workspace', { uiKind: 1, remoteName: 'ssh-remote' }, false],
]) {
  test(`${label} uses the expected account session and model storage backends`, async t => {
    const { host, directory } = await fixture(t, 'export const platform = true; export function prepare() { process.env.STEAMHARNESS_STUDIO_NODE_RUNTIME = "prepared"; }', env);
    const context = { globalStorageUri: { scheme: 'vscode-userdata', fsPath: directory }, subscriptions: [] };
    await host.activate(context);
    assert.equal(context.usesLocalSessions, expectLocal);
    const modelsDirectory = expectLocal ? path.join(directory, '.steamharness', 'studio', 'user-models') : undefined;
    assert.equal(context.modelStorageDirectory, modelsDirectory);
    assert.equal(context.grantStorageDirectory, path.join(expectLocal ? path.join(directory, '.steamharness', 'studio') : directory, 'project-access'));
    assert.equal(context.modelLockDirectory, modelsDirectory ?? directory);
  });
}

test('the same desktop profile restores its own device and keeps grants under the shared account scope', async t => {
  const { host, directory } = await fixture(t);
  const makeContext = () => ({ globalStorageUri: { scheme: 'file', fsPath: directory }, subscriptions: [], readDeviceIdentity: true });
  const standard = makeContext();
  await host.activate(standard);
  process.env.STEAMHARNESS_STUDIO_PROFILE = 'review';
  const profile = makeContext();
  await host.activate(profile);

  const product = path.join(directory, '.steamharness');
  assert.equal(standard.sessionDirectory, path.join(product, 'studio', 'desktop-auth', 'account-sessions'));
  assert.equal(profile.sessionDirectory, path.join(product, 'studio-review', 'desktop-auth', 'account-sessions'));
  assert.equal(profile.modelStorageDirectory, path.join(product, 'studio-review', 'user-models'));
  assert.equal(profile.grantStorageDirectory, standard.grantStorageDirectory);
  assert.equal(profile.modelLockDirectory, standard.modelLockDirectory);
  assert.equal(standard.migrateLegacyModels, true);
  assert.equal(profile.migrateLegacyModels, false);
  assert.notEqual(profile.deviceIdentity, standard.deviceIdentity);
  const restarted = makeContext();
  await host.activate(restarted);
  assert.equal(restarted.deviceIdentity, profile.deviceIdentity);

  await symlink(path.join(product, 'studio'), path.join(product, 'studio-linked'), process.platform === 'win32' ? 'junction' : 'dir');
  process.env.STEAMHARNESS_STUDIO_PROFILE = 'linked';
  await assert.rejects(host.activate(makeContext()), /Invalid local storage directory/);
});

test('environment module paths cannot inject code into Studio', async t => {
  const { host } = await fixture(t, "throw new Error('unexpected module load')");
  const context = {subscriptions: []};
  await host.activate(context);
  assert.ok(context.subscriptions.some(item => item.id === 'system-ai'));
});
