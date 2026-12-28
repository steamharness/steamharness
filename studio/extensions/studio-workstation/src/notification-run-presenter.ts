import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { noticeLabel, type LocalNotice } from './notification-store';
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
  private readonly cache = new Map<string, { expires: number; value: Promise<RunPresentation> }>();
  constructor(private readonly worker: string, private readonly storage: string, private readonly language: string,
    private readonly lifetime: AbortSignal) {}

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
          return result ?? {};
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
      const { project, title, entry, avatarUrl } = values[index];
      const name = labels?.scope?.startsWith('instances/') ? labels.project ?? project : project ?? labels?.project;
      const task = labels?.schedule ?? previousSchedule(row) ?? title ?? entry ?? labels?.entry ?? name;
      const latest = row.latestRun && (this.language.startsWith('zh') ? '查看最近一次运行' : 'View the latest run');
      row.detail = [name !== task && name, task && row.title, latest].filter(Boolean).join(' · ');
      if (task) row.title = task;
      if (avatarUrl) row.avatarUrl = avatarUrl;
      row.target = target;
      delete row.latestRun;
    });
  }
}
