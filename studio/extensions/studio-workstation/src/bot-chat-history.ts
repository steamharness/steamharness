import path from 'node:path';
import { lstat } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { localEntryDirectory } from '@steamharness/project-manifest/node';
import { readDatabase } from './project-usage-reader';
import { directoryKey, readEntryActivity } from './library-activity';
import { projectConversationId } from './workflow-webview';

export interface BotChatSource {
  uri: string; directory: string; workdir?: string; projectId: string; entryId: string; instanceId?: string;
  kind?: 'bot' | 'workflow';
}
export interface ChatSummary {
  protected?: boolean; revision?: number;
  id: string; title: string; updatedAt: number; pinnedAt: number; im: boolean;
  createdAt?: number; endedAt?: number; durationMs?: number; activeSince?: number; messageCount?: number;
  status?: 'waiting' | 'running' | 'background' | 'failed' | 'success' | 'aborted' | 'timed_out' | 'interrupted'; executingUri?: string;
  workdir?: string;
  gitWorktree?: true;
  worktreeName?: string;
}

const positiveTime = (value: unknown): number | undefined => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

const nonNegativeNumber = (value: unknown): number | undefined => {
  if (value === null || value === undefined || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

export function compareWorkbenchHistory(a: ChatSummary, b: ChatSummary): number {
  return b.pinnedAt - a.pinnedAt || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
}

export function chatHistoryKey(source: BotChatSource): string {
  return JSON.stringify([source.kind ?? 'bot', source.projectId, source.entryId, source.instanceId]);
}

export interface ChatSearchTarget { source: BotChatSource; sessions: { id: string; updatedAt: number }[] }
export interface ChatSearchHit { key: string; id: string; excerpt: string }

/** Read-only workers also inspect projects that have not opened the new runtime yet. */
export function conversationDraftSource(db: DatabaseSync): string {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='conversation_drafts'").get()
    ? 'conversation_drafts' : '(SELECT NULL AS key, NULL AS revision, NULL AS draft WHERE 0)';
}

// An empty edit clears the draft in the earlier checkpoint, including its attachments.
export const conversationHasDraft = `CASE WHEN d.key IS NOT NULL THEN
  (length(coalesce(json_extract(d.draft,'$.draft.text'),''))>0 OR coalesce(json_array_length(d.draft,'$.draft.attachments'),0)>0
    OR coalesce(json_array_length(d.draft,'$.draft.references'),0)>0 OR json_extract(d.draft,'$.draft.editingQueueId') IS NOT NULL)
  ELSE (length(coalesce(json_extract(record,'$.state.draft.text'),''))>0 OR coalesce(json_array_length(record,'$.state.draft.attachments'),0)>0
    OR coalesce(json_array_length(record,'$.state.draft.references'),0)>0 OR json_extract(record,'$.state.draft.editingQueueId') IS NOT NULL) END`;

/** Run only for an explicit query. Never search raw records, drafts, tool events or model diagnostics. */
export async function searchBotChats({ storage, targets, query }: { storage: string; targets: ChatSearchTarget[]; query: string }) {
  const needle = query.trim();
  const hits: (ChatSearchHit & { updatedAt: number })[] = [];
  if (!needle || needle.length > 256) return [];
  for (const { source, sessions } of targets) {
    if (!sessions.length || source.kind === 'workflow') continue;
    const { projectId, entryId, instanceId } = source;
    const root = localEntryDirectory(storage, projectId, entryId, instanceId ? { instanceId } : undefined);
    const key = chatHistoryKey(source);
    try {
      const matches = await readDatabase(storage, path.join(root, 'runtime', 'history.sqlite'), [], db => {
        const find = db.prepare(`SELECT json_extract(m.value, '$.value.content') AS body
          FROM history AS h, json_each(h.record, '$.messages') AS m
          WHERE h.kind='conversation' AND h.key=? AND h.deleted=0 AND json_valid(h.record) AND m.type='object'
            AND json_extract(m.value,'$.value.role') IN ('user','assistant')
            AND json_type(m.value,'$.value.content')='text' ORDER BY m.key DESC`);
        const result: typeof hits = [];
        const text = needle.toLowerCase();
        for (const { id, updatedAt } of sessions) {
          if (!projectConversationId(id)) continue;
          for (const { body } of find.iterate(id)) {
            if (typeof body !== 'string') continue;
            const offset = body.toLowerCase().indexOf(text);
            if (offset < 0) continue;
            const start = Math.max(0, offset - 42), end = offset + needle.length + 70;
            const excerpt = (start ? '…' : '') + body.slice(start, end).replace(/\s+/gu, ' ').trim() + (end < body.length ? '…' : '');
            result.push({ key, id, excerpt, updatedAt });
            break;
          }
          if (result.length >= 50) break;
        }
        return result;
      });
      hits.push(...matches);
      hits.sort((a, b) => b.updatedAt - a.updatedAt);
      hits.splice(50);
    } catch { /* One unavailable history must not hide matches in other projects. */ }
  }
  return hits.map(({ key, id, excerpt }) => ({ key, id, excerpt }));
}

/** Read each account/entry/instance once, including when several releases share it. */
export async function readBotChats({ storage, sources, previous }: { storage: string; sources: BotChatSource[]; previous?: Map<string, string> }) {
  const groups = new Map<string, BotChatSource[]>();
  for (const source of sources) {
    const key = chatHistoryKey(source);
    const group = groups.get(key) ?? [];
    group.push(source);
    groups.set(key, group);
  }
  return Promise.all([...groups].map(async ([key, copies]) => {
    const { projectId, entryId, instanceId } = copies[0];
    const workflow = copies[0].kind === 'workflow';
    const uris = copies.map(copy => copy.uri);
    const root = localEntryDirectory(storage, projectId, entryId, instanceId ? { instanceId } : undefined);
    try {
      const activity = await readEntryActivity(path.dirname(path.dirname(root)), projectId, entryId, Date.now());
      const latest = new Map<string, { at: number; id: string; uri?: string; waiting: boolean; running: boolean }>();
      for (const lease of activity) {
        const uri = instanceId || !lease.directory && copies.length === 1 ? uris[0]
          : copies.find(copy => directoryKey(copy.directory) === lease.directory)?.uri;
        for (const run of lease.runs) {
          const id = workflow ? run.id : run.sessionId;
          if (!id) continue;
          const previous = latest.get(run.id);
          if (previous && (previous.at > run.changedAt || previous.at === run.changedAt && !previous.running)) continue;
          latest.set(run.id, { id, at: run.changedAt, running: run.running, waiting: run.waiting, uri });
        }
      }
      const live = new Map<string, { uri?: string; waiting: boolean }>();
      for (const run of latest.values()) {
        if (run.waiting || run.running && !live.get(run.id)?.waiting) live.set(run.id, run);
      }
      const file = path.join(root, 'runtime', 'history.sqlite');
      const stamps = await Promise.all([file, file + '-wal', file + '-journal'].map(async filename => {
        const info = await lstat(filename, { bigint: true }).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        return info && `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}:${info.size}`;
      }));
      const revision = JSON.stringify([stamps, [...live].map(([id, run]) => [id, run.uri, run.waiting])]);
      if (previous?.get(key) === revision) return { key, uris, projectId, entryId, revision };
      // Project history can contain large traces, credentials and draft attachments.
      // Only scalar presentation fields leave this read-only worker.
      const sessions = await readDatabase<ChatSummary[]>(storage, file, [], db => {
        const worktrees = path.join(storage, 'git-worktrees', projectId);
        // Older journal headers contain only the workdir. Read checkout metadata
        // only for a candidate path, at the exact revision of its header.
        const legacyWorktree = !workflow && db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='conversation_bodies'").get()
          ? db.prepare(`SELECT json_extract(body,'$.state.gitWorktree.id') AS worktreeId,
              json_extract(body,'$.state.gitWorktree.branch') AS worktreeBranch,
              json_extract(body,'$.state.gitWorktree.source') AS worktreeSource
            FROM conversation_bodies WHERE key=? AND revision=? AND json_valid(body)
              AND json_extract(body,'$.state.workdir')=?`) : undefined;
        const rows = workflow ? db.prepare(`SELECT key, json_extract(record,'$.state.title') AS title,
          json_extract(record,'$.revision') AS revision, json_type(record,'$.state.submittingInput') AS submitting,
          json_extract(record,'$.state.pinnedAt') AS pinned, json_extract(record,'$.state.createdAt') AS created,
          json_extract(record,'$.state.updatedAt') AS updated,
          coalesce(json_extract(record,'$.state.durationMs'), json_extract(record,'$.state.report.durationMs')) AS durationMs,
          json_extract(record,'$.state.status') AS status, json_type(record,'$.state.pendingInput') AS pending
          FROM history WHERE kind='run' AND deleted=0 AND json_valid(record)`).all()
          : db.prepare(`SELECT h.key, json_extract(record,'$.state.title') AS title,
          coalesce(d.revision,json_extract(record,'$.revision')) AS revision, json_extract(record,'$.state.origin') AS origin,
          (${conversationHasDraft} OR coalesce(json_array_length(record,'$.queue'),0)>0
           OR coalesce(json_extract(record,'$.state.agent.backgroundCount'),0)>0 OR json_extract(record,'$.state.agentOwnerId') IS NOT NULL) AS protected, json_extract(record,'$.state.pinnedAt') AS pinned,
          json_extract(record,'$.state.updatedAt') AS updated, json_extract(record,'$.state.createdAt') AS created,
          json_extract(record,'$.messages[0].value.createdAt') AS firstMessageAt,
          json_extract(record,'$.messages[#-1].value.createdAt') AS lastMessageAt,
          json_extract(record,'$.messages[#-1].value.durationMs') AS lastDurationMs,
          json_array_length(record,'$.messages') AS messageCount,
          (SELECT SUM(json_extract(m.value,'$.value.durationMs')) FROM json_each(record,'$.messages') AS m
           WHERE json_type(m.value,'$.value.durationMs') IN ('integer','real') AND json_extract(m.value,'$.value.durationMs') >= 0) AS totalDurationMs,
          json_extract(record,'$.state.workdir') AS workdir, json_extract(record,'$.bodyRevision') AS bodyRevision,
          json_extract(record,'$.state.gitWorktree.id') AS worktreeId,
          json_extract(record,'$.state.gitWorktree.branch') AS worktreeBranch,
          json_extract(record,'$.state.gitWorktree.source') AS worktreeSource,
          json_extract(record,'$.messages[#-1].value.status') AS status,
          json_type(record,'$.messages[#-1].value.pendingInput') AS pending,
          json_extract(record,'$.state.agent.backgroundCount') AS background
          FROM history h LEFT JOIN ${conversationDraftSource(db)} d ON d.key=h.key
          WHERE kind='conversation' AND deleted=0 AND json_valid(record)`).all();
        return rows.flatMap<ChatSummary>(row => {
          if (!projectConversationId(row.key) || typeof row.title !== 'string') return [];
          const active = live.get(row.key);
          // A shared history can be executing in a copy that wasn't added to Bot chats.
          // Never reopen a live turn in a different runtime just because it is the only visible copy.
          if (active && !active.uri) return [];
          // Stored 'running' alone can be left over from a closed process. Only a live lease proves activity.
          const terminal = row.status === 'failed' || workflow && (row.status === 'success' || row.status === 'aborted'
            || row.status === 'timed_out' || row.status === 'interrupted') ? row.status : undefined;
          const status: ChatSummary['status'] = active?.waiting || row.pending === 'object' ? 'waiting'
            : active ? Number(row.background) > 0 ? 'background' : 'running'
            : terminal;
          const isRunning = status === 'running' || status === 'waiting' || status === 'background';
          const createdAt = positiveTime(row.created) ?? (workflow ? undefined : positiveTime(row.firstMessageAt));
          const updated = positiveTime(row.updated);
          const lastMessageAt = workflow ? undefined : positiveTime(row.lastMessageAt);
          const lastDurationMs = workflow ? undefined : nonNegativeNumber(row.lastDurationMs);
          const lastTurnEnd = lastMessageAt !== undefined ? lastMessageAt + (lastDurationMs ?? 0) : undefined;
          const explicitDuration = workflow ? nonNegativeNumber(row.durationMs) : nonNegativeNumber(row.totalDurationMs);
          let endedAt: number | undefined;
          if (!isRunning) {
            if (workflow) {
              const fromDuration = createdAt !== undefined && explicitDuration !== undefined ? createdAt + explicitDuration : undefined;
              if (updated !== undefined || fromDuration !== undefined) {
                endedAt = Math.max(updated ?? 0, fromDuration ?? 0);
              }
            } else if (lastTurnEnd !== undefined) {
              endedAt = Math.max(updated ?? 0, lastTurnEnd);
            } else if (updated !== undefined && (createdAt === undefined || updated > createdAt)) {
              endedAt = updated;
            }
            if (endedAt !== undefined && createdAt !== undefined && endedAt < createdAt) {
              endedAt = createdAt;
            }
          }
          const durationMs = explicitDuration !== undefined ? explicitDuration
            : !isRunning && createdAt !== undefined && endedAt !== undefined && endedAt >= createdAt ? endedAt - createdAt
            : undefined;
          const activeSince = isRunning
            ? (workflow ? createdAt ?? updated : lastMessageAt ?? updated ?? createdAt)
            : undefined;
          const messageCount = !workflow ? nonNegativeNumber(row.messageCount) : undefined;
          const boundWorkdir = instanceId && typeof copies[0].workdir === 'string' && path.isAbsolute(copies[0].workdir)
            ? copies[0].workdir : undefined;
          const storedWorkdir = typeof row.workdir === 'string' && path.isAbsolute(row.workdir) ? row.workdir : undefined;
          const checkoutId = storedWorkdir && path.relative(worktrees, storedWorkdir).split(path.sep)[0];
          let worktreeName: string | undefined;
          if (storedWorkdir && checkoutId && /^[a-f0-9]{8}-[a-f0-9]{3}$/.test(checkoutId)) {
            const meta = row.worktreeId == null && row.worktreeBranch == null && typeof row.bodyRevision === 'number'
              ? legacyWorktree?.get(row.key, row.bodyRevision, storedWorkdir) : row;
            const source = meta?.worktreeSource;
            // New worktrees can acquire a user-named branch at any time. Only
            // legacy records use the original generated branch as their key.
            const matches = meta?.worktreeId == null
              ? meta?.worktreeBranch === 'steamharness/' + checkoutId : meta.worktreeId === checkoutId;
            if (matches && typeof source === 'string' && path.isAbsolute(source)
              && (!instanceId || boundWorkdir && !path.relative(boundWorkdir, source))) {
              worktreeName = `${path.basename(source) || source} (${checkoutId})`;
            }
          }
          const workdir = worktreeName ? storedWorkdir : boundWorkdir ?? (instanceId ? undefined : storedWorkdir);
          // Workflow runs are individual executions ordered by start time so concurrent streaming logs
          // never reorder them; endedAt and durationMs above still reflect row.updated.
          const orderAt = workflow ? createdAt ?? updated ?? 0 : Number(row.updated || row.created) || 0;
          return [{ ...(row.revision ? { revision: Number(row.revision) } : {}),
            ...(row.protected || workflow && (!terminal || row.submitting === 'object') ? { protected: true } : {}), id: row.key, title: row.title.slice(0, 512), updatedAt: orderAt,
            pinnedAt: Number(row.pinned) || 0, im: row.origin === 'host', executingUri: active?.uri,
            ...(createdAt !== undefined ? { createdAt } : {}),
            ...(endedAt !== undefined ? { endedAt } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(activeSince !== undefined ? { activeSince } : {}),
            ...(messageCount !== undefined && messageCount > 0 ? { messageCount } : {}),
            ...(workdir ? { workdir } : {}), ...(worktreeName && { gitWorktree: true as const, worktreeName }),
            status }];
        }).sort(compareWorkbenchHistory);
      });
      return { key, uris, projectId, entryId, sessions, revision };
    } catch { return { key, uris, projectId, entryId, unavailable: true as const }; }
  }));
}
