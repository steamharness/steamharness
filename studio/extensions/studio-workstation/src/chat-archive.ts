import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { sqliteFilename } from '@steamharness/project-manifest/filesystem';
import type { ChatSummary } from './bot-chat-history';

export type ArchiveKind = 'bot' | 'workflow';
export const archiveKind = (group: string): ArchiveKind => group.startsWith('["workflow",') ? 'workflow' : 'bot';
const policyId = (kind: ArchiveKind) => kind === 'workflow' ? 2 : 1;
export interface ArchivePolicy { keep: number; purge: number }
export interface ArchivedChat { groupId: string; id: string; name: string; title: string; archived: number; updated: number; revision: number }

export const validCount = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 100000;
export function canArchive(chat: ChatSummary): boolean {
  return !chat.im && !chat.protected && !['waiting', 'running', 'background'].includes(chat.status ?? '');
}

/** Per-account index. Archiving never edits project history. Policy 1 belongs to existing Bot installations. */
export class ChatArchive {
  private readonly db: DatabaseSync;
  constructor(root: string) {
    const db = this.db = new DatabaseSync(sqliteFilename(path.join(root, 'studio-chat-archive.sqlite')), { timeout: 250 });
    db.exec(`CREATE TABLE IF NOT EXISTS policy (id INTEGER PRIMARY KEY, keep INTEGER NOT NULL, purge INTEGER NOT NULL);
      INSERT OR IGNORE INTO policy VALUES(1,30,0),(2,30,0);
      CREATE TABLE IF NOT EXISTS chats (
        groupId TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, title TEXT NOT NULL,
        archived INTEGER NOT NULL, restored INTEGER NOT NULL, updated INTEGER NOT NULL, revision INTEGER NOT NULL,
        PRIMARY KEY(groupId,id));
      CREATE INDEX IF NOT EXISTS archive_order ON chats(groupId, archived DESC);`);
  }

  close() { this.db.close(); }

  policy(kind: ArchiveKind = 'bot'): ArchivePolicy {
    const { keep, purge } = this.db.prepare('SELECT keep, purge FROM policy WHERE id=?').get(policyId(kind))!;
    return { keep: validCount(keep) ? keep : 30, purge: validCount(purge) ? purge : 0 };
  }

  configure(policy: ArchivePolicy, kind: ArchiveKind = 'bot') {
    if (!validCount(policy.keep) || !validCount(policy.purge)) throw new RangeError('Invalid retention count');
    this.db.prepare('UPDATE policy SET keep=?,purge=? WHERE id=?').run(policy.keep, policy.purge, policyId(kind));
  }

  list(): ArchivedChat[] {
    return this.db.prepare('SELECT * FROM chats WHERE archived>0 ORDER BY archived DESC,updated DESC,id').all() as unknown as ArchivedChat[];
  }

  restore(group: string, id: string) {
    return this.db.prepare('UPDATE chats SET restored=?, archived=0 WHERE groupId=? AND id=? AND archived>0')
      .run(Date.now(), group, id).changes === 1;
  }

  /** Only host-verified scalar records can enter retention. A fresh message restores a chat automatically. */
  apply(group: string, name: string, chats: ChatSummary[], requested?: ReadonlySet<string>, protectedIds?: ReadonlySet<string>) {
    const db = this.db;
    const kind = archiveKind(group);
    const { keep, purge } = this.policy(kind);
    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      const previous = db.prepare('SELECT * FROM chats WHERE groupId=?').all(group) as unknown as (ArchivedChat & {restored:number})[];
      const records = new Map(previous.map(row => [row.id, row]));
      const store = db.prepare('INSERT OR REPLACE INTO chats VALUES(?,?,?,?,?,?,?,?)');
      const drop = db.prepare('DELETE FROM chats WHERE groupId=? AND id=?');
      const seen = new Set(chats.map(chat => chat.id));
      for (const row of previous) if (!seen.has(row.id)) drop.run(group, row.id);
      const time = (chat: ChatSummary) => Math.max(chat.updatedAt, records.get(chat.id)?.restored ?? 0);
      const ordered = [...chats].sort((a,b) => time(b) - time(a) || a.id.localeCompare(b.id));
      const visible: ChatSummary[] = [];
      let count = 0;
      const archivedIds: string[] = [];
      for (const chat of ordered) {
        const row = records.get(chat.id);
        const safe = canArchive(chat);
        if (row?.archived && safe && chat.updatedAt <= row.updated && (kind !== 'workflow' || row.revision === (chat.revision ?? 0))) continue;
        if (row?.archived) drop.run(group, chat.id);
        const manual = requested?.has(chat.id);
        const excess = keep > 0 && safe && !chat.pinnedAt && !manual && ++count > keep;
        if (safe && (manual || (excess && !protectedIds?.has(chat.id)))) {
          store.run(group, chat.id, name, chat.title, now, 0, chat.updatedAt, chat.revision ?? 0);
          if (manual) archivedIds.push(chat.id);
        } else {
          visible.push(row?.restored ? { ...chat, updatedAt: time(chat) } : chat);
        }
      }
      const expired = purge > 0 ? db.prepare('SELECT * FROM chats WHERE groupId=? AND archived>0 ORDER BY archived DESC,updated DESC,id LIMIT -1 OFFSET ?')
        .all(group, purge) as unknown as ArchivedChat[] : [];
      db.exec('COMMIT');
      return { visible: visible.sort((a,b) => (kind === 'workflow' ? 0 : b.pinnedAt-a.pinnedAt) || b.updatedAt-a.updatedAt), changed: archivedIds.length, archivedIds, expired };
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  stillExpired(row: ArchivedChat): boolean {
    const { purge } = this.policy(archiveKind(row.groupId));
    if (!purge) return false;
    return !!this.db.prepare(`SELECT 1 FROM (SELECT * FROM chats WHERE groupId=? AND archived>0
      ORDER BY archived DESC,updated DESC,id LIMIT -1 OFFSET ?) WHERE id=? AND archived=? AND revision=?`)
      .get(row.groupId, purge, row.id, row.archived, row.revision);
  }

  /** Serialize the final policy check and tombstone against restore/disable in other Studio windows. */
  async deleteIfExpired(row: ArchivedChat, remove: () => Promise<void>): Promise<boolean> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const expired = this.stillExpired(row);
      if (expired) {
        await remove();
        this.db.prepare('DELETE FROM chats WHERE groupId=? AND id=? AND archived=? AND revision=?')
          .run(row.groupId, row.id, row.archived, row.revision);
      }
      this.db.exec('COMMIT');
      return expired;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
}
