import { createHash, randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as vscode from 'vscode';
import { renameWithRetry, removeWithRetry } from './filesystem-node';

export type AccountSessions = Pick<vscode.SecretStorage, 'get' | 'store' | 'delete' | 'onDidChange'>;

/** Local desktop sign-in only. Other extension credentials still use SecretStorage. */
export class LocalAccountSessions implements AccountSessions, vscode.Disposable {
  private readonly directory: string;
  private readonly changes = new vscode.EventEmitter<{ key: string }>();
  readonly onDidChange = this.changes.event;
  private readonly keys = new Map<string, string>();
  private readonly stamps = new Map<string, string>();
  private checkTimer?: ReturnType<typeof setTimeout>;
  private readonly pendingChanges = new Set<string>();
  private ready?: Promise<void>;
  private watcher?: FSWatcher;
  private changeTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(globalStoragePath: string) {
    this.directory = path.join(globalStoragePath, 'account-sessions');
  }

  private async file(key: string): Promise<string> {
    const name = createHash('sha256').update(key).digest('hex') + '.json';
    this.keys.set(name, key);
    this.ready ??= this.open().catch(error => { this.ready = undefined; throw error; });
    await this.ready;
    const file = path.join(this.directory, name);
    if (!this.disposed) {
      const stamp = await this.stamp(file);
      if (!this.disposed) {
        this.stamps.set(name, stamp);
        this.scheduleCheck();
      }
    }
    return file;
  }

  private async stamp(file: string): Promise<string> {
    try {
      const info = await lstat(file, { bigint: true });
      return `${info.dev}:${info.ino}:${info.mtimeNs}:${info.size}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
      throw error;
    }
  }

  // Directory events can be lost. Each window needs its own initial snapshot:
  // a shared fs.watchFile can miss a create/delete pair in one polling period.
  private scheduleCheck(): void {
    if (this.disposed || this.checkTimer) return;
    this.checkTimer = setTimeout(async () => {
      for (const [name, previous] of this.stamps) {
        const current = await this.stamp(path.join(this.directory, name)).catch(() => undefined);
        if (this.disposed) return;
        if (current === undefined || previous === current || this.stamps.get(name) !== previous) continue;
        this.stamps.set(name, current);
        this.notify(this.keys.get(name)!);
      }
      this.checkTimer = undefined;
      this.scheduleCheck();
    }, 1000);
    this.checkTimer.unref();
  }

  private notify(key: string): void {
    if (this.disposed) return;
    this.pendingChanges.add(key);
    if (this.changeTimer) return;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = undefined;
      const keys = [...this.pendingChanges];
      this.pendingChanges.clear();
      for (const key of keys) this.changes.fire({ key });
    }, 25);
  }

  private async open(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const directory = await lstat(this.directory);
    if (!directory.isDirectory() || (process.platform !== 'win32' && (directory.mode & 0o077) !== 0)) {
      throw new Error('Invalid account session storage permissions');
    }
    if (this.disposed) return;
    // Watch the directory so an atomic file replacement or deletion remains observable.
    const watcher = this.watcher = watch(this.directory, { persistent: false }, (_event, filename) => {
      if (filename === null) {
        for (const key of this.keys.values()) this.notify(key);
      } else {
        const key = this.keys.get(filename);
        if (key) this.notify(key);
      }
    });
    watcher.on('error', () => {
      watcher.close();
      if (this.watcher === watcher) { this.watcher = undefined; this.ready = undefined; }
    });
  }

  async get(key: string): Promise<string | undefined> {
    const file = await this.file(key);
    try { return await readFile(file, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async store(key: string, value: string): Promise<void> {
    const file = await this.file(key);
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, value, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      const stamp = await this.stamp(temporary);
      await renameWithRetry(temporary, file);
      if (!this.disposed) this.stamps.set(path.basename(file), stamp);
    } finally {
      await removeWithRetry(temporary, { force: true }).catch(error => {
        console.warn('Studio account session staging cleanup:', (error as NodeJS.ErrnoException).code);
      });
    }
  }

  async delete(key: string): Promise<void> { await removeWithRetry(await this.file(key), { force: true }); }

  dispose(): void {
    this.disposed = true;
    this.watcher?.close();
    clearTimeout(this.checkTimer);
    this.stamps.clear();
    clearTimeout(this.changeTimer);
    this.pendingChanges.clear();
    this.keys.clear();
    this.changes.dispose();
  }
}
