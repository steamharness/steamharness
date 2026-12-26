import { compareProjectCapabilities, createProjectLookup, type DependencyOperation, type ImportedProject,
  type ProjectCapabilities, type ProjectEntry, type ProjectManifest, type ProjectOperation, type ProjectResult, projectError } from "@steamharness/project-manifest";
import type { AccessActor } from "@steamharness/project-access";
import type { ToolPermissionContext } from "../tool-permissions/index";
import { registerReference } from './presentation';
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
export interface EntryCallSource { projectId?: string; entryId: string; conversationId?: string; runId?: string }
export interface EntryCallIdentity {
  actor: AccessActor;
  projectId: string;
  sourceEntryId: string;
  sourceConversationId?: string;
  sourceRunId?: string;
  abortSignal?: AbortSignal;
  toolPermissions?: ToolPermissionContext;
  presentation?: {owner:EntryCallIdentity;alias:string;binding(entryId:string):Promise<string>};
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
export type EntryProjectHost = {
  request(operation: ProjectOperation, caller: EntryCallIdentity): Promise<ProjectResult>;
} | {
  resolve(alias:string, caller:EntryCallIdentity): Promise<{
    exports: ProjectCapabilities;
    grant: ProjectCapabilities;
    invoke(operation:DependencyOperation,args:unknown[]):Promise<unknown>;
  } | undefined>;
}

function foreignOwner(owner:EntryCallIdentity, alias:string, scope:{bindingId?:string}, host:Extract<EntryProjectHost,{request:unknown}>,
  kind:ProjectOperation['kind']='kanban'):EntryCallIdentity {
  return {...owner,presentation:{owner,alias,async binding(entryId) {
    const result = await host.request({alias,entryId,kind,bindingId:scope.bindingId,
      input:{[kind==='bot'?'type':'action']:'mount',entryId,mode:'check'}},
      {...owner,sourceRunId:currentBotRequestId(owner.projectId,owner.sourceEntryId) ?? owner.sourceRunId});
    if (!result.bindingId || scope.bindingId && result.bindingId!==scope.bindingId) throw projectError('PROJECT_BINDING_CHANGED');
    scope.bindingId = result.bindingId;
    return scope.bindingId;
  }}};
}

/** Clients and callbacks stay in the caller. Only validated operations go over IPC. */
function projectClients(manifest: ProjectManifest, identity: EntryCallIdentity, host: Extract<EntryProjectHost,{request:unknown}>) {
  type Client = EntryBotClient | EntryRunClient | EntryKanbanClient;
  const clients = new WeakMap<object,Map<string,Client>>();
  const replay = new Map<string,Map<string,number>>();
  return async (op:DependencyOperation,args:unknown[],selection:{bindingId?:string}) => {
    const {alias,entryId,type:kind} = op, key = `${alias}:${entryId}`;
    const selected = clients.get(selection) ?? new Map<string,Client>();
    clients.set(selection,selected);
    let client = selected.get(key);
    if (!client) {
      const counters = replay.get(key) ?? new Map<string,number>();
      replay.set(key,counters);
      const transport = {
        async invoke(id:string,input:Record<string,unknown>,caller:EntryCallIdentity) {
          if (id !== entryId) throw projectError('PROJECT_CAPABILITY_DENIED');
          const result = await host.request({alias,entryId,kind,input,bindingId:selection.bindingId},caller);
          if (!result?.bindingId || selection.bindingId && result.bindingId !== selection.bindingId) throw projectError('PROJECT_BINDING_CHANGED');
          selection.bindingId = result.bindingId;
          return result.value;
        },
        observe(_id:string,refresh:()=>void) {
          const timer = setInterval(refresh,350);
          timer.unref?.();
          return () => clearInterval(timer);
        },
      };
      // Give foreign handles a distinct reference owner. They must never present a local namesake.
      const scope = foreignOwner(identity,alias,selection,host,kind);
      client = kind === 'bot' ? createBotEntry(manifest,entryId,scope,transport,alias,counters)
        : kind === 'workflow' ? createRunEntry(manifest,entryId,scope,transport,alias,counters)
        : createEntryKanban(manifest,entryId,scope,transport,alias);
      selected.set(key,client);
    }
    return Reflect.apply(Reflect.get(client,op.method),client,args);
  };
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
    project: createProjectLookup<EntryBotClient,EntryRunClient,EntryKanbanClient>(manifest.imports,'executor',projects && 'request' in projects ? projectClients(manifest,identity,projects) : projects && (async (operation,args) => {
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
    }), (client,alias,entryId,scope) => {
      if (projects && 'request' in projects) registerReference(client,foreignOwner(identity,alias,scope,projects),{kind:'kanban',entryId});
    }),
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
