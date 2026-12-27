import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { sqliteFilename } from '@steamharness/project-manifest/filesystem';
import { newUnreadTotal, type Unread, type UnreadSample } from './im-inbox.ts';

/** Serialize notification claims across local extension hosts in the same Studio profile. */
export async function reconcileImNotifications({ directory, key, sample, current, deliver }: {
  directory: string;
  key: string;
  sample: UnreadSample;
  current(): boolean;
  deliver(count: number, changed: boolean): Promise<boolean>;
}): Promise<void> {
  const { DatabaseSync } = await import('node:sqlite');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!current()) return;
  const db = new DatabaseSync(sqliteFilename(path.join(directory, 'im-chat-observations.sqlite')));
  try {
    db.exec('PRAGMA busy_timeout = 50; BEGIN IMMEDIATE');
    db.exec('CREATE TABLE IF NOT EXISTS unread (account TEXT PRIMARY KEY, observed INTEGER NOT NULL, data TEXT NOT NULL)');
    db.exec('CREATE TABLE IF NOT EXISTS alert_times (account TEXT PRIMARY KEY, posted INTEGER NOT NULL)');
    const saved = db.prepare('SELECT observed, data FROM unread WHERE account = ?').get(key);
    if (saved && Number(saved.observed) > sample.at) return;
    const previous: Unread = saved ? JSON.parse(String(saved.data)) : {};
    const count = newUnreadTotal(previous, sample.unread);
    const keys = Object.keys(sample.unread).sort();
    // The history endpoint includes a limited message tail. Do not forget a watermark on a self send or recall.
    const next = Object.fromEntries(keys.map(id => {
      const row = sample.unread[id]!;
      const old = previous[id]?.latest;
      const latest = old && (!row.latest || old.time > row.latest.time) ? old : row.latest;
      return [id, { count: row.count, ...(latest ? { latest } : {}) }];
    }));
    const encoded = JSON.stringify(next);
    // Record every unread watermark, including muted messages. Reopening a second window or
    // polling the same conversation must not replay a burst when the cooldown expires.
    const last = db.prepare('SELECT posted FROM alert_times WHERE account=?').get(key);
    const recent = last && sample.at >= Number(last.posted) && sample.at - Number(last.posted) < 30_000;
    if (!count || !recent) {
      if (!await deliver(count, encoded !== saved?.data) || !current()) return;
      if (count) db.prepare('INSERT OR REPLACE INTO alert_times VALUES (?,?)').run(key, sample.at);
      else if (!keys.length) db.prepare('DELETE FROM alert_times WHERE account=?').run(key);
    }
    if (!current()) return;
    db.prepare('INSERT OR REPLACE INTO unread (account, observed, data) VALUES (?, ?, ?)').run(key, sample.at, encoded);
    db.exec('COMMIT');
  } catch (error) {
    // Another window can briefly hold the claim while posting to the workbench.
    // Closing a connection rolls back an unfinished transaction automatically.
    if (typeof error !== 'object' || !error || !('errcode' in error) || error.errcode !== 5) throw error;
  } finally {
    db.close();
  }
}
