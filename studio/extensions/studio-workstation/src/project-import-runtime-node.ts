import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { readProjectManifestFromDirectory, resolveRegisteredProjectEntry } from '@steamharness/project-manifest/node';
import { selectProjectEntry } from '@steamharness/project-manifest';

import { installedProjectFormat, installProjectDependencies, type InstalledProject } from './project-create-node';
import { resolveProjectCli } from './workflow-cli-process';
import type { NodeRuntime } from './node-runtime';
import { t } from './localization';

type Options = {
  directory: string; installedProject: InstalledProject; signal: AbortSignal;
  log(message: string): void; runtime?: NodeRuntime; env?: NodeJS.ProcessEnv;
};

/** Check the installed copy itself. An ancestor's development CLI cannot make an import ready. */
export async function hasImportedRuntime(directory: string): Promise<boolean> {
  try {
    const modules = path.join(directory, 'node_modules');
    const pkg = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'));
    const studio = (await import('@steamharness/runtime-compatibility')).projectUsesStudioRuntime(pkg);
    const required = new Set([...(studio ? Object.keys(pkg.devDependencies ?? {}) : ['steamharness', '@steamharness/cli']), ...Object.keys(pkg.dependencies ?? {})]);
    for (const name of required) {
      if (name !== 'steamharness' && name !== '@steamharness/cli' && Object.hasOwn(pkg.optionalDependencies ?? {}, name)) continue;
      if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name) || !(await stat(path.join(modules, name, 'package.json'))).isFile()) return false;
    }
    if (studio) return (await resolveProjectCli(directory)).studio === true;
    const cliRoot = await realpath(path.join(modules, '@steamharness/cli'));
    const { entry } = await resolveProjectCli(directory);
    return entry.startsWith(cliRoot + path.sep) && (await stat(entry)).isFile();
  } catch { return false; }
}

/** Install into the final directory, before making a new download visible in the library. */
export function createImportRuntimePreparer() {
  const active = new Map<string, Promise<void>>();
  return async (options: Options): Promise<void> => {
    options.signal.throwIfAborted();
    const directory = await realpath(options.directory);
    await installedProjectFormat(directory, options.installedProject, options.signal);
    const manifest = await readProjectManifestFromDirectory(directory);
    const expected = options.installedProject.verifiedDownload;
    if (expected && (manifest.projectId !== expected.id.toLowerCase() || manifest.version !== expected.version)) throw new Error(t('The downloaded project is incomplete. Download it again.'));
    await resolveRegisteredProjectEntry(directory, manifest, selectProjectEntry(manifest));
    options.signal.throwIfAborted();
    const pending = active.get(directory);
    if (pending) { await pending; options.signal.throwIfAborted(); return; }
    const prepare = async () => {
      if (!await hasImportedRuntime(directory)) {
        await installProjectDependencies({ ...options, directory });
        if (!await hasImportedRuntime(directory)) throw new Error(t('The project runtime is incomplete after installation.'));
      }
      options.signal.throwIfAborted();
    };
    const task = prepare().finally(() => active.delete(directory));
    active.set(directory, task);
    await task;
  };
}
