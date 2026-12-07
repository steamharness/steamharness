import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { compileFunction } from 'node:vm';
import { build } from 'esbuild';
import { ensurePinnedWindowsUpdater, ensureWindowsInnoUpdater, LEGACY_WINDOWS_UPDATER, windowsUpdaterAsset } from '../scripts/windows-updater.mjs';

const bytes = Buffer.from('MZ pinned native updater fixture');
const asset = { version: '0.0.1', sourceCommit: 'a'.repeat(40), sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, url: 'https://example.com/updater.exe' };

test('non-versioned Windows installations select the legacy folder-compatible updater', async () => {
  assert.equal(windowsUpdaterAsset({ win32VersionedUpdate: false }), LEGACY_WINDOWS_UPDATER);
  assert.equal(LEGACY_WINDOWS_UPDATER.version, '0.23.0');
  for (const product of [{}, { win32VersionedUpdate: true }]) {
    assert.equal(windowsUpdaterAsset(product), undefined);
    assert.equal(await ensureWindowsInnoUpdater(product, { download: () => assert.fail('Versioned installation must keep its upstream updater') }), undefined);
  }
});

test('updater cache verifies bytes, reuses a valid artifact and repairs corruption', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-updater-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let calls = 0;
  const fetchFile = async (url, file) => { assert.equal(url, asset.url); calls++; await fs.writeFile(file, bytes); };
  const file = await ensurePinnedWindowsUpdater(asset, root, fetchFile);
  assert.deepEqual(await fs.readFile(file), bytes);
  assert.equal(await ensurePinnedWindowsUpdater(asset, root, fetchFile), file);
  assert.equal(calls, 1);
  await fs.writeFile(file, Buffer.alloc(bytes.length));
  assert.equal(await ensurePinnedWindowsUpdater(asset, root, fetchFile), file);
  assert.equal(calls, 2);
  assert.deepEqual(await fs.readdir(path.dirname(file)), ['inno_updater.exe']);
});

test('interrupted, truncated and wrong-hash updater downloads never enter the cache', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-updater-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const fetchFile of [
    async (_url, file) => { await fs.writeFile(file, bytes); throw new Error('interrupted'); },
    async (_url, file) => fs.writeFile(file, bytes.subarray(0, 3)),
    async (_url, file) => fs.writeFile(file, Buffer.alloc(bytes.length)),
  ]) {
    await assert.rejects(ensurePinnedWindowsUpdater(asset, root, fetchFile));
    const directories = await fs.readdir(root);
    assert.equal(directories.length, 1);
    assert.deepEqual(await fs.readdir(path.join(root, directories[0])), []);
  }
});

test('elevated Studio user setup checks in the background and opens the installer only on explicit clicks', async t => {
  const { outputFiles } = await build({
    stdin: { contents: `
      export { Win32UpdateService } from './platform/update/electron-main/updateService.win32.js';
      export { Event } from './base/common/event.js';
      export { VSBuffer, bufferToStream } from './base/common/buffer.js';
      export { NullLogService } from './platform/log/common/log.js';
      export { NullTelemetryService } from './platform/telemetry/common/telemetryUtils.js';`,
    resolveDir: fileURLToPath(new URL('../upstream/vscode/src/vs/', import.meta.url)), loader: 'ts' },
    tsconfig: fileURLToPath(new URL('../upstream/vscode/src/tsconfig.json', import.meta.url)),
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
  });
  const module = { exports: {} };
  const require = createRequire(import.meta.url);
  compileFunction(outputFiles[0].text, ['module', 'exports', 'require'])(module, module.exports, id => id === 'electron' ? {} : require(id));
  const { Win32UpdateService, Event, VSBuffer, bufferToStream, NullLogService, NullTelemetryService } = module.exports;
  const origin = 'https://updates.example.com';
  const version = 'b'.repeat(40);
  const current = 'a'.repeat(40);
  const installer = `${origin}/api/studio/releases/main/release/download`;
  let response;
  let canOpen = false;
  const requests = [], opened = [];
  const service = new Win32UpdateService(
    { when: () => new Promise(() => {}), setRelaunchHandler() {} },
    { getValue: () => 'manual', inspect: () => ({}), onDidChangeConfiguration: Event.None },
    NullTelemetryService,
    { isBuilt: true },
    { request: async ({ url }) => {
      requests.push(url);
      return { res: { statusCode: response ? 200 : 204 }, stream: bufferToStream(VSBuffer.fromString(JSON.stringify(response ?? null))) };
    } },
    new NullLogService(),
    { writeFile: () => assert.fail('Elevated installs must not download files inside Studio') },
    { isAdmin: async () => true, openExternal: async (_window, url) => { opened.push(url); return canOpen; } },
    { target: 'user', studioVersion: '0.1.3', version: '1.141.0', commit: current, quality: 'main', updateUrl: origin, win32VersionedUpdate: true },
    { whenReady: Promise.resolve(), get() {}, store() {} },
    { isConnectionMetered: false, onDidChangeIsConnectionMetered: Event.None },
  );
  t.after(() => service.dispose());
  await service.initialize();
  assert.equal(service.state.type, 'idle');
  await service._applySpecificUpdate('unused.exe');
  assert.deepEqual(requests, []);
  assert.equal(service.state.type, 'idle');

  async function check(explicit = true) {
    const states = [];
    const subscription = service.onStateChange(state => states.push(state));
    try {
      const result = Event.toPromise(Event.filter(service.onStateChange, state => state.type !== 'checking for updates'));
      await service.checkForUpdates(explicit);
      const state = await result;
      assert.equal(states[0].type, 'checking for updates');
      return state;
    } finally {
      subscription.dispose();
    }
  }

  assert.equal((await check(false)).notAvailable, undefined);
  assert.equal((await check()).notAvailable, true);
  response = { version, productVersion: '0.1.4', url: 'https://other.example.com/installer.exe' };
  assert.match((await check()).error, /invalid installer URL/);
  response.url = installer;
  assert.deepEqual(await check(false), { type: 'available for download', update: response, canInstall: false });
  await service.downloadUpdate(false);
  assert.deepEqual(opened, []);
  await assert.rejects(() => service.downloadUpdate(true), /Could not open/);
  canOpen = true;
  await service.downloadUpdate(true);
  assert.deepEqual(opened, [installer, installer]);
  assert.equal(service.state.type, 'available for download');
  const feed = `${origin}/api/update/win32-${process.arch}-user/main/${current}`;
  assert.deepEqual(requests, ['bg=true&u=none', 'u=none', 'u=none', 'bg=true&u=none'].map(query => `${feed}?${query}`));
});
