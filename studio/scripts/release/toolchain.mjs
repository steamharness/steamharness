import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile, open } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const toolchainLock = JSON.parse(await readFile(path.join(root, 'config/node-toolchain.json'), 'utf8'));
const npmConfig = 'etc/npmrc';
// Use Windows' bundled bsdtar even when GNU tar from Git/MSYS is earlier on PATH.
export const toolchainTar = process.platform === 'win32'
  ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
  : '/usr/bin/tar';
const npmDefaults = `registry=${toolchainLock.npmRegistry}\n`;
export async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
const exists = async file => stat(file).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
export function run(command, args, cwd = root, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, shell: false, stdio: 'inherit' });
    const interrupt = () => child.kill('SIGINT'), terminate = () => child.kill('SIGTERM');
    process.on('SIGINT', interrupt); process.on('SIGTERM', terminate);
    const cleanup = () => { process.off('SIGINT', interrupt); process.off('SIGTERM', terminate); };
    child.once('error', error => { cleanup(); reject(error); });
    child.once('exit', (code, signal) => { cleanup(); code === 0 ? resolve() : reject(new Error(`${path.basename(command)} exited with ${signal ?? code}.`)); });
  });
}

/** Download to a temporary file; never activate unverified or partial bytes. */
export async function downloadVerified(asset, destination, { signal, fetcher = fetch } = {}) {
  if (await exists(destination) && await hashFile(destination) === asset.sha256) return destination;
  await rm(destination, { force: true });
  await mkdir(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${process.pid}.partial`;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      signal?.throwIfAborted();
      try {
        const url = attempt === 2 ? asset.url : asset.mirrorUrl ?? asset.url;
        const response = await fetcher(url, { signal: AbortSignal.any([AbortSignal.timeout(600_000), ...(signal ? [signal] : [])]) });
        if (!response.ok || !response.body) throw new Error(`Download failed (${response.status}).`);
        await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary), { signal });
        if (await hashFile(temporary) !== asset.sha256) throw new Error('Toolchain archive checksum mismatch.');
        await rename(temporary, destination);
        return destination;
      } catch (error) { await rm(temporary, { force: true }); if (attempt === 2 || signal?.aborted) throw error; }
    }
  } finally { await rm(temporary, { force: true }); }
}

function runtimeLayout() {
  const windows = process.platform === 'win32';
  const node = windows ? 'node.exe' : 'bin/node', npmDirectory = windows ? 'node_modules/npm' : 'lib/node_modules/npm';
  return { windows, node, npmDirectory, npm: `${npmDirectory}/bin/npm-cli.js`, pnpm: 'pnpm/bin/pnpm.cjs', bin: windows ? '.' : 'bin',
    npmWrappers: windows ? ['npm', 'npm.cmd', 'npm.ps1', 'npx', 'npx.cmd', 'npx.ps1'] : ['bin/npm', 'bin/npx'],
    pnpmWrapper: windows ? 'pnpm.cmd' : 'bin/pnpm' };
}

async function treeFiles(directory, relative) {
  const files = [];
  for (const entry of await readdir(path.join(directory, relative), { withFileTypes: true })) {
    const file = `${relative}/${entry.name}`;
    if (entry.isDirectory()) files.push(...await treeFiles(directory, file));
    else files.push(file);
  }
  return files;
}

async function componentFiles(directory, component) {
  const layout = runtimeLayout();
  return (component === 'node' ? [layout.node] : component === 'npm'
    ? [...layout.npmWrappers, ...await treeFiles(directory, layout.npmDirectory)]
    : [layout.pnpmWrapper, ...await treeFiles(directory, 'pnpm')]).sort();
}

async function fileHashes(directory, files) {
  const hashes = {};
  const realRoot = await realpath(directory);
  // npm and pnpm contain thousands of files. Bound open handles and memory.
  let next = 0;
  const results = await Promise.allSettled(Array.from({ length: 8 }, async () => {
    while (next < files.length) {
      const file = files[next++], resolved = await realpath(path.join(directory, file)), relative = path.relative(realRoot, resolved);
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(`Toolchain file escapes its installation: ${file}`);
      hashes[file] = await hashFile(resolved);
    }
  }));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  return Object.fromEntries(files.map(file => [file, hashes[file]]));
}

async function componentIsValid(directory, manifest, component) {
  try {
    if (manifest?.integrityVersion !== 1 || !manifest.hashes) return false;
    const layout = runtimeLayout(), files = await componentFiles(directory, component);
    const belongs = file => component === 'node' ? file === layout.node : component === 'npm'
      ? file.startsWith(`${layout.npmDirectory}/`) || layout.npmWrappers.includes(file)
      : file.startsWith('pnpm/') || file === layout.pnpmWrapper;
    if (JSON.stringify(Object.keys(manifest.hashes).filter(belongs).sort()) !== JSON.stringify(files)) return false;
    const actual = await fileHashes(directory, files);
    return files.every(file => /^[a-f0-9]{64}$/.test(manifest.hashes[file]) && actual[file] === manifest.hashes[file]);
  } catch { return false; }
}

async function replaceDirectory(source, destination) {
  const previous = `${destination}.previous-${process.pid}`;
  await mkdir(path.dirname(destination), { recursive: true });
  const existed = await lstat(destination).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
  if (existed) await rename(destination, previous);
  try { await rename(source, destination); }
  catch (error) { if (existed) await rename(previous, destination); throw error; }
  if (existed) await rm(previous, { recursive: true, force: true });
}

export async function verifyToolchain(directory, manifest) {
  const layout = runtimeLayout();
  if (manifest.schemaVersion !== 1 || manifest.nodeVersion !== toolchainLock.nodeVersion || manifest.pnpmVersion !== toolchainLock.pnpmVersion
    || manifest.node !== layout.node || manifest.npm !== layout.npm || manifest.pnpm !== layout.pnpm || manifest.bin !== layout.bin
    || manifest.npmConfig !== npmConfig) {
    throw new Error('Bundled toolchain does not match the pinned versions and layout.');
  }
  for (const component of ['node', 'npm', 'pnpm']) if (!await componentIsValid(directory, manifest, component)) throw new Error(`Corrupt toolchain: ${component}`);
  const configPath = path.join(directory, npmConfig);
  const config = await lstat(configPath);
  if (!config.isFile() || await readFile(configPath, 'utf8') !== npmDefaults || await hashFile(configPath) !== manifest.hashes[npmConfig]) {
    throw new Error('Corrupt toolchain: npm configuration');
  }
}

async function ensureToolchain(directory, { cacheDirectory = path.join(root, '.studio/downloads'), assets = toolchainLock } = {}) {
  const windows = process.platform === 'win32';
  const layout = runtimeLayout(), node = path.join(directory, layout.node);
  if (process.version !== `v${toolchainLock.nodeVersion}` || await realpath(process.execPath) !== await realpath(node)) throw new Error('Run the native Studio bootstrap to prepare the pinned Node first.');
  let guard;
  const guardPath = `${directory}.pnpm.lock`;
  // The native bootstrap uses a separate lock for installing Node. This lock
  // covers package managers and the manifest, including concurrent invocations.
  for (let attempt = 0; attempt < 300; attempt++) {
    try { guard = await open(guardPath, 'wx'); await guard.writeFile(String(process.pid)); break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const pid = Number(await readFile(guardPath, 'utf8').catch(() => ''));
      if (pid) { try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') await rm(guardPath, { force: true }); } }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
  if (!guard) throw new Error('The package toolchain is busy.');
  try {
    let previous;
    try { previous = JSON.parse(await readFile(path.join(directory, 'runtime.json'), 'utf8')); } catch { /* First install or interrupted manifest write. */ }
    if (previous?.nodeVersion !== toolchainLock.nodeVersion || previous?.pnpmVersion !== toolchainLock.pnpmVersion) previous = undefined;
    // Native bootstraps validate Node before loading this script. Never bless a
    // modified binary merely by recomputing its manifest checksum.
    const nodeHash = (await readFile(path.join(directory, 'node.sha256'), 'utf8')).trim();
    if (!/^[a-f0-9]{64}$/.test(nodeHash) || await hashFile(node) !== nodeHash) throw new Error('The pinned Node is damaged. Run the native Studio bootstrap again.');
    if (!await componentIsValid(directory, previous, 'npm')) {
      const platform = `${process.platform}-${process.arch}`, asset = assets.archives[platform];
      if (!asset) throw new Error(`Unsupported Node toolchain platform: ${platform}`);
      const archive = await downloadVerified(asset, path.join(cacheDirectory, `node-v${toolchainLock.nodeVersion}-${platform}.${windows ? 'zip' : 'tar.gz'}`));
      const stage = await mkdtemp(`${directory}.npm.partial-`);
      try {
        await run(toolchainTar, ['-xf', archive, '-C', stage, '--strip-components=1']);
        // Repair from the verified Node archive, including npm's modules and
        // terminal wrappers. Keep the running Node binary in place on Windows.
        await accessPackage(stage, layout.npmDirectory, layout.npm);
        await replaceDirectory(path.join(stage, layout.npmDirectory), path.join(directory, layout.npmDirectory));
        for (const file of layout.npmWrappers) {
          await rm(path.join(directory, file), { force: true });
          await cp(path.join(stage, file), path.join(directory, file), { verbatimSymlinks: true });
        }
      } finally { await rm(stage, { recursive: true, force: true }); }
    }
    if (!await componentIsValid(directory, previous, 'pnpm')) {
      const archive = await downloadVerified(assets.pnpm, path.join(cacheDirectory, `pnpm-${toolchainLock.pnpmVersion}.tgz`));
      const stage = await mkdtemp(`${directory}.pnpm.partial-`);
      try {
        await run(toolchainTar, ['-xzf', archive, '-C', stage, '--strip-components=1']);
        if (JSON.parse(await readFile(path.join(stage, 'package.json'), 'utf8')).version !== toolchainLock.pnpmVersion) throw new Error('pnpm version mismatch.');
        await replaceDirectory(stage, path.join(directory, 'pnpm'));
      } finally { await rm(stage, { recursive: true, force: true }); }
    }
    const pnpm = 'pnpm/bin/pnpm.cjs', bin = windows ? '.' : 'bin';
    const shim = windows ? '@echo off\r\n"%~dp0node.exe" "%~dp0pnpm\\bin\\pnpm.cjs" %*\r\n' : '#!/bin/sh\nroot=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)\nexec "$root/bin/node" "$root/pnpm/bin/pnpm.cjs" "$@"\n';
    await writeFile(path.join(directory, bin, windows ? 'pnpm.cmd' : 'pnpm'), shim, { mode: 0o755 });
    const configPath = path.join(directory, npmConfig);
    await mkdir(path.dirname(configPath), { recursive: true });
    if (await readFile(configPath, 'utf8').catch(() => undefined) !== npmDefaults) {
      const temporaryConfig = `${configPath}.${process.pid}.partial`;
      try {
        await writeFile(temporaryConfig, npmDefaults);
        await rename(temporaryConfig, configPath);
      } finally { await rm(temporaryConfig, { force: true }); }
    }
    const components = await Promise.all(['node', 'npm', 'pnpm'].map(component => componentFiles(directory, component)));
    const files = [npmConfig, ...components.flat()].sort();
    const manifest = { schemaVersion: 1, integrityVersion: 1, nodeVersion: toolchainLock.nodeVersion, pnpmVersion: toolchainLock.pnpmVersion,
      node: layout.node, npm: layout.npm, pnpm, bin, npmConfig, hashes: await fileHashes(directory, files) };
    const temporary = path.join(directory, 'runtime.json.partial');
    await writeFile(temporary, JSON.stringify(manifest, null, 2) + '\n');
    await rename(temporary, path.join(directory, 'runtime.json'));
    return manifest;
  } finally { await guard.close(); await rm(guardPath, { force: true }); }
}

async function accessPackage(directory, packageDirectory, entry) {
  await stat(path.join(directory, entry));
  await readFile(path.join(directory, packageDirectory, 'package.json'), 'utf8').then(JSON.parse);
}

export async function stageWindowsToolchain(directory) {
  const platform = `${process.platform}-${process.arch}`;
  if (platform !== 'win32-x64') throw new Error('Windows x64 is required.');
  const archiveRoot = `node-v${toolchainLock.nodeVersion}-win-x64`;
  const cache = path.join(root, '.studio/downloads');
  const archive = await downloadVerified(toolchainLock.archives[platform],
    path.join(cache, `node-v${toolchainLock.nodeVersion}-${platform}.zip`));
  await mkdir(directory, { recursive: true });
  await run(toolchainTar, ['-xf', archive, '-C', directory, '--strip-components=1', `${archiveRoot}/node.exe`]);
  const node = path.join(directory, 'node.exe');
  await writeFile(path.join(directory, 'node.sha256'), `${await hashFile(node)}\n`);
  await run(node, [fileURLToPath(import.meta.url), directory]);
}

export async function stageMacToolchain(directory) {
  const platform = `${process.platform}-${process.arch}`;
  if (platform !== 'darwin-arm64') throw new Error('macOS arm64 is required.');
  const archiveRoot = `node-v${toolchainLock.nodeVersion}-${platform}`;
  const cache = path.join(root, '.studio/downloads');
  const archive = await downloadVerified(toolchainLock.archives[platform], path.join(cache, `${archiveRoot}.tar.gz`));
  await mkdir(directory, { recursive: true });
  await run(toolchainTar, ['-xzf', archive, '-C', directory, '--strip-components=1', `${archiveRoot}/bin/node`]);
  // Compile the notification and permission bridge with the verified Node headers.
  // Keep build inputs outside the runtime copied into the application.
  const headers = path.join(root, '.studio/release-headers');
  await mkdir(headers, { recursive: true });
  await run(toolchainTar, ['-xzf', archive, '-C', headers, '--strip-components=3', `${archiveRoot}/include/node/`]);
  await stat(path.join(headers, 'node_api.h'));
  const node = path.join(directory, 'bin/node');
  await writeFile(path.join(directory, 'node.sha256'), `${await hashFile(node)}\n`);
  await run(node, [fileURLToPath(import.meta.url), directory]);
  return headers;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await ensureToolchain(path.resolve(process.argv[2]));
}
