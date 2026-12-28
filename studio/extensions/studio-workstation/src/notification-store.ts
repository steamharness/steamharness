import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sqliteFilename } from '@steamharness/project-manifest/filesystem';
import type {
  Notice,
  NotificationQuery,
  NotificationAction,
  Page,
  Summary,
  Destination,
} from '../../../../shared/notifications/index';

export const titles = {
  waiting_for_input: ['Input required', '等待输入'],
  success: ['Background task completed', '后台任务已完成'],
  failed: ['Run failed', '运行失败'],
  interrupted: ['Run interrupted', '运行中断'],
  timed_out: ['Run timed out', '运行超时'],
  aborted: ['Run stopped', '运行已停止'],
  missed: ['Scheduled run missed', '错过定时任务'],
  schedule: ['Scheduled task completed', '定时任务已完成'],
  permission: ['Project authorization required', '项目请求授权'],
  update: ['Project update available', '有可用的项目更新'],
  download: ['Download completed', '下载完成'],
  install: ['Installation completed', '安装完成'],
  installed: ['Update installed', '更新完成'],
  transferFailed: ['Download or installation failed', '下载或安装失败'],
  cancelled: ['Download cancelled', '下载已取消'],
} as const;

export type LocalKind = keyof typeof titles;
/** Host-owned labels and history scope. Never accept a storage path or display text from a run frame. */
export interface AssistantLocation {
  folder: string;
  workspace?: string;
}
export interface RunSource {
  assistant?: AssistantLocation;
  instanceUri?: string;
  project: string;
  entries: { entryId: string; name: string }[];
  scope: string;
}
interface RunLabels {
  assistant?: AssistantLocation;
  instanceUri?: string;
  project?: string;
  entry?: string;
  schedule?: string;
  scope: string;
}
type LocalTarget = Destination & { labels?: RunLabels };
export interface LocalEvent {
  key: string;
  kind: LocalKind;
  detail: string;
  target?: LocalTarget;
  topic?: string;
  uri?: string;
  // Set only by the host. Distinct approvals and unrelated runs are never merged.
  group?: string;
  quantity?: number;
}
export type LocalNotice = Notice & {
  uri?: string; target?: LocalTarget; avatarUrl?: string; latestRun?: boolean;
  assistant?: AssistantLocation; turnId?: string;
};
type Row = Record<string, unknown>;
const important = new Set<LocalKind>([
  'waiting_for_input',
  'failed',
  'interrupted',
  'timed_out',
  'permission',
  'transferFailed',
  'missed',
]);
const schema = `
  CREATE TABLE IF NOT EXISTS sequence(id INTEGER PRIMARY KEY CHECK(id=1),value INTEGER NOT NULL);
  INSERT OR IGNORE INTO sequence VALUES(1,0);
  CREATE TABLE IF NOT EXISTS inbox(
    id TEXT PRIMARY KEY,dedup TEXT NOT NULL UNIQUE,kind TEXT NOT NULL,detail TEXT NOT NULL,
    created INTEGER NOT NULL,revision INTEGER NOT NULL,topic TEXT,target TEXT,uri TEXT,
    seen INTEGER DEFAULT 0,archived INTEGER DEFAULT 0,resolved INTEGER DEFAULT 0,alerted INTEGER DEFAULT 0);
  CREATE INDEX IF NOT EXISTS recent_notices ON inbox(archived,created DESC,id DESC);
  CREATE UNIQUE INDEX IF NOT EXISTS open_notice ON inbox(topic) WHERE topic IS NOT NULL AND resolved=0;
  CREATE TABLE IF NOT EXISTS inbox_groups(notice TEXT PRIMARY KEY REFERENCES inbox(id),bucket TEXT NOT NULL,
    started INTEGER NOT NULL,total INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS inbox_group_lookup ON inbox_groups(bucket,started DESC);
  CREATE TABLE IF NOT EXISTS inbox_group_keys(dedup TEXT PRIMARY KEY);
`;
const fields = '*, (SELECT total FROM inbox_groups WHERE notice=inbox.id) AS quantity';

/** All writable state is owned by the current host workspace. No project-supplied paths are opened here. */
export class LocalNotifications {
  constructor(
    readonly directory: string,
    readonly zh = false,
  ) {}
  private use<T>(write: boolean, run: (db: DatabaseSync) => T) {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const folder = lstatSync(this.directory);
    if (!folder.isDirectory() || (process.getuid && folder.uid !== process.getuid()))
      throw new Error('Unsafe notification directory');
    const file = path.join(this.directory, 'notifications.sqlite');
    const current = lstatSync(file, { throwIfNoEntry: false });
    if (current && !current.isFile()) throw new Error('Unsafe notification file');
    const db = new DatabaseSync(sqliteFilename(file), { timeout: 500 });
    try {
      if (!current || !db.prepare("SELECT 1 FROM sqlite_master WHERE name='inbox_group_keys'").get()) db.exec(schema);
      db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
      const result = run(db);
      db.exec('COMMIT');
      return result;
    } finally {
      db.close();
    }
  }
  private value(db: DatabaseSync) {
    return Number(db.prepare('SELECT value FROM sequence WHERE id=1').get()?.value ?? 0);
  }
  private bump(db: DatabaseSync) {
    db.exec('UPDATE sequence SET value=value+1');
    return this.value(db);
  }
  private notice(r: Row): LocalNotice {
    const kind = r.kind as LocalKind;
    const quantity = Number(r.quantity);
    const target: LocalTarget | undefined = r.target ? JSON.parse(String(r.target)) : undefined;
    const latestRun = quantity > 1 && target?.type === 'run' && target.id;
    return {
      id: String(r.id),
      kind,
      level: important.has(kind) ? 'important' : 'info',
      category: 'library',
      origin: 'local',
      version: Number(r.revision),
      time: Number(r.created),
      title: titles[kind][this.zh ? 1 : 0] + (quantity > 1 ? ' × ' + quantity : ''),
      detail: String(r.detail) + (latestRun ? (this.zh ? ' · 查看最近一次运行' : ' · View the latest run') : ''),
      archived: !!r.archived,
      read: !!r.seen,
      ...(r.topic ? { task: r.resolved ? ('done' as const) : ('open' as const) } : {}),
      ...(r.uri ? { uri: String(r.uri) } : {}),
      ...(target ? { target } : {}),
      ...(latestRun ? { latestRun: true } : {}),
    };
  }
  add(event: LocalEvent, now = Date.now()) {
    return this.use(true, (db) => {
      const bucket = !event.topic && event.group ? JSON.stringify([event.kind, event.group]) : undefined;
      const quantity = event.quantity ?? 1;
      if (bucket) {
        // Preserve idempotency for every contributing event, even after its summary is read.
        if (
          db
            .prepare('SELECT 1 FROM inbox WHERE dedup=? UNION ALL SELECT 1 FROM inbox_group_keys WHERE dedup=?')
            .get(event.key, event.key)
        )
          return;
        const windowMs = event.kind === 'missed' ? 300_000 : 30_000;
        const previous = db
          .prepare(
            `SELECT i.id,i.detail FROM inbox_groups g JOIN inbox i ON i.id=g.notice
          WHERE g.bucket=? AND g.started BETWEEN ? AND ? AND i.seen=0 AND i.archived=0
          ORDER BY g.started DESC,i.revision DESC LIMIT 1`,
          )
          .get(bucket, now - windowMs, now);
        if (previous) {
          const id = String(previous.id);
          db.prepare('INSERT INTO inbox_group_keys(dedup) VALUES(?)').run(event.key);
          db.prepare('UPDATE inbox_groups SET total=total+? WHERE notice=?').run(quantity, id);
          const transfer = event.target?.type === 'download' || event.target?.type === 'update';
          const detail = transfer
            ? [...new Set([event.detail, ...String(previous.detail).split('\n')])].join('\n').slice(0, 1600)
            : event.detail.slice(0, 400);
          // A batch opens Downloads or the Library updates list. A run summary opens the newest run.
          const target = transfer ? { type: event.target?.type } : event.target;
          db.prepare('UPDATE inbox SET detail=?,created=?,revision=?,target=?,uri=? WHERE id=?').run(
            detail,
            now,
            this.bump(db),
            target ? JSON.stringify(target) : null,
            transfer ? null : (event.uri ?? null),
            id,
          );
          return id;
        }
      }
      const id = 'local-' + randomUUID();
      const result = db
        .prepare(
          `INSERT OR IGNORE INTO inbox(id,dedup,kind,detail,created,revision,topic,target,uri)
        VALUES(?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          event.key,
          event.kind,
          event.detail.slice(0, 400),
          now,
          this.value(db) + 1,
          event.topic ?? null,
          event.target ? JSON.stringify(event.target) : null,
          event.uri ?? null,
        );
      if (!result.changes) return;
      if (bucket)
        db.prepare('INSERT INTO inbox_groups(notice,bucket,started,total) VALUES(?,?,?,?)').run(
          id,
          bucket,
          now,
          quantity,
        );
      this.bump(db);
      return id;
    });
  }
  resolve(topic: string) {
    this.use(true, (db) => {
      if (db.prepare('UPDATE inbox SET resolved=1,seen=1 WHERE topic=? AND resolved=0').run(topic).changes)
        this.bump(db);
    });
  }
  get(id: string) {
    return this.use(false, (db) => {
      const row = db.prepare(`SELECT ${fields} FROM inbox WHERE id=?`).get(id);
      return row ? this.notice(row) : undefined;
    });
  }
  summary(): Summary {
    return this.use(false, (db) => {
      const latest = db
        .prepare(`SELECT ${fields} FROM inbox WHERE archived=0 ORDER BY created DESC,id DESC LIMIT 1`)
        .get();
      const unread = Number(db.prepare('SELECT count(*) n FROM inbox WHERE seen=0 AND archived=0').get()?.n);
      return { version: this.value(db), unread, counts: { library: unread }, latest: latest && this.notice(latest) };
    });
  }
  page(query: NotificationQuery = {}): Page {
    return this.use(false, (db) => {
      const limit = Math.min(100, Math.max(1, query.limit ?? 40));
      const args: SQLInputValue[] = [Number(query.filter === 'archived')];
      const where = ['archived=?'];
      if (query.filter === 'unread') where.push('seen=0');
      if (query.filter === 'pending') where.push('topic IS NOT NULL AND resolved=0');
      if (query.category && query.category !== 'library') where.push('0');
      const q = query.q?.trim().toLowerCase();
      if (q) {
        const kinds = Object.entries(titles)
          .filter(([, copy]) => copy.some((text) => text.toLowerCase().includes(q)))
          .map(([id]) => id);
        where.push('(instr(lower(detail),?)>0 OR kind IN (select value from json_each(?)))');
        args.push(q, JSON.stringify(kinds));
      }
      if (query.before) {
        const [date, id] = query.before.split('_');
        where.push('(created,id)<(?,?)');
        args.push(Date.parse(date), id);
      }
      const rows = db
        .prepare(`SELECT ${fields} FROM inbox WHERE ${where.join(' AND ')} ORDER BY created DESC,id DESC LIMIT ?`)
        .all(...args, limit + 1);
      const items = rows.slice(0, limit).map((r) => this.notice(r));
      const last = items.at(-1);
      return {
        items,
        version: this.value(db),
        next: rows.length > limit && last ? new Date(last.time).toISOString() + '_' + last.id : undefined,
      };
    });
  }
  change(op: NotificationAction) {
    if ((op.category && op.category !== 'library') || (!op.ids?.length && op.through === undefined)) return 0;
    return this.use(true, (db) => {
      const set = op.action === 'read' ? 'seen=1' : op.action === 'archive' ? 'archived=1' : 'archived=0';
      const where =
        op.action === 'read'
          ? 'seen=0'
          : op.action === 'archive'
            ? 'seen=1 AND archived=0 AND (topic IS NULL OR resolved=1)'
            : 'archived=1';
      const changed = db
        .prepare(
          `UPDATE inbox SET ${set} WHERE ${where} AND revision<=?
        AND (? IS NULL OR id IN (select value FROM json_each(?)))`,
        )
        .run(op.through ?? this.value(db), op.ids ? 1 : null, JSON.stringify(op.ids ?? [])).changes;
      if (changed) this.bump(db);
      return Number(changed);
    });
  }
  unreadIds(ids: string[]): Set<string> {
    return this.use(false, (db) => {
      const rows = db.prepare(
        'SELECT id FROM inbox WHERE id IN (SELECT value FROM json_each(?)) AND seen=0 AND archived=0',
      ).all(JSON.stringify(ids));
      return new Set(rows.map((row) => String(row.id)));
    });
  }
  claim(now = Date.now()) {
    return this.use(true, (db) => {
      const rows = db
        .prepare(
          `UPDATE inbox SET alerted=1 WHERE alerted=0 AND seen=0 AND archived=0 AND created>=? RETURNING ${fields}`,
        )
        .all(now - 120_000);
      return rows.map((r) => this.notice(r)).sort((a, b) => b.time - a.time);
    });
  }
}
export function noticeLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  return value.replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 160) || undefined;
}

export function recordRun(
  directory: string,
  projectId: string | undefined,
  projectDirectory: string,
  raw: Record<string, unknown>,
  background: boolean,
  source?: RunSource,
) {
  const { status, id, entryId, sessionId } = raw;
  const valid = (value: unknown): value is string => typeof value === 'string' && /^[\w.:-]{1,256}$/.test(value);
  if (
    !projectId ||
    raw.projectId !== projectId ||
    !valid(id) ||
    !valid(entryId) ||
    typeof status !== 'string' ||
    !['running', 'waiting_for_input', 'success', 'failed', 'aborted', 'timed_out', 'interrupted'].includes(status)
  )
    return;
  const store = new LocalNotifications(directory);
  const topic = JSON.stringify([projectId, projectDirectory, entryId, id, ...(source?.scope ? [source.scope] : [])]);
  const wait = status === 'waiting_for_input';
  if (!wait) store.resolve(topic);
  if (status === 'running' || (status === 'success' && !background)) return;
  const labels = source && {
    project: noticeLabel(source.project),
    entry: noticeLabel(source.entries.find(entry => entry.entryId === entryId)?.name),
    scope: source.scope,
    assistant: source.assistant,
    instanceUri: source.instanceUri,
  };
  store.add({
    kind: status as LocalKind,
    key: wait ? randomUUID() : topic + status,
    topic: wait ? topic : undefined,
    group: wait
      ? undefined
      : JSON.stringify([projectId, projectDirectory, entryId, valid(sessionId) ? sessionId : null, source?.scope]),
    detail: [...new Set([labels?.project, labels?.entry].filter(Boolean))].join(' · '),
    uri: pathToFileURL(projectDirectory).href,
    target: { type: 'run', ref: projectId, id, entry: entryId, session: valid(sessionId) ? sessionId : undefined, labels },
  });
}

/** Only the process that owns a run may report its unexpected termination. An editor detaching from
 * a shared host does not interrupt anything. Never retain an arbitrary stdout payload. */
export class ActiveRuns {
  private readonly running = new Map<string, { entryId: string; id: string; sessionId?: string }>();
  constructor(
    private readonly directory: string,
    private readonly projectId: string | undefined,
    private readonly projectDirectory: string,
    private readonly source?: RunSource,
  ) {}
  observe(frame: Record<string, unknown>) {
    const { id, entryId, sessionId, status } = frame;
    if (
      !this.projectId ||
      this.projectId !== frame.projectId ||
      typeof entryId !== 'string' ||
      typeof id !== 'string' ||
      !/^[\w.:-]{1,256}$/.test(id) ||
      !/^[\w.:-]{1,64}$/.test(entryId)
    )
      return;
    const key = entryId + '\n' + id;
    if (status === 'running') {
      if (this.running.size < 1000)
        this.running.set(key, {
          entryId,
          id,
          ...(typeof sessionId === 'string' && sessionId.length <= 256 ? { sessionId } : {}),
        });
    } else this.running.delete(key);
  }
  interrupted() {
    for (const row of this.running.values()) {
      try {
        recordRun(
          this.directory,
          this.projectId,
          this.projectDirectory,
          { ...row, projectId: this.projectId, status: 'interrupted' },
          true,
          this.source,
        );
      } catch {
        /* Never block child process cleanup. */
      }
    }
    this.running.clear();
  }
}
