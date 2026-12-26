import { createHash, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  compareProjectCapabilities,
  parseProjectDependencies,
  projectError,
  scopedProjectGrant,
  type ProjectCapabilities,
  type ProjectManifest,
} from '@steamharness/project-manifest';
import { sqliteFilename } from '@steamharness/project-manifest/filesystem';
import {
  assertProjectDataDirectory,
  localAccountDirectory,
  localProjectCopyKey,
  prepareLocalDirectory,
  readProjectDocument,
  readProjectManifestFromDirectory,
} from '@steamharness/project-manifest/node';
import { readProjectReleaseSync } from '@steamharness/project-manifest/release-node';

export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export type Copy = { directory: string; key: string; historyCopy: string; manifest: ProjectManifest; revision: string };
export type Binding = { id: string; source: string; alias: string; target: string; targetKey: string; grant: ProjectCapabilities };
export type Ticket = {
  source: string;
  directory: string;
  entryId: string;
  alias?: string;
  bindingId?: string;
  sourceEntryId: string;
  sourceConversationId?: string;
  sourceRunId?: string;
} & ({ kind: 'workflow'; runId: string } | { kind: 'bot'; conversationId: string; requestId: string });

export function hostRoot(account: string) {
  const root = prepareLocalDirectory(path.join(localAccountDirectory(account), 'cli-host'));
  checkPrivate(root, true);
  return root;
}

export function checkPrivate(file: string, directory = false) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (
    stat &&
    (!(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) ||
      (process.platform !== 'win32' && (stat.uid !== process.getuid?.() || !!(stat.mode & 0o077))))
  ) {
    throw new Error('Invalid local CLI host storage.');
  }
}

export function privateDatabase(file: string, timeout: number) {
  try {
    closeSync(openSync(file, 'wx', 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  checkPrivate(file);
  return new DatabaseSync(sqliteFilename(file), { timeout });
}

export async function projectCopy(directory: string, account: string): Promise<Copy> {
  directory = await realpath(directory);
  assertProjectDataDirectory(directory, localAccountDirectory(account));
  const manifest = await readProjectManifestFromDirectory(directory);
  const document = await readProjectDocument(directory);
  const install = document.storeInstall as { origin: string; entryId: string } | undefined;
  const historyCopy = await localProjectCopyKey(directory, manifest.projectId, install);
  // The terminal has no trusted installation registry. Pin the physical folder even for a Store copy.
  const key = install ? digest([historyCopy, await localProjectCopyKey(directory, manifest.projectId)]) : historyCopy;
  const revision = digest([manifest, document.storeInstall, document.distribution]);
  return { directory, key, historyCopy, manifest, revision };
}

export function verifyCopy(copy: Copy) {
  const release = readProjectReleaseSync(copy.directory);
  if (release && release.projectId !== copy.manifest.projectId) throw projectError('PROJECT_BINDING_CHANGED');
}

/** Project code receives the public protocol error, not the target's local diagnostic. */
export function publicFailure(error: unknown) {
  const code = (error as { code?: string })?.code;
  if (code && /^(PROJECT_|ENTRY_|KANBAN_)/.test(code)) {
    const failure = projectError(code as Parameters<typeof projectError>[0]);
    if (failure.message) return failure;
  }
  return projectError('PROJECT_CALL_FAILED');
}

export function requiredBy(source: Copy, alias: string) {
  const imports = source.manifest.imports;
  if (!imports || !Object.hasOwn(imports, alias)) throw projectError('PROJECT_CAPABILITY_DENIED');
  return imports[alias]!;
}

export function effectiveGrant(source: Copy, target: Copy, binding: Binding) {
  if (source.key !== binding.source || target.key !== binding.targetKey || target.key === source.key)
    throw projectError('PROJECT_BINDING_CHANGED');
  const requested = requiredBy(source, binding.alias);
  const histories = Object.keys(binding.grant.entries).filter((id) =>
    binding.grant.entries[id]!.allow.some((item) => item === 'readAllHistory'),
  );
  const grant = scopedProjectGrant(requested, histories);
  if (compareProjectCapabilities(requested, target.manifest.exports).length || compareProjectCapabilities(grant, binding.grant).length) {
    throw projectError('PROJECT_CAPABILITY_DENIED');
  }
  return grant;
}

/** Receipts contain references only. Output and model state stay in the native runtime journal. */
export class HostStore {
  private readonly db: DatabaseSync;
  readonly root: string;
  constructor(readonly account: string) {
    this.root = hostRoot(account);
    const file = path.join(this.root, 'projects.sqlite');
    this.db = privateDatabase(file, 3000);
    this.db
      .exec(`CREATE TABLE IF NOT EXISTS bindings (source TEXT NOT NULL, alias TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY(source,alias));
      CREATE TABLE IF NOT EXISTS tickets (id TEXT PRIMARY KEY, source TEXT NOT NULL, resource TEXT NOT NULL UNIQUE, record TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS source_tickets ON tickets(source,created)`);
  }
  close() {
    this.db.close();
  }
  private parse(record: unknown) {
    const binding = JSON.parse(String(record)) as Binding;
    binding.grant = parseProjectDependencies({ imports: { [binding.alias]: binding.grant } }).imports![binding.alias]!;
    return binding;
  }
  bindings(source: Copy): Binding[] {
    return this.db
      .prepare('SELECT record FROM bindings WHERE source=? ORDER BY alias')
      .all(source.key)
      .map((row) => this.parse(row.record));
  }
  binding(source: Copy, alias: string) {
    const value = this.db.prepare('SELECT record FROM bindings WHERE source=? AND alias=?').get(source.key, alias);
    if (!value) throw projectError('PROJECT_DEPENDENCY_UNBOUND');
    const binding = this.parse(value.record);
    if (binding.source !== source.key || binding.alias !== alias) throw projectError('PROJECT_BINDING_CHANGED');
    return binding;
  }
  bind(source: Copy, alias: string, target: Copy) {
    const requested = requiredBy(source, alias);
    if (source.directory === target.directory || compareProjectCapabilities(requested, target.manifest.exports).length)
      throw projectError('PROJECT_CAPABILITY_DENIED');
    verifyCopy(source);
    verifyCopy(target);
    const binding: Binding = {
      id: randomUUID(),
      source: source.key,
      alias,
      target: target.directory,
      targetKey: target.key,
      grant: scopedProjectGrant(requested),
    };
    this.db.prepare('INSERT OR REPLACE INTO bindings(source,alias,record) VALUES(?,?,?)').run(source.key, alias, JSON.stringify(binding));
    return binding;
  }
  unbind(source: Copy, alias: string) {
    return !!this.db.prepare('DELETE FROM bindings WHERE source=? AND alias=?').run(source.key, alias).changes;
  }
  async history(source: Copy, alias: string, entryId: string, enabled: boolean) {
    const saved = this.binding(source, alias),
      before = JSON.stringify(saved);
    const allowed = Object.keys(saved.grant.entries).filter(
      (id) => id !== entryId && saved.grant.entries[id]!.allow.some((action) => action === 'readAllHistory'),
    );
    if (!Object.hasOwn(saved.grant.entries, entryId)) throw projectError('PROJECT_CAPABILITY_DENIED');
    let base = saved.grant;
    if (enabled) {
      const target = await projectCopy(saved.target, this.account);
      effectiveGrant(source, target, saved);
      verifyCopy(source);
      verifyCopy(target);
      base = requiredBy(source, alias);
      if (!base.entries[entryId]?.allow.some((action) => action === 'readAllHistory')) throw projectError('PROJECT_CAPABILITY_DENIED');
      allowed.push(entryId);
    }
    saved.grant = scopedProjectGrant(base, allowed);
    const changed = this.db
      .prepare('UPDATE bindings SET record=? WHERE source=? AND alias=? AND record=?')
      .run(JSON.stringify(saved), source.key, alias, before);
    if (!changed.changes) throw projectError('PROJECT_BINDING_CHANGED');
  }
  remember(ticket: Ticket): string {
    const resource = digest([
      ticket.source,
      ticket.bindingId,
      ticket.entryId,
      ticket.kind === 'workflow' ? ticket.runId : [ticket.conversationId, ticket.requestId],
    ]);
    this.db
      .prepare('INSERT OR IGNORE INTO tickets(id,source,resource,record,created) VALUES(?,?,?,?,?)')
      .run(randomUUID(), ticket.source, resource, JSON.stringify(ticket), Date.now());
    return String(this.db.prepare('SELECT id FROM tickets WHERE resource=?').get(resource)!.id);
  }
  ticket(receipt: string): Ticket {
    const row = this.db.prepare('SELECT record FROM tickets WHERE id=?').get(receipt);
    if (!row) throw projectError('PROJECT_HISTORY_DENIED');
    return JSON.parse(String(row.record));
  }
  list(source: Copy) {
    const bindings = this.bindings(source);
    return this.db
      .prepare('SELECT id,created,record FROM tickets WHERE source=? ORDER BY created DESC,rowid DESC LIMIT 100')
      .all(source.key)
      .flatMap((row) => {
        const ticket = JSON.parse(String(row.record)) as Ticket;
        if (ticket.alias && !bindings.some((binding) => binding.alias === ticket.alias && binding.id === ticket.bindingId)) return [];
        return [{ receipt: row.id, created: row.created, kind: ticket.kind, entryId: ticket.entryId, alias: ticket.alias }];
      });
  }
}
