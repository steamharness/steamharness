import { randomUUID } from 'node:crypto';
import { nativeBotId as nativeId } from '@steamharness/project-manifest/node';
import { selectProjectEntry, type ProjectManifest } from '@steamharness/project-manifest';
import { botTurn, createBotClients, validateBotOperation, type BotClient, type BotParams, type BotState, type BotSummary, type BotTurn } from '@steamharness/kanban-project';
import type { AgentTool } from '../agent/types';
import { currentBotRequestId } from '../agent/bot-lifecycle';
import type { EntryCallIdentity } from './index';
import { registerReference } from './presentation';

export type { BotParams, BotState, BotSummary, BotTurn };
type Open = { conversationId?: string; signal?: AbortSignal };
type Ask = Open & { params?: BotParams; requestId?: string };
type Ref = Pick<BotTurn, 'conversationId' | 'requestId'>;
type Binding = { action: 'ask' | 'send'; description: string; present?: boolean; conversationId?: string };
type OnError = (reason: Error) => void;
export interface BotReceipt extends Ref {
  readonly entryId: string;
  readonly status: 'accepted' | 'queued';
  snapshot(): Promise<BotTurn>;
  subscribe(listener: (turn: BotTurn) => void, onError?: OnError): () => void;
  wait(options?: { signal?: AbortSignal }): Promise<BotTurn>;
  stop(): Promise<void>;
}
export interface EntryChat extends Omit<BotClient, 'mount' | 'send'> {
  send(text: string, options?: Parameters<BotClient['send']>[1]): Promise<BotReceipt>;
}
export interface EntryBotClient {
  list(): Promise<BotSummary[]>;
  ask(text: string, options?: Ask): Promise<BotTurn>;
  open(options?: Open): Promise<EntryChat>;
  reconnect(receipt: Ref): Promise<BotReceipt>;
  tools(bindings: Record<string, Binding>): Promise<AgentTool[]>;
}
export interface EntryBotHost {
  invoke(entryId: string, input: Record<string, unknown>, identity: EntryCallIdentity): Promise<unknown>;
  observe(entryId: string, changed: () => void): () => void;
  present?(resource: BotTurn | BotReceipt): Promise<void>;
}

export function createBotEntry(manifest: ProjectManifest, entryId: string, identity: EntryCallIdentity, host?: EntryBotHost, alias?:string, sequences = new Map<string,number>()): EntryBotClient {
  if (!alias && selectProjectEntry(manifest,entryId).type !== 'bot') throw new Error(`Entry "${entryId}" is not a Bot.`);
  const sessionId = (id: string) => nativeId(id, `${manifest.projectId}:${alias ? alias+':' : ''}${entryId}`);
  // A Workflow can replay from the beginning after native input. Reuse each
  // admission in that run, but never share the sequence with a new run or Bot turn.
  const replayable = manifest.entries.some(entry => entry.entryId === identity.sourceEntryId && entry.type === 'workflow');
  const nextId = (operation: string, conversationId?: string) => {
    if (!replayable || !identity.sourceRunId) return randomUUID();
    const scope = JSON.stringify([identity.projectId,identity.sourceEntryId,identity.sourceRunId,entryId,operation,conversationId]);
    const index = (sequences.get(scope) ?? 0) + 1;
    sequences.set(scope,index);
    return nativeId(`step-${index}`,scope);
  };
  const combined = (signal?: AbortSignal) => signal && identity.abortSignal ? AbortSignal.any([signal,identity.abortSignal]) : signal ?? identity.abortSignal;
  type Reply = {state:BotState; replies:Record<string,unknown>[]};
  const invoke = async <T = Reply>(input: Record<string,unknown>, signal?: AbortSignal) => {
    input = structuredClone(input);
    validateBotOperation(input);
    const abortSignal = combined(signal);
    abortSignal?.throwIfAborted();
    if (!host) throw Object.assign(new Error('Open this project in local CLI Web or Studio.'),{code:'ENTRY_RUNTIME_UNAVAILABLE'});
    const name = `entry:${alias ? alias+':' : ''}${entryId}:${input.action ?? input.type}`;
    const permission = identity.toolPermissions?.getTool(name);
    if (permission?.enabled === false) throw new Error('The caller disabled this Bot operation.');
    if (permission) await identity.toolPermissions!.requireToolApproval({name,arguments:structuredClone(input)});
    abortSignal?.throwIfAborted();
    return host.invoke(entryId,input,{...identity,abortSignal,
      sourceRunId:currentBotRequestId(identity.projectId,identity.sourceEntryId) ?? identity.sourceRunId}) as Promise<T>;
  };
  const sign = <T extends BotTurn | BotReceipt | EntryChat>(resource: T, title: string) => {
    registerReference(resource,identity,{kind:'bot',entryId,conversationId:resource.conversationId,title,requestId:"requestId" in resource ? resource.requestId : [...resource.snapshot().messages].reverse().find(message => message.requestId)?.requestId});
    return resource;
  };
  // Subscribe before the first read. Coalesce notifications while IPC is in flight.
  function watch(refresh: () => Promise<void>, error: OnError, signal?: AbortSignal) {
    signal?.throwIfAborted();
    let busy = false, dirty = false, closed = false;
    const notify = async () => {
      if (closed) return;
      if (busy) { dirty = true; return; }
      busy = true;
      try { do { dirty = false; await refresh(); } while (!closed && dirty); }
      catch (reason) { if (!closed) { close(); error(reason as Error); } }
      finally { busy = false; }
    };
    const off = host!.observe(entryId,notify);
    const close = () => { closed = true; off(); signal?.removeEventListener('abort',abort); };
    const abort = () => { close(); error(signal!.reason); };
    signal?.addEventListener('abort',abort,{once:true});
    return {notify,close};
  }
  const receipt = (conversationId: string, requestId: string, status: BotReceipt['status'], title: string): BotReceipt => {
    const snapshot = async (signal?: AbortSignal) => {
      const {state} = await invoke({type:'snapshot',sessionId:conversationId,...(alias && {requestId})},signal);
      return sign(botTurn(state,requestId),state.title || title);
    };
    const subscribe = (listener: (result:BotTurn) => void, error: OnError = () => {}, signal = identity.abortSignal) => {
      let active = true;
      const observer = watch(async () => { const next = await snapshot(signal); if (active) listener(next); },error,signal);
      void observer.notify();
      return () => { active = false; observer.close(); };
    };
    return sign(Object.freeze({entryId,conversationId,requestId,status,snapshot,subscribe,
      wait({signal} = {}) {
        return new Promise<BotTurn>((resolve,reject) => {
          const off = subscribe(result => {
            if (result.status === 'running' || result.status === 'queued') return;
            off(); resolve(result);
          },reject,combined(signal));
        });
      },
      async stop() { await invoke({type:'stop',sessionId:conversationId,requestId}); },
    } satisfies BotReceipt),title);
  };
  async function open(options: Open = {}): Promise<EntryChat> {
    const signal = combined(options.signal);
    const client = await createBotClients({
      request: async () => { throw new Error('Unsupported Bot request.'); },
      connect(target,receive,error,invalidate) {
        let id = String(target.conversationId), revision = 0, closed = false;
        let tail = Promise.resolve();
        const update = (input?: Record<string,unknown>) => {
          // A change notification can race a send or a selection. Apply the command
          // first, then re-read the selected session, never an earlier selection.
          const operation = tail.then(async () => {
            if (closed) throw new Error('Bot client is closed.');
            if (input?.sessionId !== undefined && input.sessionId !== id && input.type !== 'snapshot' && input.type !== 'open') throw new Error('The Bot selection changed.');
            const {state,replies} = await invoke(input ?? {type:'snapshot',sessionId:id},signal);
            if (state && !closed) { id = state.conversationId; receive({...state,revision:++revision}); }
            return replies;
          });
          tail = operation.then(()=>{},()=>{});
          return operation;
        };
        let observer: ReturnType<typeof watch> | undefined;
        return {
          async start() {
            await update({type:'open',sessionId:id});
            if (!alias || manifest.imports?.[alias]?.entries[entryId]?.allow.some(action=>action==='read')) {
              observer = watch(async () => { await update(); },reason => { error(reason); invalidate(); },signal);
            }
          },
          close() { closed = true; observer?.close(); },
          async command({trigger:_,...message}) {
            if (message.type === 'view-select') return update({type:message.create ? 'open' : 'snapshot',sessionId:message.create ? nextId('create') : sessionId(String(message.id))});
            return update(message);
          },
          async mount() { throw new Error('Only Kanban can mount a Bot.'); },
        };
      },
    }).bot(entryId).open({conversationId:sessionId(options.conversationId ?? nextId('open')),signal});
    const {mount:_,requestTurn:_turn,...controls} = client;
    const chat: EntryChat = Object.freeze({...controls,
      get conversationId() { return client.conversationId; },
      async select(id:string) { await client.select(id); sign(chat,client.snapshot().title); },
      async create() { await client.create(); sign(chat,client.snapshot().title); },
      async delete() { await client.delete(); client.dispose(); },
      async send(text,options = {}) {
        const id = client.conversationId;
        const admitted = await client.send(text,{...options,requestId:nativeId(options.requestId ?? nextId('send',id),id)});
        registerReference(chat,identity,{kind:'bot',entryId,conversationId:id,requestId:admitted.requestId,title:client.snapshot().title});
        return receipt(id,admitted.requestId,admitted.status,client.snapshot().title);
      },
    } satisfies EntryChat);
    return sign(chat,client.snapshot().title);
  }
  async function submit(text:string, options:Ask, wait:boolean) {
    const id = sessionId(options.conversationId ?? nextId('conversation'));
    const requestId = nativeId(options.requestId ?? nextId(wait ? 'ask' : 'send',id),id);
    const {state} = await invoke({type:wait?'ask':'send',sessionId:id,requestId,text,mode:'followUp',params:options.params ?? {}},options.signal);
    const task = receipt(state.conversationId,requestId,state.queue.some(item => item.requestId === requestId)?'queued':'accepted',state.title);
    if (!wait) return task;
    try { return await task.wait({signal:options.signal}); }
    catch (error) {
      if (options.signal?.aborted) await task.stop().catch(() => {});
      throw error;
    }
  }
  return Object.freeze({
    list: () => invoke<BotSummary[]>({type:'list'}), open,
    ask: (text,options = {}) => submit(text,options,true) as Promise<BotTurn>,
    async reconnect(ref) {
      if ('entryId' in ref && ref.entryId !== entryId) throw new Error('The Bot receipt belongs to another entry.');
      const id = sessionId(ref.conversationId), requestId = nativeId(ref.requestId,id);
      const {state} = await invoke({type:'snapshot',sessionId:id});
      const turn = botTurn(state,requestId);
      if (turn.status === 'missing') throw new Error('Bot request no longer exists.');
      return receipt(id,requestId,state.queue.some(item => item.requestId === requestId) ? 'queued' : 'accepted',state.title);
    },
    async tools(bindings) {
      const tools:AgentTool[] = [];
      for (const [name,binding] of Object.entries(bindings)) {
        if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(name) || !binding || !['ask','send'].includes(binding.action)
          || typeof binding.description !== 'string' || !binding.description.trim() || binding.present !== undefined && typeof binding.present !== 'boolean') throw new Error('Invalid Bot tool.');
        if (!identity.toolPermissions?.getTool(name)?.enabled) continue;
        const {action,description,present,conversationId} = binding;
        if (present && !host?.present) throw new Error('Conversation cards require a presentation host.');
        tools.push({name,label:name,description,parameters:{type:'object',properties:{text:{type:'string',minLength:1,maxLength:200000}},required:['text'],additionalProperties:false} as AgentTool['parameters'],
          async execute(_id,params,signal) {
            if (!params || typeof params !== 'object' || !('text' in params) || typeof params.text !== 'string' || !params.text.trim() || Object.keys(params).some(key => key !== 'text')) throw new Error('Invalid Bot message.');
            const result = await submit(params.text,{signal,conversationId},action === 'ask');
            if (present) await host!.present!(result);
            return {content:[{type:'text',text:JSON.stringify(result)}],details:{}};
          }});
      }
      return tools;
    },
  } satisfies EntryBotClient);
}
