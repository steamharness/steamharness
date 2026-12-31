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

test('host rechecks a preview binding after download and preserves local previews offline', async t => {
  const { outputFiles } = await build({ entryPoints: ['extensions/studio-workstation/src/store-extensions-node.ts'],
    write: false, bundle: true, format: 'cjs', platform: 'node', external: ['vscode'],
    define: { __STEAMHARNESS_STORE_VERIFY_KEY__: JSON.stringify(key) } });
  const installed = { id: 'steamharness.visio-preview', packageJSON: { version: '0.1.0', contributes: { customEditors: [{ selector: [{ filenamePattern: '*.vsdx' }] }] } } };
  const calls = [], module = { exports: {} };
  const vscode = {
    version: '1.140.0', env: { uiKind: 1 }, UIKind: { Web: 2 }, Uri: { file: path => path },
    EventEmitter: class { fire() {} },
    languages: { registerCodeLensProvider() {} },
    extensions: { all: [installed], getExtension: id => id === installed.id ? installed : undefined, onDidChange() {} },
    window: { showWarningMessage: async (_message, _options, confirm) => confirm, showErrorMessage() {} },
    commands: { registerCommand: (_id, handler) => handler, async executeCommand(name, value) {
      if (name === 'workbench.extensions.installExtension') assert.deepEqual(await readFile(value), bytes);
      calls.push(name);
    } },
  };
  const require = createRequire(import.meta.url);
  new Function('module', 'exports', 'require', outputFiles[0].text)(module, module.exports, id => id === 'vscode' ? vscode : require(id));
  const subscriptions = [];
  let session, switchDuringDownload = false;
  module.exports.registerStoreExtensions({ subscriptions }, () => 'https://store.test',{ getConnection:()=>session });
  const [run] = subscriptions;
  let binding = { ...p, capability: 'preview.cad' }, removeOnDownload = true, offline = false;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.redirect, 'error'); assert.equal(init.credentials, 'omit');
    if (url.endsWith('/download') && binding.priceCents) assert.equal(init.headers.Authorization, 'Bearer local-test');
    else assert.equal(init.headers?.Authorization, undefined);
    if (offline) throw new Error('offline');
    if (url.endsWith('/download')) {
      if (removeOnDownload) binding = p;
      if (switchDuringDownload) session = undefined;
      return new Response(bytes);
    }
    return Response.json({ errCode: 0, data: url.endsWith('/bindings') ? { items: [binding] } : binding });
  });
  const state = await run({ action: 'list' });
  assert.equal(state.items.length, 2);
  const request = { ...state.items[0], action: 'preview' };
  await assert.rejects(run(request));
  assert.deepEqual(calls, []);
  binding = { ...p, capability: 'preview.cad' }; removeOnDownload = false;
  assert.equal(await run(request), true);
  binding={ ...p, priceCents:1500, extensionId:'sh-0123456789abcdef.cad' };
  binding.signature = sign(null, Buffer.from(JSON.stringify(['steamharness.vsix.v1',binding.entryId,binding.releaseId,binding.extensionId,binding.version,binding.engine,binding.platform,binding.web,binding.category,binding.formats,binding.size,binding.sha256])),privateKey).toString('base64');
  const install={action:'install',entryId:p.entryId,releaseId:p.releaseId};
  await assert.rejects(run(install));
  session={serverUrl:'https://other.test',accessToken:'unrelated'};
  await assert.rejects(run(install));
  session={serverUrl:'https://store.test',accessToken:'local-test'};
  switchDuringDownload = true;
  await assert.rejects(run(install));
  switchDuringDownload = false;
  session = { serverUrl: 'https://store.test', accessToken: 'local-test' };
  assert.equal(await run(install),true);
  offline = true;
  const local = await run({ action: 'list' });
  assert.ok(local.error); assert.deepEqual(local.items[0].formats, ['.vsdx']);
  assert.equal(await run({ ...local.items[0], action: 'uninstall' }), true);
  assert.deepEqual(calls, ['workbench.extensions.installExtension','workbench.extensions.installExtension', 'workbench.extensions.uninstallExtension']);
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
