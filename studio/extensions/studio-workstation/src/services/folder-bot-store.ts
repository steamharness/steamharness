import { randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sqliteFilename } from '@steamharness/project-manifest/filesystem';
import { parseFolderBotProfile, type FolderBotProfile } from '../../../../../core/src/executor/bot-profile.ts';

export type FolderBotSource = { kind: 'assistant' } | { kind: 'project'; directory: string; projectId: string; entryId: string };
export interface FolderBot {
  id: string;
  name: string;
  directory: string;
  source: FolderBotSource;
  createdAt: number;
  profile?: FolderBotProfile;
}

export const sameFolderBot = (a: FolderBot, b: FolderBot) => a.id === b.id && a.name === b.name && a.createdAt === b.createdAt
  && a.directory === b.directory && JSON.stringify(a.source) === JSON.stringify(b.source);

export const folderBotId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
export async function canonicalDirectory(directory: string): Promise<string> {
  const resolved = await realpath(directory);
  if (!(await stat(resolved)).isDirectory()) throw new Error('A local directory is required.');
  return resolved;
}

/** Each record and workspace is owned by Studio, never placed in the selected folder. */
export class FolderBotStore {
  readonly root: string;
  constructor(root: string) { this.root = root; }

  workspace(id: string): string {
    if (!folderBotId(id)) throw new Error('Invalid local folder Bot identity.');
    return path.join(this.root, `${id}.code-workspace`);
  }

  workspaceId(file: string): string | undefined {
    const id = path.basename(file, '.code-workspace');
    return folderBotId(id) && path.relative(this.workspace(id), file) === '' ? id : undefined;
  }

  record(id: string): string {
    if (!folderBotId(id)) throw new Error('Invalid local folder Bot identity.');
    return path.join(this.root, `${id}.json`);
  }

  async read(id: string): Promise<FolderBot | undefined> {
    const value: FolderBot | null = await readFile(this.record(id), 'utf8').then(JSON.parse, error => {
      if (absent(error)) return null;
      throw error;
    });
    if (value === null) return;
    if (value.id !== id || typeof value.name !== 'string' || !value.name.trim() || value.name.length > 80 ||
      typeof value.directory !== 'string' || !path.isAbsolute(value.directory) || !Number.isFinite(value.createdAt) || !value.source ||
      (value.source.kind !== 'assistant' && (value.source.kind !== 'project' || typeof value.source.directory !== 'string' ||
        !path.isAbsolute(value.source.directory) || !folderBotId(value.source.projectId) || !/^[a-z][a-z0-9_-]{0,63}$/.test(value.source.entryId)))) {
      throw new Error('Invalid local folder Bot record.');
    }
    const { profile: rawProfile, ...metadata } = value;
    const profile = parseFolderBotProfile(rawProfile);
    return { ...metadata, ...(Object.keys(profile).length && { profile }) };
  }

  async list(): Promise<FolderBot[]> {
    const files = await readdir(this.root).catch(error => { if (absent(error)) return []; throw error; });
    return (await Promise.all(files.flatMap(file => file.endsWith('.json') && folderBotId(file.slice(0, -5)) ? [this.read(file.slice(0, -5)).catch(() => undefined)] : [])))
      .filter((row): row is FolderBot => row !== undefined).sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  }

  async watch(listener: () => void, onError: (error: Error) => void): Promise<{ dispose(): void }> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const watcher = watch(this.root, { persistent: false }, (_event, file) => {
      if (!file || (file.endsWith('.json') && folderBotId(file.slice(0, -5)))) listener();
    });
    watcher.on('error', onError);
    return { dispose: () => watcher.close() };
  }

  async create(directory: string, name: string, source: FolderBotSource, overrides?: FolderBotProfile): Promise<FolderBot> {
    const profile = parseFolderBotProfile(overrides);
    const row = { id: randomUUID(), name: name.trim(), directory: await canonicalDirectory(directory), source, createdAt: Date.now(),
      ...(Object.keys(profile).length && { profile }) };
    if (!row.name || row.name.length > 80 || /[\r\n\0]/.test(row.name)) throw new Error('Invalid folder Bot name.');
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const workspace = this.workspace(row.id);
    await writeFile(workspace, this.workspaceContents(row), { flag: 'wx', mode: 0o600 });
    const staging = `${this.record(row.id)}.tmp`;
    try {
      await writeFile(staging, JSON.stringify(row), { flag: 'wx', mode: 0o600 });
      await rename(staging, this.record(row.id));
    } catch (error) {
      await Promise.allSettled([rm(workspace, { force: true }), rm(staging, { force: true })]);
      throw error;
    }
    return row;
  }

  private workspaceContents(row: FolderBot): string {
    return JSON.stringify({ folders: [{ path: row.directory, name: path.basename(row.directory) || row.name }] }, null, 2) + '\n';
  }

  async saveProfile(expected: FolderBot, input: FolderBotProfile): Promise<FolderBot> {
    const profile = parseFolderBotProfile(input);
    return this.exclusive(expected.id, async () => {
      const current = await this.read(expected.id);
      if (!current || !sameFolderBot(current, expected) || JSON.stringify(current.profile) !== JSON.stringify(expected.profile)) {
        throw new Error('The folder Bot profile changed. Open the profile again.');
      }
      const record = this.record(expected.id), temp = `${record}.${randomUUID()}.tmp`;
      const { profile: _previous, ...metadata } = current;
      const next = { ...metadata, ...(Object.keys(profile).length && { profile }) };
      try { await writeFile(temp, JSON.stringify(next), { mode: 0o600, flag: 'wx' }); await rename(temp, record); }
      finally { await rm(temp, { force: true }); }
      return next;
    });
  }

  private async exclusive<T>(id: string, action: () => Promise<T>): Promise<T> {
    const locks = path.join(this.root, '.profile-locks');
    const name = path.basename(this.record(id), '.json');
    await mkdir(locks, { recursive: true, mode: 0o700 });
    // The file stores no profile data. The OS releases the lock even if Studio exits mid-edit.
    const database = new DatabaseSync(sqliteFilename(path.join(locks, `${name}.sqlite`)));
    try {
      try { database.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE'); }
      catch (error) {
        if ([5, 6].includes(Number((error as { errcode?: number }).errcode) & 255)) throw new Error('A folder Bot profile edit is already in progress.');
        throw error;
      }
      return await action();
    } finally { database.close(); }
  }

  async assertWorkspace(row: FolderBot): Promise<void> {
    const file = this.workspace(row.id);
    if (await realpath(file) !== file || await readFile(file, 'utf8') !== this.workspaceContents(row)) throw new Error('The managed workspace has changed.');
  }

  async workspaceIds(): Promise<string[]> {
    const files = await readdir(this.root).catch(error => { if (absent(error)) return []; throw error; });
    return files.flatMap(file => this.workspaceId(path.join(this.root, file)) ?? []);
  }

  // Keep the workspace file while it may still be open and never remove history.
  async remove(id: string): Promise<void> {
    if (!await this.read(id)) return;
    await this.exclusive(id, () => rm(this.record(id), { force: true }));
  }
}
