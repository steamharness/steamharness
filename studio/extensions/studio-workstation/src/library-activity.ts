import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProjectProcessOrigin } from './workflow-process-ipc';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const entryId = /^[a-z][a-z0-9_-]{0,63}$/;
const maxLeaseBytes = 1024 * 1024;

interface LibraryActivityProject {
  uri: string;
  projectId?: string;
  managed?: boolean;
}

async function directories(directory: string): Promise<string[]> {
  return (await readdir(directory, { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory()).map(entry => entry.name);
}

function managedInstance(uri: string): string | undefined {
  try {
    const name = path.basename(fileURLToPath(uri));
    if (!name.endsWith('.code-workspace')) return;
    const id = name.slice(0, -'.code-workspace'.length);
    return uuid.test(id) ? id.toLowerCase() : undefined;
  } catch { return undefined; }
}

function processAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fff_ffff) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

interface ActivityRun { id: string; changedAt: number; running: boolean; sessionId?: string; waiting: boolean }
interface EntryActivity { pid: number; directory?: string; identifiedByRuntime: boolean; runs: ActivityRun[]; kanbanRunning?: boolean }
type LegacyDirectory = (projectId: string, pid: number) => Promise<string | undefined>;

export function directoryKey(directory: string): string {
  const absolute = path.resolve(directory);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

async function projectDirectory(uri: string): Promise<string | undefined> {
  try {
    const directory = fileURLToPath(uri);
    return directoryKey(await realpath(directory).catch(() => directory));
  } catch { return undefined; }
}

export async function readEntryActivity(root: string, project: string, entry: string, now: number, legacyDirectory?: LegacyDirectory): Promise<EntryActivity[]> {
  const directory = path.join(root, 'entries', entry, 'activity');
  const files = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const activity: EntryActivity[] = [];
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith('.json') || !uuid.test(file.name.slice(0, -5))) continue;
    try {
      const filename = path.join(directory, file.name);
      if ((await stat(filename)).size > maxLeaseBytes) continue;
      const lease = JSON.parse(await readFile(filename, 'utf8'));
      if (lease?.version !== 1 || typeof lease.projectId !== 'string' || lease.projectId.toLowerCase() !== project || lease.entryId !== entry
        || !Number.isFinite(lease.updatedAt) || lease.updatedAt < now - 20_000 || lease.updatedAt > now + 5_000
        || !Array.isArray(lease.runs) || !processAlive(lease.pid)) continue;
      const origin = lease.projectDirectory;
      if (origin !== undefined && (typeof origin !== 'string' || !path.isAbsolute(origin))) continue;
      const runs: ActivityRun[] = [];
      for (const run of lease.runs) {
        // History-only observations have no run transition from this process.
        if (typeof run?.id !== 'string' || typeof run.status !== 'string' || !Number.isFinite(run.changedAt) || run.changedAt > lease.updatedAt + 5_000) continue;
        runs.push({ id: run.id, changedAt: run.changedAt, running: run.status === 'running', waiting: run.status === 'waiting_for_input',
          sessionId: typeof run.sessionId === 'string' && uuid.test(run.sessionId) ? run.sessionId : undefined });
      }
      const kanbanRunning = lease.projectType === 'kanban' && lease.kanbanRunning === true && origin !== undefined;
      if (runs.length || kanbanRunning) activity.push({ pid: lease.pid, directory: origin === undefined ? undefined : directoryKey(origin),
        identifiedByRuntime: origin !== undefined, runs, ...(kanbanRunning && { kanbanRunning }) });
    } catch { /* A partial, malformed, or retired lease does not prove activity. */ }
  }
  // Completed snapshots alone cannot light up a row and need no IPC lookup.
  if (legacyDirectory && activity.some(lease => lease.runs.some(run => run.running))) {
    await Promise.all(activity.map(async lease => {
      if (lease.directory !== undefined) return;
      const directory = await legacyDirectory(project, lease.pid);
      if (directory !== undefined) lease.directory = directoryKey(directory);
    }));
  }
  return activity;
}

function runningDirectories(activity: EntryActivity[]): Map<string, { directories: Set<string>; identifiedByRuntime: boolean }> {
  const origins = new Map<string, { directories: Set<string>; identifiedByRuntime: boolean }>();
  for (const lease of activity) {
    if (lease.directory === undefined) continue;
    for (const run of lease.runs) {
      if (!run.running) continue;
      const previous = origins.get(run.id);
      if (!previous || (!previous.identifiedByRuntime && lease.identifiedByRuntime)) {
        origins.set(run.id, { directories: new Set([lease.directory]), identifiedByRuntime: lease.identifiedByRuntime });
      } else if (previous.identifiedByRuntime === lease.identifiedByRuntime) previous.directories.add(lease.directory);
    }
  }
  return origins;
}

function entryRunning(activity: EntryActivity[], directory?: string, allowLegacy = true): boolean {
  const origins = directory === undefined ? undefined : runningDirectories(activity);
  const latest = new Map<string, ActivityRun>();
  for (const lease of activity) {
    if (directory !== undefined && (lease.directory === undefined ? !allowLegacy : lease.directory !== directory)) continue;
    if (lease.kanbanRunning) return true;
    for (const run of lease.runs) {
      // Older runtimes can echo a running record from shared history. Only one
      // directory can claim that run, and a runtime's own execution takes priority.
      const known = run.running ? origins?.get(run.id)?.directories : undefined;
      if (directory !== undefined && known && (known.size !== 1 || !known.has(directory))) continue;
      const previous = latest.get(run.id);
      if (!previous || run.changedAt > previous.changedAt || (run.changedAt === previous.changedAt && !run.running)) {
        latest.set(run.id, run);
      }
    }
  }
  return [...latest.values()].some(run => run.running);
}

/** Read the existing CLI activity leases, not conversation history or an open server's health. */
export async function readRunningLibraryProjects(storageDir: string, value: unknown, now = Date.now(),
  readLegacyOrigins?: () => Promise<ProjectProcessOrigin[]>): Promise<string[]> {
  if (!Array.isArray(value)) return [];
  const projects: LibraryActivityProject[] = value.filter(row => typeof row?.uri === 'string' && row.uri.startsWith('file:')).slice(0, 500);
  const projectId = (row: LibraryActivityProject) => typeof row.projectId === 'string' && uuid.test(row.projectId) ? row.projectId.toLowerCase() : undefined;
  const copies = new Map<string, Set<string>>();
  for (const row of projects) {
    const id = projectId(row);
    if (!id || row.managed === true) continue;
    let uris = copies.get(id);
    if (!uris) copies.set(id, uris = new Set());
    uris.add(row.uri);
  }
  let origins: Promise<Map<number, ProjectProcessOrigin>> | undefined;
  const legacyDirectory = async (projectId: string, pid: number) => {
    if (!readLegacyOrigins) return;
    origins ??= readLegacyOrigins().catch(() => []).then(list => new Map(list.map(item => [item.pid, item])));
    const item = (await origins).get(pid);
    return item?.projectId.toLowerCase() === projectId ? item.directory : undefined;
  };
  const cache = new Map<string, Promise<EntryActivity[][]>>();
  const activity = (root: string, id: string, scoped: boolean): Promise<EntryActivity[][]> => {
    let result = cache.get(root);
    if (!result) {
      result = (async () => {
        const activity: EntryActivity[][] = [];
        for (const entry of await directories(path.join(root, 'entries'))) {
          if (entryId.test(entry)) activity.push(await readEntryActivity(root, id, entry, now, scoped ? legacyDirectory : undefined));
        }
        return activity;
      })();
      cache.set(root, result);
    }
    return result;
  };
  const isRunning = async (root: string, id: string, directory?: string, allowLegacy = true): Promise<boolean> =>
    (await activity(root, id, directory !== undefined)).some(entry => entryRunning(entry, directory, allowLegacy));
  const running: string[] = [];
  for (let offset = 0; offset < projects.length; offset += 16) {
    const batch = await Promise.all(projects.slice(offset, offset + 16).map(async row => {
      const id = projectId(row);
      if (row.managed === true) {
        // Managed workspace filenames carry the instance UUID. Its tasks must not light up the template or parent folder.
        const instance = managedInstance(row.uri);
        if (!instance) return;
        const projects = path.join(storageDir, 'projects');
        for (const project of id ? [id] : (await directories(projects)).filter(name => uuid.test(name))) {
          if (await isRunning(path.join(projects, project, 'instances', instance), project)) return row.uri;
        }
      } else if (id) {
        const directory = await projectDirectory(row.uri);
        if (!directory) return;
        const root = path.join(storageDir, 'projects', id);
        // Older CLI leases lack a directory. Only an unambiguous row can use them.
        const allowLegacy = copies.get(id)?.size === 1;
        if (await isRunning(root, id, directory, allowLegacy)) return row.uri;
        for (const workspace of await directories(path.join(root, 'workspaces'))) {
          if (/^[a-f0-9]{64}$/.test(workspace) && await isRunning(path.join(root, 'workspaces', workspace), id, directory, allowLegacy)) return row.uri;
        }
      }
      return undefined;
    }));
    for (const uri of batch) if (uri !== undefined) running.push(uri);
  }
  return running;
}
