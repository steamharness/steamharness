import type { ProjectDeclaration, ProjectEntryDeclaration } from '@steamharness/project-manifest';
import { readProjectDeclarationFromDirectory } from '@steamharness/project-manifest/node';
import { createLocalRuntimePersistence, type RuntimePersistence } from 'steamharness/runtime-storage';
import { decodeSession } from './conversation-history';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { projectDataDirectory } from './project-data-directory';
import type { ConversationSession } from './workflow-types';
import type { RunRecord } from './workflow-workspace';
import { activeStatus, runStatuses, type Activity, type LocalRunSummary } from './local-activity';

export { createLocalActivityWriter, type LocalRunSummary, type StudioRunChange } from './local-activity';

export interface LocalAnalysisProject { id: string; name: string; folderPath: string; uri: string; inWorkspace?: boolean; projectType?: string; entryId?: string }
type AnalysisReference = { reference: LocalAnalysisProject } & (
  { manifest: ProjectDeclaration; entry: ProjectEntryDeclaration } | { error: unknown }
);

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
