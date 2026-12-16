import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
    './workflow-auth': 'export const studioAuthChannel="dev"; export async function activateProjectAccount(context, ...options) { context.usesLocalSessions = !!options[5]; return { getConnection() {}, getState() { return { status: "signed-out" }; } }; }',
    './user-models-node': 'export function withUserModelWriteLock() {}',
    './node-runtime-host': `export async function activateNodeRuntime() {
      if (process.env.STEAMHARNESS_STUDIO_INTERNAL === '1' && process.env.STEAMHARNESS_STUDIO_NODE_RUNTIME !== 'prepared') throw new Error('Runtime resolved before preparation');
    }`,
  };
  const outfile = path.join(directory, 'entry.mjs');
  await build({ entryPoints: [entry], outfile, bundle: true, platform: 'node', format: 'esm', plugins: [{
    name: 'host-fixture', setup(builder) {
      builder.onResolve({ filter: /^vscode$/ }, () => ({ path: 'vscode', namespace: 'fixture' }));
      builder.onResolve({ filter: /^@vscode\/l10n$/ }, () => ({ path: 'l10n', namespace: 'fixture' }));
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

test('optional layer preparation completes before desktop runtime initialization', async t => {
  const { host } = await fixture(t, `export async function prepare() { await Promise.resolve(); process.env.STEAMHARNESS_STUDIO_NODE_RUNTIME = 'prepared'; }`);
  const context = { subscriptions: [] };
  assert.equal(await host.activate(context), 'prepared');
  assert.ok(context.subscriptions.some(command => command.id === 'studio.internalStoreExtension'));
});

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
  for (const id of ['system-ai','models','studio.connectSystemAi']) assert.equal(context.subscriptions.filter(item => item.id === id).length, 1);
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
  assert.equal(fetcher.mock.callCount(), 1);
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
  test(`${label} uses the expected account session backend`, async t => {
    const { host, directory } = await fixture(t, 'export const platform = true; export function prepare() { process.env.STEAMHARNESS_STUDIO_NODE_RUNTIME = "prepared"; }', env);
    const context = { globalStorageUri: { scheme: 'vscode-userdata', fsPath: directory }, subscriptions: [] };
    await host.activate(context);
    assert.equal(context.usesLocalSessions, expectLocal);
  });
}

test('a failing layer preparation cannot silently start projects with the host runtime', async t => {
  const { host } = await fixture(t, `export async function prepare() { throw new Error('Runtime preparation failed'); }`);
  await assert.rejects(host.activate({}), /Runtime preparation failed/);
});
