import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { createTempDirectory, defaultProjectParentDirectory, userHomeDirectory } from '@steamharness/project-manifest/filesystem';
import path from 'node:path';
import { MAX_ARCHIVE_BYTES, readProjectArchive } from '@steamharness/project-manifest/archive-node';
import { accountRequest, responseData, StudioHttpError } from './service-request.mts';
import { storeDeveloperName } from './store-developer.mts';

export const storeId = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
interface StoreRelease { id: string; version: string; size: number; sha256: string }

export type StoreUpgradePhase = 'downloading' | 'ready' | 'confirming' | 'installing';

export interface StoreUpgradeInteraction {
  report(phase: StoreUpgradePhase, version: string): void;
  waitForInstall?(signal: AbortSignal): Promise<void>;
  retry?(start: (interaction: StoreUpgradeInteraction) => Promise<boolean>): Promise<boolean>;
}

type ImportStage = StoreUpgradePhase | 'verifying' | 'extracting' | 'preparing' | 'complete' | 'failed' | 'cancelled';
type Report = (stage: ImportStage, received: number) => void;
interface Installation { origin: string; entryId: string; releaseId: string }
interface AssistantTransfer {
  signal: AbortSignal;
  check(): void;
  parentDir?: string;
  installed?(result: { projectDir: string; projectId: string; version: string; releaseId: string }): void;
}
interface ReplaceTarget { directory: string; id: string; manifest: string }
type Reidentify = (directory: string, id: string, metadata: Record<string, unknown>) => Promise<void>;
type ReadArchive = typeof readProjectArchive;
interface StoreUri {
  readonly fsPath: string;
  readonly scheme: string;
  toString(): string;
}
interface StoreInstallHost<Uri extends StoreUri> {
  account?: {
    getConnection?(): { serverUrl: string; accessToken: string } | undefined;
    getAccountScopeKey?(): string | undefined;
    workspace?(): { owner: string } | undefined;
    onDidChange?(listener: () => void): { dispose(): unknown };
  };
  vscode: {
    env: { language: string };
    Uri: { file(path: string): Uri };
    commands: { executeCommand<T = unknown>(command: string, ...args: unknown[]): PromiseLike<T | undefined> };
    window: {
      showInformationMessage(message: string): PromiseLike<string | undefined>;
      showWarningMessage(message: string, options: { modal: true; detail: string }, ...items: string[]): PromiseLike<string | undefined>;
      showQuickPick?<T extends { label: string; description?: string }>(items: readonly T[], options: { title: string }): PromiseLike<T | undefined>;
      showSaveDialog?(options: { title: string; defaultUri: NoInfer<Uri>; filters: Record<string, string[]> }): PromiseLike<Uri | undefined>;
    };
  };
  projects?: {
    listStoreInstallations?(entryId: string): string[];
    reidentifyInstalledProject?: Reidentify;
    prepareDownloadedProject?(project: { directory: string; id: string; version: string }, signal: AbortSignal, log: (message: string) => void): Promise<void>;
  };
  output?: { appendLine(message: string): void };
}


async function readRelease(response: Response, release: StoreRelease, check: () => void, report?: Report) {
  if (!Number.isSafeInteger(release.size) || release.size <= 0 || release.size > MAX_ARCHIVE_BYTES || !/^[a-f\d]{64}$/.test(release.sha256) || !response.body) {
    await response.body?.cancel(); throw new Error('Invalid Store release');
  }
  const chunks: Uint8Array[] = []; let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      check(); size += value.byteLength;
      if (size > release.size) throw new Error('Store release exceeds its declared size');
      chunks.push(value);
      report?.('downloading', size);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  check();
  report?.('verifying', size);
  const bytes = Buffer.concat(chunks, size);
  if (size !== release.size || createHash('sha256').update(bytes).digest('hex') !== release.sha256) throw new StoreDownloadError('integrityFailed');
  return bytes;
}

export async function installStoreArchive(response: Response, release: StoreRelease, parent: string, check: () => void, report?: Report, options?: { id?: string; installation?: Installation; reidentify?: Reidentify }, readArchive: ReadArchive = readProjectArchive) {
  const bytes = await readRelease(response, release, check, report);
  report?.('extracting', bytes.length);
  const entries = readArchive(bytes), doc = entries.find(e => e.path === 'steamharness.json' && e.type === 'file');
  const project = doc && doc.data.length < 2_000_000 && JSON.parse(doc.data.toString('utf8'));
  if (!project || !storeId.test(project.id) || typeof project.name !== 'string' || !project.name.trim() || project.version !== release.version || !Array.isArray(project.entries) || !project.entries.some((e: { entryId?: string }) => e?.entryId === project.defaultEntry)) throw new Error('Store project identity mismatch');
  check(); const folder = await createTempDirectory(parent, (project.name.replace(/[^\p{L}\p{N}_-]/gu, '-').slice(0, 40) || 'Agent') + '-');
  try {
    for (const entry of entries) {
      if (!entry.path) continue;
      // Avoid aliases, NTFS alternate streams and Windows device paths on all platforms.
      if (entry.path.split('/').some(p => /[:*?"<>|]|[. ]$/.test(p) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p) || p.toLowerCase() === '.steamharness')) throw new Error('Invalid Store project path');
      check(); const target = path.join(folder, entry.path);
      await mkdir(entry.type === 'directory' ? target : path.dirname(target), { recursive: true });
      if (entry.type === 'file') await writeFile(target, entry.data, { flag: 'wx' });
    }
    check();
    const projectId = options?.id ?? randomUUID();
    const installation = options?.installation;
    if (entries.some(e => e.path === 'steamharness.release.json')) {
      if (!options?.reidentify || !installation) throw new Error('Compiled Store projects require Studio release support');
      await options.reidentify(folder, projectId, { storeInstall: installation });
    } else {
      delete project.store;
      await writeFile(path.join(folder, 'steamharness.json'), JSON.stringify({ ...project, id: projectId, storeInstall: installation }));
      await mkdir(path.join(folder, '.steamharness'));
      await writeFile(path.join(folder, '.steamharness/download.json'), JSON.stringify({ kind: 'steamharness.download', version: 1, projectId, projectVersion: project.version }), { flag: 'wx' });
    }
    check();
    return { folder, name: project.name, projectId };
  } catch (error) { await rm(folder, { recursive: true, force: true }); throw error; }
}

async function findInstallations(parent: string | undefined, known: string[], installation: Pick<Installation, 'origin' | 'entryId'>): Promise<ReplaceTarget[]> {
  const local = parent && await readdir(parent, { withFileTypes: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  const directories = new Set([...known, ...(!local ? [] : local.filter(entry => entry.isDirectory() && !entry.name.startsWith('.')).map(entry => path.join(parent!, entry.name)))]);
  const found: ReplaceTarget[] = [];
  for (const directory of directories) {
    if (!path.isAbsolute(directory) || directory === path.dirname(directory) || path.basename(directory).startsWith('.')) continue;
    try {
      if (!(await lstat(directory)).isDirectory()) continue;
      const filename = path.join(directory, 'steamharness.json');
      const info = await lstat(filename);
      if (!info.isFile() || info.size > 2_000_000) continue;
      const manifest = await readFile(filename, 'utf8');
      const document = JSON.parse(manifest);
      if (storeId.test(document.id) && document.storeInstall?.origin === installation.origin && document.storeInstall?.entryId === installation.entryId) {
        found.push({ directory, id: document.id, manifest });
      }
    } catch { /* Unavailable directories are not replacement targets. */ }
  }
  return found;
}

const versionPattern = /^\d+\.\d+\.\d+$/;
export function isNewerStoreVersion(candidate: unknown, installed: unknown): candidate is string {
  if (typeof candidate !== 'string' || candidate.length > 64 || !versionPattern.test(candidate)
    || typeof installed !== 'string' || installed.length > 64 || !versionPattern.test(installed)) return false;
  const next = candidate.split('.').map(BigInt), current = installed.split('.').map(BigInt);
  const difference = next.findIndex((value, index) => value !== current[index]);
  return difference >= 0 && next[difference] > current[difference];
}
type Target = { releaseId: string } | { version?: string };

export class StoreDownloadError extends StudioHttpError {
  readonly code: 'downloadsPaused' | 'integrityFailed' | 'purchaseRequired';

  constructor(code: StoreDownloadError['code']) {
    super(code === 'purchaseRequired' ? 402 : 409);
    this.code = code;
    this.message = this.describe(false);
  }

  describe(zh: boolean): string {
    if (this.code === 'purchaseRequired') {
      return zh ? '请先使用当前账号在商店购买此项目。' : 'Purchase this project in the Store with your current account first.';
    }
    if (this.code === 'downloadsPaused') {
      return zh ? '发布者已暂停下载。' : 'The publisher has paused downloads.';
    }
    return zh ? '商店归档缺失或完整性校验失败。' : 'The Store archive is missing or failed the integrity check.';
  }
}

async function readDownloadError(response: Response): Promise<StudioHttpError> {
  if (response.status === 402) return new StoreDownloadError('purchaseRequired');
  if (response.status === 409 && response.headers.get('content-type')?.split(';')[0] === 'application/json') {
    const body = await response.json().catch(() => undefined) as { data?: { code?: unknown } } | undefined;
    const code = body?.data?.code;
    if (code === 'downloadsPaused' || code === 'integrityFailed') return new StoreDownloadError(code);
  }
  return new StudioHttpError(response.status);
}

export function createStoreInstaller<Uri extends StoreUri>({ account, vscode, projects, output }: StoreInstallHost<Uri>, readArchive: ReadArchive = readProjectArchive) {
  const zh = vscode.env.language.toLowerCase().startsWith('zh');
  const active = new Map<string, Promise<boolean>>();

  const controls = new Map<string, { scope?: string; serverUrl: string; cancel?(): void; install?(): PromiseLike<unknown>; retry?(): Promise<boolean>; open?(): PromiseLike<unknown> }>();
  const changed = account?.onDidChange?.(() => {
    for (const [id, row] of controls) if (row.scope !== account.getAccountScopeKey?.() || row.serverUrl !== account.getConnection?.()?.serverUrl) {
      row.cancel?.(); controls.delete(id);
    }
  });
  async function transfer(entryId: string, target: Target, action: 'import' | 'save', retryId?: string, upgradeDirectory?: string, upgrade?: StoreUpgradeInteraction, assistant?: AssistantTransfer) {
    assistant?.check();
    const validTarget = 'releaseId' in target ? storeId.test(target.releaseId) : target.version === undefined || versionPattern.test(target.version);
    if (!storeId.test(entryId) || !validTarget) throw new StudioHttpError(400);
    const connection = account?.getConnection?.();
    if (!connection) throw new StudioHttpError(401);
    const { serverUrl, accessToken } = connection;
    const auth = accountRequest(account, connection);
    const scope = account?.getAccountScopeKey?.();
    const workspaceOwner = account?.workspace?.()?.owner;
    const root = `/api/store/entries/${entryId}`;
    const [item, technical] = await Promise.all([
      auth.fetch(root).then(responseData<{ id: string; title: string; developerName?: string; version: string; downloadsEnabled?: boolean }>),
      auth.fetch(root + '/technical').then(responseData<{ releases: StoreRelease[]; access?: string }>),
    ]);
    auth.check();
    if (item.downloadsEnabled === false) throw new StoreDownloadError('downloadsPaused');
    if (technical.access === 'required') throw new StoreDownloadError('purchaseRequired');
    const release = technical.releases.find(r => 'releaseId' in target ? r.id === target.releaseId : r.version === (target.version ?? item.version));
    if (item.id !== entryId || !release || !storeId.test(release.id) || !versionPattern.test(release.version)) throw new StudioHttpError(404);
    const developerName = storeDeveloperName(item.developerName);
    const developer = developerName ? `${zh ? '开发者' : 'Developer'} · ${developerName}\n` : '';
    assistant?.check();
    const key = JSON.stringify([scope, auth.origin, action, entryId, release.id, upgradeDirectory, assistant?.parentDir]);
    const existing = active.get(key);
    if (existing && assistant) throw new Error(zh ? '该项目正在传输，请稍后检查。' : 'This project is already being transferred. Check again later.');
    if (existing) return existing;

    async function start(release: StoreRelease) {
      const destination = action === 'import'
        ? vscode.Uri.file(assistant?.parentDir ?? defaultProjectParentDirectory())
        : await vscode.window.showSaveDialog?.({
          title: `${item.title} · ${release.version}`,
          defaultUri: vscode.Uri.file(path.join(userHomeDirectory(), `project-${release.version}.tar.gz`)),
          filters: { 'SteamHarness project': ['gz'] },
        });
      if (destination?.scheme !== 'file') return false;
      auth.check();
      const installation = { origin: auth.origin, entryId, releaseId: release.id };
      let replacement: ReplaceTarget | undefined;
      if (action === 'import') {
        const existing = upgradeDirectory ? await findInstallations(undefined, [upgradeDirectory], installation)
          : assistant ? [] : await findInstallations(destination.fsPath, projects?.listStoreInstallations?.(entryId) ?? [], installation);
        if (upgradeDirectory) {
          replacement = existing.find(row => row.directory === upgradeDirectory);
          if (!replacement) throw new Error(zh ? '找不到选中的 Store 实例。' : 'The selected Store installation is unavailable.');
          if (!isNewerStoreVersion(release.version, JSON.parse(replacement.manifest).version)) {
            void vscode.window.showInformationMessage(zh ? '没有可用的新版本。' : 'No newer version is available.');
            return false;
          }
        } else if (assistant) {
          const confirm = zh ? '下载并导入' : 'Download and Import';
          const detail = `${item.title} ${release.version}\n${developer}${auth.origin}\n${destination.fsPath}\n\n${zh ? '将新建项目并准备运行环境。' : 'Create a new project and prepare its runtime.'}`;
          if (await vscode.window.showWarningMessage(confirm, { modal: true, detail }, confirm) !== confirm) return false;
        } else if (existing.length) {
          const replace = zh ? '替换已安装项目' : 'Replace Installation';
          const create = zh ? '新建一个实例' : 'Create Another Instance';
          const selected = await vscode.window.showWarningMessage(
            zh ? `已安装「${item.title}」` : `${item.title} is already installed`,
            { modal: true, detail: developer + (zh ? '替换会保留所选实例的项目 ID 和执行记录。' : 'Replacing keeps the selected installation’s project ID and run history.') }, replace, create,
          );
          if (selected === replace) {
            replacement = existing.length === 1 ? existing[0] : (await vscode.window.showQuickPick?.(
              existing.map(target => ({ label: path.basename(target.directory), description: target.directory, target })),
              { title: zh ? '选择要替换的实例' : 'Choose an installation to replace' },
            ))?.target;
            if (!replacement) return false;
          } else if (selected !== create) return false;
        }
        auth.check();
        assistant?.check();
        const selected = upgradeDirectory ?? assistant?.parentDir;
        if (assistant && selected && await realpath(selected) !== selected) throw new StudioHttpError(409);
      }
      const upgrading = replacement && isNewerStoreVersion(release.version, JSON.parse(replacement.manifest).version);
      const kind = action === 'save' ? 'package' : upgrading ? 'update' : 'install';
      const id = retryId ?? randomUUID();
      let stage: ImportStage | undefined;
      let last = 0;
      let received = 0;
      let failure: string | undefined;
      // Order IPC updates and limit repainting to ten updates per second per download.
      let updates = Promise.resolve();
      const report: Report = (next, bytes) => {
        received = bytes;
        if (!scope) return;
        const now = Date.now();
        if (stage === next && now - last < 100 && bytes !== release.size) return;
        const reveal = !stage && !retryId && !assistant && kind === 'install';
        stage = next; last = now;
        const progress = { id, scope, kind, title: item.title, version: release.version, stage, controllable: controls.has(id), received: bytes, total: release.size, ...(failure ? { reason: failure } : {}) };
        updates = updates.then(() => vscode.commands.executeCommand('studio.internalProjectTransfer', progress, reveal)).then(() => undefined, () => undefined);
      };
      const controller = new AbortController();
      const signal = assistant ? AbortSignal.any([assistant.signal, controller.signal]) : controller.signal;
      const listener = account?.onDidChange?.(() => { try { auth.check(); } catch { controller.abort(); } });
      const check = () => { signal.throwIfAborted(); assistant?.check(); auth.check(); };
      const cancel = () => controller.abort();
      controls.set(id, { scope, serverUrl, cancel });
      let folder: string | undefined;
      try {
        upgrade?.report('downloading', release.version);
        report('downloading', 0);
        await updates;
        check();
        if (action === 'import' && !replacement && !assistant?.parentDir) await mkdir(destination.fsPath, { recursive: true });
        const archive = await auth.fetch(`${root}/releases/${release.id}/download`, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
        }, readDownloadError);
        if (action === 'save') {
          const bytes = await readRelease(archive, release, check, report);
          const temporary = path.join(path.dirname(destination.fsPath), `.steamharness-${id}.tmp`);
          try {
            await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
            check();
            await rename(temporary, destination.fsPath);
          } finally { await rm(temporary, { force: true }); }
          controls.delete(id);
          report('complete', release.size);
        } else {
          const parent = replacement ? path.dirname(replacement.directory) : destination.fsPath;
          const project = await installStoreArchive(archive, release, parent, check, report, {
            id: replacement?.id, installation, reidentify: projects?.reidentifyInstalledProject,
          }, readArchive);
          folder = project.folder;
          check();
          if (!projects?.prepareDownloadedProject) throw new Error(zh ? '当前 Studio 无法准备项目运行环境。' : 'Project runtime preparation is unavailable in this Studio.');
          const finish = async (directory: string) => {
            check();
            report('preparing', release.size);
            await updates;
            check();
            await projects.prepareDownloadedProject!({ directory, id: project.projectId, version: release.version }, signal,
              line => output?.appendLine(line.trimEnd()));
            check();
            const uri = vscode.Uri.file(directory);
            const added = await vscode.commands.executeCommand<boolean>('studio.internalEditWorkspaceHistory', workspaceOwner ?? null, 'import', [uri.toString()], {
              projectId: project.projectId, version: release.version, entryId, releaseId: release.id,
            });
            if (!added) throw new Error('Studio could not record this Store installation');
            return uri;
          };
          let uri;
          if (replacement) {
            const original = replacement.directory;
            if (upgrading) {
              upgrade?.report('ready', release.version);
              if (upgrade?.waitForInstall) {
                const uri = vscode.Uri.file(original).toString();
                controls.set(id, { scope, serverUrl, cancel, install: () => vscode.commands.executeCommand('studio.upgradeStoreInstallation', { uri, install: true }) });
                report('ready', release.size);
                await upgrade.waitForInstall(signal);
                controls.set(id, { scope, serverUrl, cancel });
              }
              check();
              upgrade?.report('confirming', release.version);
              report('confirming', release.size);
              await updates;
              check();
              const install = zh ? '关闭并安装' : 'Close and Install';
              const selection = await vscode.window.showWarningMessage(
                  zh ? `「${item.title}」${release.version} 已下载` : `${item.title} ${release.version} is ready to install`,
                  { modal: true, detail: `${developer}${original}\n\n${zh ? '现在关闭项目并安装更新？' : 'Close the project and install the update now?'}` }, install,
              );
              if (selection !== install) controller.abort();
              check();
              upgrade?.report('installing', release.version);
              report('installing', release.size);
            }
            const lockPath = path.join(parent, `.${path.basename(original)}.studio-store.lock`);
            const lock = await open(lockPath, 'wx', 0o600);
            let hold: { dispose(): void } | undefined;
            let backup: string | undefined;
            let moved = false;
            let installed = false;
            try {
              hold = await vscode.commands.executeCommand('studio.internalHoldProjectReplacement', original, signal, !!assistant) as { dispose(): void } | undefined;
              if (!hold) throw new Error('Studio could not pause this installation for replacement');
              check();
              if (!(await lstat(original)).isDirectory() || (assistant && await realpath(original) !== original) || await readFile(path.join(original, 'steamharness.json'), 'utf8') !== replacement.manifest) {
                throw new Error(zh ? '本地项目已更改，请重试。' : 'The local project changed. Try again.');
              }
              backup = await mkdtemp(path.join(parent, `.${path.basename(original)}-backup-`));
              await rmdir(backup);
              check();
              await rename(original, backup);
              moved = true;
              await rename(project.folder, original);
              installed = true;
              uri = await finish(original);
              output?.appendLine(`Store installation backup: ${backup}`);
            } catch (error) {
              if (moved) {
                try {
                  if (installed) await rename(original, project.folder);
                  await rename(backup!, original);
                } catch {
                  folder = undefined;
                  throw new Error(zh ? `无法自动恢复项目。原目录备份：${backup}` : `Could not restore the installation automatically. Original backup: ${backup}`);
                }
              }
              throw error;
            } finally {
              hold?.dispose();
              await lock.close().catch(() => undefined);
              await rm(lockPath, { force: true }).catch(() => undefined);
            }
          } else {
            uri = await finish(folder);
          }
          folder = undefined;
          assistant?.installed?.({ projectDir: uri.fsPath, projectId: project.projectId, version: release.version, releaseId: release.id });
          controls.delete(id);
          const openInWorkbench = (reveal: boolean) => vscode.commands.executeCommand<boolean>('studio.internalAddToWorkbench', workspaceOwner ?? null, uri.toString(), reveal).then(Boolean, () => false);
          if (!upgrading) await openInWorkbench(false);
          if (scope) controls.set(id, { scope, serverUrl, open: async () => {
            if (!await openInWorkbench(true)) await vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: true });
          } });
          report('complete', release.size);
          if (!scope) void vscode.window.showInformationMessage(zh ? `项目已就绪：${item.title}` : `Project ready: ${item.title}`);
        }
        return true;
      } catch (error) {
        if (folder) await rm(folder, { recursive: true, force: true });
        if (!assistant && scope && scope === account?.getAccountScopeKey?.() && serverUrl === account.getConnection?.()?.serverUrl) {
          const retry = (interaction?: StoreUpgradeInteraction) => transfer(entryId, { releaseId: release.id }, action, id, upgradeDirectory, interaction);
          controls.set(id, { scope, serverUrl, retry: () => upgrade?.retry ? upgrade.retry(retry) : retry() });
        } else controls.delete(id);
        if (signal.aborted) { report('cancelled', received); return false; }
        const message = (error instanceof StoreDownloadError ? error.describe(zh) : error instanceof Error ? error.message : String(error))
          .replaceAll(accessToken, '[redacted]');
        const lines = message.split(/\r?\n/).filter(line => line.trim());
        failure = (lines.find(line => /ERR_|error|失败|不可用/i.test(line)) ?? lines.at(-1))?.trim().slice(0, 300);
        report('failed', received);
        throw error;
      } finally { listener?.dispose(); await updates; }
    }
    const task = start(release).finally(() => active.delete(key));
    active.set(key, task);
    return task;
  }

  return Object.assign((entryId: string, releaseId: string) => transfer(entryId, { releaseId }, 'import'), {
    async control(id: unknown, scope: unknown, action: unknown) {
      if (typeof id !== 'string' || typeof scope !== 'string' || scope !== account?.getAccountScopeKey?.()) return;
      const row = controls.get(id);
      if (!row || row.scope !== scope || row.serverUrl !== account.getConnection?.()?.serverUrl) return;
      if (action === 'cancel') row.cancel?.();
      if (action === 'install') await row.install?.();
      if (action === 'dismiss' && !row.cancel) controls.delete(id);
      if (action === 'open') await row.open?.();
      if (action === 'retry' && row.retry) await row.retry();
    },
    dispose() { changed?.dispose(); for (const row of controls.values()) row.cancel?.(); controls.clear(); },
    importVersion: (entryId: string, version?: string) => transfer(entryId, { version }, 'import'),
    async transferForAssistant(entryId: string, options: AssistantTransfer & { version?: string; upgradeDirectory?: string }) {
      let result: Parameters<NonNullable<AssistantTransfer['installed']>>[0] | undefined;
      await transfer(entryId, { version: options.version }, 'import', undefined, options.upgradeDirectory, undefined,
        { ...options, installed: value => { result = value; } });
      return result;
    },
    async upgrade(directory: string, interaction?: StoreUpgradeInteraction) {
      const manifest = JSON.parse(await readFile(path.join(directory, 'steamharness.json'), 'utf8'));
      const selected = manifest.storeInstall;
      const connection = account?.getConnection?.();
      if (!selected || !connection || selected.origin !== accountRequest(account, connection).origin) throw new StudioHttpError(404);
      return transfer(selected.entryId, {}, 'import', undefined, directory, interaction);
    },
    savePackage: (entryId: string, releaseId: string) => transfer(entryId, { releaseId }, 'save'),
  });
}
