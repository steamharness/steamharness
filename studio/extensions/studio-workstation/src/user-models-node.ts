import { randomUUID } from 'node:crypto';
import { watch, type BigIntStats, type FSWatcher, type Stats } from 'node:fs';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as vscode from 'vscode';
import { sqliteFilename } from '@steamharness/project-manifest/filesystem';
import { renameWithRetry, removeWithRetry } from './filesystem-node';
import { t } from './localization';
import { USER_MODELS_SECRET, type UserModelStorage } from './user-models';
import { grantStorageKey, SettingsLockBusyError, type GrantStorage } from './project-grants';

function isUserPrivate(info: Stats): boolean {
  return process.platform === 'win32' || (info.mode & 0o077) === 0 && info.uid === process.getuid?.();
}

/** One owner-only, atomically replaced file per category of host settings. */
class LocalSettingsFile implements vscode.Disposable {
  private readonly file: string;
  private readonly changes = new vscode.EventEmitter<{ key: string }>();
  readonly onDidChange = this.changes.event;
  private watcher?: FSWatcher;
  private changeTimer?: ReturnType<typeof setTimeout>;
  private checkTimer?: ReturnType<typeof setTimeout>;
  private stamp?: string;
  private disposed = false;

  constructor(private readonly directory: string, private readonly filename: string,
    private readonly key: string, private readonly readError: () => string) {
    this.file = path.join(directory, filename);
  }

  private async reconcile(): Promise<void> {
    const previous = this.stamp;
    const current = await this.snapshot().catch(() => 'unavailable');
    if (this.disposed || this.stamp !== previous || current === previous) return;
    this.stamp = current;
    this.changes.fire({ key: this.key });
  }

  private async snapshot(): Promise<string> {
    let info: BigIntStats;
    try { info = await lstat(this.file, { bigint: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
      throw error;
    }
    return `${info.dev}:${info.ino}:${info.mtimeNs}:${info.size}:${info.mode}`;
  }

  // Atomic replacements can be coalesced or missed, even by a live directory watcher.
  // Reconcile each window's observed version without periodically reading keys or grants.
  private scheduleCheck(): void {
    if (this.disposed || this.checkTimer) return;
    this.checkTimer = setTimeout(async () => {
      await this.reconcile();
      this.checkTimer = undefined;
      this.scheduleCheck();
    }, 1000);
    this.checkTimer.unref();
  }

  private async prepare(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const info = await lstat(this.directory);
    if (!info.isDirectory() || !isUserPrivate(info)) throw new Error(this.readError());
    if (this.stamp === undefined) {
      const initial = await this.snapshot();
      this.stamp ??= initial;
      this.scheduleCheck();
    }
    if (this.watcher || this.disposed) return;
    try {
      // Watch the directory so other windows see atomic replacements of the file.
      const watcher = this.watcher = watch(this.directory, { persistent: false }, (_event, name) => {
        if (this.disposed || this.changeTimer || (name !== null && name !== this.filename)) return;
        this.changeTimer = setTimeout(() => {
          this.changeTimer = undefined;
          void this.reconcile();
        }, 25);
      });
      watcher.on('error', () => {
        watcher.close();
        if (this.watcher === watcher) this.watcher = undefined;
      });
    } catch {
      // The periodic check stays active even if the directory cannot be watched.
    }
  }

  async get(): Promise<string | undefined> {
    await this.prepare();
    try {
      const info = await lstat(this.file);
      if (!info.isFile() || !isUserPrivate(info)) throw new Error(this.readError());
      return await readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async store(_key: string, value: string): Promise<void> {
    await this.prepare();
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, value, { encoding: 'utf8', flag: 'wx', mode: 0o600, flush: true });
      await renameWithRetry(temporary, this.file);
    } finally {
      await removeWithRetry(temporary, { force: true }).catch(() => undefined);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.watcher?.close();
    clearTimeout(this.changeTimer);
    clearTimeout(this.checkTimer);
    this.changes.dispose();
  }
}

export class LocalUserModelStorage extends LocalSettingsFile implements UserModelStorage {
  constructor(directory: string) {
    super(directory, 'models.json', USER_MODELS_SECRET, () => t('Unable to read saved models.'));
  }
}

export class LocalProjectGrantStorage extends LocalSettingsFile implements GrantStorage {
  constructor(directory: string) {
    super(directory, 'grants.json', grantStorageKey, () => t('Cannot read project permissions.'));
  }
}

/** Serialize model configuration read/check/write across extension hosts. The database
 * contains no settings or keys; SQLite releases the lock if a window crashes. */
export async function withUserModelWriteLock<T>(directory: string, run: () => Promise<T>): Promise<T> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const database = new DatabaseSync(sqliteFilename(path.join(directory, 'user-models-lock.sqlite')));
  try {
    try { database.exec('BEGIN IMMEDIATE'); }
    catch (error) {
      if ([5, 6].includes((error as { errcode: number }).errcode)) {
        throw new SettingsLockBusyError(t('Models changed in another window. Reopen the editor and try again.'));
      }
      throw error;
    }
    return await run();
  } finally { database.close(); }
}
