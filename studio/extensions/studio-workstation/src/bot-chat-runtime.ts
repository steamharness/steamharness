import * as vscode from 'vscode';
import { Worker } from 'node:worker_threads';
import { localProjectDirectory } from '@steamharness/project-manifest/node';
import { directoryKey, readEntryActivity } from './library-activity';
import { readBinding, type TargetInput, type TargetOptions } from './bot-management-target';
import { chatHistoryKey, type BotChatSource, type ChatSearchHit, type ChatSearchTarget, type readBotChats } from './bot-chat-history';
import type { ChatArchiveService } from './chat-archive-service';
import type { Launcher } from './workflow-cli-types';
import type { Project, ProjectKind } from './workflow-types';

interface Scope { data: string; lifetime: AbortController; workspace?: { owner: string } }
type Summary = Awaited<ReturnType<typeof readBotChats>>;

function readHistory<T>(file: string, scope: Scope, job: { kind: 'bot-chats'; sources: BotChatSource[]; previous: Map<string, string> }
  | { kind: 'search-bot-chats'; query: string; targets: ChatSearchTarget[] }, cancel?: AbortSignal): Promise<T> {
  const signal = AbortSignal.any([scope.lifetime.signal, AbortSignal.timeout(15_000), ...(cancel ? [cancel] : [])]);
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(file, { execArgv: [], workerData: { storage: scope.data, ...job } });
    const abort = () => { void worker.terminate(); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => { signal.removeEventListener('abort', abort); reject(new Error('Bot history worker stopped.')); });
  });
}

const valid = (target: TargetInput) => typeof target?.uri === 'string' && (target.entryId === undefined || typeof target.entryId === 'string')
  && (target.projectId === undefined || typeof target.projectId === 'string');

export function createBotChatRuntime(worker: string, captureScope: () => Promise<Scope>, options: TargetOptions, kind: ProjectKind = 'bot', archive?: ChatArchiveService): NonNullable<Launcher['botChats']> {
  const current = (scope: Scope, owner: unknown) => !scope.lifetime.signal.aborted && vscode.workspace.isTrusted && (scope.workspace?.owner ?? null) === owner;
  const history = new WeakMap<Scope, Map<string, Summary[number]>>();
  // Only entries returned by the most recent trusted, archive-filtered catalogue may be searched.
  const searchable = new WeakMap<Scope, Map<string, ChatSearchTarget>>();
  const stillBound = async (source: BotChatSource) => {
    const binding = await readBinding(source, options, 'bot').catch(() => undefined);
    return !!binding && binding !== 'untrusted' && binding.canonical === source.directory && binding.directory === source.workdir &&
      binding.instanceId === source.instanceId && binding.bot.projectId === source.projectId && binding.bot.entryId === source.entryId;
  };
  let pending: AbortController | undefined;
  return {
    async search(owner, value) {
      if (kind !== 'bot' || typeof value !== 'string') return [];
      pending?.abort();
      const query = value.trim();
      if (!query || query.length > 256) return [];
      const request = pending = new AbortController();
      try {
        const scope = await captureScope();
        const validRequest = () => !request.signal.aborted && current(scope, owner);
        const targets: ChatSearchTarget[] = [];
        for (const { source, sessions } of searchable.get(scope)?.values() ?? []) {
          if (!validRequest()) return [];
          if (!sessions.length || !await stillBound(source)) continue;
          targets.push({ source, sessions: sessions.map(({ id, updatedAt }) => ({ id, updatedAt })).sort((a, b) => b.updatedAt - a.updatedAt) });
        }
        if (!validRequest() || !targets.length) return [];
        const hits = await readHistory<ChatSearchHit[]>(worker, scope, { kind: 'search-bot-chats', query, targets }, request.signal);
        const allowed = new Set<string>();
        for (const key of new Set(hits.map(hit => hit.key))) {
          if (!validRequest()) return [];
          const target = searchable.get(scope)?.get(key);
          if (target && await stillBound(target.source)) allowed.add(key);
        }
        return validRequest() ? hits.filter(hit => allowed.has(hit.key) && searchable.get(scope)?.get(hit.key)?.sessions.some(chat => chat.id === hit.id)) : [];
      } catch { return []; }
      finally { if (pending === request) pending = undefined; }
    },
    async list(owner, targets, protectedIds) {
      const scope = await captureScope();
      if (!current(scope, owner) || !Array.isArray(targets)) return;
      const sources: BotChatSource[] = [];
      const names = new Map<string,string>();
      const runningBoards = new Set<string>();
      const blocked: TargetInput[] = [];
      for (let offset = 0; offset < targets.length; offset += 12) {
        if (!current(scope, owner)) return;
        await Promise.all(targets.slice(offset, offset + 12).map(async target => {
          if (!valid(target)) return;
          const binding = await readBinding(target, options, kind).catch(() => undefined);
          if (!binding || binding === 'untrusted') { blocked.push(target); return; }
          if (kind === 'kanban') {
            const { projectId, entryId } = binding.bot;
            const activity = await readEntryActivity(localProjectDirectory(scope.data, projectId), projectId, entryId, Date.now());
            if (activity.some(lease => lease.kanbanRunning && lease.directory === directoryKey(binding.canonical))) {
              runningBoards.add(JSON.stringify([target.uri, entryId]));
            }
          }
          names.set(JSON.stringify([kind, binding.bot.projectId, binding.bot.entryId, binding.instanceId]), binding.name);
          sources.push({ uri: target.uri, directory: binding.canonical, ...(binding.directory ? { workdir: binding.directory } : {}), ...binding.bot, instanceId: binding.instanceId, kind: kind === 'workflow' ? 'workflow' : 'bot' });
        }));
      }
      sources.sort((a, b) => a.uri.localeCompare(b.uri) || a.entryId.localeCompare(b.entryId));
      blocked.sort((a, b) => a.uri.localeCompare(b.uri) || (a.entryId ?? '').localeCompare(b.entryId ?? ''));
      if (!current(scope, owner)) return;
      if (kind === 'kanban') {
        // A board has live pages, but no conversation or run history to synthesize.
        const groups = sources.map(({ uri, projectId, entryId }) => ({ key: JSON.stringify([kind, projectId, entryId, uri]),
          uris: [uri], projectId, entryId, sessions: [], kanbanRunning: runningBoards.has(JSON.stringify([uri, entryId])) }));
        return { groups, blocked };
      }
      const cached = history.get(scope);
      const previous = new Map<string, string>();
      cached?.forEach(group => { if (group.revision && group.sessions) previous.set(group.key, group.revision); });
      const result = sources.length ? await readHistory<Summary>(worker, scope, { kind: 'bot-chats', sources, previous }) : [];
      if (!current(scope, owner)) return;
      const groups = result.map(group => group.sessions || group.unavailable ? group : { ...group, sessions: cached?.get(group.key)?.sessions });
      history.set(scope, new Map(groups.map(group => [group.key, group])));
      const resultGroups = groups.map(({ revision: _, ...group }) => group);
      const visible = archive ? archive.filter(scope, resultGroups, sources, names, new Set(Array.isArray(protectedIds) ? protectedIds : []), kind) : resultGroups;
      if (kind === 'bot') {
        const byKey = new Map(sources.map(source => [chatHistoryKey(source), source]));
        const entries = new Map<string, ChatSearchTarget>();
        for (const group of visible) {
          const source = byKey.get(group.key);
          if (source && group.sessions?.length && !group.unavailable) entries.set(group.key, { source, sessions: group.sessions });
        }
        searchable.set(scope, entries);
      }
      // Internal storage revisions are only used by archive filtering; strip them before returning
      // so streaming writes that leave presentation fields unchanged do not thrash the sidebar.
      const presented = visible.map(group => group.sessions
        ? { ...group, sessions: group.sessions.map(({ revision: _, ...session }) => session) }
        : group);
      return { groups: presented, blocked };
    },
    async resolve(input, inspect, signal) {
      const scope = await captureScope();
      if (!valid(input) || !current(scope, input.owner)) return;
      const binding = await readBinding(input, options, kind);
      if (!binding || binding === 'untrusted') return;
      const { canonical, bot, instanceId } = binding;
      const check = async () => {
        if (signal.aborted || !current(scope, input.owner)) return false;
        const next = await readBinding(input, options, kind);
        return !!next && next !== 'untrusted' && next.canonical === canonical && next.directory === binding.directory
          && next.bot.entryId === bot.entryId && next.bot.projectId === bot.projectId && next.instanceId === instanceId
          && next.release === binding.release && current(scope, input.owner) && !signal.aborted;
      };
      if (signal.aborted || !current(scope, input.owner)) return;
      const project = instanceId ? await vscode.commands.executeCommand<Project>('studio.internalInspectFolderBotChat', input.uri, input.owner)
        : (await inspect([canonical], { signal })).projects.find(p => p.id === bot.projectId && p.entryId === bot.entryId);
      if (!project || project.projectType !== kind || project.id !== bot.projectId || project.entryId !== bot.entryId
        || project.folderBot?.id !== instanceId || project.folderPath !== canonical || !await check()) return;
      return { project: { ...project, uri: input.uri }, check };
    },
  };
}
