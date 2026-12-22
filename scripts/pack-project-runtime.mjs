import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const workspace = path.resolve(import.meta.dirname, '..');
export const projectRuntimeBundleSchema = 2;
const packageEntries = [
  { key: 'core', directory: 'core', name: 'steamharness', file: 'steamharness.tgz' },
  { key: 'cli', directory: 'cli', name: '@steamharness/cli', file: 'steamharness-cli.tgz' },
];
const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const save = (file, value) => writeFile(file, `${JSON.stringify(value, null, 2)}\n`);

function run(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: 'inherit' });
    child.once('error', reject);
    child.once('close', (code, signal) => code === 0 ? resolve() : reject(new Error(`${command} ${args[0]} failed (${signal ?? code}).`)));
  });
}

async function sha256(file) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

export function runtimePackageManifest(manifest, coreVersion) {
  const packaged = structuredClone(manifest);
  delete packaged.scripts;
  delete packaged.devDependencies;
  delete packaged.publishConfig;
  if (manifest.publishConfig?.exports) packaged.exports = manifest.publishConfig.exports;
  if (!versionPattern.test(packaged.version ?? '') || packaged.version !== coreVersion) {
    throw new Error('The CLI and SDK must have matching exact versions.');
  }
  if (packaged.name === '@steamharness/cli') {
    const required = manifest.devDependencies?.steamharness;
    if (required !== coreVersion || manifest.peerDependencies?.steamharness !== coreVersion) {
      throw new Error('The CLI SDK requirement does not match the bundled SDK.');
    }
    // The CLI also reads its devDependency when determining Core compatibility.
    packaged.devDependencies = { steamharness: required };
  }
  for (const [name, spec] of Object.entries({ ...packaged.dependencies, ...packaged.optionalDependencies, ...packaged.peerDependencies })) {
    if (typeof spec !== 'string' || /^(?:workspace|link|file):/u.test(spec) || name.startsWith('@steamharness/')) {
      throw new Error(`Unexpected private dependency in ${packaged.name}: ${name}`);
    }
  }
  return packaged;
}

async function stagePackage(source, target, manifest) {
  await mkdir(target, { recursive: true });
  await cp(path.join(source, 'dist'), path.join(target, 'dist'), { recursive: true });
  for (const file of ['README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    if (existsSync(path.join(source, file))) await cp(path.join(source, file), path.join(target, file));
  }
  for (const entry of [manifest.bin?.steamharness, ...Object.values(manifest.exports ?? {}).flatMap(value => Object.values(value))].filter(Boolean)) {
    if (!entry.startsWith('./dist/') || !(await lstat(path.join(target, entry))).isFile()) {
      throw new Error(`Missing package entry ${manifest.name}: ${entry}`);
    }
  }
  await save(path.join(target, 'package.json'), manifest);
}

/** Build one pair from an installed checkout; neither packaging command publishes. */
export async function packProjectRuntime({ sourceRoot, destination, pnpm, npm, useExistingBuild = false }) {
  const sources = await Promise.all(packageEntries.map(async entry => {
    const directory = path.join(sourceRoot, entry.directory);
    const manifest = await json(path.join(directory, 'package.json'));
    if (manifest.name !== entry.name) throw new Error(`Expected ${entry.name} in ${directory}.`);
    return { ...entry, directory, manifest };
  }));
  const version = sources[0].manifest.version;
  for (const source of sources) source.manifest = runtimePackageManifest(source.manifest, version);

  const target = path.resolve(destination);
  await mkdir(path.dirname(target), { recursive: true });
  const stage = await mkdtemp(`${target}.stage-`);
  try {
    if (!useExistingBuild) {
      const sdkBuilder = path.join(workspace, 'scripts/build-bundled-sdk.mjs');
      const coreDir = sources[0].directory;
      await run(process.execPath, [sdkBuilder, 'javascript', coreDir], sourceRoot);
      await run(process.execPath, [sdkBuilder, 'declarations', coreDir, stage], sourceRoot);
      await pnpm(['-C', 'cli', 'build'], sourceRoot);
    }

    const bundle = path.join(stage, 'bundle');
    const schemaVersion = sources.find(source => source.key === 'cli').manifest.steamharnessProjectRuntime === 'archive-manifest' ? projectRuntimeBundleSchema : 1;
    const metadata = { schemaVersion, packages: {} };
    for (const { key, directory, manifest, file } of sources) {
      // The CLI checks its exact Core peer when both archives are installed.
      const staged = path.join(key === 'core' ? bundle : stage, key);
      await stagePackage(directory, staged, manifest);
      await npm(['pack', '--ignore-scripts', '--pack-destination', stage], staged);
      const archive = path.join(bundle, file);
      await rename(path.join(stage, `${manifest.name.replace(/^@/u, '').replace('/', '-')}-${version}.tgz`), archive);
      metadata.packages[key] = { version, sha256: await sha256(archive) };
    }
    await save(path.join(bundle, 'runtime-packages.json'), metadata);
    const backup = path.join(stage, 'previous');
    if (existsSync(target)) await rename(target, backup);
    try { await rename(bundle, target); }
    catch (error) {
      if (existsSync(backup)) await rename(backup, target);
      throw error;
    }
    console.log(`Packed Core and CLI ${version} in ${target}`);
    return metadata;
  } finally { await rm(stage, { recursive: true, force: true }); }
}
