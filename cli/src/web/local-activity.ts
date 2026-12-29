import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import type { ProjectEntry } from '@steamharness/project-manifest';

export interface LocalRunSummary {
  id: string; title: string; status: string; createdAt?: number; durationMs?: number; entrypointId?: string; sessionId?: string;
}
export interface Activity { version: 1; projectId: string; entryId: string; projectType: string; projectDirectory?: string; pid: number; updatedAt: number; runs: Array<LocalRunSummary & { changedAt?: number }>; kanbanRunning?: boolean; queued: number; queuedInputIds?: string[]; identity?: string }

export const activeStatus = (status: string): boolean => ['running', 'waiting_for_input'].includes(status);
export const runStatuses = new Set(['running', 'waiting_for_input', 'success', 'failed', 'aborted', 'timed_out', 'interrupted', 'unknown']);

export type StudioRunChange = Pick<LocalRunSummary,'id'|'status'|'sessionId'> & {entryId:string;projectId:string};
interface ActivityState {
  runs: LocalRunSummary[];
  kanbanRunning?: boolean;
  queued: number;
  queuedInputIds?: string[];
  identity?: string;
  isExecuting?(run: LocalRunSummary): boolean;
}

// A separate lease per service keeps another Studio window's live status intact.
export function createLocalActivityWriter(directory: string, project: { id: string; entryId: string; projectType: ProjectEntry['type']; projectDirectory?: string },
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
      ...(project.projectType === 'kanban' && current.kanbanRunning && { kanbanRunning: true }),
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
