import { cp, lstat, mkdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ROOT, readJSON } from '../distribution.mjs';
import { verifyWorkbenchPayload } from '../workbench-payload.mjs';

const repo = path.dirname(ROOT);
const save = (file, value) => writeFile(file, `${JSON.stringify(value, null, 2)}\n`);

const workbenchFiles = ['dist', 'l10n', 'package.json', 'package.nls.json', 'package.nls.zh-cn.json'];

export async function stageDesktopWorkbench(source, destination) {
  if (!(await lstat(destination)).isSymbolicLink() || await realpath(destination) !== await realpath(source)) {
    throw new Error('The staged extension is not the managed Studio link.');
  }
  await rm(destination, { recursive: true });
  await mkdir(destination, { recursive: true });
  for (const name of workbenchFiles) {
    await cp(path.join(source, name), path.join(destination, name), { recursive: true });
  }
}

export async function verifyDesktopWorkbench(app) {
  const extension = path.join(app, 'extensions/studio-workstation');
  const manifest = await readJSON(path.join(extension, 'package.json'));
  if (manifest.main !== './dist/extension.js' || manifest.browser !== './dist/extension-web.js' || manifest.l10n !== './l10n') {
    throw new Error('Unexpected public Studio extension entry point or localization directory.');
  }
  await verifyWorkbenchPayload(extension, { createProjects: true });
  for (const forbidden of ['dist/builtin-im', 'dist/extension-layer.mjs', 'dist/extension-internal.cjs']) {
    await stat(path.join(extension, forbidden)).then(
      () => { throw new Error(`Unexpected private payload: ${forbidden}`); },
      error => { if (error.code !== 'ENOENT') throw error; },
    );
  }
}

export async function stageDesktopRuntime(packagedApp, { bundle, toolchain, npm }) {
  const applicationFile = path.join(packagedApp, 'package.json');
  const application = await readJSON(applicationFile);
  const vendor = path.join(packagedApp, 'vendor');
  await cp(bundle, path.join(vendor, 'project-packages'), { recursive: true });
  await cp(toolchain, path.join(vendor, 'node'), { recursive: true, verbatimSymlinks: true });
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
  await npm(['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], assistant);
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
const bin = process.platform === 'win32' ? node : path.join(node, 'bin');
process.env.STEAMHARNESS_SERVICE_CHANNEL = 'main';
process.env.STEAMHARNESS_STUDIO_ORIGINAL_PATH = process.env.PATH || '';
process.env.STEAMHARNESS_STUDIO_NODE_RUNTIME = path.join(node, 'runtime.json');
process.env.STEAMHARNESS_PROJECT_PACKAGE_DIR = path.join(root, 'vendor/project-packages');
process.env.STEAMHARNESS_STUDIO_PROJECT_MODULES = path.join(root, 'vendor/developer-assistant/node_modules');
process.env.PATH = bin + path.delimiter + process.env.STEAMHARNESS_STUDIO_ORIGINAL_PATH;
await import(pathToFileURL(path.join(root, ${JSON.stringify(main)})).href);
`);
  await save(applicationFile, { ...application, main: './studio-runtime.mjs' });
  return runtime.packages;
}
