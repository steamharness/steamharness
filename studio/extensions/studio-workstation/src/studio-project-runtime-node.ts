import { readFile, realpath, stat } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { t } from './localization';

declare const __STEAMHARNESS_STUDIO_PACKAGED__: boolean;

function runtimeRoot(extension: string): { modules: string; archives: string } {
  const studio = path.resolve(extension, '../..');
  if (typeof __STEAMHARNESS_STUDIO_PACKAGED__ !== 'undefined' && __STEAMHARNESS_STUDIO_PACKAGED__) {
    const vendor = path.basename(studio) === 'studio-web' ? path.dirname(studio) : path.join(studio, 'vendor');
    return { modules: path.join(vendor, 'developer-assistant/node_modules'), archives: path.join(vendor, 'project-packages') };
  }
  return { modules: path.join(studio, 'build-in/build-in-developer-assistant/node_modules'), archives: path.join(studio, '.runtime/project-packages') };
}

export function studioRuntimeArchives(extension: string): string | undefined {
  if (process.env.STEAMHARNESS_PROJECT_PACKAGE_DIR !== undefined) return process.env.STEAMHARNESS_PROJECT_PACKAGE_DIR;
  try { return runtimeRoot(realpathSync(extension)).archives; }
  catch { return undefined; }
}

export async function followsStudio(directory: string): Promise<boolean> {
  const source = await readFile(path.join(directory, 'package.json'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!source) return false;
  const manifest = JSON.parse(source);
  try { return (await import('@steamharness/runtime-compatibility')).projectUsesStudioRuntime(manifest); }
  catch { throw new Error(t('Check the runtime source in package.json. Projects that follow Studio cannot declare Core or CLI dependencies.')); }
}

/** Only resolve the pair from the host installation, never the project's ancestors. */
export async function studioProjectRuntime(modules = process.env.STEAMHARNESS_STUDIO_PROJECT_MODULES) {
  try {
    modules ??= runtimeRoot(path.dirname(realpathSync(typeof __dirname === 'string' ? __dirname : import.meta.dirname))).modules;
    if (!path.isAbsolute(modules)) throw new Error('Invalid Studio modules path.');
    const core = await realpath(path.join(modules, 'steamharness'));
    const cli = await realpath(path.join(modules, '@steamharness/cli'));
    const read = async (folder: string) => JSON.parse(await readFile(path.join(folder, 'package.json'), 'utf8'));
    const [sdk, tool] = await Promise.all([read(core), read(cli)]);
    if (sdk.name !== 'steamharness' || tool.name !== '@steamharness/cli' || typeof sdk.version !== 'string'
      || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(sdk.version) || sdk.version !== tool.version
      || (tool.devDependencies?.steamharness && tool.devDependencies.steamharness !== sdk.version)) {
      throw new Error('Invalid Studio package versions.');
    }
    const entry = await realpath(path.join(cli, typeof tool.bin === 'string' ? tool.bin : tool.bin.steamharness));
    const { resolve } = await import('import-meta-resolve');
    const resolved = await realpath(fileURLToPath(resolve('steamharness', pathToFileURL(entry).href)));
    if (!entry.startsWith(cli + path.sep) || !resolved.startsWith(core + path.sep)) {
      throw new Error('Invalid Studio package entries.');
    }
    // A local build can replace the entire runtime without bumping either package.
    const files = new Set([entry, resolved, path.join(core, 'package.json'), path.join(cli, 'package.json')]);
    for (const spec of Object.values(sdk.exports ?? {}) as { import?: string; types?: string }[]) {
      for (const file of [spec.import, spec.types]) if (file?.startsWith('./dist/')) files.add(path.resolve(core, file));
    }
    const directories = new Set<string>();
    if (entry === path.join(cli, 'dist/index.js')) {
      files.add(path.join(cli, 'dist/web/worker.mjs'));
      // Bundlers replace content-addressed chunks alongside the public entries.
      for (const folder of [path.join(cli, 'dist'), path.join(cli, 'dist/web'), path.join(core, 'dist')]) directories.add(folder);
    }
    const stamps = await Promise.all([...files, ...directories].map(async file => {
      const info = await stat(file, { bigint: true });
      if (directories.has(file) ? !info.isDirectory() : !info.isFile() || !info.size) throw new Error('Incomplete Studio runtime.');
      return [file, String(info.ino), String(info.size), String(info.mtimeNs), String(info.ctimeNs)];
    }));
    const revision = createHash('sha256').update(JSON.stringify([sdk.version, stamps])).digest('hex');
    return { entry, version: sdk.version as string, studio: true as const, revision };
  } catch (cause) {
    throw Object.assign(new Error(t('The bundled Core and CLI packages are missing or damaged. Rebuild the local packages or repair this Studio installation.'), { cause }), { code: 'runtime-packages-unavailable' });
  }
}

/** A new window may race the updater's directory swap. Never resolve a project
 * or ancestor package while the host is unavailable. */
export async function waitForStudioRuntime(signal?: AbortSignal) {
  for (const wait of [100, 250, 500, 1000, 1500]) {
    signal?.throwIfAborted();
    try { return await studioProjectRuntime(); }
    catch { await delay(wait, undefined, { signal }); }
  }
  return studioProjectRuntime();
}

/** Never interrupt a live host for a half-written installation. A successful
 * probe is valid only while that exact pair of packages is still present. */
export function watchStudioRuntime(initial: string, probe: (signal: AbortSignal) => Promise<boolean>,
  requestRefresh: () => void, read = studioProjectRuntime, interval = 2_000) {
  const controller = new AbortController();
  const { signal } = controller;
  let candidate: string | undefined;
  let verified = false;
  let timer: ReturnType<typeof setTimeout>;
  const check = async () => {
    try {
      const current = await read();
      if (signal.aborted) return;
      if (current.revision === initial || candidate !== current.revision) {
        candidate = current.revision;
        verified = false;
        return;
      }
      if (!verified) {
        if (!await probe(signal) || signal.aborted || (await read()).revision !== current.revision) return;
        verified = true;
      }
      if (!signal.aborted) requestRefresh();
    } catch {
      candidate = undefined;
      verified = false;
    } finally {
      if (!signal.aborted) timer = setTimeout(check, interval).unref();
    }
  };
  timer = setTimeout(check, interval).unref();
  return () => { clearTimeout(timer); controller.abort(); };
}
