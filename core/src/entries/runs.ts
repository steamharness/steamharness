import { createHash, randomUUID } from 'node:crypto';
import { selectProjectEntry, type ProjectManifest } from '@steamharness/project-manifest';
import { createRunClients, isKanbanJsonValue, validateRunOperation, type RunOperations, type WorkflowRunHandle } from '@steamharness/kanban-project';
import type { AgentTool } from '../agent/types';
import { currentBotRequestId } from '../agent/bot-lifecycle';
import type { EntryCallIdentity, EntryOperation } from './index';
import { registerReference } from './presentation';

export interface EntryRunHost {
  invoke(entryId: string, input: Record<string, unknown>, identity: EntryCallIdentity): Promise<unknown>;
  observe(entryId: string, changed: () => void): () => void;
  present?(run: WorkflowRunHandle): Promise<void>;
}
type Binding = {call: string} | {start: string; present?: boolean; titleFrom?: string};
export interface EntryRunClient extends RunOperations {
  operations(): Promise<EntryOperation[]>;
  call(operation: string, params?: import('@steamharness/kanban-project').WorkflowParams, options?: { requestId?: string; signal?: AbortSignal }): Promise<unknown>;
  tools(bindings: Record<string,Binding>): Promise<AgentTool[]>;
}

export function createRunEntry(manifest: ProjectManifest, entryId: string, identity: EntryCallIdentity, host?: EntryRunHost, alias?:string, sequences = new Map<string,number>()): EntryRunClient {
  if (!alias && selectProjectEntry(manifest,entryId).type !== 'workflow') throw new Error(`Entry "${entryId}" is not a Workflow.`);
  const invalid = () => new Error('Invalid Workflow operation.');
  const invoke = async (data: Record<string,unknown>, signal?: AbortSignal) => {
    const input = structuredClone(Object.fromEntries(Object.entries(data).filter(([,v]) => v !== undefined)));
    if (!isKanbanJsonValue(input)) throw invalid();
    validateRunOperation(entryId,input);
    const abortSignal = signal && identity.abortSignal ? AbortSignal.any([signal,identity.abortSignal]) : signal ?? identity.abortSignal;
    abortSignal?.throwIfAborted();
    if (!host) throw Object.assign(new Error('Open this project in local CLI Web or Studio.'),{code:'ENTRY_RUNTIME_UNAVAILABLE'});
    const name = `entry:${alias ? alias+':' : ''}${entryId}:${input.entrypointId ?? input.action}`;
    const policy = identity.toolPermissions?.getTool(name);
    if (policy?.enabled === false) throw new Error('The caller disabled this entry operation.');
    if (policy && input.action !== 'describe') await identity.toolPermissions!.requireToolApproval({name,arguments:structuredClone(input)});
    abortSignal?.throwIfAborted();
    return host.invoke(entryId,input,{...identity,abortSignal,
      sourceRunId:currentBotRequestId(identity.projectId,identity.sourceEntryId) ?? identity.sourceRunId});
  };
  const client = (signal?: AbortSignal) => {
    const runtime = createRunClients((_,input) => invoke(input,signal),invalid, (id,refresh) => {
      const dispose = host!.observe(id,refresh);
      const cancel = () => runtime.clear();
      identity.abortSignal?.addEventListener('abort',cancel,{once:true});
      return () => { identity.abortSignal?.removeEventListener('abort',cancel); dispose(); };
    }, (run,state) => registerReference(run,identity,{kind:'run',entryId,runId:run.id,title:state.title}));
    return runtime.workflow(entryId);
  };
  const {list,start,open} = client();
  // Resuming after native input replays the parent's code. Only saved starts have a durable receipt.
  const replay = identity.sourceRunId && manifest.entries.some(entry => entry.entryId === identity.sourceEntryId && entry.type === 'workflow');
  return Object.freeze({list,open,
    start(operation,params,options) {
      if (!replay || options?.requestId !== undefined) return start(operation,params,options);
      const index = (sequences.get(operation) ?? 0) + 1;
      sequences.set(operation,index);
      const scope = [identity.projectId,identity.sourceEntryId,identity.sourceRunId,entryId,operation,index];
      const requestId = createHash('sha256').update(JSON.stringify(scope)).digest('hex');
      return start(operation,params,{...options,requestId});
    },
    operations: () => invoke({entryId,action:'operations'}) as Promise<EntryOperation[]>,
    call: (operation,params,options) => client(options?.signal).call(operation,params,options),
    async tools(bindings) {
      const tools:AgentTool[] = [];
      for (const [name,binding] of Object.entries(bindings)) {
        if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(name) || !binding || typeof binding !== 'object'
          || ('call' in binding) === ('start' in binding) || ('present' in binding && typeof binding.present !== 'boolean')) throw invalid();
        if (!identity.toolPermissions?.getTool(name)?.enabled) continue;
        const entrypointId = 'call' in binding ? binding.call : binding.start;
        const action = 'call' in binding ? 'call' : 'start';
        const present = 'start' in binding && binding.present === true;
        const titleFrom = 'start' in binding ? binding.titleFrom : undefined;
        if (present && !host?.present) throw new Error('Run cards require a presentation host.');
        const spec = await invoke({entryId,action:'describe',entrypointId}) as {description:string;inputSchema:{properties:Record<string,{type?:string}>}};
        if (titleFrom !== undefined && (typeof titleFrom !== 'string' || !Object.hasOwn(spec.inputSchema.properties,titleFrom)
          || spec.inputSchema.properties[titleFrom]?.type !== 'string')) throw invalid();
        tools.push({name,label:name,description:spec.description,parameters:spec.inputSchema as AgentTool['parameters'],
          async execute(_id,params,signal) {
            if (!isKanbanJsonValue(params) || !params || typeof params !== 'object' || Array.isArray(params)) throw invalid();
            let result:unknown;
            if (action === 'call') result = await invoke({entryId,action,entrypointId,params,requestId:randomUUID()},signal);
            else {
              const value = titleFrom && params[titleFrom];
              const title = typeof value === 'string' ? value.trim().slice(0,160) || undefined : undefined;
              const run = await client(signal).start(entrypointId,params,{title});
              if (present) await host?.present?.(run);
              result = await run.snapshot();
            }
            return {content:[{type:'text',text:JSON.stringify(result ?? null)}],details:{}};
          },
        });
      }
      return tools;
    },
  } satisfies EntryRunClient);
}
