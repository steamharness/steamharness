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
}

/** Read each account/entry/instance once, including when several releases share it. */
export async function readBotChats({ storage, sources, previous }: { storage: string; sources: BotChatSource[]; previous?: Map<string, string> }) {
  const groups = new Map<string, BotChatSource[]>();
  for (const source of sources) {
    const key = JSON.stringify([source.kind ?? 'bot', source.projectId, source.entryId, source.instanceId]);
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
          json_extract(record,'$.state.pinnedAt') AS pinned, json_extract(record,'$.state.createdAt') AS created,
          json_extract(record,'$.state.status') AS status, json_type(record,'$.state.pendingInput') AS pending
          FROM history WHERE kind='run' AND deleted=0 AND json_valid(record)`).all()
          : db.prepare(`SELECT key, json_extract(record,'$.state.title') AS title,
          json_extract(record,'$.revision') AS revision, json_extract(record,'$.state.origin') AS origin,
          (length(coalesce(json_extract(record,'$.state.draft.text'),''))>0 OR coalesce(json_array_length(record,'$.state.draft.attachments'),0)>0
           OR coalesce(json_array_length(record,'$.state.draft.references'),0)>0 OR coalesce(json_array_length(record,'$.queue'),0)>0
           OR coalesce(json_extract(record,'$.state.agent.backgroundCount'),0)>0 OR json_extract(record,'$.state.agentOwnerId') IS NOT NULL) AS protected, json_extract(record,'$.state.pinnedAt') AS pinned,
          json_extract(record,'$.state.updatedAt') AS updated, json_extract(record,'$.state.createdAt') AS created,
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
          return [{ ...(!workflow && row.revision ? { revision: Number(row.revision) } : {}), ...(row.protected ? { protected: true } : {}), id: row.key, title: row.title.slice(0, 512), updatedAt: Number(row.updated || row.created) || 0,
            pinnedAt: Number(row.pinned) || 0, im: row.origin === 'host', executingUri: active?.uri,
            status: active?.waiting || row.pending === 'object' ? 'waiting' : active ? Number(row.background) > 0 ? 'background' : 'running'
              : terminal }];
        }).sort((a, b) => (workflow ? 0 : b.pinnedAt - a.pinnedAt) || b.updatedAt - a.updatedAt);
      });
      return { key, uris, projectId, entryId, sessions, revision };
    } catch { return { key, uris, projectId, entryId, unavailable: true as const }; }
  }));
}
