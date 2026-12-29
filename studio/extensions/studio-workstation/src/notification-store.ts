import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sqliteFilename } from '@steamharness/project-manifest/filesystem';
import { localEntryDirectory, localProjectDirectory } from '@steamharness/project-manifest/node';
import { isProjectEntryId, PROJECT_UUID_PATTERN } from '@steamharness/project-manifest';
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
  success: ['Run completed', '运行已完成'],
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
  assistant?: AssistantLocation; turnId?: string; projectGroup?: true;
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
const groupId = "CASE WHEN project IS NULL THEN id WHEN archived=1 THEN project || '-archived' ELSE project END";
const pending = 'topic IS NOT NULL AND resolved=0';
const projectSchema = `
  ALTER TABLE inbox ADD COLUMN project TEXT;
  CREATE INDEX project_history ON inbox(project,created DESC,revision DESC) WHERE project IS NOT NULL;
  CREATE TABLE project_foreground(lease TEXT PRIMARY KEY,project TEXT NOT NULL,expires INTEGER NOT NULL);
  CREATE INDEX foreground_expiry ON project_foreground(project,expires);
`;
// Aggregate small indexed values first. Only the latest row in each project needs its
// title, target and history metadata, even if the project has thousands of runs.
const feedSchema = `
  CREATE INDEX IF NOT EXISTS project_feed ON inbox(archived,project,created DESC,revision DESC,seen,(${pending})) WHERE project IS NOT NULL;
  CREATE INDEX IF NOT EXISTS active_notices ON inbox(project,alerted) WHERE archived=0 AND seen=0;
  CREATE INDEX IF NOT EXISTS ungrouped_feed ON inbox(archived,created DESC,id DESC) WHERE project IS NULL;
  DROP VIEW IF EXISTS inbox_feed;
  CREATE VIEW inbox_feed AS
    SELECT ${fields}, id AS notice_id, 1 AS position, seen AS notice_seen,
      (${pending}) AS notice_pending, revision AS notice_revision
    FROM inbox WHERE project IS NULL
    UNION ALL
    SELECT inbox.*, (SELECT total FROM inbox_groups WHERE notice=inbox.id),
      CASE WHEN g.archived=1 THEN g.project || '-archived' ELSE g.project END, 1,
      g.notice_seen, g.notice_pending, g.notice_revision
    FROM (
      SELECT archived,project,min(seen) AS notice_seen,max(${pending}) AS notice_pending,max(revision) AS notice_revision
      FROM inbox WHERE project IS NOT NULL GROUP BY archived,project
    -- Keep groups on the outer side. A filter on notice_seen can otherwise probe
    -- every project group for every run, including those outside the visible page.
    ) g CROSS JOIN inbox ON inbox.rowid=(
      SELECT head.rowid FROM inbox head WHERE head.project=g.project AND head.archived=g.archived
      ORDER BY head.created DESC,head.revision DESC LIMIT 1
    );
`;
const projectIdPattern = /^(local-project-[a-f0-9]{64})(-archived)?$/;

export function runProjectNoticeId(ref: string, uri: string, scope = ''): string {
  const location = process.platform === 'win32' ? uri.toLowerCase() : uri;
  return 'local-project-' + createHash('sha256').update(JSON.stringify([ref, location, scope])).digest('hex');
}

export function runNoticeScope(storage: string, project: string, entry: string, scope?: { instanceId: string } | { workdir: string }): string {
  if (!scope || !PROJECT_UUID_PATTERN.test(project) || !isProjectEntryId(entry)) return '';
  return path.relative(localProjectDirectory(storage, project), localEntryDirectory(storage, project, entry, scope))
    .split(path.sep).slice(0, -2).join('/');
}

function runProject(target: LocalTarget | undefined, uri: string | undefined): string | undefined {
  if (target?.type === 'run' && target.ref && uri) return runProjectNoticeId(target.ref, uri, target.labels?.scope);
}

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
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='project_feed'").get()) {
        db.exec('BEGIN IMMEDIATE');
        db.exec(schema);
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='inbox_feed'").get()) {
          db.exec(projectSchema);
          const setProject = db.prepare('UPDATE inbox SET project=? WHERE id=?');
          for (const row of db.prepare("SELECT id,target,uri FROM inbox WHERE uri IS NOT NULL AND json_extract(target,'$.type')='run'").iterate()) {
            const project = runProject(JSON.parse(String(row.target)), String(row.uri));
            if (project) setProject.run(project, row.id);
          }
          this.bump(db);
        }
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='project_feed'").get()) db.exec(feedSchema);
        db.exec('COMMIT');
      }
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
  private feedNotice(r: Row): LocalNotice {
    const row = this.notice(r);
    if (!r.project) return row;
    return { ...row, id: String(r.notice_id), read: !!r.notice_seen, version: Number(r.notice_revision),
      task: r.notice_pending ? 'open' : row.task, projectGroup: true };
  }
  setForeground(project: string, lease: string, active: boolean, now = Date.now()) {
    this.use(true, db => {
      db.prepare('DELETE FROM project_foreground WHERE expires<=?').run(now);
      if (active) db.prepare('INSERT OR REPLACE INTO project_foreground VALUES(?,?,?)').run(lease, project, now + 15_000);
      else db.prepare('DELETE FROM project_foreground WHERE lease=?').run(lease);
    });
  }
  add(event: LocalEvent, now = Date.now()) {
    return this.use(true, (db) => {
      const project = runProject(event.target, event.uri);
      const seen = project && db.prepare('SELECT 1 FROM project_foreground WHERE project=? AND expires>?').get(project, now);
      // The scheduler already has one history entry per missed occurrence. Keep its reminder batched.
      const bucket = !seen && !event.topic && event.group && (!project || event.kind === 'missed')
        ? JSON.stringify([event.kind, event.group]) : undefined;
      const quantity = event.quantity ?? 1;
      // Older batches retained the keys of runs whose individual rows are unavailable.
      if (db.prepare('SELECT 1 FROM inbox_group_keys WHERE dedup=?').get(event.key)) return;
      if (bucket) {
        if (db.prepare('SELECT 1 FROM inbox WHERE dedup=?').get(event.key)) return;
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
          `INSERT OR IGNORE INTO inbox(id,dedup,kind,detail,created,revision,topic,target,uri,project,seen)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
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
          project ?? null,
          Number(!!seen),
        );
      if (!result.changes) return;
      if (bucket || quantity > 1)
        db.prepare('INSERT INTO inbox_groups(notice,bucket,started,total) VALUES(?,?,?,?)').run(
          id,
          bucket ?? id,
          now,
          quantity,
        );
      this.bump(db);
      return id;
    });
  }
  resolve(topic: string) {
    this.use(true, (db) => {
      if (db.prepare('UPDATE inbox SET resolved=1,seen=1,revision=? WHERE topic=? AND resolved=0').run(this.value(db) + 1, topic).changes)
        this.bump(db);
    });
  }
  get(id: string) {
    return this.use(false, (db) => {
      if (projectIdPattern.test(id)) {
        const row = db.prepare('SELECT * FROM inbox_feed WHERE position=1 AND notice_id=?').get(id);
        return row && this.feedNotice(row);
      }
      const row = db.prepare(`SELECT ${fields} FROM inbox WHERE id=?`).get(id);
      return row ? this.notice(row) : undefined;
    });
  }
  history(id: string, before?: string): { items: LocalNotice[]; next?: string } {
    const match = projectIdPattern.exec(id);
    if (!match) return { items: [] };
    return this.use(false, db => {
      const [time, revision] = cursor(before);
      const rows = db.prepare(`SELECT ${fields} FROM inbox WHERE project=? AND (?=0 OR archived=1)
        AND (created,revision)<(?,?) ORDER BY created DESC,revision DESC LIMIT 26`)
        .all(match[1], Number(!!match[2]), time, Number(revision));
      const items = rows.slice(0, 25).map(row => this.notice(row));
      const last = items.at(-1);
      return { items, next: rows.length > items.length && last ? position(last, String(last.version)) : undefined };
    });
  }
  private readSummary(db: DatabaseSync, version: number): Summary {
    const latest = db.prepare('SELECT * FROM inbox_feed WHERE archived=0 ORDER BY created DESC,notice_id DESC LIMIT 1').get();
    const unread = Number(db.prepare('SELECT count(DISTINCT coalesce(project,id)) n FROM inbox WHERE seen=0 AND archived=0').get()?.n);
    return { version, unread, counts: { library: unread }, latest: latest && this.feedNotice(latest) };
  }
  summary(): Summary {
    return this.use(false, db => this.readSummary(db, this.value(db)));
  }

  private cachedPreview?: { summary: Summary; items: LocalNotice[] };

  /** One consistent snapshot per revision across all writers. Presentation only mutates copies. */
  preview() {
    return this.use(false, db => {
      const version = this.value(db);
      if (this.cachedPreview?.summary.version !== version) {
        const summary = this.readSummary(db, version);
        const items = summary.unread ? db.prepare(
          'SELECT * FROM inbox_feed WHERE archived=0 AND notice_seen=0 ORDER BY created DESC,notice_id DESC LIMIT 12',
        ).all().map(row => this.feedNotice(row)) : [];
        this.cachedPreview = { summary, items };
      }
      const { summary, items } = this.cachedPreview;
      return {
        summary: { ...summary, latest: summary.latest && { ...summary.latest } },
        items: items.map(row => ({ ...row })),
      };
    });
  }
  page(query: NotificationQuery = {}): Page {
    return this.use(false, (db) => {
      const limit = Math.min(100, Math.max(1, query.limit ?? 40));
      const args: SQLInputValue[] = [Number(query.filter === 'archived')];
      const where = ['position=1', 'archived=?'];
      if (query.filter === 'unread') where.push('notice_seen=0');
      if (query.filter === 'pending') where.push('notice_pending=1');
      if (query.category && query.category !== 'library') where.push('0');
      const q = query.q?.trim().toLowerCase();
      if (q) {
        const kinds = Object.entries(titles)
          .filter(([, copy]) => copy.some((text) => text.toLowerCase().includes(q)))
          .map(([id]) => id);
        where.push(`EXISTS (SELECT 1 FROM inbox h WHERE (h.id=f.id OR (h.project=f.project AND h.archived=f.archived))
          AND (instr(lower(h.detail),?)>0 OR h.kind IN (SELECT value FROM json_each(?))))`);
        args.push(q, JSON.stringify(kinds));
      }
      if (query.before) {
        where.push('(created,notice_id)<(?,?)');
        args.push(...cursor(query.before));
      }
      const rows = db
        .prepare(`SELECT * FROM inbox_feed f WHERE ${where.join(' AND ')} ORDER BY created DESC,notice_id DESC LIMIT ?`)
        .all(...args, limit + 1);
      const items = rows.slice(0, limit).map((r) => this.feedNotice(r));
      const last = items.at(-1);
      return {
        items,
        version: this.value(db),
        next: rows.length > limit && last ? position(last) : undefined,
      };
    });
  }
  change(op: NotificationAction) {
    if ((op.category && op.category !== 'library') || (!op.ids?.length && op.through === undefined)) return 0;
    return this.use(true, (db) => {
      const set = op.action === 'read' ? 'seen=1' : op.action === 'archive' ? 'archived=1' : 'archived=0';
      const where =
        op.action === 'read'
          ? 'seen=0 AND archived=0'
          : op.action === 'archive'
            ? `seen=1 AND archived=0 AND (topic IS NULL OR resolved=1)
              AND (project IS NULL OR project NOT IN (SELECT project FROM inbox WHERE project IS NOT NULL AND archived=0 AND (seen=0 OR (${pending}))))`
            : 'archived=1';
      const changed = db
        .prepare(
          `UPDATE inbox SET ${set} WHERE ${where} AND revision<=?
        AND (? IS NULL OR id IN (SELECT value FROM json_each(?)) OR ${groupId} IN (SELECT value FROM json_each(?)))`,
        )
        .run(op.through ?? this.value(db), op.ids ? 1 : null, JSON.stringify(op.ids ?? []), JSON.stringify(op.ids ?? [])).changes;
      if (changed) this.bump(db);
      return Number(changed);
    });
  }
  unreadIds(ids: string[]): Set<string> {
    return this.use(false, (db) => {
      const rows = db.prepare(
        `SELECT DISTINCT ${groupId} AS id FROM inbox WHERE ${groupId} IN (SELECT value FROM json_each(?)) AND seen=0 AND archived=0`,
      ).all(JSON.stringify(ids));
      return new Set(rows.map((row) => String(row.id)));
    });
  }
  claim(now = Date.now()) {
    return this.use(true, (db) => {
      const blocked = new Set(db.prepare('SELECT DISTINCT project FROM inbox WHERE project IS NOT NULL AND alerted=1 AND seen=0 AND archived=0')
        .all().map(row => row.project));
      const rows = db
        .prepare(
          `UPDATE inbox SET alerted=1 WHERE alerted=0 AND seen=0 AND archived=0 AND created>=?
            AND (project IS NULL OR kind IN (SELECT value FROM json_each(?))) RETURNING ${fields}`,
        )
        .all(now - 120_000, JSON.stringify([...important]));
      const notices: LocalNotice[] = [];
      for (const row of rows.sort((a, b) => Number(b.created) - Number(a.created) || Number(b.revision) - Number(a.revision))) {
        if (row.project) {
          // Prefer an actionable result for the alert even if a newer informational run is in the feed.
          if (blocked.has(row.project) || !important.has(row.kind as LocalKind)) continue;
          blocked.add(row.project);
          notices.push({ ...this.notice(row), id: String(row.project), projectGroup: true });
        } else notices.push(this.notice(row));
      }
      return notices;
    });
  }
}

function position(notice: LocalNotice, id = notice.id): string {
  return new Date(notice.time).toISOString() + '_' + id;
}

function cursor(before: string | undefined): [number, string] {
  if (!before) return [Number.MAX_SAFE_INTEGER, ''];
  const [date, id] = before.split('_');
  const time = Date.parse(date);
  return id && Number.isFinite(time) ? [time, id] : [0, ''];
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
  if (status === 'running') return;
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
          this.source,
        );
      } catch {
        /* Never block child process cleanup. */
      }
    }
    this.running.clear();
  }
}
