import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import test from 'node:test';
import { register } from 'tsx/esm/api';
import { developmentExtensionSource } from '../extensions/studio-workstation/src/store-source.mts';
register();
const { compatible, isTrustedPackage, isBoundPreview, isStorePackage, installVerified } = await import('../extensions/studio-workstation/src/store-extension-package.ts');
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const key = publicKey.export({type:'spki',format:'der'}).toString('base64');
test('a separate signed extension server is opt-in for loopback development only', () => {
  const server = 'http://127.0.0.1:7126';
  const env = { STEAMHARNESS_SERVICE_CHANNEL: 'dev', STEAMHARNESS_STORE_DEV_EXTENSION_URL: 'http://localhost:7127', STEAMHARNESS_STORE_DEV_VERIFY_KEY: key };
  assert.deepEqual(developmentExtensionSource(server, env), { server: 'http://localhost:7127', key });
  assert.equal(developmentExtensionSource('https://external.test', env), undefined);
  assert.equal(developmentExtensionSource(server, { ...env, STEAMHARNESS_SERVICE_CHANNEL: 'main' }), undefined);
  assert.equal(developmentExtensionSource(server, { ...env, STEAMHARNESS_STORE_DEV_VERIFY_KEY: '' }), undefined);
  for (const target of ['https://external.test', 'http://user@127.0.0.1', 'http://localhost/example']) {
    assert.throws(() => developmentExtensionSource(server, { ...env, STEAMHARNESS_STORE_DEV_EXTENSION_URL: target }));
  }
});
const bytes = Buffer.from('zip bytes');
const p = { title: 'CAD', entryId: randomUUID(), releaseId: randomUUID(), extensionId: 'steamharness.cad-preview', version: '1.0.0', engine: '^1.100.0',
  platform: 'universal', web: true, category: 'preview', formats: ['.dxf'], size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
p.signature = sign(null, Buffer.from(JSON.stringify(['steamharness.vsix.v1',p.entryId,p.releaseId,p.extensionId,p.version,p.engine,p.platform,p.web,p.category,p.formats,p.size,p.sha256])),privateKey).toString('base64');

test('signed releases cannot be substituted or installed with an unknown key', async () => {
  assert.ok(isTrustedPackage(p,key)); assert.equal(isTrustedPackage(p,''),false);
  for (const patch of [{version:'2.0.0'},{releaseId:randomUUID()},{extensionId:'steamharness.other'},{formats:['.abc']},{engine:'*'},{platform:'web'}]) {
    assert.equal(isTrustedPackage({...p,...patch},key),false);
  }
  let called = false;
  await assert.rejects(installVerified(p,key,Buffer.alloc(bytes.length),async()=>{ called=true; })); assert.equal(called,false);
});
test('malformed metadata and non-preview bindings do not reach preview controls', () => {
  for (const patch of [{ formats: {} }, { formats: [3] }, { title: {} }, { platform: [] }, { version: 'v1.0.0' }, { entryId: [p.entryId] }]) {
    assert.equal(isStorePackage({ ...p, ...patch }), false);
  }
  assert.equal(isBoundPreview({ ...p, capability: 'preview.cad' }), true);
  for (const patch of [{ capability: 'other' }, { category: 'tool', capability: 'preview.cad' }, { capability: 'preview.' }, {}]) {
    assert.equal(isBoundPreview({ ...p, ...patch }), false);
  }
});
test('installation uses verified bytes and always removes temporary VSIX files', async () => {
  let file;
  await assert.rejects(installVerified(p,key,bytes,async path => { file=path;assert.deepEqual(await readFile(path),bytes);throw new Error('aborted'); }), /aborted/);
  await assert.rejects(stat(file),{code:'ENOENT'});
  assert.ok(compatible(p,'1.140.0',true)); assert.equal(compatible(p,'1.60.0',false),false);
  assert.equal(compatible({...p,web:false},'1.140.0',true),false);
});

async function extensionHost(t) {
  const { outputFiles } = await build({ entryPoints: ['extensions/studio-workstation/src/store-extensions-node.ts'],
    write: false, bundle: true, format: 'cjs', platform: 'node', external: ['vscode'],
    define: { __STEAMHARNESS_STORE_VERIFY_KEY__: JSON.stringify(key) } });
  const installed = { id: 'steamharness.visio-preview', packageJSON: { version: '0.1.0', contributes: { customEditors: [{ selector: [{ filenamePattern: '*.vsdx' }] }] } } };
  const calls = [], transfers = [], commands = new Map(), module = { exports: {} };
  const host = { scope: 'guest-store', calls, transfers, commands, confirmations: 0, confirm: true, errors: [] };
  const vscode = {
    version: '1.140.0', env: { uiKind: 1 }, UIKind: { Web: 2 }, Uri: { file: path => path },
    EventEmitter: class { fire() {} },
    languages: { registerCodeLensProvider() {} },
    extensions: { all: [installed], getExtension: id => id === installed.id ? installed : id === p.extensionId && host.runtime ? { packageJSON: { version: host.runtime } } : undefined, onDidChange() {} },
    window: { showWarningMessage: async (message, _options, confirm) => { host.prompt = { message, confirm }; host.confirmations++; return host.confirm ? confirm : undefined; },
      showInformationMessage(message) { host.info = message; },
      showErrorMessage(message) { host.errors.push(message); } },
    commands: { registerCommand: (id, handler) => { commands.set(id, handler); return { dispose: () => commands.delete(id) }; },
      async executeCommand(name, value, reveal) {
      if (name === 'studio.internalInstalledPreviewVersions') return host.registered ? { [p.extensionId]: host.registered } : {};
      if (name === 'studio.internalProjectTransfer') {
        transfers.push({ ...value, reveal });
        return host.onTransfer?.(value);
      }
      if (name === 'workbench.extensions.installExtension') {
        assert.deepEqual(await readFile(value), bytes);
        await host.install?.();
      }
      calls.push(name);
    } },
  };
  const require = createRequire(import.meta.url);
  new Function('module', 'exports', 'require', outputFiles[0].text)(module, module.exports, id => id === 'vscode' ? vscode : require(id));
  const subscriptions = [];
  module.exports.registerStoreExtensions({ subscriptions }, () => 'https://store.test', {
    getConnection: () => host.session, getStoreScopeKey: () => host.scope,
    onDidChange: fn => { host.accountChanged = fn; return { dispose() {} }; },
  });
  t.after(() => subscriptions.forEach(s => s?.dispose?.()));
  return Object.assign(host, { run: commands.get('studio.internalStoreExtension'), control: commands.get('studio.internalControlPreviewTransfer') });
}

test('host rechecks a preview binding after download and preserves local previews offline', async t => {
  const host = await extensionHost(t);
  const { run, calls, transfers } = host;
  let switchDuringDownload = false;
  let binding = { ...p, capability: 'preview.cad' }, removeOnDownload = true, offline = false;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.redirect, 'error'); assert.equal(init.credentials, 'omit');
    if (url.endsWith('/download') && binding.priceCents) assert.equal(init.headers.Authorization, 'Bearer local-test');
    else assert.equal(init.headers?.Authorization, undefined);
    if (offline) throw new Error('offline');
    if (url.endsWith('/download')) {
      if (removeOnDownload) binding = p;
      if (switchDuringDownload) host.session = undefined;
      return new Response(bytes);
    }
    return Response.json({ errCode: 0, data: url.endsWith('/bindings') ? { items: [binding] } : binding });
  });
  const state = await run({ action: 'list' });
  assert.equal(state.items.length, 2);
  const request = { ...state.items[0], action: 'preview' };
  await assert.rejects(run(request));
  assert.deepEqual(calls, []);
  assert.deepEqual(transfers.map(p => p.stage), ['downloading', 'downloading', 'verifying', 'failed']);
  assert.match(transfers.at(-1).reason, /verify the preview package/);
  assert.equal(transfers.at(-1).controllable, true);
  binding = { ...p, capability: 'preview.cad' }; removeOnDownload = false;
  assert.equal(await run(request), true);
  binding={ ...p, priceCents:1500, extensionId:'sh-0123456789abcdef.cad' };
  binding.signature = sign(null, Buffer.from(JSON.stringify(['steamharness.vsix.v1',binding.entryId,binding.releaseId,binding.extensionId,binding.version,binding.engine,binding.platform,binding.web,binding.category,binding.formats,binding.size,binding.sha256])),privateKey).toString('base64');
  const install={action:'install',entryId:p.entryId,releaseId:p.releaseId};
  await assert.rejects(run(install));
  host.session={serverUrl:'https://other.test',accessToken:'unrelated'};
  await assert.rejects(run(install));
  host.session={serverUrl:'https://store.test',accessToken:'local-test'};
  switchDuringDownload = true;
  await assert.rejects(run(install));
  switchDuringDownload = false;
  host.session = { serverUrl: 'https://store.test', accessToken: 'local-test' };
  assert.equal(await run(install),true);
  assert.equal(transfers.at(-1).stage, 'complete');
  assert.doesNotMatch(JSON.stringify(transfers), /local-test|store\.test|signature|sha256/);
  const count = transfers.length;
  offline = true;
  const local = await run({ action: 'list' });
  assert.ok(local.error); assert.deepEqual(local.items[0].formats, ['.vsdx']);
  assert.equal(await run({ ...local.items[0], action: 'uninstall' }), true);
  assert.equal(transfers.length, count);
  assert.deepEqual(calls, ['workbench.extensions.installExtension','workbench.extensions.installExtension', 'workbench.extensions.uninstallExtension']);
});

const binding = { ...p, capability: 'preview.cad' };
const request = { action: 'preview', extensionId: p.extensionId, entryId: p.entryId, releaseId: p.releaseId, capability: binding.capability, format: '.dxf' };

test('preview updates track both versions, confirm the installed VSIX and distinguish the loaded version until reload', async t => {
  const f = await extensionHost(t);
  f.runtime = f.registered = '0.9.0';
  let downloads = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/download')) { downloads++; return new Response(bytes); }
    return Response.json({ data: url.endsWith('/bindings') ? { items: [binding] } : binding });
  });
  const first = async () => (await f.run({ action: 'list' })).items[0];
  assert.equal((await first()).updateAvailable, true);
  f.confirm = false;
  assert.equal(await f.run(request), false);
  assert.deepEqual(f.prompt, { message: 'Update steamharness.cad-preview from v0.9.0 to v1.0.0?', confirm: 'Update' });
  assert.equal(downloads, 0);
  f.confirm = true;
  await assert.rejects(f.run(request), /Could not confirm the update/);
  assert.equal(f.transfers.at(-1).stage, 'failed');
  assert.equal((await first()).installed, '0.9.0');
  f.install = () => { f.registered = p.version; };
  const { id, scope } = f.transfers.at(-1);
  assert.equal(await f.control(id, scope, 'retry'), true);
  assert.ok(f.transfers.every(row => row.id === id && row.source === 'preview' && row.kind === 'update' &&
    row.previousVersion === '0.9.0' && row.version === '1.0.0'));
  assert.equal(f.transfers.at(-2).message, 'Updating preview to v1.0.0...');
  assert.equal(f.transfers.at(-1).stage, 'complete');
  const pendingReload = await first();
  assert.equal(pendingReload.installed, p.version);
  assert.equal(pendingReload.loadedVersion, '0.9.0');
  assert.equal(pendingReload.updateAvailable, false);
  assert.equal(await f.run(request), false);
  assert.equal(downloads, 2, 'a stale window does not download the installed version again');
  assert.match(f.info, /Reload Studio/);
  f.runtime = p.version;
  assert.equal((await first()).loadedVersion, undefined);
  f.runtime = f.registered = '1.1.0';
  assert.equal((await first()).updateAvailable, false, 'switching back is not an upgrade');
  f.confirm = false;
  await f.run(request);
  assert.equal(f.prompt.confirm, 'Switch to 1.0.0');
});

test('file and Store installs report actual streamed bytes, then verification and native installation without revealing Downloads', async t => {
  const f = await extensionHost(t);
  const { transfers } = f;
  const installing = Promise.withResolvers(), finish = Promise.withResolvers();
  f.install = () => { installing.resolve(); return finish.promise; };
  f.session = { serverUrl: 'https://store.test', accessToken: 'must-stay-local' };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.headers?.Authorization, undefined);
    if (!url.endsWith('/download')) return Response.json({ data: binding });
    return new Response(new ReadableStream({ start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    } }));
  });
  f.confirm = false;
  assert.equal(await f.run(request), false);
  assert.deepEqual(transfers, []);
  f.confirm = true;
  const labels = [], pending = f.run(request, text => labels.push(text));
  await installing.promise;
  assert.deepEqual(transfers.map(row => [row.stage, row.received]), [
    ['downloading', 0], ['downloading', 1], ['downloading', bytes.length], ['verifying', bytes.length], ['installing', bytes.length],
  ]);
  assert.deepEqual(labels, ['Downloading preview 0%', 'Downloading preview 11%', 'Downloading preview 100%', 'Verifying preview...', 'Installing preview...']);
  assert.equal(transfers.at(-1).controllable, false);
  assert.equal(transfers[3].controllable, true);
  const { id } = transfers[0];
  await f.control(id, f.scope, 'cancel');
  assert.equal(await f.run(request), false, 'ignore duplicate installs while native installation is running');
  finish.resolve();
  assert.equal(await pending, true);
  assert.equal(transfers.at(-1).stage, 'complete');
  assert.equal(transfers.at(-1).controllable, false);
  for (const row of transfers) {
    assert.equal(row.id, id);
    assert.equal(row.source, 'preview');
    assert.equal(row.scope, f.scope);
    assert.equal(row.title, p.title);
    assert.equal(row.version, p.version);
    assert.equal(row.total, p.size);
    assert.equal(row.reveal, false);
  }
  assert.doesNotMatch(JSON.stringify(transfers), /must-stay-local|store\.test|\.dxf|signature|sha256/);
  f.scope = 'owner';
  f.onTransfer = () => { throw new Error('closed window'); };
  assert.equal(await f.run({ action: 'install', entryId: p.entryId, releaseId: p.releaseId }), true);
  assert.equal(transfers.at(-1).scope, 'owner');
  assert.equal(transfers.at(-1).stage, 'complete');
  assert.notEqual(transfers.at(-1).id, id);
});

test('cancelling aborts the stream, retries revalidate in place and account changes revoke live controls', async t => {
  const f = await extensionHost(t);
  f.runtime = f.registered = '0.9.0';
  f.install = () => { f.registered = p.version; };
  let mode = 'wait', entered = Promise.withResolvers(), downloads = 0;
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    if (!url.endsWith('/download')) return Response.json({ data: binding });
    downloads++;
    if (mode === 'wait') return new Promise((_, reject) => {
      entered.resolve(signal);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    if (mode === 'invalid') return new Response(Buffer.alloc(p.size));
    return new Response(bytes);
  });
  const pending = f.run(request);
  const signal = await entered.promise;
  const { id, scope } = f.transfers[0];
  await f.control(id, 'other', 'cancel');
  assert.equal(signal.aborted, false);
  await f.control(id, scope, 'cancel');
  assert.equal(signal.aborted, true);
  assert.equal(await pending, false);
  assert.equal(f.transfers.at(-1).stage, 'cancelled');
  assert.equal(f.registered, '0.9.0');
  assert.equal(f.transfers.at(-1).kind, 'update');
  assert.deepEqual(f.errors, []);
  mode = 'invalid';
  assert.equal(await f.control(id, scope, 'retry'), false);
  assert.equal(f.transfers.at(-1).stage, 'failed');
  assert.deepEqual(f.calls, []);
  assert.equal(f.registered, '0.9.0');
  mode = 'valid';
  assert.equal(await f.control(id, scope, 'retry'), true);
  assert.equal(f.transfers.at(-1).stage, 'complete');
  assert.ok(f.transfers.every(p => p.id === id));
  assert.equal(f.confirmations, 3);
  assert.equal(f.calls.length, 1);
  assert.equal(f.registered, p.version);
  await f.control(id, scope, 'retry');
  assert.equal(downloads, 3);
  mode = 'wait';
  f.registered = f.runtime = '0.9.0';
  entered = Promise.withResolvers();
  const stale = f.run(request);
  await entered.promise;
  f.scope = 'other'; f.accountChanged();
  assert.equal(await stale, false);
  const end = f.transfers.at(-1);
  assert.equal(end.stage, 'cancelled');
  assert.equal(end.controllable, false);
  f.scope = scope;
  await f.control(end.id, scope, 'retry');
  assert.equal(downloads, 4);
});

test('verification can be cancelled and failed preview history never exposes transport or installer errors', async t => {
  const f = await extensionHost(t);
  let mode = 'network', reads = 0;
  const checking = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    if (url.endsWith('/download')) {
      if (mode === 'network') throw new Error('transport-private-detail');
      return new Response(bytes);
    }
    if (mode === 'verify' && ++reads === 2) return new Promise((_, reject) => {
      checking.resolve();
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    return Response.json({ data: binding });
  });
  await assert.rejects(f.run(request), /download failed/);
  const { id, scope } = f.transfers.at(-1);
  mode = 'verify';
  const retry = f.control(id, scope, 'retry');
  await checking.promise;
  await f.control(id, scope, 'cancel');
  assert.equal(await retry, false);
  assert.equal(f.transfers.at(-1).stage, 'cancelled');
  assert.deepEqual(f.calls, []);
  mode = 'installer';
  f.install = () => { throw new Error('installer-private-detail'); };
  assert.equal(await f.control(id, scope, 'retry'), false);
  assert.match(f.transfers.at(-1).reason, /could not install/);
  assert.doesNotMatch(JSON.stringify([f.errors, f.transfers]), /private-detail/);
  await f.control(id, scope, 'dismiss');
  assert.equal(await f.control(id, scope, 'retry'), undefined);
});

test('community packages require a verified namespace and can never become automatic previews', () => {
  const example = { ...p, priceCents: 1500, extensionId:'sh-0123456789abcdef.cad' };
  assert.ok(isStorePackage(example));
  assert.ok(!isTrustedPackage(example,key));
  assert.ok(!isBoundPreview({...example, capability:'preview.cad'}));
  assert.ok(!isStorePackage({...example, capability:'preview.cad'}));
  assert.ok(!isStorePackage({...p,priceCents:1}));
  for(const extensionId of ['vscode.cad','steamharness-dev.cad','sh-other.cad','sh-0123456789abcdef.other.cad']){
    assert.ok(!isStorePackage({...example,extensionId}));
  }
});
