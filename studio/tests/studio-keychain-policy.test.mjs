import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';

const source = new URL('../upstream/vscode/src/vs/platform/encryption/electron-main/encryptionMainService.ts', import.meta.url);
const { outputFiles: [compiled] } = await build({
  entryPoints: [fileURLToPath(source)], bundle: true, platform: 'node', format: 'cjs', write: false,
  define: { 'import.meta.url': JSON.stringify(source.href) },
  external: ['electron'],
  plugins: [{ name: 'mock-services', setup(builder) {
    builder.onResolve({ filter: /^\.\.\// }, args => {
      if (args.path !== '../node/studioKeychainPolicy.js') return { path: args.path, external: true };
    });
  } }],
});

function fixture({ platform = 'darwin', addon, available = true, passwordStore = '' }) {
  const calls = [];
  const cipher = Buffer.from([1, 2, 3]);
  const modules = {
    'node:module': { createRequire: () => file => {
      assert.equal(file, path.join('/app/Resources', 'studio-macos.node'));
      calls.push('loadMacOSAddon');
      return { disableKeychainUserInteraction: addon };
    } },
    'path.js': path,
    electron: {
      app: { commandLine: { getSwitchValue: () => passwordStore } },
      safeStorage: {
        isEncryptionAvailable() { calls.push('isEncryptionAvailable'); return available; },
        encryptString() { calls.push('encryptString'); return cipher; },
        decryptString(input) { calls.push('decryptString'); assert.deepEqual(input, cipher); return 'session'; },
        setUsePlainTextEncryption() { calls.push('setUsePlainTextEncryption'); },
        getSelectedStorageBackend() { calls.push('getSelectedStorageBackend'); return 'gnome_libsecret'; },
      },
    },
    'platform.js': { isMacintosh: platform === 'darwin', isWindows: platform === 'win32' },
    'log.js': { ILogService() {} },
    'encryptionService.js': {
      KnownStorageProvider: { keychainAccess: 'keychain_access', dplib: 'dpapi', unknown: 'unknown' },
      PasswordStoreCLIOption: { basic: 'basic' },
    },
  };
  const module = { exports: {} };
  runInNewContext(compiled.text, {
    require: name => modules[name.startsWith('.') ? path.basename(name) : name],
    module, Buffer, process: { resourcesPath: '/app/Resources' },
  });
  const service = new module.exports.EncryptionMainService({ trace() {}, error() {} });
  return { service, calls, stored: JSON.stringify(cipher) };
}

test('macOS uses existing encrypted secrets with the keychain interaction policy active', async () => {
  const { service, calls, stored } = fixture({ addon: () => true, passwordStore: 'basic' });
  assert.equal(await service.isEncryptionAvailable(), true);
  assert.equal(await service.getKeyStorageProvider(), 'keychain_access');
  assert.equal(await service.encrypt('session'), stored);
  assert.equal(await service.decrypt(stored), 'session');
  assert.deepEqual(calls, ['loadMacOSAddon', 'isEncryptionAvailable', 'encryptString', 'decryptString']);
});

test('macOS skips Safe Storage even for direct encryption when the native policy cannot be enabled', async () => {
  for (const addon of [undefined, () => false, () => { throw new Error('failed to set policy'); }]) {
    const { service, calls, stored } = fixture({ addon });
    assert.equal(await service.isEncryptionAvailable(), false);
    assert.equal(await service.getKeyStorageProvider(), 'unknown');
    await assert.rejects(service.encrypt('session'), /requires the non-interactive keychain policy/);
    await assert.rejects(service.decrypt(stored), /requires the non-interactive keychain policy/);
    assert.deepEqual(calls, ['loadMacOSAddon']);
  }
});

test('macOS reports that encryption is unavailable when the keychain cannot be used silently', async () => {
  const { service, calls } = fixture({ addon: () => true, available: false });
  assert.equal(await service.isEncryptionAvailable(), false);
  assert.deepEqual(calls, ['loadMacOSAddon', 'isEncryptionAvailable']);
});

test('Windows and Linux use their platform backends without loading the macOS addon', async () => {
  const linux = fixture({ platform: 'linux', passwordStore: 'basic' });
  assert.equal(await linux.service.isEncryptionAvailable(), true);
  assert.equal(await linux.service.getKeyStorageProvider(), 'gnome_libsecret');
  assert.deepEqual(linux.calls, ['setUsePlainTextEncryption', 'isEncryptionAvailable', 'getSelectedStorageBackend']);
  const windows = fixture({ platform: 'win32' });
  assert.equal(await windows.service.isEncryptionAvailable(), true);
  assert.equal(await windows.service.getKeyStorageProvider(), 'dpapi');
  assert.deepEqual(windows.calls, ['isEncryptionAvailable']);
});
