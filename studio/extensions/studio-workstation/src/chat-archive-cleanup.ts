import path from 'node:path';
import { realpath, rm } from 'node:fs/promises';
import { localEntryDirectory } from '@steamharness/project-manifest/node';
import { createLocalRuntimePersistence } from '../../../../core/dist/runtime-storage';
import { ChatArchive, type ArchivedChat } from './chat-archive';
import { readDatabase } from './project-usage-reader';
import { chatHistoryKey, conversationDraftSource, conversationHasDraft, type BotChatSource } from './bot-chat-history';
import { projectConversationId } from './workflow-webview';

export interface CleanupJob { storage: string; source: BotChatSource; expired: ArchivedChat[] }

export async function cleanArchivedChats({ storage, source, expired }: CleanupJob): Promise<string[]> {
  const { projectId, entryId, instanceId } = source;
  const group = chatHistoryKey(source);
  const root = localEntryDirectory(storage, projectId, entryId, instanceId ? { instanceId } : undefined);
  const directory = path.join(root, 'runtime');
  const history = path.join(directory, 'history.sqlite');
  const done: string[] = [];
  if (await realpath(directory) !== path.join(await realpath(storage), path.relative(storage, directory))) return done;
  const index = new ChatArchive(storage);
  const workflow = source.kind === 'workflow';
  const persistence = createLocalRuntimePersistence({ directory, ...(!workflow && { botScope: { projectId, entryId } }) });
  try {
    if (workflow) {
      // The CLI owns all runs in an entry under one lease. Let an active owner finish first.
      const lease = await persistence.acquire('workflow').catch(() => undefined);
      if (!lease) return done;
      try {
        for (const row of expired) {
          if (row.groupId !== group || !projectConversationId(row.id) || !row.revision || !index.stillExpired(row)) continue;
          const run = await readDatabase(storage, history, undefined, db => db.prepare(`
            SELECT revision FROM history WHERE kind='run' AND key=$id AND scope='workflow' AND deleted=0
              AND json_extract(record,'$.state.status') IN ('success','failed','aborted','timed_out','interrupted')
              AND json_extract(record,'$.state.pendingInput') IS NULL AND json_extract(record,'$.state.submittingInput') IS NULL
              AND NOT EXISTS (SELECT 1 FROM history WHERE kind='workflow' AND key='workspace' AND deleted=0
                AND (json_extract(record,'$.state.occupiedId')=$id
                  OR EXISTS (SELECT 1 FROM json_each(record,'$.state.occupiedIds') WHERE value=$id)))
          `).get({'$id':row.id}));
          if (run?.revision !== row.revision) continue;
          if (await index.deleteIfExpired(row, () => lease.delete({
            kind:'run', key:row.id, scope:'workflow', revision:row.revision,
          }))) done.push(row.id);
        }
      } finally { await lease.close(); }
      return done;
    }
    for (const row of expired) {
      if (row.groupId !== group || !projectConversationId(row.id) || !row.revision || !index.stillExpired(row)) continue;
      const lease = await persistence.acquire(row.id).catch(() => undefined);
      if (!lease) continue;
      try {
        const state = await persistence.acquire('core:' + row.id).catch(() => undefined);
        if (!state) continue;
        try {
          const record = await readDatabase(storage, history, undefined, db => db.prepare(`
            SELECT coalesce(d.revision,h.revision) AS revision,(SELECT revision FROM history WHERE kind='state' AND key=$id AND deleted=0) AS stateRevision
            FROM history h LEFT JOIN ${conversationDraftSource(db)} d ON d.key=h.key
            WHERE kind='conversation' AND h.key=$id AND scope=h.key AND deleted=0
              AND NOT (${conversationHasDraft}) AND coalesce(json_array_length(record,'$.queue'),0)=0
              AND json_extract(record,'$.state.origin') IS NULL
              AND json_extract(record,'$.state.agentOwnerId') IS NULL
              AND coalesce(json_extract(record,'$.state.agent.backgroundCount'),0)=0
              AND coalesce(json_extract(record,'$.messages[#-1].value.status'),'') NOT IN ('running','waiting','background')
              AND json_extract(record,'$.messages[#-1].value.pendingInput') IS NULL
              AND NOT EXISTS (SELECT 1 FROM history WHERE kind='conversation' AND scope=$id AND key<>$id AND deleted=0)
          `).get({'$id': row.id}));
          if (!record || record.revision !== row.revision || !index.stillExpired(row)) continue;
          const keys = await persistence.agentSessions(row.id);
          if (!await index.deleteIfExpired(row, () => lease.delete({
            kind: 'conversation', key: row.id, scope: row.id, revision: row.revision
          }))) continue;
          done.push(row.id);
          if (typeof record.stateRevision === 'number') await state.delete({kind:'state', key:row.id, scope:'core:'+row.id, revision:record.stateRevision});
          for (const key of keys) await persistence.deleteSession(key);
          const imports = path.join(root, 'conversation-imports');
          if (await realpath(imports).catch(()=>undefined) === imports) await rm(path.join(imports, row.id), {recursive:true, force:true});
        } finally { await state.close(); }
      } catch { /* An active owner or revision change defers cleanup. */ }
      finally { await lease.close(); }
    }
  } finally { index.close(); await persistence.close(); }
  return done;
}
