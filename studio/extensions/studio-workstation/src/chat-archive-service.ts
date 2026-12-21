import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { archiveKind, ChatArchive, validCount, type ArchiveKind, type ArchivedChat } from './chat-archive';
import { t } from './localization';
import { chatHistoryKey, type BotChatSource, type ChatSummary } from './bot-chat-history';
import type { AccountController } from './workflow-auth';

type Scope = { data: string; lifetime: AbortController; workspace?: { owner: string } };
type Group = { key: string; uris: string[]; sessions?: ChatSummary[]; unavailable?: boolean };

export class ChatArchiveService {
  private current?: { scope: Scope; index: ChatArchive; key: string };
  private readonly pending = new Set<string>();
  private readonly retryAfter = new Map<string, number>();
  private readonly jobs = new Map<string, { scope: Scope; source: BotChatSource; name: string; chats: ChatSummary[]; protectedIds: Set<string> }>();
  private cleaning = false;

  constructor(context: vscode.ExtensionContext, account: AccountController, private readonly capture: () => Promise<Scope>) {
    const worker = path.join(context.extensionUri.fsPath, 'dist', 'bot-management-worker.mjs');
    this.worker = worker;
    account.archiveSettings = async input => {
      const scope = await capture();
      const { index, key } = this.get(scope);
      const kind = input.kind ?? 'bot';
      if (kind !== 'bot' && kind !== 'workflow') throw new Error(t('Invalid archive type.'));
      const workflow = kind === 'workflow';
      if (input.action !== 'list' && input.scope !== key) throw new Error(t('Account changed. Reopen settings.'));
      if (input.action === 'restore' && typeof input.groupId === 'string' && typeof input.id === 'string') {
        if (this.pending.has(input.groupId)) throw new Error(t('Cleanup in progress. Try again.'));
        if (archiveKind(input.groupId) !== kind || !index.restore(input.groupId, input.id)) throw new Error(t('Unable to update the archive. Try again.'));
      } else if (input.action === 'policy') {
        const { keep, purge } = input;
        if (!validCount(keep) || !validCount(purge)) throw new Error(t('Enter a valid retention count.'));
        const previous = index.policy(kind);
        if (purge && (!previous.purge || purge < previous.purge)) {
          const confirm = t('Enable permanent cleanup');
          const answer = await vscode.window.showWarningMessage(workflow ? t('Permanently delete older archived runs?') : t('Permanently delete older archived chats?'), {
            modal: true, detail: workflow
              ? t('Each workflow will keep its {0} most recently archived runs. Older runs and their outputs cannot be restored.', String(purge))
              : t('Each Bot will keep its {0} most recently archived chats. Older archived chats cannot be restored.', String(purge))
          }, confirm);
          if (scope.lifetime.signal.aborted || this.current?.scope !== scope) throw new Error(t('Account changed. Reopen settings.'));
          if (answer === confirm) index.configure({ keep, purge }, kind);
        } else { index.configure({ keep, purge }, kind); }
      }
      if (input.action !== 'list') {
        this.retryAfter.clear();
        void vscode.commands.executeCommand('studio.internalRefreshArchivedChats').then(undefined, () => undefined);
      }
      return { scope: key, kind, policy: index.policy(kind), rows: index.list().filter(row => archiveKind(row.groupId) === kind).map(({ groupId, id, name, title, archived }) => ({ groupId, id, name, title, archived })) };
    };
    const archive = (kind: ArchiveKind) => async (owner: unknown, key: unknown, ids: unknown) => {
      const scope = await this.capture();
      if (!vscode.workspace.isTrusted || (scope.workspace?.owner ?? null) !== owner || typeof key !== 'string'
        || !Array.isArray(ids) || !ids.length || !ids.every(id => typeof id === 'string')) return false;
      const job = this.jobs.get(key);
      if (!job || job.scope !== scope || archiveKind(key) !== kind) return false;
      const result = this.get(scope).index.apply(key, job.name, job.chats, new Set(ids), job.protectedIds);
      if (result.expired.length) this.queue(scope, job.source, result.expired);
      return result.archivedIds;
    };
    context.subscriptions.push(
      vscode.commands.registerCommand('studio.internalArchiveBotChats', archive('bot')),
      vscode.commands.registerCommand('studio.internalArchiveWorkflowRuns', archive('workflow')),
    );
  }

  private readonly worker: string;
  private readonly queueByGroup = new Map<string, {scope: Scope; source: BotChatSource; expired: ArchivedChat[]}>();

  private get(scope: Scope) {
    scope.lifetime.signal.throwIfAborted();
    if (this.current?.scope === scope) return this.current;
    const index = new ChatArchive(scope.data);
    this.current = { scope, index, key: randomUUID() };
    scope.lifetime.signal.addEventListener('abort', () => {
      if (this.current?.scope === scope) {
        this.current = undefined; this.jobs.clear(); this.queueByGroup.clear(); this.retryAfter.clear();
      }
      index.close();
    }, {once:true});
    return this.current;
  }

  filter(scope: Scope, groups: Group[], sources: BotChatSource[], names: Map<string, string>, protectedIds: Set<string>, kind: ArchiveKind = 'bot') {
    const { index } = this.get(scope);
    const available = new Set(groups.filter(group => !group.unavailable).map(group => group.key));
    // The two providers refresh independently, including when one has no projects.
    for (const key of this.jobs.keys()) if (archiveKind(key) === kind && !available.has(key)) this.jobs.delete(key);
    return groups.map(group => {
      if (!group.sessions || group.unavailable || archiveKind(group.key) !== kind) return group;
      const source = sources.find(item => group.uris.includes(item.uri) && chatHistoryKey(item) === group.key);
      if (!source) return group;
      const name = names.get(group.key) || source.entryId;
      this.jobs.set(group.key, {scope, source, name, chats:group.sessions, protectedIds});
      const result = index.apply(group.key, name, group.sessions, undefined, protectedIds);
      if (result.expired.length) this.queue(scope, source, result.expired);
      return { ...group, archivedCount: group.sessions.length - result.visible.length, sessions: result.visible };
    });
  }

  private queue(scope: Scope, source: BotChatSource, expired: ArchivedChat[]) {
    const key = expired[0].groupId;
    if (this.pending.has(key) || (this.retryAfter.get(key) ?? 0) > Date.now()) return;
    this.queueByGroup.set(key, {scope,source,expired});
    if (!this.cleaning) void this.clean().catch(() => undefined);
  }

  private async clean() {
    this.cleaning = true;
    try {
      for (const [key, job] of this.queueByGroup) {
        this.queueByGroup.delete(key);
        const {scope, source, expired} = job;
        if (scope.lifetime.signal.aborted || !vscode.workspace.isTrusted) continue;
        this.pending.add(key);
        try {
          const done = await new Promise<string[]>(resolve => {
            const worker = new Worker(this.worker, {execArgv:[],workerData:{archive:{storage:scope.data,source,expired}}});
            const abort = () => { void worker.terminate(); };
            scope.lifetime.signal.addEventListener('abort',abort,{once:true});
            worker.once('message',resolve);
            worker.once('error',()=>resolve([]));
            worker.once('exit',()=>{scope.lifetime.signal.removeEventListener('abort',abort);resolve([]);});
          });
          if (done.length !== expired.length && !scope.lifetime.signal.aborted) this.retryAfter.set(key, Date.now() + 60000);
          const current = this.jobs.get(key);
          if (current?.scope === scope && done.length) current.chats = current.chats.filter(chat=>!done.includes(chat.id));
        } finally { this.pending.delete(key); }
      }
    } finally { this.cleaning = false; }
  }
}
