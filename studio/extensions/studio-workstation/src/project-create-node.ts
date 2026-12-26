import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, lstat, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createTempDirectory, defaultProjectParentDirectory } from '@steamharness/project-manifest/filesystem';
import { PROJECT_RELEASE_FILE } from '@steamharness/project-manifest/release';
import { readProjectReleaseSync, readReleaseStructureSync, releaseHash, sealProjectRelease } from '@steamharness/project-manifest/release-node';
import { downloadedStudioProject } from '../../../upstream/vscode/src/vs/platform/window/common/studioReleaseProject';
import type { ImportedProject } from './projects';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createProjectCliEnvironment } from './workflow-cli-process';
import { nodeRuntimeEnvironment, type NodeRuntime } from './node-runtime';
import { t } from './localization';
import type { CreatedProject, ProjectCreationInput, StartTemplate } from './start-page-types';
import type { CreateProjectFromTemplateRequest } from '../../../vendor/project-templates/project-templates';
import { projectRuntimeDirectory, projectRuntimeSpec, readProjectRuntimeArchives } from '../../../vendor/project-templates/project-runtime-packages';
import type { RuntimeDependencyManager } from './project-runtime-dependencies-node';
import { commonNpmRuntimeVersion } from './project-runtime-npm-node';

import { waitForStudioRuntime } from './studio-project-runtime-node';
import { removeWithRetry, renameWithRetry } from './filesystem-node';

interface TemplateModule {
  validateProjectName(value: string): string;
  listProjectTemplates(): Promise<Array<Omit<StartTemplate, 'name' | 'description'> & { name: Record<string, string>; description: Record<string, string> }>>;
  createProjectFromTemplate(input: CreateProjectFromTemplateRequest): Promise<CreatedProject>;
}

export { defaultProjectParentDirectory };

export function projectTemplatesRuntime(extensionDirectory: string, locale: string, runtimePackageDirectory?: string) {
  const directory = path.join(extensionDirectory, 'dist');
  const module = (): Promise<TemplateModule> => import(pathToFileURL(path.join(directory, 'project-templates.mjs')).href);
  const dependencies = async (mode: ProjectCreationInput['dependencyMode'] = 'studio', signal?: AbortSignal) => {
    if (mode === 'studio') return { dependencyMode: mode } as const;
    if (mode === 'npm') {
      const version = await commonNpmRuntimeVersion(signal);
      return { dependencyMode: mode, versions: { harness: version, cli: version } } as const;
    }
    if (mode !== 'fixed' || !runtimePackageDirectory) {
      throw Object.assign(new Error(t('This Studio build does not have a valid Core and CLI bundle.')), { code: 'runtime-packages-unavailable' });
    }
    return { dependencyMode: mode, runtimePackageDirectory } as const;
  };
  const validate = async (input: ProjectCreationInput): Promise<void> => {
    const name = (await module()).validateProjectName(input.name);
    try {
      if (!path.isAbsolute(input.parentDirectory)) { throw new Error('Not absolute'); }
      const parent = await stat(input.parentDirectory).catch(error => {
        if (error.code === 'ENOENT' && input.parentDirectory === defaultProjectParentDirectory()) { return undefined; }
        throw error;
      });
      if (parent && !parent.isDirectory()) { throw new Error('Not a directory'); }
    } catch { throw Object.assign(new Error('Choose an existing parent folder.'), { code: 'invalid-parent' }); }
    const destination = await lstat(path.join(input.parentDirectory, name)).catch(error => {
      if (error.code === 'ENOENT') { return undefined; }
      throw error;
    });
    if (destination) { throw Object.assign(new Error('The project folder already exists.'), { code: 'directory-exists' }); }
  };
  return {
    validate,
    templates: async (): Promise<StartTemplate[]> => {
      const language = locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
      return (await (await module()).listProjectTemplates()).map(template => ({ id: template.id, projectType: template.projectType, kind: template.kind,
        name: template.name[language] || template.name.en, description: template.description[language] || template.description.en }));
    },
    create: async (input: ProjectCreationInput, signal?: AbortSignal): Promise<CreatedProject> => {
      await validate(input);
      signal?.throwIfAborted();
      const dependencySource = await dependencies(input.dependencyMode, signal);
      if (input.parentDirectory === defaultProjectParentDirectory()) { await mkdir(input.parentDirectory, { recursive: true }); }
      const { name, parentDirectory, templateId } = input;
      return (await module()).createProjectFromTemplate({ name, parentDirectory, templateId, ...dependencySource, signal });
    },
    prepare: async (projectDirectory: string, nodePath: string, signal: AbortSignal, runtime?: NodeRuntime): Promise<boolean> => {
      // Use a fresh process so a long-lived extension host cannot retain an SDK from before a reinstall.
      const script = 'const templates = await import(process.argv[1]); const changed = await templates.prepareProjectTemplateRuntime(process.argv[2]); process.stdout.write(JSON.stringify(changed));';
      const result = await promisify(execFile)(nodePath, ['--input-type=module', '--eval', script,
        pathToFileURL(path.join(directory, 'project-templates.mjs')).href, projectDirectory], {
        cwd: projectDirectory, env: createProjectCliEnvironment(process.env, undefined, runtime), signal, timeout: 30_000, windowsHide: true,
      });
      signal.throwIfAborted();
      return JSON.parse(result.stdout.trim()) === true;
    },
  };
}

export interface InstalledProject {
  uri: string;
  imported: readonly ImportedProject[];
  verifiedDownload?: { id: string; version: string };
}

async function fileInfo(file: string) {
  return lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
}

export async function installBundledProjectDependencies(
  directory: string,
  bundle: string | undefined,
  modules: string | undefined,
  signal: AbortSignal,
): Promise<boolean> {
  if (!bundle || !modules) return false;
  const destination = path.join(directory, 'node_modules');
  if (await fileInfo(destination)) return false;
  const manifest = JSON.parse(await readFile(path.join(directory, 'package.json'), { encoding: 'utf8', signal }));
  if (['dependencies', 'optionalDependencies', 'peerDependencies'].some(key => Object.keys(manifest[key] ?? {}).length)) return false;
  const specs = manifest.devDependencies ?? {};
  if (specs.steamharness !== projectRuntimeSpec('steamharness.tgz') || specs['@steamharness/cli'] !== projectRuntimeSpec('steamharness-cli.tgz')) return false;
  if ((await import('@steamharness/runtime-compatibility')).projectUsesStudioRuntime(manifest)) return false;
  const archives = await readProjectRuntimeArchives(bundle);
  if (!archives.every(archive => specs[archive.name] === projectRuntimeSpec(archive.file))
    || Object.keys(specs).some(name => name !== 'esbuild' && !archives.some(archive => archive.name === name))) return false;

  for (const archive of archives) {
    const file = path.join(directory, projectRuntimeDirectory, archive.file);
    if (!(await fileInfo(file))?.isFile()) return false;
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(file, { signal })) digest.update(chunk);
    if (digest.digest('hex') !== archive.sha256) return false;
  }
  for (const [name, spec] of Object.entries(specs)) {
    const installed = JSON.parse(await readFile(path.join(modules, name, 'package.json'), { encoding: 'utf8', signal }));
    if (installed.name !== name || installed.version !== (archives.find(archive => archive.name === name)?.version ?? spec)) return false;
  }

  const staging = await createTempDirectory(directory, '.studio-project-modules-');
  try {
    const sourceLock = path.join(modules, '.package-lock.json');
    const prepared = path.join(staging, 'node_modules');
    await cp(modules, prepared, { recursive: true, verbatimSymlinks: true, filter: source => {
      signal.throwIfAborted();
      return source !== sourceLock;
    } });
    await renameWithRetry(prepared, destination, { signal });
    return true;
  } finally {
    await removeWithRetry(staging, { recursive: true, force: true }).catch(error => console.warn('Studio project dependency staging cleanup:', error));
  }
}

export async function installedProjectFormat(directory: string, installed: InstalledProject, signal: AbortSignal): Promise<'release' | 'download'> {
  const incomplete = () => new Error(t('The downloaded project is incomplete. Download it again.'));
  if (await fileInfo(path.join(directory, PROJECT_RELEASE_FILE))) {
    // A damaged release must fail its inventory check even if a download receipt is present.
    if (!readProjectReleaseSync(directory)) throw incomplete();
    return 'release';
  }
  const readMetadata = async (file: string, limit: number) => {
    const info = await fileInfo(file);
    return info?.isFile() && info.size <= limit ? readFile(file, { encoding: 'utf8', signal }) : undefined;
  };
  const [declaration, receipt] = await Promise.all([
    readMetadata(path.join(directory, 'steamharness.json'), 2_000_000),
    readMetadata(path.join(directory, '.steamharness', 'download.json'), 2048),
  ]);
  // Fresh transfers have already checked the downloaded manifest against the authenticated version.
  // Retained downloads instead supply an existing history entry or receipt.
  const verified = installed.verifiedDownload;
  const evidence = verified ? [{ uri: installed.uri, id: verified.id.toLowerCase(), version: verified.version }] : installed.imported;
  if (!declaration || !downloadedStudioProject(installed.uri, declaration, evidence, verified ? undefined : receipt)) throw incomplete();
  return 'download';
}

export async function installProjectDependencies(options: { directory: string; signal: AbortSignal; log: (message: string) => void; env?: NodeJS.ProcessEnv; runtime?: NodeRuntime;
  runtimeReplacement?: RuntimeDependencyManager; installedProject?: InstalledProject }): Promise<void> {
  options.signal.throwIfAborted();
  const installed = options.installedProject && await installedProjectFormat(options.directory, options.installedProject, options.signal);
  const runtime = options.runtime;
  const env = { ...(runtime ? nodeRuntimeEnvironment(runtime, options.env) : options.env ?? process.env) };
  const manifest = JSON.parse(await readFile(path.join(options.directory, 'package.json'), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '{}';
    throw error;
  }));
  if ((await import('@steamharness/runtime-compatibility')).projectUsesStudioRuntime(manifest)) {
    await waitForStudioRuntime(options.signal);
    if (!['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].some(group => Object.keys(manifest[group] ?? {}).length)) return;
  }
  if (!manifest.packageManager || installed) {
    // A new project's manager must not be selected by an unrelated ancestor (for example, ~/package.json).
    env.COREPACK_ENABLE_PROJECT_SPEC = '0';
    env.COREPACK_ENABLE_AUTO_PIN = '0';
  }
  const run = (manager: 'pnpm' | 'npm', args: string[], probe = false): Promise<void> => new Promise((resolve, reject) => {
    options.signal.throwIfAborted();
    const windows = process.platform === 'win32';
    // Only fixed commands enter cmd.exe; project paths are passed through cwd.
    const cli = manager === 'pnpm' ? runtime?.pnpmCli : runtime?.npmCli;
    if (runtime && runtime.source !== 'host' && !cli) {
      reject(Object.assign(new Error(t('The selected Node.js has no package manager. Repair the bundled runtime or choose a local Node.js installation with npm.')), { code: 'package-manager-missing' }));
      return;
    }
    const child = spawn(cli ? runtime!.nodePath : windows ? 'cmd.exe' : manager, cli ? [cli, ...args] : windows ? ['/d', '/s', '/c', `${manager} ${args.join(' ')}`] : args,
      { cwd: options.directory, env, shell: false, windowsHide: true, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'] });
    let errorText = '', timedOut = false, stopping: Promise<void> | undefined;
    const stop = (forcefully = false): void => {
      if (!child.pid) { return; }
      if (windows) {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
      } else {
        try { process.kill(-child.pid, forcefully ? 'SIGKILL' : 'SIGTERM'); } catch { /* Already stopped. */ }
      }
    };
    const abort = (): void => {
      if (stopping) { return; }
      stop();
      // The manager can exit before a lifecycle script. Keep its process group until forced cleanup finishes.
      stopping = new Promise(resolve => setTimeout(() => { stop(true); resolve(); }, 3_000));
    };
    const timeout = setTimeout(() => { timedOut = true; abort(); }, probe ? 10_000 : 10 * 60_000);
    options.signal.addEventListener('abort', abort, { once: true });
    const clean = (): void => { clearTimeout(timeout); options.signal.removeEventListener('abort', abort); };
    const output = (chunk: Buffer): void => {
      errorText = (errorText + chunk.toString()).slice(-4_000);
      if (!probe) { options.log(chunk.toString()); }
    };
    child.stdout.on('data', output); child.stderr.on('data', output);
    child.once('error', error => { clean(); reject(error); });
    child.once('close', async code => {
      clean();
      await stopping;
      if (options.signal.aborted) { reject(new DOMException('Dependency installation cancelled.', 'AbortError')); }
      else if (timedOut) { reject(Object.assign(new Error('Package manager timed out.'), { code: 'package-manager-timeout' })); }
      else if (code === 0) { resolve(); }
      else { reject(new Error(errorText.trim() || `${manager} exited (${code}).`)); }
    });
    if (options.signal.aborted) { abort(); }
  });
  if (options.runtimeReplacement) {
    const manager = options.runtimeReplacement;
    await run(manager, ['--version'], true);
    options.log(`${manager}: updating the local Core and CLI archives\n`);
    // An unchanged file: path does not invalidate the old archive integrity in every package manager.
    await run(manager, manager === 'pnpm'
      ? ['install', '--ignore-workspace', '--force', '--no-frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile', '--prefer-offline', '--reporter=append-only',
        '--config.modules-dir=node_modules', '--config.lockfile-dir=.', '--config.lockfile=true']
      : ['update', 'steamharness', '@steamharness/cli', '--ignore-scripts', '--workspaces=false', '--package-lock=true', '--no-audit', '--no-fund']);
    return;
  }
  const downloadedSource = installed === 'download';
  const pnpmLock = downloadedSource && (await fileInfo(path.join(options.directory, 'pnpm-lock.yaml')))?.isFile();
  const npmLock = downloadedSource && ((await fileInfo(path.join(options.directory, 'npm-shrinkwrap.json')))?.isFile()
    || (await fileInfo(path.join(options.directory, 'package-lock.json')))?.isFile());
  let manager: 'pnpm' | 'npm' = 'pnpm';
  if (manifest.packageManager?.startsWith('npm@') || (!manifest.packageManager && npmLock && !pnpmLock) || (runtime?.npmCli && !runtime.pnpmCli)) manager = 'npm';
  try { await run(manager, ['--version'], true); }
  catch (error) {
    options.signal.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && process.platform !== 'win32') { throw error; }
    manager = 'npm';
    try { await run('npm', ['--version'], true); }
    catch { options.signal.throwIfAborted(); throw Object.assign(new Error('Install pnpm or npm to prepare project dependencies.'), { code: 'package-manager-missing', cause: error }); }
  }
  options.log(`${manager} install\n`);
  if (installed) {
    // Use a downloaded source's lockfile when present. Only node_modules belongs to the host.
    if (manager === 'pnpm') {
      await run(manager, ['install', '--ignore-workspace', '--ignore-pnpmfile', '--ignore-scripts', '--prod=false',
        ...(pnpmLock ? ['--frozen-lockfile', '--config.lockfile-dir=.'] : ['--lockfile=false']),
        '--config.modules-dir=node_modules', '--prefer-offline', '--reporter=append-only']);
    } else {
      await run(manager, [...(npmLock ? ['ci'] : ['install', '--package-lock=false']), '--workspaces=false', '--ignore-scripts', '--include=dev', '--no-audit', '--no-fund']);
    }
    if (installed === 'release' && !readProjectReleaseSync(options.directory)) throw new Error(t('The downloaded project is incomplete. Download it again.'));
    return;
  }
  // New projects often share cached registry metadata even before they have a lockfile.
  await run(manager, manager === 'pnpm' ? ['install', '--prefer-offline', '--reporter=append-only'] : ['install', '--no-audit', '--no-fund']);
}

/** Rebind an already verified release to the identity of the local installation. */
export async function reidentifyInstalledProject(directory: string, id: string, metadata: Record<string, unknown>): Promise<void> {
  const release = readProjectReleaseSync(directory);
  if (!release) throw new Error('The compiled project release is missing.');
  const structures = release.entries.map(entry => ({ entry, structure: readReleaseStructureSync(directory, entry.entryId)! }));
  const filename = path.join(directory, 'steamharness.json');
  const manifest = JSON.parse(await readFile(filename, 'utf8'));
  delete manifest.store;
  await writeFile(filename, JSON.stringify({ ...manifest, id, ...metadata }));
  for (const { entry, structure } of structures) {
    structure.report.projectId = id;
    await writeFile(path.join(directory, entry.structure), JSON.stringify(structure));
  }
  const { files: _files, ...releaseInfo } = release;
  sealProjectRelease(directory, { ...releaseInfo, projectId: id, buildId: releaseHash(`${release.buildId}:${id}`) });
}
