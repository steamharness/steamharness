import { randomUUID } from 'node:crypto';
import { selectProjectEntry, type ProjectManifest } from '@steamharness/project-manifest';
import { validateBoardOperation, type KanbanOperations, type KanbanInstance, type KanbanJsonValue } from '@steamharness/kanban-project';
import type { AgentTool } from '../agent/types';
import { currentBotRequestId } from '../agent/bot-lifecycle';
import type { EntryCallIdentity } from './index';

export interface EntryKanbanHost {
  invoke(entryId: string, input: Record<string, unknown>, identity: EntryCallIdentity): Promise<unknown>;
}
type Instance = Pick<KanbanInstance, 'instanceId' | 'configurationId'>;
type ToolBinding = string | { method: string; instance: Instance };
export interface EntryKanbanClient extends KanbanOperations {
  /** Explicit tool name to business method, or to a method on an already selected page. */
  tools(bindings: Record<string, ToolBinding>): Promise<AgentTool[]>;
}
export interface EntryPresentation { cardId?: string; title?: string; preview?: boolean }
export interface EntryUI {
  present(board: EntryKanbanClient, options?: EntryPresentation): Promise<void>;
}

const references = new WeakMap<EntryKanbanClient, {identity: EntryCallIdentity; entryId: string}>();
const unavailable = () => Object.assign(new Error('Open this Bot in local CLI Web or Studio.'), {code:'ENTRY_RUNTIME_UNAVAILABLE'});
const unknownMethod = () => Object.assign(new Error('The Kanban does not declare this method.'), {code:'KANBAN_METHOD_UNAVAILABLE'});

export function createEntryUI(identity: EntryCallIdentity, present?: (entryId: string, options: EntryPresentation) => Promise<void>): EntryUI {
  return Object.freeze({
    async present(board: EntryKanbanClient, options: EntryPresentation = {}) {
      const ref = references.get(board);
      if (!ref || ref.identity !== identity) throw new Error('Use a Kanban from this execution context.');
      if (!present) throw unavailable();
      identity.abortSignal?.throwIfAborted();
      if (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).some(key => !['title','cardId','preview'].includes(key))) {
        throw new Error('Invalid Kanban presentation options.');
      }
      await present(ref.entryId, structuredClone(options));
    },
  });
}

export function createEntryKanban(manifest: ProjectManifest, entryId: string, identity: EntryCallIdentity, host?: EntryKanbanHost): EntryKanbanClient {
  const target = selectProjectEntry(manifest, entryId);
  if (target.type !== 'kanban') throw new Error(`Entry "${entryId}" is not a Kanban.`);
  const request = async (action: string, payload: object, signal?: AbortSignal) => {
    const input = {entryId, action, ...structuredClone(payload)} as Record<string, unknown>;
    validateBoardOperation(entryId, input);
    const abortSignal = signal && identity.abortSignal ? AbortSignal.any([signal,identity.abortSignal]) : signal ?? identity.abortSignal;
    abortSignal?.throwIfAborted();
    if (!host) throw unavailable();
    const method = String(input.method ?? action);
    const mapping = action === 'call' || action === 'describe' ? target.businessMethods?.[method] : undefined;
    if ((action === 'call' || action === 'describe') && (!mapping || !Object.hasOwn(target.businessMethods!,method))) throw unknownMethod();
    const names = [`entry:${entryId}:${method}`];
    if (mapping) names.push(`entry:${mapping.entryId}:${mapping.entrypointId}`);
    for (const name of names) {
      const policy = identity.toolPermissions?.getTool(name);
      if (policy?.enabled === false) throw new Error('The caller disabled this entry operation.');
      if (policy && action !== 'describe') await identity.toolPermissions!.requireToolApproval({name,arguments:structuredClone(input)});
    }
    abortSignal?.throwIfAborted();
    return host.invoke(entryId, input, {...identity, abortSignal,
      sourceRunId: currentBotRequestId(identity.projectId,identity.sourceEntryId) ?? identity.sourceRunId});
  };
  const client: EntryKanbanClient = {
    call: (method,params = {},options = {}) => request('call',{method,params,requestId:options.requestId ?? randomUUID()}),
    instances: () => request('instances',{}) as Promise<KanbanInstance[]>,
    invoke: ({instanceId,configurationId},method,args = {}) => request('invoke',{instanceId,configurationId,method,args}) as Promise<KanbanJsonValue>,
    async tools(bindings) {
      const tools: AgentTool[] = [];
      for (const [name,binding] of Object.entries(bindings)) {
        if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(name)) throw new Error('Invalid Kanban tool name.');
        if (!identity.toolPermissions?.getTool(name)?.enabled) continue;
        const method = typeof binding === 'string' ? binding : binding.method;
        const page = typeof binding === 'string' ? undefined : {instanceId:binding.instance.instanceId,configurationId:binding.instance.configurationId};
        const spec = page ? (await client.instances()).find(item => item.instanceId === page.instanceId && item.configurationId === page.configurationId)
          ?.methods.find(item => item.name === method) : await request('describe',{method}) as {description:string;inputSchema:object};
        if (!spec) throw unknownMethod();
        tools.push({ name, label:name, description:spec.description, parameters:spec.inputSchema as AgentTool['parameters'],
          async execute(_id, params, signal) {
            const result = page ? await request('invoke',{...page,method,args:params},signal)
              : await request('call',{method,params,requestId:randomUUID()},signal);
            return {content:[{type:'text', text:JSON.stringify(result ?? null)}],details:{}};
          },
        });
      }
      return tools;
    },
  };
  references.set(client,{identity,entryId});
  return Object.freeze(client);
}
