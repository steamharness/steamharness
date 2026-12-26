import { t } from './localization';
import { createHash, randomBytes } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { cp, lstat, mkdir, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createTempDirectory } from '@steamharness/project-manifest/filesystem';
import path from 'node:path';
import { readProjectReleaseSync } from '@steamharness/project-manifest/release-node';
import { resolveProjectCli } from './workflow-cli-process';
import { localAccountsDirectory, localProjectDirectory, prepareLocalDirectory } from '@steamharness/project-manifest/node';
import { createJunctionWithRetry, isWindowsFileInUse, renameWithRetry } from './filesystem-node';

const assistantId = 'a3aca697-b086-459b-84e4-d357ad2d9fb2';
export const ANALYSIS_PROJECT_ID = '6cbe3c24-2707-4f31-a553-94edbe866eb1';
declare const __STEAMHARNESS_STUDIO_PACKAGED__: boolean;

export function assistantDependencySources(studioRoot: string, packaged = typeof __STEAMHARNESS_STUDIO_PACKAGED__ !== 'undefined' && __STEAMHARNESS_STUDIO_PACKAGED__) {
  // The installed Web host lives one level below the same vendor directory.
  const vendor = path.basename(studioRoot) === 'studio-web' && path.basename(path.dirname(studioRoot)) === 'vendor'
    ? path.dirname(studioRoot) : path.join(studioRoot, 'vendor');
  const bundled = path.join(vendor, 'developer-assistant');
  if (packaged) return [bundled];
  const source = process.env.STUDIO_STEAMHARNESS_SOURCE;
  return [path.join(source || path.resolve(studioRoot, '..'), 'studio', 'build-in', 'build-in-developer-assistant'),
    path.join(source || path.join(studioRoot, '..', 'workflow'), 'build-in', 'build-in-developer-assistant'), bundled];
}

interface BuiltinApplicationOptions {
  templateDir: string;
  storageDir: string;
  dependencySources: string[];
  onVerifiedRelease?: (directory: BigIntStats) => void;
}

export function prepareAssistantApplication(options: BuiltinApplicationOptions): Promise<string> {
  return prepareBuiltinApplication(options, assistantId);
}

export function prepareAnalysisApplication(options: BuiltinApplicationOptions): Promise<string> {
  return prepareBuiltinApplication(options, ANALYSIS_PROJECT_ID);
}

export async function prepareBuiltinApplication(options: BuiltinApplicationOptions, projectId: string): Promise<string> {
  // Source builds may link the template root into the extension.
  const template = await realpath(options.templateDir);
  const nested = path.join(template, 'project');
  const hasNestedRelease = (await stat(nested).catch(() => undefined))?.isDirectory();
  const projectRoot = hasNestedRelease ? nested : template;
  const release = readProjectReleaseSync(projectRoot);
  if (hasNestedRelease && !release || !release && projectId !== assistantId && projectId !== ANALYSIS_PROJECT_ID) throw new Error('Invalid built-in release.');
  const manifest = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8'));
  const project = JSON.parse(await readFile(path.join(projectRoot, 'steamharness.json'), 'utf8'));
  if (project.id !== projectId) { throw new Error('Invalid built-in project.'); }
  let dependencies: { directory: string; harnessVersion: string; cliVersion: string } | undefined;
  for (const source of options.dependencySources) {
    try {
      const pkg = JSON.parse(await readFile(path.join(source, 'steamharness.json'), 'utf8'));
      if (pkg.id !== assistantId) { continue; }
      const cli = await resolveProjectCli(source);
      const directory = await realpath(path.join(source, 'node_modules'));
      const harness = JSON.parse(await readFile(path.join(directory, 'steamharness', 'package.json'), 'utf8'));
      if (harness.name === 'steamharness' && typeof harness.version === 'string'
        && (!release || manifest.devDependencies?.steamharness === harness.version && manifest.devDependencies?.['@steamharness/cli'] === cli.version)) {
        dependencies = { directory, harnessVersion: harness.version, cliVersion: cli.version }; break;
      }
    } catch { /* Only the independent assistant's installations are eligible. */ }
  }
  if (!dependencies) { throw new Error(t("Standalone steamharness assistant dependencies are missing. Install build-in-developer-assistant dependencies and build its CLI.")); }
  const digest = createHash('sha256').update(JSON.stringify({ formatVersion: 1, ...dependencies }));
  const fingerprint = async (directory: string): Promise<void> => {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      digest.update(entry.name);
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) { await fingerprint(filename); }
      else if (entry.isFile()) { digest.update(await readFile(filename)); }
    }
  };
  await fingerprint(template);
  const builds = path.join(localProjectDirectory(options.storageDir, projectId), 'builds');
  const directory = path.join(builds, digest.digest('hex').slice(0, 24));
  const projectAt = (root: string) => hasNestedRelease ? path.join(root, 'project') : root;
  const verify = async (projectDirectory: string) => {
    const directory = release && options.onVerifiedRelease ? await stat(projectDirectory, { bigint: true }) : undefined;
    if (await realpath(path.join(projectDirectory, 'node_modules')) !== dependencies.directory) throw new Error('Unexpected built-in project runtime.');
    if (release && !isDeepStrictEqual(readProjectReleaseSync(projectDirectory), release)) throw new Error('Invalid installed built-in release.');
    await resolveProjectCli(projectDirectory);
    if (directory) options.onVerifiedRelease?.(directory);
  };
  const windows = process.platform === 'win32';
  const existingProject = async (index: string) => {
    let root = index;
    if (windows) {
      const canonical = await realpath(index);
      const stamp = path.basename(canonical);
      if (path.dirname(canonical) !== await realpath(builds) || !/^[a-f0-9]{24}$/.test(stamp)) {
        throw new Error('Unexpected built-in project build directory.');
      }
      root = path.join(builds, stamp);
    }
    const project = projectAt(root);
    await verify(project);
    return project;
  };
  const indexAt = (slot: number) => slot === 0 ? directory : `${directory}-${slot}`;
  const indexExists = (index: string) => lstat(index).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  for (let slot = 0; ; slot++) {
    const index = indexAt(slot);
    const existing = await existingProject(index).catch(() => undefined);
    if (existing) return existing;
    if (!windows || !await indexExists(index)) break;
  }
  if (path.dirname(options.storageDir) === localAccountsDirectory()) prepareLocalDirectory(builds);
  else await mkdir(builds, { recursive: true, mode: 0o700 });

  // Windows can deny renaming a tree while any new file in it has an open
  // handle. Populate the final physical path and publish it with a junction.
  // Keep the physical path in the same layout as earlier immutable builds.
  const staging = windows ? path.join(builds, randomBytes(12).toString('hex')) : await createTempDirectory(builds, 'prepare-');
  if (windows) await mkdir(staging, { mode: 0o700 });
  let retained = false;
  try {
    await cp(template, staging, { recursive: true });
    const root = projectAt(staging);
    // The app owns its runtime. No dependency is resolved from an opened folder.
    await symlink(dependencies.directory, path.join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    if (!release) {
      const installed = { ...manifest, scripts: undefined, dependencies: undefined,
        devDependencies: { 'steamharness': dependencies.harnessVersion, '@steamharness/cli': dependencies.cliVersion } };
      await writeFile(path.join(root, 'package.json'), `${JSON.stringify(installed, null, 2)}\n`);
    }
    await verify(root);
    let concurrent: string | undefined;
    const acceptExisting = (index: string) => async () => {
      concurrent = await existingProject(index).catch(() => undefined);
      return !!concurrent;
    };
    if (windows) {
      // An unusable index may be locked or still used by another window.
      // Leave it in place and publish at the next index for this build.
      for (let slot = 0; ; slot++) {
        const index = indexAt(slot);
        try {
          await createJunctionWithRetry(staging, index, acceptExisting(index));
          if (concurrent) return concurrent;
          retained = true;
          return root;
        } catch (error) {
          if (((error as NodeJS.ErrnoException).code !== 'EEXIST' && !isWindowsFileInUse(error)) || !await indexExists(index)) {
            throw error;
          }
        }
      }
    }
    await renameWithRetry(staging, directory, { acceptExisting: acceptExisting(directory) });
    return concurrent ?? projectAt(directory);
  } finally {
    if (!retained) await rm(staging, { recursive: true, force: true, maxRetries: 5 }).catch(error => {
      console.warn('Studio built-in project staging cleanup:', error);
    });
  }
}
