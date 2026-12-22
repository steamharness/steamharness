import { readFile, realpath, stat } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';


import { t } from './localization';

declare const __STEAMHARNESS_STUDIO_PACKAGED__: boolean;
declare const __STEAMHARNESS_STUDIO_RUNTIME_VERSIONS__: { coreVersion: string; cliVersion: string };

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
    modules ??= runtimeRoot(path.dirname(realpathSync(__dirname))).modules;
    if (!path.isAbsolute(modules)) throw new Error('Invalid Studio modules path.');
    const core = await realpath(path.join(modules, 'steamharness'));
    const cli = await realpath(path.join(modules, '@steamharness/cli'));
    const read = async (folder: string) => JSON.parse(await readFile(path.join(folder, 'package.json'), 'utf8'));
    const [sdk, tool] = await Promise.all([read(core), read(cli)]);
    const expected = typeof __STEAMHARNESS_STUDIO_RUNTIME_VERSIONS__ === 'undefined' ? undefined : __STEAMHARNESS_STUDIO_RUNTIME_VERSIONS__;
    if (sdk.name !== 'steamharness' || tool.name !== '@steamharness/cli' || typeof sdk.version !== 'string' || !sdk.version
      || sdk.version !== tool.version || (expected && (sdk.version !== expected.coreVersion || tool.version !== expected.cliVersion))) {
      throw new Error('Invalid Studio package versions.');
    }
    const entry = await realpath(path.join(cli, typeof tool.bin === 'string' ? tool.bin : tool.bin.steamharness));
    const { resolve } = await import('import-meta-resolve');
    const resolved = await realpath(fileURLToPath(resolve('steamharness', pathToFileURL(entry).href)));
    if (!entry.startsWith(cli + path.sep) || !resolved.startsWith(core + path.sep) || !(await stat(entry)).isFile() || !(await stat(resolved)).isFile()) {
      throw new Error('Invalid Studio package entries.');
    }
    return { entry, version: sdk.version as string, studio: true as const };
  } catch (cause) {
    throw Object.assign(new Error(t('The bundled Core and CLI packages are missing or damaged. Rebuild the local packages or repair this Studio installation.'), { cause }), { code: 'runtime-packages-unavailable' });
  }
}
