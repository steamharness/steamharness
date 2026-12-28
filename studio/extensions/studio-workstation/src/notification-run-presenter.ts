import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { localEntryDirectory, localProjectDirectory } from '@steamharness/project-manifest/node';
import { DEVELOPER_ASSISTANT_PROJECT_ID } from './assistant-workspace';
import type { RecentProject } from './projects';
import { Worker } from 'node:worker_threads';
import { noticeLabel, type AssistantLocation, type LocalNotice } from './notification-store';
import type { RunPresentation } from './notification-run-reader';

function readBatch(file: string, storage: string, language: string, rows: LocalNotice[], lifetime: AbortSignal) {
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(3000)]);
  return new Promise<RunPresentation[]>((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(file, { execArgv: [], workerData: { kind: 'run-notices', storage, language, rows } });
    const stop = () => { void worker.terminate(); reject(signal.reason); };
    signal.addEventListener('abort', stop, { once: true });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => {
      signal.removeEventListener('abort', stop);
      reject(new Error('Notification history worker stopped'));
    });
  });
}

function previousSchedule(row: LocalNotice) {
  // Older schedule rows stored "plan · entry" instead of a separate plan name.
  if (row.target?.labels || row.target?.session || !row.uri || !row.target?.entry) return;
  const suffix = ' · ' + row.target.entry;
  const index = row.detail.lastIndexOf(suffix);
  if (index <= 0) return;
  const name = row.detail.slice(0, index);
  try { return name !== path.basename(fileURLToPath(row.uri)) ? noticeLabel(name) : undefined; }
  catch { return; }
}

/** Shared by summary, unread previews, desktop alerts, pages and details of one account session. */
export class RunNoticePresenter {
  private readonly cache = new Map<string, { expires: number; value: Promise<RunPresentation & { assistant?: AssistantLocation }> }>();
  constructor(private readonly worker: string, private readonly storage: string, private readonly language: string,
    private readonly lifetime: AbortSignal, private readonly recent?: () => RecentProject[]) {}

  private assistantLocation(row: LocalNotice, scope: string | undefined) {
    const target = row.target;
    if (target?.ref !== DEVELOPER_ASSISTANT_PROJECT_ID || !target.session || !target.entry || !row.uri ||
        !scope || !/^workspaces\/[a-f0-9]{64}$/.test(scope)) return;
    try {
      const root = localProjectDirectory(this.storage, target.ref);
      // An imported project cannot claim the built-in assistant by copying its ID.
      const relative = path.relative(root, fileURLToPath(row.uri)).split(path.sep).join('/');
      if (!/^builds\/[a-f0-9]{24}\/project$/.test(relative)) return;
      const saved = target.labels?.assistant;
      // Old records have only a scope hash. Never guess from a label, title or active window.
      const folders = saved ? [saved.folder] : this.recent?.().filter(p => p.kind === 'folder').map(p => p.uri) ?? [];
      for (const uri of folders) {
        if (!uri.startsWith('file:///')) continue;
        const workdir = fileURLToPath(uri);
        const entry = localEntryDirectory(this.storage, target.ref, target.entry, { workdir });
        if (path.relative(root, entry).split(path.sep).slice(0, -2).join('/') === scope) {
          return { folder: pathToFileURL(workdir).href, workspace: saved?.workspace };
        }
      }
    } catch { /* Missing history must not prevent displaying other notifications. */ }
    return { folder: '' };
  }

  async present(rows: LocalNotice[]) {
    const runs = rows.filter(row => row.target?.type === 'run');
    if (!runs.length) return;
    const now = Date.now();
    const key = (row: LocalNotice) => row.id + ':' + row.version;
    const missing = new Map<string, LocalNotice>();
    for (const row of runs) {
      if ((this.cache.get(key(row))?.expires ?? 0) <= now) missing.set(key(row), row);
    }
    if (missing.size) {
      const batch = readBatch(this.worker, this.storage, this.language, [...missing.values()], this.lifetime)
        .catch((): RunPresentation[] => []);
      let index = 0;
      for (const [id, row] of missing) {
        const position = index++;
        const entry = { expires: now + 300_000, value: batch.then(values => {
          const result = values[position];
          // A completion can arrive just before history is committed.
          if (!result?.title && !row.target?.labels?.schedule && now - row.time < 30_000) entry.expires = now + 3000;
          else if (!result) entry.expires = now + 30_000;
          if (this.lifetime.aborted) return {};
          return { ...result, assistant: this.assistantLocation(row, row.target?.labels?.scope ?? result?.scope) };
        }) };
        this.cache.set(id, entry);
      }
    }
    const pending = runs.map(row => this.cache.get(key(row))!.value);
    while (this.cache.size > 256) this.cache.delete(this.cache.keys().next().value!);
    const values = await Promise.all(pending);
    this.lifetime.throwIfAborted();
    runs.forEach((row, index) => {
      const { labels, ...target } = row.target!;
      const { project, title, entry, avatarUrl, assistant, turnId } = values[index];
      if (turnId) row.turnId = turnId;
      if (labels?.instanceUri && labels.scope.startsWith('instances/')) row.uri = labels.instanceUri;
      if (assistant) row.assistant = assistant;
      const folder = row.assistant?.folder && path.basename(fileURLToPath(row.assistant.folder));
      const name = labels?.scope?.startsWith('instances/') ? labels.project ?? project : project ?? labels?.project;
      const task = labels?.schedule ?? previousSchedule(row) ?? title ?? entry ?? labels?.entry ?? name;
      const latest = row.latestRun && (this.language.startsWith('zh') ? '查看最近一次运行' : 'View the latest run');
      const status = row.title;
      row.detail = [name !== task && name, row.assistant && 'IDE', folder, task && row.title, latest].filter(Boolean).join(' · ');
      if (task) row.title = task;
      if (row.projectGroup) {
        let directory: string | undefined;
        try { if (row.uri) directory = path.basename(fileURLToPath(row.uri)); }
        catch { /* The status can still be displayed when a legacy path is unavailable. */ }
        row.title = name ?? directory ?? status;
        row.detail = [folder, task !== row.title && task, status].filter(Boolean).join(' · ');
      }
      if (avatarUrl) row.avatarUrl = avatarUrl;
      row.target = target;
      delete row.latestRun;
    });
  }
}
