import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, lstat, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT, git, readJSON, run } from '../distribution.mjs';
import { packProjectRuntime } from '../../../scripts/pack-project-runtime.mjs';
import { verifyWorkbenchPayload } from '../workbench-payload.mjs';
import { stageWindowsToolchain } from './toolchain.mjs';
import { ensureWindowsInnoUpdater } from '../windows-updater.mjs';
import { stageInnoCompiler } from './windows-inno-setup.mjs';

const repo = path.dirname(ROOT);
const kernel = path.join(ROOT, 'upstream/vscode');
const output = path.resolve(process.argv[2] || path.join(repo, '.release/studio'));
const workbench = path.join(ROOT, 'extensions/studio-workstation');
const packagedApp = path.join(ROOT, 'upstream/VSCode-win32-x64/resources/app');
const config = path.join(ROOT, 'config/product.json');
const releaseNotes = 'https://docs.steamharness.yuhe.space/guides/releases/studio';
const updateUrl = 'https://server.steamharness.yuhe.space';
const save = (file, value) => writeFile(file, `${JSON.stringify(value, null, 2)}\n`);

async function hash(file) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

const workbenchFiles = ['dist', 'l10n', 'package.json', 'package.nls.json', 'package.nls.zh-cn.json'];

export async function stageWindowsWorkbench(source, destination) {
  if (!(await lstat(destination)).isSymbolicLink() || await realpath(destination) !== await realpath(source)) {
    throw new Error('The staged extension is not the managed Studio link.');
  }
  await rm(destination, { recursive: true });
  await mkdir(destination, { recursive: true });
  for (const name of workbenchFiles) {
    await cp(path.join(source, name), path.join(destination, name), { recursive: true });
  }
}

export async function verifyWindowsWorkbench(app) {
  const extension = path.join(app, 'extensions/studio-workstation');
  const manifest = await readJSON(path.join(extension, 'package.json'));
  if (manifest.main !== './dist/extension.js' || manifest.browser !== './dist/extension-web.js' || manifest.l10n !== './l10n') {
    throw new Error('Unexpected public Studio extension entry point or localization directory.');
  }
  await verifyWorkbenchPayload(extension, { createProjects: true });
}

export function verifyWindowsProduct(product, application, { sourceSha, studioVersion }) {
  if (product.commit !== sourceSha || product.studioVersion !== studioVersion || product.updateUrl !== updateUrl || application.version !== studioVersion) {
    throw new Error('Packaged Studio provenance does not match the tagged source.');
  }
  if (product.workspaceTrustEnabledByDefault !== false) {
    throw new Error('The Windows desktop package is missing its Workspace Trust default.');
  }
}

export async function stageWindowsSqliteRuntime(app) {
  const backend = path.join(app, 'resources/app/extensions/yy0931.vscode-sqlite3-editor/bin');
  if (!await stat(path.join(backend, 'sqlite3-editor-win32-x64.exe')).then(value => value.isFile(), () => false)) {
    throw new Error('Missing bundled SQLite editor backend for Windows x64.');
  }
  await cp(path.join(app, 'tools/vcruntime140.dll'), path.join(backend, 'vcruntime140.dll'));
}

// Run the pinned JavaScript entry points directly so cmd.exe cannot split Windows paths.
export async function windowsReleasePackageManagers(toolchain) {
  const { node, npm, pnpm } = await readJSON(path.join(toolchain, 'runtime.json'));
  const launch = (entry, args, cwd, env) => run(path.join(toolchain, node), [path.join(toolchain, entry), ...args], cwd, env);
  return {
    npm: (args, cwd, env) => launch(npm, args, cwd, env),
    pnpm: (args, cwd, env) => launch(pnpm, args, cwd, env),
  };
}

async function packageWindows() {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    throw new Error('The Windows x64 installer requires a Windows x64 runner.');
  }
  // Setup writes generated product metadata and replaces a junction in this disposable checkout.
  const sourceSha = git(['rev-parse', 'HEAD'], repo);
  const kernelSha = git(['rev-parse', 'HEAD'], kernel);
  const pin = git(['ls-tree', 'HEAD', '--', 'studio/upstream/vscode'], repo).split(/\s+/u);
  if (pin[0] !== '160000' || pin[2] !== kernelSha || git(['status', '--porcelain', '--untracked-files=no'], repo)) {
    throw new Error('Use a clean checkout of the intended release and its pinned kernel.');
  }
  const product = await readJSON(config);
  const { studioVersion } = product;
  if (!/^\d+\.\d+\.\d+$/u.test(studioVersion)) throw new Error('Expected a stable Studio version.');
  await save(config, { ...product, quality: 'main', updateUrl, win32VersionedUpdate: false });
  const env = {
    STEAMHARNESS_SERVICE_CHANNEL: 'main',
    STEAMHARNESS_STUDIO_DISABLE_WORKSPACE_TRUST_BY_DEFAULT: '1',
    BUILD_SOURCEVERSION: sourceSha,
    VSCODE_QUALITY: 'main',
    VSCODE_PUBLISH_COUNTER: '0',
    FOUNDRY_LOCAL_SKIP_INSTALL: '1',
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
    STUDIO_CI_SERIAL_BUILD: '1',
    npm_config_jobs: '1',
    npm_config_ensure: 'true',
    NODE_OPTIONS: '--max-old-space-size=4096',
  };
  const toolchain = path.join(ROOT, '.studio/release-node');
  await stageWindowsToolchain(toolchain);
  const { npm, pnpm } = await windowsReleasePackageManagers(toolchain);
  await pnpm(['install', '--frozen-lockfile'], repo, env);
  const bundle = path.join(ROOT, '.studio/release-runtime');
  await packProjectRuntime({ sourceRoot: repo, destination: bundle,
    npm: (args, cwd) => npm(args, cwd, env), pnpm: (args, cwd) => pnpm(args, cwd, env) });
  await npm(['ci'], ROOT, env);
  await npm(['run', 'setup'], ROOT, { ...env, NODE_OPTIONS: `${env.NODE_OPTIONS} --require="${path.join(ROOT, 'scripts/ci/limit-install.cjs').replaceAll('\\', '/')}"` });
  const destination = path.join(kernel, 'extensions/studio-workstation');
  await stageWindowsWorkbench(workbench, destination);
  const gulp = task => run(process.execPath, [path.join(import.meta.dirname, 'windows-gulp.mjs'), task], kernel, env);
  const innoSetup = await stageInnoCompiler(kernel, path.join(ROOT, '.studio/downloads/inno'));
  const updater = await ensureWindowsInnoUpdater({ win32VersionedUpdate: false });
  await gulp('vscode-win32-x64-min');
  await verifyWindowsWorkbench(packagedApp);
  const productFile = path.join(packagedApp, 'product.json');
  const packagedProduct = await readJSON(productFile);
  const applicationFile = path.join(packagedApp, 'package.json');
  const application = await readJSON(applicationFile);
  verifyWindowsProduct(packagedProduct, application, { sourceSha, studioVersion });
  await save(productFile, { ...packagedProduct, studioReleaseNotesBaseUrl: releaseNotes });
  const vendor = path.join(packagedApp, 'vendor');
  await cp(bundle, path.join(vendor, 'project-packages'), { recursive: true });
  await cp(toolchain, path.join(vendor, 'node'), { recursive: true });
  const assistant = path.join(vendor, 'developer-assistant');
  await mkdir(assistant, { recursive: true });
  const assistantSource = path.join(repo, 'studio/build-in/build-in-developer-assistant');
  await cp(path.join(assistantSource, 'steamharness.json'), path.join(assistant, 'steamharness.json'));
  const manifest = await readJSON(path.join(assistantSource, 'package.json'));
  const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
  for (const name of Object.keys(dependencies)) {
    if (name.startsWith('@types/') || ['typescript', 'vitest', '@vitest/coverage-v8'].includes(name)) delete dependencies[name];
  }
  dependencies.steamharness = 'file:../project-packages/steamharness.tgz';
  dependencies['@steamharness/cli'] = 'file:../project-packages/steamharness-cli.tgz';
  await save(path.join(assistant, 'package.json'), { name: '@steamharness/studio-bundled-runtime', private: true, type: 'module', dependencies });
  await npm(['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], assistant, env);
  const runtime = await readJSON(path.join(bundle, 'runtime-packages.json'));
  for (const [unit, name] of [['core', 'steamharness'], ['cli', '@steamharness/cli']]) {
    const installed = await readJSON(path.join(assistant, 'node_modules', name, 'package.json'));
    if (installed.version !== runtime.packages[unit].version) throw new Error(`Bundled ${unit} version mismatch.`);
  }
  const main = application.main;
  await writeFile(path.join(packagedApp, 'studio-runtime.mjs'), `import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = path.dirname(fileURLToPath(import.meta.url));
const node = path.join(root, 'vendor/node');
process.env.STEAMHARNESS_SERVICE_CHANNEL = 'main';
process.env.STEAMHARNESS_STUDIO_ORIGINAL_PATH = process.env.PATH || '';
process.env.STEAMHARNESS_STUDIO_NODE_RUNTIME = path.join(node, 'runtime.json');
process.env.STEAMHARNESS_PROJECT_PACKAGE_DIR = path.join(root, 'vendor/project-packages');
process.env.STEAMHARNESS_STUDIO_PROJECT_MODULES = path.join(root, 'vendor/developer-assistant/node_modules');
process.env.PATH = node + path.delimiter + process.env.STEAMHARNESS_STUDIO_ORIGINAL_PATH;
await import(pathToFileURL(path.join(root, ${JSON.stringify(main)})).href);
`);
  await save(applicationFile, { ...application, main: './studio-runtime.mjs' });
  for (const forbidden of ['dist/builtin-im', 'dist/extension-layer.mjs', 'dist/extension-internal.cjs']) {
    await stat(path.join(packagedApp, 'extensions/studio-workstation', forbidden)).then(
      () => { throw new Error(`Unexpected private payload: ${forbidden}`); },
      error => { if (error.code !== 'ENOENT') throw error; },
    );
  }
  await cp(updater.file, path.join(kernel, 'build/win32/inno_updater.exe'));
  await gulp('vscode-win32-x64-inno-updater');
  await stageWindowsSqliteRuntime(path.resolve(packagedApp, '../..'));
  await gulp('vscode-win32-x64-user-setup');
  await mkdir(output, { recursive: true });
  const file = `SteamHarness-Studio-${studioVersion}-win32-x64-user.exe`;
  await cp(path.join(kernel, '.build/win32-x64/user-setup/VSCodeSetup.exe'), path.join(output, file));
  const sha256 = await hash(path.join(output, file));
  await writeFile(path.join(output, 'SHA256SUMS.txt'), `${sha256}  ${file}\n`);
  await save(path.join(output, 'studio-release.json'), {
    schemaVersion: 1, studioVersion, sourceSha, kernelSha, platform: 'win32-x64-user',
    signed: false, updateUrl: packagedProduct.updateUrl, runtime: runtime.packages, innoSetup, file, sha256,
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await packageWindows();
}
