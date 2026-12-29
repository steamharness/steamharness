import type { ProjectDeclaration, ProjectEntryDeclaration } from '@steamharness/project-manifest';
import { readProjectDeclarationFromDirectory } from '@steamharness/project-manifest/node';
import { createHash, randomUUID } from 'node:crypto';
import { createLocalRuntimePersistence, type RuntimePersistence } from 'steamharness/runtime-storage';
import { decodeSession } from './conversation-history';
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { projectDataDirectory } from './project-data-directory';
import type { ConversationSession, Project } from './workflow-types';
import type { RunRecord } from './workflow-workspace';

export interface LocalRunSummary {
  id: string; title: string; status: string; createdAt?: number; durationMs?: number; entrypointId?: string; sessionId?: string;
}
interface Activity { version: 1; projectId: string; entryId: string; projectType: string; projectDirectory?: string; pid: number; updatedAt: number; runs: Array<LocalRunSummary & { changedAt?: number }>; queued: number; queuedInputIds?: string[]; identity?: string }
export interface LocalAnalysisProject { id: string; name: string; folderPath: string; uri: string; inWorkspace?: boolean; projectType?: string; entryId?: string }
type AnalysisReference = { reference: LocalAnalysisProject } & (
  { manifest: ProjectDeclaration; entry: ProjectEntryDeclaration } | { error: unknown }
);

const activeStatus = (status: string): boolean => ['running', 'waiting_for_input'].includes(status);
const runStatuses = new Set(['running', 'waiting_for_input', 'success', 'failed', 'aborted', 'timed_out', 'interrupted', 'unknown']);
const number = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
const timestamp = (value: unknown): number | undefined => number(value) !== undefined && Number(value) <= 8_640_000_000_000_000 ? Number(value) : undefined;
const record = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);
const projectType = (value: unknown): string | undefined => typeof value === 'string' && ['workflow', 'bot', 'kanban'].includes(value) ? value : undefined;
const sameProjectId = (value: unknown, id: string): boolean => typeof value === 'string' && value.toLowerCase() === id.toLowerCase();

function summary(value: Record<string, any>, fallback: string): LocalRunSummary {
  const status = value.pendingInput ? 'waiting_for_input' : value.status ?? value.report?.status;
  return { id: String(value.id ?? value.runId ?? fallback), title: typeof value.title === 'string' ? value.title : fallback,
    status: typeof status === 'string' && runStatuses.has(status) ? status : 'unknown',
    createdAt: timestamp(value.createdAt), durationMs: number(value.durationMs ?? value.report?.durationMs),
    entrypointId: typeof value.entrypointId === 'string' ? value.entrypointId : undefined,
    ...(typeof value.sessionId === 'string' ? { sessionId: value.sessionId } : {}) };
}

export function summarizeLocalRuns(runs?: RunRecord[], sessions?: ConversationSession[]): LocalRunSummary[] {
  if (runs) { return runs.map(run => summary(run, run.id)); }
  return (sessions ?? []).flatMap(session => session.messages.flatMap((message, index) => message.role !== 'assistant' ? []
    : [{ ...summary({ ...message, createdAt: message.createdAt ?? session.createdAt }, `legacy-${session.id}-${index}`), id: message.runId ?? message.id ?? `legacy-${session.id}-${index}`, title: session.title, sessionId: session.id }]));
}

export type StudioRunChange = Pick<LocalRunSummary,'id'|'status'|'sessionId'> & {entryId:string;projectId:string};
interface ActivityState {
  runs: LocalRunSummary[];
  queued: number;
  queuedInputIds?: string[];
  identity?: string;
  isExecuting?(run: LocalRunSummary): boolean;
}

// A separate lease per service keeps another Studio window's live status intact.
export function createLocalActivityWriter(directory: string, project: Pick<Project, 'id' | 'entryId' | 'projectType'> & { projectDirectory?: string },
  state: () => ActivityState, log: (message: string) => void, onChange?: (change:StudioRunChange)=>void) {
  const filename = path.join(directory, 'activity', `${randomUUID()}.json`);
  // Shared history may contain a run started by another copy of this project.
  const observed = (current: ActivityState, run: LocalRunSummary): boolean => run.status !== 'running' || (current.isExecuting?.(run) ?? true);
  const runVersion = (current: ActivityState, run: LocalRunSummary): string => JSON.stringify([run.status, run.durationMs, observed(current, run)]);
  const initial = state();
  const runVersions = new Map(initial.runs.map(run => [run.id, runVersion(initial, run)]));
  const changedRuns = new Map<string, number>();
  // Suppress history on startup, never include conversation or run text in the host protocol.
  const started = Date.now();
  const statuses = new Map(initial.runs.map(run=>[run.id,run.status]));
  const report = (current:ActivityState) => {
    if (!onChange) return;
    for (const run of current.runs) {
      const previous=statuses.get(run.id);
      if (previous===run.status) continue;
      statuses.set(run.id,run.status);
      if (!previous && run.createdAt!==undefined && run.createdAt<started && !current.isExecuting?.(run)) continue;
      if (!runStatuses.has(run.status) || run.status==='unknown' || !observed(current,run)) continue;
      onChange({entryId:project.entryId,projectId:project.id,id:run.id,sessionId:run.sessionId,status:run.status});
    }
  };
  let closed = false, metadataPublished = false, pending = Promise.resolve();
  let changeTimer: ReturnType<typeof setTimeout> | undefined;
  const publish = (): Promise<void> => {
    if (closed) { return pending; }
    const current = state();
    report(current);
    for (const run of current.runs) {
      const version = runVersion(current, run);
      if (runVersions.get(run.id) !== version) { changedRuns.set(run.id, performance.timeOrigin + performance.now()); runVersions.set(run.id, version); }
    }
    const value: Activity = { version: 1, projectId: project.id, entryId: project.entryId, projectType: project.projectType,
      projectDirectory: project.projectDirectory, pid: process.pid, updatedAt: Date.now(),
      runs: current.runs.filter(run => activeStatus(run.status) || changedRuns.has(run.id))
        .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)).filter((run, index) => index < 100 || activeStatus(run.status))
        .map(run => ({ ...run, changedAt: observed(current, run) ? changedRuns.get(run.id) : undefined })),
      queued: current.queued, queuedInputIds: current.queuedInputIds, identity: current.identity };
    pending = pending.catch(() => undefined).then(async () => {
      await mkdir(path.dirname(filename), { recursive: true });
      if (!metadataPublished) {
        const temp = `${filename}.metadata.tmp`;
        await writeFile(temp, JSON.stringify({ version: 1, projectId: project.id, entryId: project.entryId, projectType: project.projectType }), { mode: 0o600 });
        await rename(temp, path.join(directory, 'project.json')); metadataPublished = true;
      }
      const temp = `${filename}.tmp`;
      await writeFile(temp, JSON.stringify(value), { mode: 0o600 }); await rename(temp, filename);
    });
    return pending;
  };
  const changed = (): void => {
    if (closed || changeTimer) return;
    changeTimer = setTimeout(() => { changeTimer = undefined; void publish().catch(error => log(`Local activity: ${String(error)}`)); }, 150);
  };
  const timer = setInterval(changed, 5_000); timer.unref();
  return { publish, changed, close: async () => { if (!closed && changeTimer && onChange) report(state()); closed = true; clearInterval(timer); clearTimeout(changeTimer); await pending.catch(() => undefined); await rm(filename, { force: true }); } };
}

async function readJson(filename: string): Promise<any | undefined> {
  try {
    if ((await stat(filename)).size > 64 * 1024 * 1024) { throw new Error('History exceeds the analysis read limit.'); }
    return JSON.parse(await readFile(filename, 'utf8'));
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return undefined; } throw error; }
}
function alive(pid: unknown): boolean {
  if (!Number.isSafeInteger(pid) || Number(pid) <= 0) { return false; }
  try { process.kill(Number(pid), 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

export async function readLocalStudioAnalysis(options: { storageDir: string; projects: LocalAnalysisProject[]; locale?: string; now?: number;
  connection?: { serverUrl: string; accessToken: string }; userId?: string;
  persistenceForProject?(project: LocalAnalysisProject): RuntimePersistence }) {
  const now = options.now ?? Date.now(), seen = new Set<string>();
  let serverExcluded = 0;
  const projects = [];
  const references: AnalysisReference[] = [];
  for (const reference of options.projects) {
    try {
      const directory = await realpath(reference.folderPath).catch((error: NodeJS.ErrnoException) => {
        if (!reference.inWorkspace && error.code === 'ENOENT') { return undefined; }
        throw error;
      });
      if (!directory) { continue; }
      const document = await readJson(path.join(directory, 'steamharness.json'));
      // Imported folders can lose their standalone manifest or become aggregate entry roots.
      const child = record(document) && projectType(document.type)
        && !['id', 'version', 'defaultEntry', 'entries'].some(key => Object.hasOwn(document, key));
      if (!reference.inWorkspace && (document === undefined || child)) { continue; }
      // Local history needs only the project declaration.
      const manifest = await readProjectDeclarationFromDirectory(directory);
      if (!sameProjectId(manifest.projectId, reference.id)) { throw new Error('Project identity changed.'); }
      for (const entry of manifest.entries) {
        references.push({ reference: { ...reference, folderPath: directory, entryId: entry.entryId, projectType: entry.type }, manifest, entry });
      }
    } catch (error) { references.push({ reference, error }); }
  }
  for (const item of references.sort((a, b) => Number(!!b.reference.inWorkspace) - Number(!!a.reference.inWorkspace))) {
    const { reference } = item;
    const project = { ...reference, projectType: reference.projectType ?? 'unknown', availability: 'available', live: false, queued: 0, runs: [] as LocalRunSummary[] };
    try {
      const directory = await realpath(reference.folderPath);
      if (seen.has(`${directory}:${reference.entryId}`)) { continue; } seen.add(`${directory}:${reference.entryId}`);
      project.folderPath = directory;
      if ('error' in item) { throw item.error; }
      const { manifest, entry: registration } = item;
      const names = manifest.projectInfo?.localizedNames;
      const language = options.locale?.toLowerCase().startsWith('zh') ? 'zh-cn' : 'en';
      const name = record(names) ? Object.entries(names).find(([key]) => key.toLowerCase() === language)?.[1] : undefined;
      project.name = typeof name === 'string' && name.trim() ? name : typeof manifest.name === 'string' && manifest.name.trim() ? manifest.name : reference.name;
      project.name = `${project.name} / ${registration.name}`;
      const root = await projectDataDirectory(options.storageDir, directory, reference.id, registration.entryId);
      const type = registration.type;
      project.projectType = type;
      let storedRuns: RunRecord[] | undefined, storedSessions: ConversationSession[] | undefined;
      if (type !== 'kanban') {
        const backend = options.persistenceForProject?.(reference) ?? createLocalRuntimePersistence({ directory: path.join(root, 'runtime') });
        try {
          if (type === 'bot') storedSessions = backend.readConversationChanges
            ? (await backend.readConversationChanges(new Map())).changed.map(({ record }) => decodeSession(record))
            : (await backend.list('conversation')).map(decodeSession);
          else storedRuns = (await backend.list('run')).map(record => ({ ...record.state, items: [], events: [] } as unknown as RunRecord));
        } finally { if (!options.persistenceForProject) await backend.close(); }
      }
      const runs = new Map(summarizeLocalRuns(storedRuns, storedSessions).map(run => [run.id, run]));
      const leases: Activity[] = [];
      for (const file of await readdir(path.join(root, 'activity')).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return []; throw error; })) {
        if (!file.endsWith('.json')) { continue; }
        try {
          const lease = await readJson(path.join(root, 'activity', file));
          if ((!options.connection || lease?.identity === `${options.connection.serverUrl}\n${options.userId}`) && lease?.version === 1 && sameProjectId(lease.projectId, reference.id) && lease.entryId === reference.entryId && projectType(lease.projectType)
            && (project.projectType === 'unknown' || lease.projectType === project.projectType) && Array.isArray(lease.runs)
            && lease.runs.every((run: any) => record(run) && typeof run.id === 'string' && run.id && typeof run.status === 'string')) { leases.push(lease); }
        } catch { /* A malformed or concurrently removed lease cannot prove liveness. */ }
      }
      const live = leases.filter(lease => number(lease.updatedAt) !== undefined && now - lease.updatedAt >= -5_000 && now - lease.updatedAt <= 20_000 && alive(lease.pid));
      const queuedInputs = new Set<string>();
      for (const lease of live.sort((a, b) => a.updatedAt - b.updatedAt)) {
        project.projectType = lease.projectType;
        if (Array.isArray(lease.queuedInputIds) && lease.queuedInputIds.every(id => typeof id === 'string')) {
          for (const id of lease.queuedInputIds) queuedInputs.add(id);
        } else { project.queued += number(lease.queued) ?? 0; }
        for (const run of lease.runs) {
          if (!activeStatus(run.status)) continue;
          const committed = runs.get(run.id);
          if (committed && !activeStatus(committed.status) && committed.status !== 'unknown') continue;
          runs.set(run.id, summary(run, run.id));
        }
      }
      project.queued += queuedInputs.size;
      project.live = live.length > 0;
      for (const run of runs.values()) {
        if (run.status === 'running' && !live.some(lease => lease.runs.some(item => item.id === run.id && item.status === 'running'))) {
          run.status = leases.some(lease => Number.isSafeInteger(lease.pid) && lease.pid > 0 && !alive(lease.pid)
            && lease.runs.some(item => item.id === run.id)) ? 'interrupted' : 'unknown';
        }
      }
      project.runs = [...runs.values()].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    } catch (error) {
      project.availability = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
    }
    projects.push(project);
  }
  return { version: 1, generatedAt: now, serverExcluded, projects };
}

export async function requestStudioAnalysis(env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal): Promise<unknown> {
  const unavailable = () => Object.assign(new Error('Local Studio analysis is unavailable in this host.'), { code: 'KANBAN_BRIDGE_UNAVAILABLE' });
  if (!env.STEAMHARNESS_STUDIO_CONTROL_BRIDGE_URL || !env.STEAMHARNESS_STUDIO_CONTROL_BRIDGE_TOKEN) { throw unavailable(); }
  let url: URL;
  try { url = new URL(env.STEAMHARNESS_STUDIO_CONTROL_BRIDGE_URL); } catch { throw unavailable(); }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/studio-control' || url.username || url.password || url.search || url.hash) { throw unavailable(); }
  const response = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${env.STEAMHARNESS_STUDIO_CONTROL_BRIDGE_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ operation: 'studio.analysis.get', input: {}, permissionPolicy: 'read-only' }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000), redirect: 'error' });
  const result = await response.json();
  if (!response.ok || result.ok !== true) { throw unavailable(); }
  return result.value;
}
