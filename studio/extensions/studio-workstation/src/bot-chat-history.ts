import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { localEntryDirectory } from '@steamharness/project-manifest/node';
import { readDatabase } from './project-usage-reader';
import { directoryKey, readEntryActivity } from './library-activity';
import { projectConversationId } from './workflow-webview';

export interface BotChatSource {
  uri: string; directory: string; projectId: string; entryId: string; instanceId?: string;
  kind?: 'bot' | 'workflow';
}
export interface ChatSummary {
  protected?: boolean; revision?: number;
  id: string; title: string; updatedAt: number; pinnedAt: number; im: boolean;
  status?: 'waiting' | 'running' | 'background' | 'failed' | 'success' | 'aborted' | 'timed_out' | 'interrupted'; executingUri?: string;
  workdir?: string;
}

export function compareWorkbenchHistory(a: ChatSummary, b: ChatSummary): number {
  return b.pinnedAt - a.pinnedAt || b.updatedAt - a.updatedAt;
}

export function chatHistoryKey(source: BotChatSource): string {
  return JSON.stringify([source.kind ?? 'bot', source.projectId, source.entryId, source.instanceId]);
}

export interface ChatSearchTarget { source: BotChatSource; sessions: { id: string; updatedAt: number }[] }
export interface ChatSearchHit { key: string; id: string; excerpt: string }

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
        const rows = workflow ? db.prepare(`SELECT key, json_extract(record,'$.state.title') AS title,
          json_extract(record,'$.revision') AS revision, json_type(record,'$.state.submittingInput') AS submitting,
          json_extract(record,'$.state.pinnedAt') AS pinned, json_extract(record,'$.state.createdAt') AS created,
          json_extract(record,'$.state.status') AS status, json_type(record,'$.state.pendingInput') AS pending
          FROM history WHERE kind='run' AND deleted=0 AND json_valid(record)`).all()
          : db.prepare(`SELECT key, json_extract(record,'$.state.title') AS title,
          json_extract(record,'$.revision') AS revision, json_extract(record,'$.state.origin') AS origin,
          (length(coalesce(json_extract(record,'$.state.draft.text'),''))>0 OR coalesce(json_array_length(record,'$.state.draft.attachments'),0)>0
           OR coalesce(json_array_length(record,'$.state.draft.references'),0)>0 OR coalesce(json_array_length(record,'$.queue'),0)>0
           OR coalesce(json_extract(record,'$.state.agent.backgroundCount'),0)>0 OR json_extract(record,'$.state.agentOwnerId') IS NOT NULL) AS protected, json_extract(record,'$.state.pinnedAt') AS pinned,
          json_extract(record,'$.state.updatedAt') AS updated, json_extract(record,'$.state.createdAt') AS created,
          json_extract(record,'$.state.workdir') AS workdir,
          json_extract(record,'$.messages[#-1].value.status') AS status,
          json_type(record,'$.messages[#-1].value.pendingInput') AS pending,
          json_extract(record,'$.state.agent.backgroundCount') AS background
          FROM history WHERE kind='conversation' AND deleted=0 AND json_valid(record)`).all();
        return rows.flatMap<ChatSummary>(row => {
          if (!projectConversationId(row.key) || typeof row.title !== 'string') return [];
          const active = live.get(row.key);
          // A shared history can be executing in a copy that wasn't added to Bot chats.
          // Never reopen a live turn in a different runtime just because it is the only visible copy.
          if (active && !active.uri) return [];
          // Stored 'running' alone can be left over from a closed process. Only a live lease proves activity.
          const terminal = row.status === 'failed' || workflow && (row.status === 'success' || row.status === 'aborted'
            || row.status === 'timed_out' || row.status === 'interrupted') ? row.status : undefined;
          const workdir = typeof row.workdir === 'string' && path.isAbsolute(row.workdir)
            ? row.workdir : instanceId ? copies[0].directory : undefined;
          return [{ ...(row.revision ? { revision: Number(row.revision) } : {}),
            ...(row.protected || workflow && (!terminal || row.submitting === 'object') ? { protected: true } : {}), id: row.key, title: row.title.slice(0, 512), updatedAt: Number(row.updated || row.created) || 0,
            pinnedAt: Number(row.pinned) || 0, im: row.origin === 'host', executingUri: active?.uri,
            ...(workdir ? { workdir } : {}),
            status: active?.waiting || row.pending === 'object' ? 'waiting' : active ? Number(row.background) > 0 ? 'background' : 'running'
              : terminal }];
        }).sort(compareWorkbenchHistory);
      });
      return { key, uris, projectId, entryId, sessions, revision };
    } catch { return { key, uris, projectId, entryId, unavailable: true as const }; }
  }));
}
