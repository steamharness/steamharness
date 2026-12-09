import { readProjectManifestFromDirectory } from '@steamharness/project-manifest/node';
import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { createTempDirectory } from '@steamharness/project-manifest/filesystem';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { t, locale } from './localization';
import type { Connection } from './workflow-auth-client';
import { isTransientProjectRead, isUnregisteredProjectError, type UploadRevisions, ProjectServerClient, type DownloadedServerProject, type ProjectPreparation, type ProjectTransferProgress } from './steamharness-server-projects';
import { isProjectUuid } from '../../../../shared/workflow-ids/index';
import { normalizeProjectEntry } from '@steamharness/project-manifest';
import { isDeepStrictEqual } from 'node:util';
type TemplateProjectRegistration = Pick<import('@steamharness/project-manifest').ProjectDeclaration, 'name' | 'entries' | 'defaultEntry'> & { projectCard?: unknown; projectInfo?: unknown };
import { nodeRuntimeEnvironment, type NodeRuntime } from './node-runtime';
import { renameWithRetry, removeWithRetry } from './filesystem-node';

export async function allocateServerProjectId(options: {
  project: TemplateProjectRegistration; groupId?: string; connection: Connection; signal: AbortSignal; assertCurrent: () => void;
}): Promise<string> {
  options.signal.throwIfAborted();
  options.assertCurrent();
  const result = await new ProjectServerClient(options.connection).request<{ projectId: string; entries: import("@steamharness/project-manifest").ProjectEntry[]; defaultEntry: string }>('/api/projects', options.signal, {
    ...options.project, visibility: 'private', ...(options.groupId ? { groupId: options.groupId } : {}),
  });
  let matchingEntries = false;
  try {
    const normalized = (entries: unknown[]): unknown => JSON.parse(JSON.stringify(entries.map(entry => normalizeProjectEntry(entry))));
    matchingEntries = Array.isArray(result?.entries) && isDeepStrictEqual(normalized(result.entries), normalized(options.project.entries));
  } catch { /* Malformed or different registrations must not be bound to this project. */ }
  if (typeof result?.projectId !== 'string' || !isProjectUuid(result.projectId) || !matchingEntries || result.defaultEntry !== options.project.defaultEntry) {
    throw new Error(t('The server returned an unexpected project. Retry project setup.'));
  }
  try { options.assertCurrent(); } catch { throw projectIdNotWritten(options.connection.serverUrl, result.projectId); }
  return result.projectId;
}

export function projectIdNotWritten(server: string, id: string): Error {
  return new Error(t('Server {0} assigned ID {1}, but it was not written. Review steamharness.json and use this ID instead of requesting another.', server, id));
}

interface TransferOptions {
  cliEntry: string; runtimeDirectory: string; nodePath: string; connection: Connection; runtime?: NodeRuntime;
  signal: AbortSignal; progress: (value: ProjectTransferProgress) => void;
}

export function runWorkspaceTransfer(options: TransferOptions, args: string[], packsDirectory: string): Promise<unknown> {
  options.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...(options.runtime ? nodeRuntimeEnvironment(options.runtime) : { ...process.env, ELECTRON_RUN_AS_NODE: '1' }),
      STEAMHARNESS_SERVER_URL: options.connection.serverUrl, STEAMHARNESS_SERVER_ADMIN_KEY: options.connection.accessToken,
      STEAMHARNESS_WORKSPACE_PACKS_DIR: packsDirectory };
    for (const key of ['NODE_OPTIONS', 'TSX_TSCONFIG_PATH', 'STEAMHARNESS_LOCAL_HARNESS_ROOT', 'STEAMHARNESS_LOCAL_SHARED_ROOT', 'STEAMHARNESS_LOCAL_SOURCE_MODE']) { delete env[key]; }
    const child = spawn(options.nodePath, [options.cliEntry, '--locale', locale(), 'workspace', ...args], {
      cwd: options.runtimeDirectory, env, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '', failure: Error | undefined, force: ReturnType<typeof setTimeout> | undefined;
    const kill = (hard = false): void => {
      if (!child.pid) { return; }
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
      } else { try { process.kill(-child.pid, hard ? 'SIGKILL' : 'SIGTERM'); } catch { /* Already closed. */ } }
    };
    const abort = (): void => { kill(); force ??= setTimeout(() => kill(true), 3000); };
    const timeout = setTimeout(() => { failure = new Error(t('Project transfer timed out.')); abort(); }, 10 * 60_000);
    options.signal.addEventListener('abort', abort, { once: true });
    const clean = (): void => { clearTimeout(timeout); clearTimeout(force); options.signal.removeEventListener('abort', abort); };
    const redact = (message: string): string => message.replaceAll(options.connection.accessToken, '[redacted]');
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (value: string) => {
      stdout += value;
      if (stdout.length > 8 * 1024 * 1024) { failure = new Error(t('The server returned an invalid response.')); abort(); }
    });
    child.stderr.on('data', (value: string) => { stderr = (stderr + value).slice(-8000); });
    child.once('error', error => { clean(); reject(new Error(redact(error.message))); });
    child.once('close', code => {
      clean();
      if (options.signal.aborted) { reject(new DOMException('Project transfer cancelled.', 'AbortError')); return; }
      if (failure) { reject(failure); return; }
      let result: { errCode?: number; errMessage?: string; data?: unknown; archivePath?: string };
      try { result = JSON.parse(stdout); }
      catch { reject(new Error(redact(stderr.trim() || t('The server returned an invalid response.')))); return; }
      if (args[0] === 'pack' && code === 0 && typeof result?.archivePath === 'string') { resolve(result.archivePath); return; }
      if (!result || code !== 0 || result.errCode !== 0 || result.data === undefined || result.data === null) {
        const reason = redact(result?.errMessage || stderr.trim() || t('Project transfer failed.'));
        reject(new Error(args[0] === 'download' && result?.errCode === 400
          ? t('The server rejected this package: {0} Choose a different version or ask the publisher to rebuild from source and publish a new version.', reason) : reason)); return;
      }
      resolve(result.data);
    });
    if (options.signal.aborted) { abort(); }
  });
}

async function legacyUploadRevisions(client: ProjectServerClient, projectId: string, entries: readonly { entryId: string }[], signal: AbortSignal): Promise<UploadRevisions> {
  let summary: { id: string; hasDraft: boolean };
  try { summary = await client.request(`/api/projects/${encodeURIComponent(projectId)}`, signal); }
  catch (error) { if (isUnregisteredProjectError(error)) throw new Error(t('This project ID is not registered on this server. Open the source steamharness.json to request a server ID.')); throw error; }
  if (summary?.id !== projectId || typeof summary.hasDraft !== 'boolean') throw new Error(t('The server returned an invalid response.'));
  return Object.fromEntries(await Promise.all(entries.map(async entry => {
    // Registration creates no source. A first upload must still pin revision zero at publish time.
    if (!summary.hasDraft) return [entry.entryId, 0];
    const state = await client.configurations<{publicationRevision?:number}>(projectId, entry.entryId, 'draft', signal);
    return [entry.entryId,state.publicationRevision??0];
  })));
}

export async function uploadServerProject(options: TransferOptions & { projectId: string; version: string; directory: string; releaseLog: string; publicationRevisions?: UploadRevisions }): Promise<void> {
  if (!/^\d+\.\d+\.\d+$/.test(options.version)) { throw new Error(t('Declare a valid project UUID and version in steamharness.json first.')); }
  const temporary = await createTempDirectory(tmpdir(), 'studio-upload-');
  try {
    const client = new ProjectServerClient(options.connection);
    const manifest = await readProjectManifestFromDirectory(options.directory);
    const captured = options.publicationRevisions;
    const expectedConfigurationRevisions = captured
      ? Object.fromEntries(manifest.entries.map(({ entryId }) => [entryId, Object.hasOwn(captured, entryId) ? captured[entryId] : 0]))
      : await legacyUploadRevisions(client, options.projectId, manifest.entries, options.signal);
    const archive = path.join(temporary, 'project.tgz');
    options.progress({ message: t('Packing project files') });
    if (await runWorkspaceTransfer(options, ['pack', options.projectId, '--path', options.directory, '--output', archive], temporary) !== archive) {
      throw new Error(t('The CLI returned an unexpected project archive.'));
    }
    options.progress({ message: t('Uploading project files') });
    const job = await runWorkspaceTransfer(options, ['upload', options.projectId, '--path', options.directory, '--file', archive, '--no-wait'], temporary) as { jobId: string };
    if (typeof job?.jobId !== 'string') { throw new Error(t('The server returned an invalid response.')); }
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(10 * 60_000)]);
    const processingAbort = () => options.signal.aborted ? options.signal.reason :
      new Error(t('The upload was received. Check its processing status on the server before uploading again.'));
    const stages: Record<string, string> = { queued: t('Waiting for file processing'), extracting: t('Extracting project files'),
      validating: t('Validating project files'), committing: t('Saving project files') };
    let sourceHash: string;
    for (;;) {
      let preparation: ProjectPreparation | undefined;
      try {
        preparation = await client.request<ProjectPreparation>(`/api/projects/${encodeURIComponent(options.projectId)}/preparations/${encodeURIComponent(job.jobId)}`, signal);
      } catch (error) {
        options.signal.throwIfAborted();
        if (signal.aborted) throw processingAbort();
        if (!isTransientProjectRead(error)) throw error;
      }
      if (preparation?.status === 'failed') { throw new Error((preparation.failureReason || t('Project transfer failed.')).replaceAll(options.connection.accessToken, '[redacted]')); }
      if (preparation?.status === 'success') {
        if (preparation.result?.projectId !== options.projectId || !/^[a-f0-9]{64}$/.test(preparation.result.sourceHash)) { throw new Error(t('The server returned an invalid response.')); }
        sourceHash = preparation.result.sourceHash;
        break;
      }
      options.progress({ message: preparation ? stages[preparation.stage] || t('Saving project files') : t('Waiting for the server to report upload progress') });
      await new Promise<void>((resolve, reject) => {
        const abort = (): void => { clearTimeout(timer); reject(processingAbort()); };
        const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 700);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) { abort(); }
      });
    }
    await client.publishVersion(options.projectId, {
      releaseLog: options.releaseLog, expectedVersion: options.version, expectedSourceHash: sourceHash, expectedConfigurationRevisions,
    }, options.signal, options.progress);
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

function portableDirectoryPart(value: string): string {
  const normalized = value.normalize('NFC').replace(/^@/, '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').replace(/^[. ]+|[. ]+$/g, '').slice(0, 100);
  return !normalized || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(normalized) ? `project-${normalized || 'source'}` : normalized;
}

type DownloadOptions = TransferOptions & { projectId: string; version: string; parentDirectory: string;
  log?(line: string): void;
  prepare?: (project: DownloadedServerProject, signal: AbortSignal, log: (message: string) => void) => Promise<void>;
};

export async function downloadServerProject(options: DownloadOptions): Promise<DownloadedServerProject[]> {
  try { return await downloadToNewFolder(options); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOSPC' || code === 'EDQUOT') throw new Error(t('Not enough space to download to {0}. Free some space and retry.', options.parentDirectory), { cause: error });
    if (code === 'EACCES' || code === 'EPERM' || code === 'ENOTDIR' || code === 'EEXIST') throw new Error(t('Cannot save the download under {0}. Check that it is a writable folder and retry.', options.parentDirectory), { cause: error });
    throw error;
  }
}

async function downloadToNewFolder(options: DownloadOptions): Promise<DownloadedServerProject[]> {
  options.signal.throwIfAborted();
  await mkdir(options.parentDirectory, { recursive: true });
  const staging = await createTempDirectory(options.parentDirectory, '.studio-download-');
  const reserved: string[] = [];
  try {
    options.progress({ message: t('Downloading project version'), stage: 'downloading' });
    const result = await runWorkspaceTransfer(options, ['download', options.projectId, '--target', options.version, '--path', path.join(staging, 'root')], path.join(staging, '.packs')) as { projectId: string; path: string };
    options.signal.throwIfAborted();
    options.progress({ message: t('Verifying downloaded project files'), stage: 'verifying' });
    if (result?.projectId !== options.projectId || typeof result.path !== 'string' || path.resolve(result.path) !== path.join(staging,'root')) throw new Error(t('The server returned an invalid response.'));
    const pkg = JSON.parse(await readFile(path.join(result.path,'steamharness.json'),'utf8'));
    const aggregate = await readProjectManifestFromDirectory(result.path);
    if (aggregate.projectId !== options.projectId || pkg.version !== options.version) throw new Error(t('The server returned an invalid response.'));
    const projects = [{projectId:result.projectId,projectName:aggregate.name,path:result.path,alreadyAvailable:false}];
    const downloaded: DownloadedServerProject[] = [];
    for (const project of projects) {
      options.signal.throwIfAborted();
      const relative = path.relative(staging, project.path);
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || project.alreadyAvailable) { throw new Error(t('The server returned an invalid response.')); }
      const manifest = JSON.parse(await readFile(path.join(project.path, 'steamharness.json'), 'utf8'));
      if (manifest.id !== project.projectId || typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(manifest.version)
        || manifest.version !== options.version) { throw new Error(t('The server returned an invalid response.')); }
      const base = `${portableDirectoryPart(project.projectName)}-${manifest.version}`;
      let directory: string;
      for (let index = 0;; index++) {
        directory = path.join(options.parentDirectory, `${base}${index ? `-${index + 1}` : ''}`);
        try { await mkdir(directory); break; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') { throw error; } }
      }
      reserved.push(directory);
      options.progress({ message: t('Saving files to {0}', directory), stage: 'extracting' });
      for (const entry of await readdir(project.path)) {
        await renameWithRetry(path.join(project.path, entry), path.join(directory, entry), { signal: options.signal });
      }
      const copy = { id: project.projectId, name: project.projectName, version: manifest.version, directory };
      if (options.prepare) {
        options.progress({ message: t('Preparing project runtime'), stage: 'preparing' });
        await options.prepare(copy, options.signal, line => options.log?.(line));
      }
      downloaded.push(copy);
    }
    options.signal.throwIfAborted();
    return downloaded;
  } catch (error) {
    for (const directory of reserved) {
      await removeWithRetry(directory, { recursive: true, force: true }).catch(error => console.warn('Studio download cleanup:', error));
    }
    throw error;
  } finally {
    await removeWithRetry(staging, { recursive: true, force: true }).catch(error => console.warn('Studio download staging cleanup:', error));
  }
}
