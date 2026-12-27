import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT, git, readJSON, run } from '../distribution.mjs';
import { packProjectRuntime } from '../../../scripts/pack-project-runtime.mjs';
import { finalizeDesktopWorkbench, stageDesktopRuntime, stageDesktopWorkbench, stageWebRuntime, verifyDesktopWorkbench, verifyWebRuntime, verifyRuntimeArchives } from './desktop.mjs';
import { hashFile, stageMacToolchain } from './toolchain.mjs';

const repo = path.dirname(ROOT);
const kernel = path.join(ROOT, 'upstream/vscode');
const config = path.join(ROOT, 'config/product.json');
const releaseNotes = 'https://docs.steamharness.yuhe.space/guides/releases/studio';
const save = (file, value) => writeFile(file, `${JSON.stringify(value, null, 2)}\n`);

async function verifyMacApp(bundle, { sourceSha, studioVersion, archives }) {
  const app = path.join(bundle, 'Contents/Resources/app');
  const product = await readJSON(path.join(app, 'product.json'));
  const application = await readJSON(path.join(app, 'package.json'));
  await verifyDesktopWorkbench(app);
  await verifyDesktopWorkbench(path.join(app, 'vendor/studio-web'));
  await verifyRuntimeArchives(app, archives);
  await verifyWebRuntime(app);
  if (product.commit !== sourceSha || product.studioVersion !== studioVersion || application.version !== studioVersion ||
      application.main !== './studio-runtime.mjs' || Object.hasOwn(product, 'updateUrl')) {
    throw new Error('The macOS package must match the source version and disable in-app updates.');
  }
  const plist = path.join(bundle, 'Contents/Info.plist');
  const plistValue = (key) => execFileSync('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, plist], { encoding: 'utf8' }).trim();
  if (plistValue('CFBundleIdentifier') !== product.darwinBundleIdentifier || plistValue('CFBundleShortVersionString') !== studioVersion) {
    throw new Error('The macOS bundle identity and version must match the packaged Studio product.');
  }
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle], ROOT);
  const executable = path.join(bundle, 'Contents/MacOS', plistValue('CFBundleExecutable'));
  await run('/usr/bin/lipo', [executable, '-verify_arch', 'arm64'], ROOT);
  // Run the archived Electron in Node mode so verification never opens a window.
  const nativeAddon = path.join(bundle, 'Contents/Resources/studio-macos.node');
  await run(executable, ['-e', `
    const native = require(process.argv[1]);
    if (process.arch !== 'arm64' || !process.versions.electron || typeof native.getPermission !== 'function' || !native.disableKeychainUserInteraction()) process.exit(1);
  `, nativeAddon], ROOT, { ELECTRON_RUN_AS_NODE: '1' });
  const toolchain = path.join(app, 'vendor/node');
  const runtime = await readJSON(path.join(toolchain, 'runtime.json'));
  const node = path.join(toolchain, runtime.node);
  if (await hashFile(node) !== runtime.hashes[runtime.node]) throw new Error('Signing or archiving changed the bundled Node binary.');
  await run(node, ['-e', 'if (process.arch !== "arm64" || process.version !== process.argv[1]) process.exit(1)', `v${runtime.nodeVersion}`], ROOT);
}

export async function packageMacOS(output) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    throw new Error('The macOS package requires an Apple Silicon runner.');
  }
  const sourceSha = git(['rev-parse', 'HEAD'], repo);
  const kernelSha = git(['rev-parse', 'HEAD'], kernel);
  const pin = git(['ls-tree', 'HEAD', '--', 'studio/upstream/vscode'], repo).split(/\s+/u);
  if (pin[0] !== '160000' || pin[2] !== kernelSha || git(['status', '--porcelain', '--untracked-files=no'], repo)) {
    throw new Error('Use a clean checkout of the intended release and its pinned kernel.');
  }
  const original = await readFile(config);
  const product = JSON.parse(original);
  const { studioVersion } = product;
  if (!/^\d+\.\d+\.\d+$/u.test(studioVersion)) throw new Error('Expected a stable Studio version.');
  const env = {
    STEAMHARNESS_SERVICE_CHANNEL: 'main',
    STEAMHARNESS_STUDIO_PACKAGED: '1',
    STUDIO_STEAMHARNESS_SOURCE: repo,
    STUDIO_CI_SERIAL_BUILD: '1',
    STEAMHARNESS_STUDIO_DISABLE_WORKSPACE_TRUST_BY_DEFAULT: '1',
    BUILD_SOURCEVERSION: sourceSha,
    VSCODE_QUALITY: 'main',
    VSCODE_PUBLISH_COUNTER: '0',
    FOUNDRY_LOCAL_SKIP_INSTALL: '1',
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
    // Keep node-gyp from changing the verified npm installation during setup.
    PYTHONDONTWRITEBYTECODE: '1',
    npm_config_ensure: 'true',
    npm_config_jobs: '1',
    NODE_OPTIONS: '--max-old-space-size=4096',
  };
  const toolchain = path.join(ROOT, '.studio/release-node');
  const headers = await stageMacToolchain(toolchain);
  const tools = await readJSON(path.join(toolchain, 'runtime.json'));
  env.PATH = path.join(toolchain, tools.bin) + path.delimiter + process.env.PATH;
  const call = (entry, args, cwd) => run(path.join(toolchain, tools.node), [path.join(toolchain, entry), ...args], cwd, env);
  const npm = (args, cwd) => call(tools.npm, args, cwd);
  const pnpm = (args, cwd) => call(tools.pnpm, args, cwd);
  const archives = path.join(ROOT, '.studio/release-runtime');
  await pnpm(['install', '--frozen-lockfile'], repo);
  await packProjectRuntime({ sourceRoot: repo, destination: archives, npm, pnpm });

  // Setup merges the public branding and builds the extension for the pinned kernel.
  await save(config, { ...product, quality: 'main' });
  try {
    await npm(['ci'], ROOT);
    await npm(['run', 'setup'], ROOT);
    await stageDesktopWorkbench(path.join(ROOT, 'extensions/studio-workstation'), path.join(kernel, 'extensions/studio-workstation'));
    await run(path.join(toolchain, tools.node), [path.join(import.meta.dirname, 'desktop-gulp.mjs'), 'vscode-darwin-arm64-min'], kernel, { ...env, CPATH: headers });
    await run(path.join(toolchain, tools.node), [path.join(import.meta.dirname, 'desktop-gulp.mjs'), 'vscode-reh-web-darwin-arm64-min'], kernel, env);
  } finally {
    await writeFile(config, original);
  }
  const bundle = path.join(ROOT, 'upstream/VSCode-darwin-arm64', `${product.nameLong}.app`);
  const app = path.join(bundle, 'Contents/Resources/app');
  const components = await finalizeDesktopWorkbench(app);
  await stageWebRuntime(app, 'darwin-arm64');
  const productFile = path.join(app, 'product.json');
  const packagedProduct = await readJSON(productFile);
  delete packagedProduct.updateUrl;
  await save(productFile, { ...packagedProduct, studioReleaseNotesBaseUrl: releaseNotes });
  const runtime = await stageDesktopRuntime(app, { bundle: archives, toolchain, npm });

  await run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', '--preserve-metadata=entitlements', bundle], ROOT);
  await mkdir(output, { recursive: true });
  const file = `SteamHarness-Studio-${studioVersion}-darwin-arm64.zip`;
  const archive = path.join(output, file);
  await rm(archive, { force: true });
  await run('/usr/bin/ditto', ['-c', '-k', '--keepParent', bundle, archive], ROOT);
  const checked = await mkdtemp(path.join(tmpdir(), 'steam-studio-mac-release-'));
  try {
    await run('/usr/bin/ditto', ['-x', '-k', archive, checked], ROOT);
    await verifyMacApp(path.join(checked, path.basename(bundle)), { sourceSha, studioVersion, archives: runtime });
  } finally {
    await rm(checked, { recursive: true, force: true });
  }
  const sha256 = await hashFile(archive);
  await writeFile(path.join(output, 'SHA256SUMS-darwin-arm64.txt'), `${sha256}  ${file}\n`);
  await save(path.join(output, 'studio-release-darwin-arm64.json'), {
    schemaVersion: 1, studioVersion, sourceSha, kernelSha, platform: 'darwin-arm64',
    signing: 'ad-hoc', notarized: false, automaticUpdates: false, runtime, components, file, sha256,
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await packageMacOS(path.resolve(process.argv[2] || path.join(repo, '.release/studio-macos')));
}
