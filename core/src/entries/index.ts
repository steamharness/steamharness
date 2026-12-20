import type { ProjectEntry, ProjectManifest } from "@steamharness/project-manifest";
import type { AccessActor } from "@steamharness/project-access";
import type { ToolPermissionContext } from "../tool-permissions/index";
import { createEntryKanban, type EntryKanbanClient, type EntryKanbanHost } from './kanban';
import { createRunEntry, type EntryRunClient, type EntryRunHost } from './runs';
import { createBotEntry, type EntryBotClient, type EntryBotHost } from './bots';
export type { EntryBotClient, EntryBotHost, EntryChat, BotReceipt, BotTurn, BotParams, BotState, BotSummary } from './bots';
export type { EntryKanbanClient, EntryKanbanHost } from './kanban';
export type { EntryPresentation, EntryUI } from './presentation';
export type { EntryRunClient, EntryRunHost } from './runs';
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
  boards?: EntryKanbanHost;
  runs?: EntryRunHost;
  bots?: EntryBotHost;
}
export interface EntriesContext {
  /** Trusted immediate caller of this operation, never supplied in business arguments. */
  readonly caller?: Readonly<EntryCallSource>;
  bot(entryId: string): EntryBotClient;
  kanban(entryId: string): EntryKanbanClient;
  workflow(entryId: string): EntryRunClient;
  list(): ReadonlyArray<ProjectEntry>;
}
export function createEntriesContext(manifest: ProjectManifest, identity: EntryCallIdentity, hosts: EntryHosts = {}): EntriesContext {
  const { caller, boards, runs, bots } = hosts;
  const clients = new Map<string, EntryBotClient>();
  const runClients = new Map<string, EntryRunClient>();
  return {
    caller: caller && Object.freeze({ ...caller }),
    bot(entryId) {
      let client = clients.get(entryId);
      if (!client) {
        client = createBotEntry(manifest, entryId, identity, bots);
        clients.set(entryId, client);
      }
      return client;
    },
    kanban: entryId => createEntryKanban(manifest, entryId, identity, boards),
    workflow(entryId) {
      let client = runClients.get(entryId);
      if (!client) {
        client = createRunEntry(manifest, entryId, identity, runs);
        runClients.set(entryId, client);
      }
      return client;
    },
    list: () => structuredClone(manifest.entries),
  };
}
