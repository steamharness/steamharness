import { randomUUID } from 'node:crypto';
import { watch, type FSWatcher, type Stats } from 'node:fs';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as vscode from 'vscode';
import { sqliteFilename } from '@steamharness/project-manifest/filesystem';
import { renameWithRetry, removeWithRetry } from './filesystem-node';
import { t } from './localization';
import { USER_MODELS_SECRET, type UserModelStorage } from './user-models';

const MODELS_FILE = 'models.json';

function isUserPrivate(info: Stats): boolean {
  return process.platform === 'win32' || (info.mode & 0o077) === 0 && info.uid === process.getuid?.();
}

/** User-wide desktop configuration, including custom model credentials. */
export class LocalUserModelStorage implements UserModelStorage, vscode.Disposable {
  private readonly file: string;
  private readonly changes = new vscode.EventEmitter<{ key: string }>();
  readonly onDidChange = this.changes.event;
  private watcher?: FSWatcher;
  private changeTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(private readonly directory: string) {
    this.file = path.join(directory, MODELS_FILE);
  }

  private async prepare(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const info = await lstat(this.directory);
    if (!info.isDirectory() || !isUserPrivate(info)) throw new Error(t('Unable to read saved models.'));
    if (this.watcher || this.disposed) return;
    try {
      // Watch the directory so other windows see atomic replacements of the file.
      const watcher = this.watcher = watch(this.directory, { persistent: false }, (_event, name) => {
        if (this.changeTimer || (name !== null && name !== MODELS_FILE)) return;
        this.changeTimer = setTimeout(() => {
          this.changeTimer = undefined;
          this.changes.fire({ key: USER_MODELS_SECRET });
        }, 25);
      });
      watcher.on('error', () => {
        watcher.close();
        this.watcher = undefined;
      });
    } catch {
      // Disk storage remains usable when file watching is unavailable.
    }
  }

  async get(): Promise<string | undefined> {
    await this.prepare();
    try {
      const info = await lstat(this.file);
      if (!info.isFile() || !isUserPrivate(info)) throw new Error(t('Unable to read saved models.'));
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
    this.changes.dispose();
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
        throw new Error(t('Models changed in another window. Reopen the editor and try again.'));
      }
      throw error;
    }
    return await run();
  } finally { database.close(); }
}
