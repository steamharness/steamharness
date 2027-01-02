import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { compileFunction } from 'node:vm';
import { build } from 'esbuild';
import { applyWindowsUpdaterBranding, applyWindowsUpdaterLockWait, verifyPackagedWindowsInnoUpdater, WINDOWS_UPDATER_SOURCE } from '../scripts/release/windows-updater.mjs';

const brandingInputs = {
  'resources/resources.rc.template': 'CAPTION "Visual Studio Code"\nLTEXT "Updating Visual Studio Code..."\nVALUE "ProductName", "Visual Studio Code"\nVALUE "FileDescription", "VSCode Inno Updater"',
  'src/gui.rs': 'Visual Studio Code is updating...',
  'src/main.rs': 'Failed to install Visual Studio Code update.\nVisual Studio Code',
  'src/util.rs': 'Please verify there are no Visual Studio Code processes still executing.\nVisual Studio Code - Updater',
};

async function updaterSourceFixture(t) {
  const source = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-updater-'));
  t.after(() => fs.rm(source, { recursive: true, force: true }));
  for (const [relative, content] of Object.entries(brandingInputs)) {
    const file = path.join(source, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
  return source;
}

test('the legacy Windows updater brands the native caption, fallback label and error messages', async t => {
  const source = await updaterSourceFixture(t);
  await applyWindowsUpdaterBranding(source);
  for (const [relative, upstream] of Object.entries(brandingInputs)) {
    assert.equal(await fs.readFile(path.join(source, relative), 'utf8'), upstream
      .replaceAll('Visual Studio Code', 'SteamHarness Studio').replace('VSCode Inno Updater', 'SteamHarness Studio Updater'));
  }
});

test('updater branding fails if the pinned dialog resource no longer matches', async t => {
  const source = await updaterSourceFixture(t);
  await fs.writeFile(path.join(source, 'resources/resources.rc.template'), 'CAPTION "Upstream changed"');
  await assert.rejects(applyWindowsUpdaterBranding(source), /Unexpected Windows updater branding/);
});

test('only the legacy replacement scan shares a lock wait and retains native retry handling', async t => {
  const source = await updaterSourceFixture(t);
  const main = path.join(source, 'src/main.rs');
  const scan = `fn delete_existing_version() {
    let root = PathBuf::from(root_path);
    for entry_path in files {
      util::retry(&msg, |attempt| FileHandle::new(&entry_path), Some(16))?;
    }
  }`;
  const other = 'fn move_update() {}\nfn cleanup_dll_files() { FileHandle::new(&entry_path) }';
  await fs.writeFile(main, `${scan}\n${other}`);
  await applyWindowsUpdaterLockWait(source);
  const patched = await fs.readFile(main, 'utf8');
  assert.match(patched, /mod studio_locks;[\s\S]+let lock_wait = studio_locks::LockWait::default\(\);[\s\S]+for entry_path/u);
  assert.ok(patched.includes('util::retry(&msg, |attempt| lock_wait.open(log, &entry_path), Some(16))?;'));
  assert.ok(patched.endsWith(other));
  assert.equal(await fs.readFile(path.join(source, 'src/studio_locks.rs'), 'utf8'),
    await fs.readFile(new URL('../scripts/release/windows-updater-locks.rs', import.meta.url), 'utf8'));
  for (const changed of [scan.replace('FileHandle::new', 'open_file'), `${scan}\n${scan}`]) {
    await fs.writeFile(main, `${changed}\n${other}`);
    await assert.rejects(applyWindowsUpdaterLockWait(source), /Unexpected Windows updater file scan/);
  }
});

test('Windows packaging rejects missing, unbranded and pre-lock-wait updaters', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-updater-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'inno_updater.exe');
  await assert.rejects(verifyPackagedWindowsInnoUpdater(file), { code: 'ENOENT' });
  const branded = Buffer.concat([Buffer.from('MZ'), Buffer.from('SteamHarness Studio\0Updating SteamHarness Studio...\0', 'utf16le')]);
  await fs.writeFile(file, branded);
  await assert.rejects(verifyPackagedWindowsInnoUpdater(file), /missing the file lock wait/);
  const patched = Buffer.concat([branded, Buffer.from('Waiting for locked Studio files before replacement')]);
  await fs.writeFile(file, patched);
  assert.deepEqual(await verifyPackagedWindowsInnoUpdater(file), {
    version: '0.23.0', sourceCommit: WINDOWS_UPDATER_SOURCE.commit, sha256: createHash('sha256').update(patched).digest('hex'),
  });
  for (const unbranded of [Buffer.from('MZ'), ...['utf8', 'utf16le'].map(encoding => Buffer.concat([branded, Buffer.from('Visual Studio Code', encoding)]))]) {
    await fs.writeFile(file, unbranded);
    await assert.rejects(verifyPackagedWindowsInnoUpdater(file), /does not have SteamHarness Studio branding/);
  }
});

async function loadWindowsUpdateService(spawn = () => assert.fail('Unexpected native installer launch')) {
  const { outputFiles } = await build({
    stdin: { contents: `
      export { Win32UpdateService } from './platform/update/electron-main/updateService.win32.js';
      export { Emitter, Event } from './base/common/event.js';
      export { ShutdownReason } from './platform/lifecycle/electron-main/lifecycleMainService.js';
      export { VSBuffer, bufferToStream, newWriteableBufferStream, streamToBuffer } from './base/common/buffer.js';
      export { NullLogService } from './platform/log/common/log.js';
      export { NullTelemetryService } from './platform/telemetry/common/telemetryUtils.js';`,
    resolveDir: fileURLToPath(new URL('../upstream/vscode/src/vs/', import.meta.url)), loader: 'ts' },
    tsconfig: fileURLToPath(new URL('../upstream/vscode/src/tsconfig.json', import.meta.url)),
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
  });
  const module = { exports: {} };
  const require = createRequire(import.meta.url);
  compileFunction(outputFiles[0].text, ['module', 'exports', 'require'])(module, module.exports, id => {
    if (id === 'electron') return {};
    if (id === 'child_process') return { ...require(id), spawn };
    return require(id);
  });
  return module.exports;
}

const updater = await loadWindowsUpdateService();

test('elevated Studio user setup checks in the background and opens the installer only on explicit clicks', async t => {
  const { Win32UpdateService, Event, VSBuffer, bufferToStream, NullLogService, NullTelemetryService } = updater;
  const origin = 'https://updates.example.com';
  const version = 'b'.repeat(40);
  const current = 'a'.repeat(40);
  const installer = `${origin}/api/studio/releases/main/release/download`;
  let response;
  let canOpen = false;
  const requests = [], opened = [];
  const service = new Win32UpdateService(
    { when: () => new Promise(() => {}), onWillShutdown: Event.None, setRelaunchHandler() {} },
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

test('continuous Windows downloads report progress before the stream finishes', { timeout: 5000 }, async t => {
  const { Win32UpdateService, Event, VSBuffer, bufferToStream, newWriteableBufferStream, streamToBuffer, NullLogService, NullTelemetryService } = updater;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-update-progress-'));
  const origin = 'https://updates.example.com';
  const update = { version: 'b'.repeat(40), productVersion: '0.1.4', url: `${origin}/api/studio/releases/main/test/download` };
  const download = newWriteableBufferStream();
  const writing = Promise.withResolvers();
  const service = new Win32UpdateService(
    { when: () => new Promise(() => {}), onWillShutdown: Event.None, setRelaunchHandler() {} },
    { getValue: key => key === 'update.mode' ? 'manual' : false, inspect: () => ({}), onDidChangeConfiguration: Event.None },
    NullTelemetryService,
    { isBuilt: true },
    { request: async ({ callSite }) => callSite === 'updateService.win32.downloadUpdate'
      ? { res: { statusCode: 200, headers: { 'content-length': '20' } }, stream: download }
      : { res: { statusCode: 200 }, stream: bufferToStream(VSBuffer.fromString(JSON.stringify(update))) } },
    new NullLogService(),
    { writeFile: async (uri, stream) => {
      const contents = streamToBuffer(stream);
      writing.resolve();
      await fs.writeFile(uri.fsPath, (await contents).buffer);
    } },
    { isAdmin: async () => false },
    { target: 'user', studioVersion: '0.1.3', version: '1.141.0', commit: 'a'.repeat(40), quality: 'main', updateUrl: origin, win32VersionedUpdate: false },
    { whenReady: Promise.resolve(), get() {}, store() {} },
    { isConnectionMetered: false, onDidChangeIsConnectionMetered: Event.None },
  );
  Object.defineProperty(service, 'cachePath', { value: Promise.resolve(root) });
  t.after(async () => { service.dispose(); await fs.rm(root, { recursive: true, force: true }); });
  await service.initialize();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reported = [];
  const subscription = service.onStateChange(state => {
    if (state.type === 'downloading' && state.totalBytes === 20) reported.push(state.downloadedBytes);
  });
  t.after(() => subscription.dispose());
  const finished = Event.toPromise(Event.filter(service.onStateChange, state => state.type === 'ready' || state.type === 'idle'));
  await service.checkForUpdates(true);
  const firstPhase = await Promise.race([writing.promise.then(() => 'writing'), finished.then(state => state.type)]);
  assert.equal(firstPhase, 'writing');
  assert.deepEqual(reported, [0]);

  const chunk = VSBuffer.fromString('test');
  download.write(chunk);
  t.mock.timers.tick(150);
  download.write(chunk);
  t.mock.timers.tick(150);
  download.write(chunk);
  t.mock.timers.tick(200);
  assert.deepEqual(reported, [0, 12]);
  assert.equal(service.state.type, 'downloading');

  download.write(chunk);
  download.end(chunk);
  assert.equal((await finished).type, 'ready');
  assert.deepEqual(reported, [0, 12, 20]);
  t.mock.timers.tick(500);
  assert.equal(service.state.type, 'ready');
});

async function stagedUpdate(t, { latest = async () => true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-restart-'));
  const installer = new EventEmitter(), quits = [];
  let active = false;
  const { Win32UpdateService, Event, Emitter, ShutdownReason, NullLogService, NullTelemetryService } = await loadWindowsUpdateService((file, args, options) => {
    assert.equal(file, 'setup.exe');
    assert.ok(args.includes('/verysilent') && args.includes('/nocloseapplications') && options.detached);
    assert.ok(args.includes('/update="' + path.join(root, 'CodeSetup-main-build.flag') + '"'));
    assert.ok(args.includes('/relaunchargs="' + path.join(root, 'relaunch-args-build') + '"'));
    active = true;
    return installer;
  });
  const shutdown = new Emitter();
  const service = new Win32UpdateService(
    { when: () => new Promise(() => {}), onWillShutdown: shutdown.event, setRelaunchHandler() {}, quit(willRestart) {
      assert.equal(willRestart, true);
      const request = Promise.withResolvers();
      quits.push(request);
      return request.promise;
    } },
    { getValue: key => key === 'update.mode' ? 'manual' : key === 'update.enableWindowsBackgroundUpdates', inspect: () => ({}), onDidChangeConfiguration: Event.None },
    NullTelemetryService, { isBuilt: true, args: { locale: 'zh-cn' } }, {}, new NullLogService(), {}, { isAdmin: async () => false },
    { target: 'user', win32MutexName: 'studio', studioVersion: '0.1.3', version: '1.141.0', commit: 'a'.repeat(40), quality: 'main', updateUrl: 'https://updates.example.com', win32VersionedUpdate: false },
    { whenReady: Promise.resolve(), get() {}, store() {} }, { isConnectionMetered: false, onDidChangeIsConnectionMetered: Event.None },
  );
  t.after(async () => { service.dispose(); shutdown.dispose(); await fs.rm(root, { recursive: true, force: true }); });
  Object.defineProperties(service, {
    cachePathSync: { value: root },
    mutex: { value: Promise.resolve({ isActive: name => active && name === 'studio-ready' }) },
  });
  service.doIsLatestVersion = latest;
  await service.initialize();
  const ready = Event.toPromise(Event.filter(service.onStateChange, state => state.type === 'ready'));
  await service._applySpecificUpdate('setup.exe', 'build');
  await ready;
  return {
    service, installer, quits, shutdown: () => shutdown.fire({ reason: ShutdownReason.QUIT }),
    marker: path.join(root, 'CodeSetup-main-build.flag'), args: path.join(root, 'relaunch-args-build'),
    loseInstaller: () => { active = false; },
  };
}

test('Windows restart waits for vetoes, then signals setup before quit settles and preserves the session exactly once', { timeout: 5000 }, async t => {
  const f = await stagedUpdate(t);
  await f.service.quitAndInstall();
  assert.equal(f.service.state.type, 'restarting');
  assert.equal(await fs.readFile(f.marker, 'utf8'), 'flag');
  f.quits[0].resolve(true);
  await f.quits[0].promise;
  assert.equal(f.service.state.type, 'ready');
  assert.equal(await fs.readFile(f.marker, 'utf8'), 'flag');
  await assert.rejects(fs.access(f.args), { code: 'ENOENT' });

  await f.service.quitAndInstall();
  f.shutdown();
  await assert.rejects(fs.access(f.marker), { code: 'ENOENT' });
  assert.equal(await fs.readFile(f.args, 'utf8'), '--locale=zh-cn');
  await fs.writeFile(f.marker, 'new session');
  f.quits[1].resolve(false);
  await f.quits[1].promise;
  assert.equal(await fs.readFile(f.marker, 'utf8'), 'new session');
});

test('Windows ordinary quit does not request a relaunch or open the installer UI', { timeout: 5000 }, async t => {
  const f = await stagedUpdate(t);
  f.shutdown();
  assert.equal(await fs.readFile(f.marker, 'utf8'), 'flag');
  await assert.rejects(fs.access(f.args), { code: 'ENOENT' });
});

test('Windows keeps the workspace open if the ready installer disappears', { timeout: 5000 }, async t => {
  const f = await stagedUpdate(t);
  f.loseInstaller();
  await f.service.quitAndInstall();
  assert.equal(f.service.state.type, 'idle');
  assert.equal(f.quits.length, 0);
});

test('Windows does not close the workspace if setup exits during the version check', { timeout: 5000 }, async t => {
  const checking = Promise.withResolvers(), response = Promise.withResolvers();
  const f = await stagedUpdate(t, { latest: () => { checking.resolve(); return response.promise; } });
  const restart = f.service.quitAndInstall();
  await checking.promise;
  f.installer.emit('exit', 1);
  response.resolve(true);
  await restart;
  assert.equal(f.service.state.type, 'idle');
  assert.equal(f.quits.length, 0);
});
