import { compareProjectCapabilities, createProjectLookup, type DependencyOperation, type ImportedProject,
  type ProjectCapabilities, type ProjectEntry, type ProjectManifest } from "@steamharness/project-manifest";
import type { AccessActor } from "@steamharness/project-access";
import type { ToolPermissionContext } from "../tool-permissions/index";
import { currentBotRequestId } from '../agent/bot-lifecycle';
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
  projects?: EntryProjectHost;
}
export type EntryProject = ImportedProject<Omit<EntryBotClient,'tools'>,Omit<EntryRunClient,'tools'>,Omit<EntryKanbanClient,'tools'>>;

/** Host-only adapter. Resolve on every operation; returned handles must remain bound to that grant. */
export interface EntryProjectHost {
  resolve(alias:string, caller:EntryCallIdentity): Promise<{
    exports: ProjectCapabilities;
    grant: ProjectCapabilities;
    invoke(operation:DependencyOperation,args:unknown[]):Promise<unknown>;
  } | undefined>;
}
export interface EntriesContext {
  /** Trusted immediate caller of this operation, never supplied in business arguments. */
  readonly caller?: Readonly<EntryCallSource>;
  project(alias:string): EntryProject;
  bot(entryId: string): EntryBotClient;
  kanban(entryId: string): EntryKanbanClient;
  workflow(entryId: string): EntryRunClient;
  list(): ReadonlyArray<ProjectEntry>;
}
export function createEntriesContext(manifest: ProjectManifest, identity: EntryCallIdentity, hosts: EntryHosts = {}): EntriesContext {
  const { caller, boards, runs, bots, projects } = hosts;
  const clients = new Map<string, EntryBotClient>();
  const runClients = new Map<string, EntryRunClient>();
  return {
    caller: caller && Object.freeze({ ...caller }),
    project: createProjectLookup(manifest.imports,'executor',projects && (async (operation,args) => {
      const caller = {...identity,sourceRunId:currentBotRequestId(identity.projectId,identity.sourceEntryId) ?? identity.sourceRunId};
      caller.abortSignal?.throwIfAborted();
      const target = await projects.resolve(operation.alias,caller);
      caller.abortSignal?.throwIfAborted();
      if (!target) throw Object.assign(new Error(`Project dependency "${operation.alias}" is not bound.`),{code:'PROJECT_DEPENDENCY_UNBOUND'});
      const required = {entries:{[operation.entryId]:operation}};
      if (compareProjectCapabilities(required,target.exports).length || compareProjectCapabilities(required,target.grant).length) {
        throw Object.assign(new Error('The dependency does not export or grant the requested capabilities.'),{code:'PROJECT_CAPABILITY_DENIED'});
      }
      return target.invoke(operation,args);
    })),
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
