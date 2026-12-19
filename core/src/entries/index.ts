import { selectProjectEntry, type ProjectEntry, type ProjectManifest } from "@steamharness/project-manifest";
import type { AccessActor } from "@steamharness/project-access";
import type { ToolPermissionContext } from "../tool-permissions/index";
import type { EntryConversationContext, EntryConversationHost, EntryConversationAction } from './conversations';
import { createEntryKanban, type EntryKanbanClient, type EntryKanbanHost } from './kanban';
import { createRunEntry, type EntryRunClient, type EntryRunHost } from './runs';
import { createBotEntry, type EntryBotClient, type EntryBotHost } from './bots';
export type { EntryBotClient, EntryBotHost, EntryChat, BotReceipt, BotTurn, BotParams, BotState, BotSummary } from './bots';
export type { EntryKanbanClient, EntryKanbanHost } from './kanban';
export type { EntryPresentation, EntryUI } from './presentation';
export type { EntryRunClient, EntryRunHost } from './runs';
export * from './conversations';
export * from "@steamharness/project-manifest";
export { readProjectDeclarationFromDirectory, readProjectDeclarationFromDirectorySync, readProjectDocument, readProjectDocumentSync, resolveProjectEntry, resolveProjectEntrySync, readProjectManifestFromDirectory, readProjectManifestFromDirectorySync, type ResolvedProjectEntry } from "@steamharness/project-manifest/node";

export interface EntryOperation { id: string; title?: string; description?: string }
export interface EntryCallSource { entryId: string; conversationId?: string; runId?: string }
export interface EntryCallIdentity {
  actor: AccessActor;
  projectId: string;
  sourceEntryId: string;
  sourceConversationId?: string;
  sourceRunId?: string;
  abortSignal?: AbortSignal;
  toolPermissions?: ToolPermissionContext;
}
export interface EntryHosts {
  caller?: EntryCallSource;
  conversations?: EntryConversationHost;
  boards?: EntryKanbanHost;
  runs?: EntryRunHost;
  bots?: EntryBotHost;
}
export interface EntriesContext {
  /** Trusted immediate caller of this operation, never supplied in business arguments. */
  readonly caller?: Readonly<EntryCallSource>;
  readonly conversations: { get(entryId: string): EntryConversationContext };
  bot(entryId: string): EntryBotClient;
  kanban(entryId: string): EntryKanbanClient;
  workflow(entryId: string): EntryRunClient;
  list(): ReadonlyArray<ProjectEntry>;
}
export function createEntriesContext(manifest: ProjectManifest, identity: EntryCallIdentity, hosts: EntryHosts = {}): EntriesContext {
  const { caller, conversations, boards, runs, bots } = hosts;
  const fromBot = manifest.entries.some(entry => entry.entryId === identity.sourceEntryId && entry.type === 'bot');
  return {
    caller: caller && Object.freeze({ ...caller }),
    bot: entryId => createBotEntry(manifest, entryId, identity, bots),
    kanban: entryId => createEntryKanban(manifest, entryId, identity, boards),
    workflow: entryId => createRunEntry(manifest, entryId, identity, runs),
    conversations: { get(entryId) {
      if (fromBot) throw new Error('Use context.entries.bot(entryId) for Bot calls.');
      const registration = selectProjectEntry(manifest, entryId);
      if (registration.type !== 'bot') throw new Error(`Entry "${entryId}" is not a Bot.`);
      const call = async (action: EntryConversationAction, input: Record<string, unknown> = {}) => {
        identity.abortSignal?.throwIfAborted();
        if (!conversations) throw Object.assign(new Error('Conversation entry control requires a local execution host.'), { code: 'ENTRY_RUNTIME_UNAVAILABLE' });
        const permission = identity.toolPermissions?.getTool(`entry:${entryId}:${action}`);
        if (permission?.enabled === false) throw new Error('The caller disabled this conversation operation.');
        if (permission) await identity.toolPermissions!.requireToolApproval({ name: `entry:${entryId}:${action}`, arguments: input });
        return conversations.invoke(entryId, action, structuredClone(input), identity);
      };
      return {
        list: () => call('list') as ReturnType<EntryConversationContext['list']>,
        submit: input => call('submit', { ...input }) as ReturnType<EntryConversationContext['submit']>,
        snapshot: conversationId => call('snapshot', { conversationId }) as ReturnType<EntryConversationContext['snapshot']>,
        cancel: input => call('cancel', input) as Promise<void>,
        resumeQueue: input => call('resumeQueue', input) as Promise<void>,
      };
    } },
    list: () => structuredClone(manifest.entries),
  };
}
