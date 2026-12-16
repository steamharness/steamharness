import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { ROOT, assertUpstream, buildChildEnv, builtinProjectDirectory, channelProductIdentity, git, mergeProduct, prepareDistribution, resolveMonorepoRoot, run } from '../scripts/distribution.mjs';

const preparedProductPath = '.build/studio/product.json';
function useDevChannel(t) {
  const key = 'STEAMHARNESS_SERVICE_CHANNEL';
  const previous = process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  process.env[key] = 'dev';
}

const baseProduct = {
  nameShort: 'Code - OSS', nameLong: 'Code - OSS', applicationName: 'code-oss',
  dataFolderName: '.vscode-oss', urlProtocol: 'code-oss',
  builtInExtensions: [{ name: 'upstream-debugger', sha256: 'original-checksum' }],
  defaultChatAgent: { extensionId: 'GitHub.copilot', chatExtensionId: 'GitHub.copilot-chat' },
  linkProtectionTrustedDomains: ['https://upstream.example'],
};

test('standalone checkout uses the public HTTPS URL for the pinned kernel', async () => {
  const config = JSON.parse(await fs.readFile(path.join(ROOT, 'config/upstream.json'), 'utf8'));
  const submodule = `studio/${config.path}`;
  const read = key => execFileSync('git', ['config', '-f', '.gitmodules', '--get', `submodule.${submodule}.${key}`],
    { cwd: path.dirname(ROOT), encoding: 'utf8' }).trim();
  assert.equal(read('path'), submodule);
  assert.equal(read('url'), 'https://github.com/GRCmade/vscode.git');
  assert.equal(config.repository, read('url'));
});

test('all distribution patches have valid Git patch syntax', async () => {
  const directory = path.join(ROOT, 'patches');
  for (const name of (await fs.readdir(directory)).filter(name => name.endsWith('.patch'))) {
    const input = (await fs.readFile(path.join(directory, name), 'utf8')).replaceAll('\r\n', '\n');
    assert.doesNotThrow(() => execFileSync('git', ['apply', '--numstat', '-'], { cwd: ROOT, input, stdio: ['pipe', 'pipe', 'pipe'] }), name);
  }
});

test('Monorepo source resolves the sibling layout and rejects a checkout without it', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-monorepo-source-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'studio');
  await fs.mkdir(root, { recursive: true });
  await assert.rejects(() => resolveMonorepoRoot(root, {}), /monorepo source is missing/u);
  for (const name of ['core', 'cli']) {
    await fs.mkdir(path.join(directory, name), { recursive: true });
    await fs.writeFile(path.join(directory, name, 'package.json'), '{}');
  }
  assert.equal(await resolveMonorepoRoot(root, {}), directory);
  assert.equal(await resolveMonorepoRoot(root, { STUDIO_STEAMHARNESS_SOURCE: path.join(directory, 'custom') }), path.join(directory, 'custom'));
});

test('Built-in projects resolve inside the monorepo and fail loudly when absent', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-builtin-source-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'studio');
  await fs.mkdir(root, { recursive: true });
  for (const name of ['core', 'cli']) {
    await fs.mkdir(path.join(directory, name), { recursive: true });
    await fs.writeFile(path.join(directory, name, 'package.json'), '{}');
  }
  await assert.rejects(() => builtinProjectDirectory('analysis', root), /Built-in project analysis is missing/u);
  const assistant = path.join(directory, 'studio/build-in/build-in-developer-assistant');
  await fs.mkdir(assistant, { recursive: true });
  await fs.writeFile(path.join(assistant, 'package.json'), '{}');
  assert.equal(await builtinProjectDirectory('developer-assistant', root), assistant);
  await assert.rejects(() => builtinProjectDirectory('studio-control', root), /Unknown built-in project/);
});

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const upstream = path.join(root, 'upstream/vscode');
  const source = path.join(root, 'extensions/studio-workstation');
  for (const directory of [upstream, path.join(upstream, 'extensions'), path.join(root, 'config'),
    path.join(root, 'patches'), path.join(source, 'dist')]) {
    await fs.mkdir(directory, { recursive: true });
  }
  await fs.writeFile(path.join(upstream, 'product.json'), `${JSON.stringify(baseProduct, null, 2)}\n`);
  await fs.writeFile(path.join(upstream, 'package.json'), '{"version":"1.141.0"}\n');
  await fs.writeFile(path.join(upstream, 'core.txt'), 'upstream\n');
  await fs.writeFile(path.join(upstream, '.gitignore'), '.build/\nproduct.overrides.json\nextensions/studio-workstation\n');
  await fs.writeFile(path.join(source, 'dist/extension.js'), 'exports.activate = () => {};\n');
  await fs.writeFile(path.join(source, 'dist/extension-web.js'), 'exports.activate = () => {};\n');
  git(['init', '--quiet'], upstream);
  git(['config', 'core.autocrlf', 'false'], upstream);
  git(['add', '.gitignore', 'product.json', 'package.json', 'core.txt'], upstream);
  git(['-c', 'user.name=Studio Test', '-c', 'user.email=studio@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', 'test fixture'], upstream);
  const lock = { path: 'upstream/vscode', ref: 'test' };
  await fs.writeFile(path.join(root, 'config/upstream.json'), JSON.stringify(lock));
  await fs.writeFile(path.join(root, 'config/product.json'), JSON.stringify({ nameShort: 'SteamHarness', nameLong: 'SteamHarness' }));
  return { root, upstream, source, lock };
}

test('branding preserves upstream services and fixed artifacts', () => {
  const branded = mergeProduct(baseProduct, { nameShort: 'Studio', extensionsGallery: { serviceUrl: 'https://open-vsx.org/vscode/gallery' } });
  assert.deepEqual(branded.builtInExtensions, baseProduct.builtInExtensions);
  assert.deepEqual(branded.defaultChatAgent, baseProduct.defaultChatAgent);
  assert.equal(baseProduct.nameShort, 'Code - OSS');
  assert.throws(() => mergeProduct(baseProduct, { nameShort: '' }), /nonempty/);
});

test('repeated preparation creates the same product and leaves the kernel checkout clean', async (t) => {
  const { root, upstream, source } = await fixture(t);
  const tracked = path.join(upstream, 'product.json');
  const generated = path.join(upstream, preparedProductPath);
  const before = await fs.readFile(tracked, 'utf8');
  const { product } = await prepareDistribution(root);
  const first = await fs.readFile(generated, 'utf8');
  assert.deepEqual(JSON.parse(first), product);
  await prepareDistribution(root);
  assert.equal(await fs.readFile(generated, 'utf8'), first);
  assert.equal(await fs.readFile(tracked, 'utf8'), before);
  assert.equal(git(['status', '--porcelain'], upstream), '');
  assert.equal(await fs.realpath(path.join(upstream, 'extensions/studio-workstation')), await fs.realpath(source));
});

test('preparation restores only the recorded, unstaged product from the previous generator', async (t) => {
  const { root, upstream } = await fixture(t);
  const tracked = path.join(upstream, 'product.json');
  const before = await fs.readFile(tracked, 'utf8');
  const oldProduct = JSON.stringify({ ...baseProduct, nameShort: 'Old Studio Dev' }, null, 2);
  await fs.mkdir(path.join(root, '.studio'));
  await fs.writeFile(path.join(root, '.studio/product-state.json'), JSON.stringify({
    sha256: createHash('sha256').update(oldProduct).digest('hex'),
  }));
  await fs.writeFile(tracked, `${oldProduct}\n`);
  git(['add', 'product.json'], upstream);
  await assert.rejects(prepareDistribution(root), /product.json has local edits/);
  assert.equal(await fs.readFile(tracked, 'utf8'), `${oldProduct}\n`);
  assert.equal(git(['diff', '--cached', '--name-only'], upstream), 'product.json');

  git(['restore', '--staged', '--', 'product.json'], upstream);
  await prepareDistribution(root);
  assert.equal((await fs.readFile(tracked, 'utf8')).replaceAll('\r\n', '\n'), before);
  assert.equal(git(['status', '--porcelain'], upstream), '');
});

test('preparation replaces the legacy overlay link with the shared extension and its own entrypoint', async t => {
  const { root, upstream, source } = await fixture(t);
  const manifest = { name: 'studio-workstation', publisher: 'studio', version: '0.1.0', engines: { vscode: '^1.140.0' },
    main: './dist/extension.js', browser: './dist/extension-web.js', activationEvents: [],
    contributes: { commands: [], menus: {}, views: {}, viewsContainers: {}, configuration: { properties: {} } } };
  await fs.writeFile(path.join(source, 'package.json'), JSON.stringify(manifest));
  await fs.mkdir(path.join(source, 'node_modules/vscode'), { recursive: true });
  await fs.writeFile(path.join(source, 'node_modules/vscode/index.js'), 'module.exports = { owner: module.parent.filename };');
  await fs.writeFile(path.join(source, 'dist/extension.js'), 'module.exports = require("vscode");');
  const legacy = path.join(root, '.studio/extension-with-overlay');
  await fs.mkdir(legacy, { recursive: true });
  await fs.symlink(legacy, path.join(upstream, 'extensions/studio-workstation'), process.platform === 'win32' ? 'junction' : 'dir');
  const overlay = path.join(root, 'config/overlay.json');
  await fs.writeFile(overlay, '{}');
  const previous = process.env;
  process.env = { ...previous, STEAMHARNESS_STUDIO_INTERNAL: '1', STEAMHARNESS_STUDIO_MANIFEST_OVERLAY: overlay };
  t.after(() => { process.env = previous; });
  await prepareDistribution(root);
  const registered = await fs.realpath(path.join(upstream, 'extensions/studio-workstation'));
  assert.equal(registered, await fs.realpath(source));
  const owner = execFileSync(process.execPath, ['-e', 'process.stdout.write(require(process.argv[1]).owner)',
    path.join(registered, manifest.main)], { encoding: 'utf8' });
  assert.equal(path.relative(registered, owner), path.join('dist', 'extension.js'),
    'A real entrypoint outside the registered extension makes vscode use its anonymous API and JSON-only Webview messages.');
  await prepareDistribution(root);
  assert.equal(await fs.realpath(path.join(registered, manifest.main)), owner);
});

test('default built-ins use verified VSIXs and retain packaging and localization metadata', async t => {
  const { root, upstream } = await fixture(t);
  const defaults = JSON.parse(await fs.readFile(path.join(ROOT, 'config/default-extensions.json'), 'utf8'));
  const icons = defaults.find(extension => extension.id === 'file-icons.file-icons');
  assert.equal(icons?.builtin, true, 'The default icon theme must ship in the app, not be installed by the dev launcher.');
  const sqlite = defaults.find(extension => extension.id === 'yy0931.vscode-sqlite3-editor');
  assert.equal(sqlite?.builtin, true);
  const chinese = defaults.find(extension => extension.languagePack?.id === 'zh-cn');
  assert.equal(chinese?.builtin, true);
  const contents = Buffer.from('bundled extension fixture');
  const extension = { ...icons,
    url: `data:application/octet-stream;base64,${contents.toString('base64')}`,
    sha256: createHash('sha256').update(contents).digest('hex') };
  const sqliteFixture = { ...sqlite, url: extension.url, sha256: extension.sha256 };
  const chineseFixture = { ...chinese, url: extension.url, sha256: extension.sha256 };
  await fs.writeFile(path.join(root, 'config/default-extensions.json'), JSON.stringify([extension, sqliteFixture, chineseFixture,
    { id: 'example.user-extension', url: 'https://offline.invalid/do-not-download' }]));
  const { product } = await prepareDistribution(root);
  assert.deepEqual(product.builtInExtensions[0], baseProduct.builtInExtensions[0]);
  const [, bundled, preserved, languagePack] = product.builtInExtensions;
  assert.equal(product.builtInExtensions.length, 4);
  assert.equal(bundled.name, extension.id);
  assert.equal(bundled.version, extension.version);
  assert.equal(bundled.sha256, extension.sha256);
  assert.equal(bundled.preserveVsixContents, undefined);
  assert.equal(preserved.name, sqlite.id);
  assert.equal(preserved.preserveVsixContents, true);
  assert.equal(languagePack.name, chinese.id);
  assert.deepEqual(languagePack.languagePack, chinese.languagePack);
  assert.equal(languagePack.licenseFile, chinese.licenseFile);
  assert.deepEqual(await fs.readFile(path.resolve(upstream, bundled.vsix)), contents);
  const web = JSON.parse(await fs.readFile(path.join(upstream, 'product.overrides.json'), 'utf8'));
  assert.deepEqual(web.builtInExtensions, product.builtInExtensions);
  await prepareDistribution(root);
  await fs.writeFile(path.resolve(upstream, bundled.vsix), 'corrupted cache');
  await prepareDistribution(root);
  assert.deepEqual(await fs.readFile(path.resolve(upstream, bundled.vsix)), contents);
  await fs.writeFile(path.join(root, 'config/default-extensions.json'), JSON.stringify([{ ...extension, sha256: '0'.repeat(64) }]));
  const before = await fs.readFile(path.join(upstream, preparedProductPath), 'utf8');
  await assert.rejects(prepareDistribution(root), /does not match the pinned SHA-256/);
  assert.equal(await fs.readFile(path.join(upstream, preparedProductPath), 'utf8'), before);
});

test('branding changes update previously generated data', async (t) => {
  useDevChannel(t);
  const { root, upstream } = await fixture(t);
  await prepareDistribution(root);
  await fs.writeFile(path.join(root, 'config/product.json'), JSON.stringify({ nameShort: 'My Studio' }));
  const { product } = await prepareDistribution(root);
  assert.equal(product.nameShort, 'My Studio Dev');
  assert.equal(JSON.parse(await fs.readFile(path.join(upstream, preparedProductPath), 'utf8')).nameShort, 'My Studio Dev');
});

test('Web development receives Studio branding, gallery and the correct API version', async (t) => {
  useDevChannel(t);
  const { root, upstream } = await fixture(t);
  const gallery = { serviceUrl: 'https://open-vsx.org/vscode/gallery' };
  await fs.writeFile(path.join(root, 'config/product.json'), JSON.stringify({ nameShort: 'Studio', studioVersion: '1.141.1', extensionsGallery: gallery }));
  const { product } = await prepareDistribution(root);
  assert.equal(product.studioVersion, '1.141.1');
  const overrides = JSON.parse(await fs.readFile(path.join(upstream, 'product.overrides.json'), 'utf8'));
  assert.equal(overrides.nameShort, 'Studio Dev');
  assert.equal(overrides.version, '1.141.0');
  assert.equal(overrides.studioVersion, '1.141.1');
  assert.deepEqual(overrides.extensionsGallery, gallery);
  await fs.writeFile(path.join(upstream, 'product.overrides.json'), '{"nameShort":"Manual Web Change"}\n');
  await assert.rejects(prepareDistribution(root), /product.overrides.json has local edits/);
});

test('additional HTTPS trusted domains are opt-in and persist in desktop and web products', async (t) => {
  const { root, upstream } = await fixture(t);
  const key = 'STEAMHARNESS_STUDIO_TRUSTED_DOMAINS_FILE';
  const previous = process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  const file = path.join(root, 'trusted-domains.json');
  const defaults = baseProduct.linkProtectionTrustedDomains;
  const extra = ['https://studio.example', 'https://*.studio.example'];
  await fs.writeFile(file, JSON.stringify([...defaults, ...extra]));
  process.env[key] = file;
  await prepareDistribution(root);
  const productFiles = [preparedProductPath, 'product.overrides.json'];
  for (const name of productFiles) {
    const product = JSON.parse(await fs.readFile(path.join(upstream, name), 'utf8'));
    assert.deepEqual(product.linkProtectionTrustedDomains, [...defaults, ...extra]);
  }
  for (const invalid of ['*', 'https://*', 'http://*.studio.example']) {
    await fs.writeFile(file, JSON.stringify([invalid]));
    await assert.rejects(prepareDistribution(root), /Studio trusted domains must be an array of HTTPS domains/);
  }
  delete process.env[key];
  await prepareDistribution(root);
  for (const name of productFiles) {
    const product = JSON.parse(await fs.readFile(path.join(upstream, name), 'utf8'));
    assert.deepEqual(product.linkProtectionTrustedDomains, defaults);
  }
});

test('Workspace Trust can default to off only in the opted-in desktop product', async (t) => {
  const { root, upstream } = await fixture(t);
  const key = 'STEAMHARNESS_STUDIO_DISABLE_WORKSPACE_TRUST_BY_DEFAULT';
  const previous = process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  process.env[key] = '1';
  await prepareDistribution(root);
  const readProduct = async name => JSON.parse(await fs.readFile(path.join(upstream, name), 'utf8'));
  assert.equal((await readProduct(preparedProductPath)).workspaceTrustEnabledByDefault, false);
  assert.equal((await readProduct('product.overrides.json')).workspaceTrustEnabledByDefault, undefined);

  delete process.env[key];
  await prepareDistribution(root);
  assert.equal((await readProduct(preparedProductPath)).workspaceTrustEnabledByDefault, undefined);
});

test('prepare preserves manual upstream branding changes', async (t) => {
  const { root, upstream } = await fixture(t);
  await prepareDistribution(root);
  const manual = `${JSON.stringify({ ...baseProduct, nameShort: 'Local Edit' })}\n`;
  await fs.writeFile(path.join(upstream, 'product.json'), manual);
  await assert.rejects(prepareDistribution(root), /has local edits/);
  assert.equal(await fs.readFile(path.join(upstream, 'product.json'), 'utf8'), manual);
});

test('an unrelated extension directory is preserved before branding', async (t) => {
  const { root, upstream } = await fixture(t);
  await fs.mkdir(path.join(upstream, 'extensions/studio-workstation'));
  const before = await fs.readFile(path.join(upstream, 'product.json'), 'utf8');
  await assert.rejects(prepareDistribution(root), /not managed/);
  assert.equal(await fs.readFile(path.join(upstream, 'product.json'), 'utf8'), before);
});

test('the kernel revision is read from the checkout instead of a pinned field', async (t) => {
  const { root, upstream, lock } = await fixture(t);
  await fs.writeFile(path.join(root, 'config/upstream.json'), JSON.stringify(lock));
  assert.equal((await assertUpstream(root)).commit, git(['rev-parse', 'HEAD'], upstream));
  // A stale commit recorded by an older lock file must not block preparation.
  await fs.writeFile(path.join(root, 'config/upstream.json'), JSON.stringify({ ...lock, commit: '0'.repeat(40) }));
  assert.equal((await assertUpstream(root)).commit, git(['rev-parse', 'HEAD'], upstream));
  await prepareDistribution(root);
});

test('a broken unrelated extension link is preserved before branding', async (t) => {
  const { root, upstream } = await fixture(t);
  const link = path.join(upstream, 'extensions/studio-workstation');
  const target = path.join(root, 'missing-extension');
  await fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  const before = await fs.readFile(path.join(upstream, 'product.json'), 'utf8');
  await assert.rejects(prepareDistribution(root), /not managed/);
  assert.equal(await fs.readlink(link), target);
  assert.equal(await fs.readFile(path.join(upstream, 'product.json'), 'utf8'), before);
});

test('patches are repeatable and preserve conflicting local changes', async (t) => {
  const { root, upstream } = await fixture(t);
  await fs.writeFile(path.join(root, 'patches/0001.patch'),
    'diff --git a/core.txt b/core.txt\n--- a/core.txt\n+++ b/core.txt\n@@ -1 +1 @@\n-upstream\n+studio\n');
  await prepareDistribution(root);
  await prepareDistribution(root);
  assert.equal(await fs.readFile(path.join(upstream, 'core.txt'), 'utf8'), 'studio\n');
  await fs.writeFile(path.join(upstream, 'core.txt'), 'user changes\n');
  await assert.rejects(prepareDistribution(root), /conflicts/);
  assert.equal(await fs.readFile(path.join(upstream, 'core.txt'), 'utf8'), 'user changes\n');
  await fs.rm(path.join(upstream, 'core.txt'));
  git(['add', '--all', '--', 'core.txt'], upstream);
  const deleted = git(['diff', '--cached'], upstream);
  await assert.rejects(prepareDistribution(root), /conflicts/);
  assert.equal(git(['diff', '--cached'], upstream), deleted);
  await assert.rejects(fs.access(path.join(upstream, 'core.txt')));
});

test('overlapping patches are recognized after applying and committing the series without changing the user index', async t => {
  const { root, upstream } = await fixture(t);
  await fs.writeFile(path.join(root, 'patches/0001.patch'),
    'diff --git a/core.txt b/core.txt\n--- a/core.txt\n+++ b/core.txt\n@@ -1 +1 @@\n-upstream\n+studio\n');
  await fs.writeFile(path.join(root, 'patches/0002.patch'),
    'diff --git a/core.txt b/core.txt\n--- a/core.txt\n+++ b/core.txt\n@@ -1 +1 @@\n-studio\n+studio latest\n');
  await prepareDistribution(root);
  await prepareDistribution(root);
  assert.equal(await fs.readFile(path.join(upstream, 'core.txt'), 'utf8'), 'studio latest\n');
  assert.equal(git(['show', ':core.txt'], upstream), 'upstream');
  git(['add', 'core.txt'], upstream);
  git(['-c', 'user.name=Studio Test', '-c', 'user.email=studio@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', 'commit patch series'], upstream);
  await fs.writeFile(path.join(upstream, 'package.json'), '{"version":"1.141.0","userChange":true}\n');
  git(['add', 'package.json'], upstream);
  const staged = git(['diff', '--cached'], upstream);
  await prepareDistribution(root);
  assert.equal(git(['diff', '--cached'], upstream), staged);
  assert.equal(await fs.readFile(path.join(upstream, 'core.txt'), 'utf8'), 'studio latest\n');
  await fs.writeFile(path.join(upstream, 'core.txt'), 'user changes\n');
  await prepareDistribution(root);
  assert.equal(git(['diff', '--cached'], upstream), staged);
  assert.equal(await fs.readFile(path.join(upstream, 'core.txt'), 'utf8'), 'user changes\n');
});

test('local edits in a committed multi-file patch do not hide earlier overlapping patches', async t => {
  const { root, upstream } = await fixture(t);
  await fs.writeFile(path.join(root, 'patches/0001.patch'),
    'diff --git a/core.txt b/core.txt\n--- a/core.txt\n+++ b/core.txt\n@@ -1 +1 @@\n-upstream\n+studio\n');
  await fs.writeFile(path.join(root, 'patches/0002.patch'),
    'diff --git a/core.txt b/core.txt\n--- a/core.txt\n+++ b/core.txt\n@@ -1 +1 @@\n-studio\n+studio latest\n'
    + 'diff --git a/mode.txt b/mode.txt\nnew file mode 100644\n--- /dev/null\n+++ b/mode.txt\n@@ -0,0 +1 @@\n+studio mode\n');
  await prepareDistribution(root);
  git(['add', 'core.txt', 'mode.txt'], upstream);
  git(['-c', 'user.name=Studio Test', '-c', 'user.email=studio@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', 'commit overlapping patch series'], upstream);
  await fs.writeFile(path.join(upstream, 'mode.txt'), 'staged mode edit\n');
  git(['add', 'mode.txt'], upstream);
  await fs.writeFile(path.join(upstream, 'mode.txt'), 'unstaged mode edit\n');
  const staged = git(['diff', '--cached'], upstream), unstaged = git(['diff'], upstream);
  await prepareDistribution(root);
  await prepareDistribution(root);
  assert.equal(git(['diff', '--cached'], upstream), staged);
  assert.equal(git(['diff'], upstream), unstaged);
  await fs.writeFile(path.join(root, 'patches/0003.patch'),
    'diff --git a/mode.txt b/mode.txt\n--- a/mode.txt\n+++ b/mode.txt\n@@ -1 +1 @@\n-studio mode\n+new mode\n');
  await assert.rejects(prepareDistribution(root), /Patch 0003.patch conflicts/);
  assert.equal(git(['diff', '--cached'], upstream), staged);
  assert.equal(git(['diff'], upstream), unstaged);
});

test('the child environment drops npm prefix configuration that would break nvm', (t) => {
  const inherited = process.env.npm_config_prefix;
  const inheritedUpper = process.env.NPM_CONFIG_PREFIX;
  t.after(() => {
    if (inherited === undefined) delete process.env.npm_config_prefix; else process.env.npm_config_prefix = inherited;
    if (inheritedUpper === undefined) delete process.env.NPM_CONFIG_PREFIX; else process.env.NPM_CONFIG_PREFIX = inheritedUpper;
  });
  process.env.npm_config_prefix = '/tmp/studio';
  process.env.NPM_CONFIG_PREFIX = '/tmp/studio';
  const env = buildChildEnv({ KEEP: 'kept' });
  assert.equal(env.npm_config_prefix, undefined);
  assert.equal(env.NPM_CONFIG_PREFIX, undefined);
  assert.equal(env.KEEP, 'kept');
  const pathKey = process.platform === 'win32' ? Object.keys(process.env).find(key => key.toLowerCase() === 'path') : 'PATH';
  assert.equal(env[pathKey], process.env.PATH);
  assert.equal(buildChildEnv({ npm_config_prefix: '/tmp/explicit' }).npm_config_prefix, undefined);
});

test('a spawned child never sees npm prefix configuration', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-child-env-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const output = path.join(directory, 'prefix.txt');
  const inherited = process.env.npm_config_prefix;
  t.after(() => {
    if (inherited === undefined) delete process.env.npm_config_prefix; else process.env.npm_config_prefix = inherited;
  });
  process.env.npm_config_prefix = '/tmp/studio';
  await run(process.execPath,
    ['-e', `require('fs').writeFileSync(${JSON.stringify(output)}, String(process.env.npm_config_prefix))`],
    directory);
  assert.equal(await fs.readFile(output, 'utf8'), 'undefined');
});

test('Studio channels share data directories but retain distinct installation identities and protocols', () => {
  const identities = ['dev','main'].map(channel => channelProductIdentity(channel));
  assert.throws(() => channelProductIdentity('alpha'), /Invalid Studio channel/);
  for (const field of ['dataFolderName', 'sharedDataFolderName', 'serverDataFolderName']) assert.equal(identities[0][field], identities[1][field]);
  for (const field of ['urlProtocol','nameShort','darwinBundleIdentifier','applicationName','win32DirName','win32AppUserModelId','win32MutexName']) {
    assert.equal(new Set(identities.map(identity => identity[field])).size, identities.length, field);
  }
  assert.equal(identities[1].urlProtocol, 'steamharness-studio');
  assert.notEqual(identities[0].win32x64AppId, identities[1].win32x64AppId);
  assert.equal(channelProductIdentity('dev').win32x64AppId, identities[0].win32x64AppId);
});
