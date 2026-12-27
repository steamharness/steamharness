import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT, git, readJSON, run } from '../distribution.mjs';
import { packProjectRuntime } from '../../../scripts/pack-project-runtime.mjs';
import { finalizeDesktopWorkbench, stageDesktopRuntime, stageDesktopWorkbench as stageWindowsWorkbench, verifyDesktopWorkbench as verifyWindowsWorkbench, stageWebRuntime } from './desktop.mjs';
import { stageWindowsToolchain } from './toolchain.mjs';
import { buildWindowsInnoUpdater, verifyPackagedWindowsInnoUpdater } from './windows-updater.mjs';
import { stageInnoCompiler } from './windows-inno-setup.mjs';

export { stageWindowsWorkbench, verifyWindowsWorkbench };

const repo = path.dirname(ROOT);
const kernel = path.join(ROOT, 'upstream/vscode');
const output = path.resolve(process.argv[2] || path.join(repo, '.release/studio'));
const workbench = path.join(ROOT, 'extensions/studio-workstation');
const packagedApp = path.join(ROOT, 'upstream/VSCode-win32-x64/resources/app');
const packagedTools = path.resolve(packagedApp, '../../tools');
const config = path.join(ROOT, 'config/product.json');
const releaseNotes = 'https://docs.steamharness.yuhe.space/guides/releases/studio';
const updateUrl = 'https://server.steamharness.yuhe.space';
const save = (file, value) => writeFile(file, `${JSON.stringify(value, null, 2)}\n`);

async function hash(file) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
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
  // npm lifecycle scripts invoke node by name, even when the parent used an absolute path.
  const launch = (entry, args, cwd, env) => run(path.join(toolchain, node), [path.join(toolchain, entry), ...args], cwd, {
    ...env, PATH: toolchain + path.delimiter + (env?.PATH ?? process.env.PATH ?? ''),
  });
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
  const updater = await buildWindowsInnoUpdater(path.join(ROOT, '.studio/release-inno-updater'));
  await save(config, { ...product, quality: 'main', updateUrl, win32VersionedUpdate: false });
  const env = {
    STEAMHARNESS_SERVICE_CHANNEL: 'main',
    STEAMHARNESS_STUDIO_PACKAGED: '1',
    STUDIO_STEAMHARNESS_SOURCE: repo,
    STEAMHARNESS_STUDIO_DISABLE_WORKSPACE_TRUST_BY_DEFAULT: '1',
    BUILD_SOURCEVERSION: sourceSha,
    VSCODE_QUALITY: 'main',
    VSCODE_PUBLISH_COUNTER: '0',
    FOUNDRY_LOCAL_SKIP_INSTALL: '1',
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
    // Keep node-gyp from changing the verified npm installation during setup.
    PYTHONDONTWRITEBYTECODE: '1',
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
  const gulp = task => run(path.join(toolchain, 'node.exe'), [path.join(import.meta.dirname, 'desktop-gulp.mjs'), task], kernel, env);
  const innoSetup = await stageInnoCompiler(kernel, path.join(ROOT, '.studio/downloads/inno'));
  await gulp('vscode-win32-x64-min');
  const components = await finalizeDesktopWorkbench(packagedApp);
  await gulp('vscode-reh-web-win32-x64-min');
  await stageWebRuntime(packagedApp, 'win32-x64');
  const productFile = path.join(packagedApp, 'product.json');
  const packagedProduct = await readJSON(productFile);
  const applicationFile = path.join(packagedApp, 'package.json');
  const application = await readJSON(applicationFile);
  verifyWindowsProduct(packagedProduct, application, { sourceSha, studioVersion });
  await save(productFile, { ...packagedProduct, studioReleaseNotesBaseUrl: releaseNotes });
  const runtime = await stageDesktopRuntime(packagedApp, { bundle, toolchain, npm: (args, cwd) => npm(args, cwd, env) });
  await cp(updater.file, path.join(kernel, 'build/win32/inno_updater.exe'));
  await gulp('vscode-win32-x64-inno-updater');
  await cp(updater.license, path.join(packagedTools, path.basename(updater.license)));
  const innoUpdater = await verifyPackagedWindowsInnoUpdater(path.join(packagedTools, 'inno_updater.exe'));
  await stageWindowsSqliteRuntime(path.resolve(packagedApp, '../..'));
  await gulp('vscode-win32-x64-user-setup');
  await mkdir(output, { recursive: true });
  const file = `SteamHarness-Studio-${studioVersion}-win32-x64-user.exe`;
  await cp(path.join(kernel, '.build/win32-x64/user-setup/VSCodeSetup.exe'), path.join(output, file));
  const sha256 = await hash(path.join(output, file));
  await writeFile(path.join(output, 'SHA256SUMS.txt'), `${sha256}  ${file}\n`);
  await save(path.join(output, 'studio-release.json'), {
    schemaVersion: 1, studioVersion, sourceSha, kernelSha, platform: 'win32-x64-user',
    signed: false, updateUrl: packagedProduct.updateUrl, runtime, components, innoSetup, innoUpdater, file, sha256,
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await packageWindows();
}
