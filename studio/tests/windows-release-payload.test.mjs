import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { stageWindowsSqliteRuntime, stageWindowsWorkbench, verifyWindowsProduct, verifyWindowsWorkbench } from '../scripts/release/windows.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'studio-release-payload-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function write(root, file, text = '') {
  const destination = path.join(root, file);
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, text);
}

test('public Windows payload retains the packaged entry points and the declared localization bundle', async t => {
  const root = await fixture(t);
  const source = path.join(root, 'source');
  const extension = path.join(root, 'resources/app/extensions/studio-workstation');
  await write(source, 'package.json', JSON.stringify({ main: './dist/extension.js', browser: './dist/extension-web.js', l10n: './l10n' }));
  for (const file of ['dist/extension.js', 'dist/extension-web.js', 'package.nls.json', 'package.nls.zh-cn.json',
    'l10n/bundle.l10n.json', 'l10n/bundle.l10n.zh-cn.json']) {
    await write(source, file, '{}');
  }
  await mkdir(path.dirname(extension), { recursive: true });
  await symlink(source, extension, process.platform === 'win32' ? 'junction' : 'dir');
  await stageWindowsWorkbench(source, extension);
  await verifyWindowsWorkbench(path.join(root, 'resources/app'));
  assert.equal(await readFile(path.join(source, 'l10n/bundle.l10n.zh-cn.json'), 'utf8'), '{}');
  await assert.rejects(stageWindowsWorkbench(source, extension), /managed Studio link/);
  await rm(path.join(extension, 'l10n/bundle.l10n.zh-cn.json'));
  await assert.rejects(verifyWindowsWorkbench(path.join(root, 'resources/app')), /Missing Studio extension payload: l10n\/bundle\.l10n\.zh-cn\.json/);
});

test('public Windows releases reject a missing or enabled Workspace Trust default', () => {
  const expected = { sourceSha: 'source-commit', studioVersion: '0.1.11' };
  const product = { commit: expected.sourceSha, studioVersion: expected.studioVersion, updateUrl: 'https://server.steamharness.yuhe.space' };
  const application = { version: expected.studioVersion };
  assert.throws(() => verifyWindowsProduct(product, application, expected), /Workspace Trust default/);
  assert.throws(() => verifyWindowsProduct({ ...product, workspaceTrustEnabledByDefault: true }, application, expected), /Workspace Trust default/);
  assert.doesNotThrow(() => verifyWindowsProduct({ ...product, workspaceTrustEnabledByDefault: false }, application, expected));
});

test('public Windows SQLite editor ships the VC runtime beside its backend', async t => {
  const root = await fixture(t);
  const backend = 'resources/app/extensions/yy0931.vscode-sqlite3-editor/bin';
  await assert.rejects(stageWindowsSqliteRuntime(root), /Missing bundled SQLite editor backend/);
  await write(root, path.join(backend, 'sqlite3-editor-win32-x64.exe'), 'backend');
  await write(root, 'tools/vcruntime140.dll', 'VC runtime');
  await stageWindowsSqliteRuntime(root);
  assert.equal(await readFile(path.join(root, backend, 'vcruntime140.dll'), 'utf8'), 'VC runtime');
});
