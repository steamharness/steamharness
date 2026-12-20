import { lstatSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { localAccountsDirectory, prepareLocalDirectory } from '@steamharness/project-manifest/node';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sqliteFilename } from '@steamharness/project-manifest/filesystem';
import { isWorkspaceOwner, type AccountWorkspace, type ProjectHistory, type RemoteLibraryProject } from './account-workspace-data';
import { limitRecentProjects, readImportedProjects, readRecentProjects } from './projects';
import type { ProjectBinding } from './project-dependencies';
import { parseProjectDependencies, PROJECT_UUID_PATTERN } from '@steamharness/project-manifest';

const bindingKey = 'project-dependencies-v1';

function bindings(value: unknown): ProjectBinding[] {
  if (!Array.isArray(value)) return [];
  const validCopy = (copy: ProjectBinding['caller']) => typeof copy?.key === 'string' && /^[a-f0-9]{64}$/.test(copy.key)
    && typeof copy.name === 'string' && typeof copy.uri === 'string' && copy.uri.startsWith('file:///');
  return value.flatMap(row => {
    if (!row || typeof row.id !== 'string' || !PROJECT_UUID_PATTERN.test(row.id) || typeof row.alias !== 'string'
      || !validCopy(row.caller) || !validCopy(row.target) || row.caller.key === row.target.key) return [];
    try {
      const grant = parseProjectDependencies({ imports: { [row.alias]: row.grant } }).imports![row.alias];
      return [{ id: row.id, alias: row.alias, caller: row.caller, target: row.target, grant }];
    } catch { return []; }
  });
}

function dependencyRecords(value: unknown) {
  const data = object(value);
  if (typeof data.revision !== 'string' || !PROJECT_UUID_PATTERN.test(data.revision)) return {revision:'', bindings:[] as ProjectBinding[]};
  return {revision: data.revision, bindings: bindings(data.bindings)};
}

type Notice = { id: string; title: string; fingerprint?: string; read: boolean; source: 'studio' };
type Inbox = { notices: Notice[]; dismissed: string[]; removed: string[] };
const noticeId = (value: unknown): value is string => typeof value === 'string' && /^\d{1,16}-[a-f0-9-]{36}$/iu.test(value);
const socialId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256;
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' ? value as Record<string, unknown> : {};
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const readNotice = (value: unknown): Notice | undefined => {
  const { id, title, fingerprint, read } = object(value);
  if (!noticeId(id) || typeof title !== 'string' || typeof read !== 'boolean') return;
  return { id, title: title.slice(0, 500), read, source: 'studio',
    ...(typeof fingerprint === 'string' && /^[a-f0-9]{40}$/u.test(fingerprint) && { fingerprint }) };
};
const readNotices = (value: unknown) => array(value).slice(0, 300).flatMap(row => { const entry = readNotice(row); return entry ? [entry] : []; });
const readInbox = (value: unknown): Inbox => {
  const row = object(value);
  return { notices: readNotices(row.notices), dismissed: array(row.dismissed).filter(socialId).slice(-1000), removed: array(row.removed).filter(noticeId).slice(-1000) };
};

function privateDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) throw new Error('Invalid Studio account workspace directory.');
}

export class NodeAccountWorkspace implements AccountWorkspace {
  readonly runs: string;
  readonly schedules: string;
  private readonly directory: string;

  constructor(readonly owner: string, private readonly root = localAccountsDirectory()) {
    if (owner !== 'local' && !isWorkspaceOwner(owner)) throw new Error('Invalid Studio workspace owner.');
    this.directory = path.join(root, owner);
    this.runs = this.directory;
    this.schedules = path.join(this.directory, 'schedules');
  }

  prepare(): void {
    this.prepareDirectory();
    privateDirectory(path.join(this.directory, 'projects'));
    privateDirectory(this.schedules);
  }

  private prepareDirectory(): void {
    if (this.root === localAccountsDirectory()) prepareLocalDirectory(this.directory);
    privateDirectory(this.root); privateDirectory(this.directory);
  }

  private use<T>(run: (db: DatabaseSync) => T): T {
    this.prepareDirectory();
    const file = path.join(this.directory, 'workspace.sqlite');
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) throw new Error('Invalid Studio account workspace database.');
    const db = new DatabaseSync(sqliteFilename(file), { timeout: 300 });
    try {
      db.exec('CREATE TABLE IF NOT EXISTS workspace (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      return run(db);
    } finally { db.close(); }
  }

  private read<T>(key: string, parse: (value: unknown) => T, db: DatabaseSync): T {
    const row = db.prepare('SELECT value FROM workspace WHERE key = ?').get(key);
    return parse(typeof row?.value === 'string' ? JSON.parse(row.value) : undefined);
  }

  private update<T>(key: string, parse: (value: unknown) => T, edit: (old: T, db: DatabaseSync) => T): { value: T; changed: boolean } {
    return this.use(db => {
      db.exec('BEGIN IMMEDIATE');
      const old = this.read(key, parse, db), next = edit(old, db), value = JSON.stringify(next);
      const changed = JSON.stringify(old) !== value;
      if (changed) db.prepare('INSERT OR REPLACE INTO workspace (key, value) VALUES (?, ?)').run(key, value);
      db.exec('COMMIT');
      return { value: next, changed };
    });
  }

  readHistory(): ProjectHistory { return this.use(db => this.read('projects', history, db)); }
  updateHistory(edit: (old: ProjectHistory) => ProjectHistory): boolean {
    return this.update('projects', history, (old, db) => {
      const next = history(edit(old));
      // Removing either copy must also invalidate its grants, even if it is imported again later.
      const retained = new Set([...next.recent.filter(row => row.kind === 'folder'), ...next.imported].map(row => row.uri));
      const imported = new Map(next.imported.map(item => [item.uri, item]));
      for (const previous of old.imported) {
        const record = imported.get(previous.uri);
        if (previous.storeRelease?.entryId !== record?.storeRelease?.entryId || (record && record.id !== previous.id)) {
          retained.delete(previous.uri);
        }
      }
      if ([...old.imported, ...old.recent.filter(row => row.kind === 'folder')].some(row => !retained.has(row.uri))) {
        const {bindings: rows} = this.read(bindingKey, dependencyRecords, db);
        const keep = rows.filter(row => retained.has(row.caller.uri) && retained.has(row.target.uri));
        if (rows.length !== keep.length) db.prepare('UPDATE workspace SET value = ? WHERE key = ?')
          .run(JSON.stringify({revision:randomUUID(), bindings:keep}), bindingKey);
      }
      return next;
    }).changed;
  }

  readDependencies() {
    return this.use(db => {
      db.exec('BEGIN');
      const result = { history: this.read('projects', history, db), ...this.read(bindingKey, dependencyRecords, db) };
      db.exec('COMMIT');
      return result;
    });
  }

  updateDependencies(revision: string, edit: (library: ProjectHistory, rows: ProjectBinding[]) => ProjectBinding[]): boolean {
    return this.update(bindingKey, dependencyRecords, (current, db) => {
      if (current.revision !== revision) return current;
      const next = bindings(edit(this.read('projects', history, db), current.bindings));
      if (JSON.stringify(next) === JSON.stringify(current.bindings)) return current;
      return { revision: randomUUID(), bindings: next };
    }).changed;
  }

  readRemoteProjects(): RemoteLibraryProject[] {
    return this.use(db => this.read('remote-projects', remoteProjects, db));
  }

  updateRemoteProjects(edit: (projects: RemoteLibraryProject[]) => RemoteLibraryProject[]): void {
    this.update('remote-projects', remoteProjects, old => remoteProjects(edit(old)));
  }

  inbox(input: unknown): { notices: Notice[]; dismissed: string[] } {
    const request = object(input);
    const inbox = request.kind === 'list' ? this.use(db => this.read('inbox', readInbox, db)) : this.update('inbox', readInbox, previous => {
      const { notices, dismissed, removed } = previous;
      if (request.kind === 'add' || request.kind === 'import') {
        const incoming = request.kind === 'import' ? readNotices(request.notices) : readNotices([request.notice]);
        const items = new Map(notices.map(notice => [notice.id, notice]));
        const deleted = new Set(removed);
        for (const notice of incoming) {
          if (deleted.has(notice.id)) continue;
          const existing = items.get(notice.id);
          items.set(notice.id, existing ? { ...existing, read: existing.read || notice.read } : notice);
        }
        return { ...previous, notices: [...items.values()].sort((a, b) => b.id.localeCompare(a.id)).slice(0, 300),
          dismissed: dismissals(dismissed, request.kind === 'import' ? request.dismissed : undefined) };
      }
      if (request.kind === 'dismiss') return { ...previous, dismissed: dismissals(dismissed, request.ids) };
      const ids = new Set(array(request.ids).slice(0, 300).filter(noticeId));
      if (request.kind === 'read' || request.kind === 'read-all') return { ...previous,
        notices: notices.map(row => !row.read && (request.kind === 'read-all' || ids.has(row.id)) ? { ...row, read: true } : row) };
      if (request.kind === 'clear') {
        const deleting = notices.filter(row => row.read && ids.has(row.id)).map(row => row.id);
        return { ...previous, notices: notices.filter(row => !row.read || !ids.has(row.id)), removed: [...new Set([...removed, ...deleting])].slice(-1000) };
      }
      return previous;
    }).value;
    return { notices: inbox.notices, dismissed: inbox.dismissed };
  }
}

function history(value: unknown): ProjectHistory {
  const row = object(value);
  const local = (project: { uri: string }) => { const uri = new URL(project.uri); return uri.protocol === 'file:' && !uri.host && !uri.search && !uri.hash; };
  return { recent: limitRecentProjects(readRecentProjects(row.recent).filter(local), 50), imported: readImportedProjects(row.imported).filter(local) };
}

function remoteProjects(value: unknown): RemoteLibraryProject[] {
  const projects = new Map<string, RemoteLibraryProject>();
  for (const item of array(value)) {
    const { id, name, link, entryTypes } = object(item);
    if (typeof id !== 'string' || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/u.test(id)
      || typeof name !== 'string' || !name || name.length > 120 || typeof link !== 'string') continue;
    const url = URL.parse(link);
    if (!url || url.username || url.password || url.search || url.hash || url.pathname !== `/remote-projects/${id}`) continue;
    const loopback = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !loopback) continue;
    const types = array(entryTypes).filter((type): type is string => type === 'bot' || type === 'workflow' || type === 'kanban');
    projects.set(id, { id, name, link: url.href, entryTypes: [...new Set(types)] });
  }
  return [...projects.values()];
}

function dismissals(previous: string[], value: unknown): string[] {
  return [...new Set([...previous, ...array(value).slice(0, 1000).filter(socialId)])].slice(-1000);
}
