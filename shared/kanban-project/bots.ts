import type { KanbanConversationMountOptions, KanbanConversationUi } from './conversation';

export type BotLayout = 'conversation' | 'workspace' | 'preview';
export type BotParams = Record<string, string | string[]>;
export interface BotSummary { conversationId: string; title: string; pinned: boolean; running: boolean; updatedAt: number }
export interface BotState extends BotSummary {
  entryId: string; revision: number; readOnly: boolean; draft: string; params: BotParams;
  messages: { id: string; role: 'user' | 'assistant'; content: string; status?: string; requestId?: string;
    runId?: string; error?: string; items?: unknown[]; pendingInput?: { title: string; requestId: string } }[];
  queue: { id: string; requestId: string; text: string; position: number }[]; queuePaused: boolean;
  /** A durable Agent acknowledged these requests before publishing the next frame. */
  admittedRequestIds?: string[];
  editingQueueId?: string;
}
export interface BotTurn {
  entryId: string; conversationId: string; requestId: string; messageId?: string;
  status: 'queued' | 'running' | 'waiting_for_input' | 'paused' | 'success' | 'failed' | 'aborted' | 'timed_out' | 'missing';
  text: string; error?: string; pendingInput?: { title: string; requestId: string };
}

/** Match the admitted input, never the latest reply in a shared conversation. */
export function botTurn(state: BotState, requestId: string): BotTurn {
  const ref = { entryId: state.entryId, conversationId: state.conversationId, requestId };
  const answer = state.messages.find(message => message.role === 'assistant' && message.requestId === requestId);
  if (!answer) {
    if (state.admittedRequestIds?.includes(requestId)) return { ...ref, status:'running', text:'' };
    const steered = state.messages.some(message => message.role === 'user' && message.requestId === requestId && message.status === 'steer');
    if (steered) return { ...ref, status:'success', text:'' };
    const queued = state.queue.some(input => input.requestId === requestId);
    const pendingInput = queued && state.messages.find(message => message.pendingInput)?.pendingInput;
    if (pendingInput) return { ...ref, status: 'waiting_for_input', text: '', pendingInput };
    return { ...ref, text: '', status: queued ? state.queuePaused || state.editingQueueId ? 'paused' : 'queued' : 'missing' };
  }
  const status = answer.pendingInput ? 'waiting_for_input' : answer.status === 'cancelled' ? 'aborted' : answer.status;
  return { ...ref, messageId: answer.id, text: answer.content,
    ...(answer.error !== undefined && {error:answer.error}), ...(answer.pendingInput && {pendingInput:answer.pendingInput}),
    status: status && ['waiting_for_input','paused','success','failed','aborted','timed_out'].includes(status) ? status as BotTurn['status'] : 'running' };
}

/** Worker protocol only. No native UI messages, policy changes, files or confirmation replies. */
export function validateBotOperation(input: Record<string, unknown>): void {
  const invalid = () => { throw new Error('Invalid Bot operation.'); };
  const uuid = (id: unknown) => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
  const identifier = (id: unknown) => typeof id === 'string' && /^[a-zA-Z0-9_:.~-]{1,256}$/.test(id);
  const text = (s: unknown, max: number) => typeof s === 'string' && s.length <= max;
  const only = (...keys: string[]) => { if (Object.keys(input).some(key => !['type', ...keys].includes(key))) invalid(); };
  if (input.type === 'list') return only();
  if (!uuid(input.sessionId)) invalid();
  const fields = (...keys: string[]) => only('sessionId', ...keys);
  switch (input.type) {
    case 'open': case 'queue-cancel-edit': case 'queue-run': return fields();
    case 'snapshot':
    case 'stop':
      if (input.requestId !== undefined && !uuid(input.requestId)) invalid();
      return fields('requestId');
    case 'draft':
      if (!text(input.text, 100_000)) invalid();
      return fields('text');
    case 'resolve': case 'send': case 'ask': {
      const params = input.params;
      if (!params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).length > 128
        || Object.entries(params).some(([name,value]) => !/^[\w.-]{1,128}$/.test(name)
          || ['permissionPolicy','__proto__','constructor','prototype'].includes(name)
          || !(text(value, 100_000) || Array.isArray(value) && value.length <= 256 && value.every(item => text(item, 10_000))))) invalid();
      if (input.type === 'resolve') return fields('params');
      if (!uuid(input.requestId) || !text(input.text, 200_000) || !String(input.text).trim()
        || !['followUp','steer','reject'].includes(String(input.mode)) || typeof input.mode !== 'string'
        || input.editingQueueId !== undefined && !identifier(input.editingQueueId)) invalid();
      return fields('text','params','mode','requestId','editingQueueId');
    }
    case 'session-action':
      if (input.id !== input.sessionId) invalid();
      if (input.action === 'rename' && text(input.title,200) && String(input.title).trim()) return fields('action','id','title');
      if (input.action === 'pin' && typeof input.pinned === 'boolean') return fields('action','id','pinned');
      if (input.action === 'delete') return fields('action','id');
      return invalid();
    case 'retry': case 'trace': case 'logs':
      if (!identifier(input.messageId)) invalid();
      return fields('messageId');
    case 'queue-edit': case 'queue-promote': case 'queue-remove':
      if (!identifier(input.id)) invalid();
      return fields('id');
    case 'queue-reorder':
      if (!Array.isArray(input.ids) || input.ids.length > 1000 || !input.ids.every(identifier)) invalid();
      return fields('ids');
    default: return invalid();
  }
}
export interface BotView {
  setMode(mode: BotLayout): Promise<void>;
  update(ui: KanbanConversationUi): Promise<void>;
  retry(requestId: string): void;
  dispose(): void;
}
export interface BotOpenOptions {
  conversationId?: string; draft?: string; locale?: 'en' | 'zh-CN';
  submit?: { entryId: string; entrypointId: string; payload: Record<string, unknown> };
  signal?: AbortSignal;
}
export interface BotClient {
  readonly entryId: string;
  readonly conversationId: string;
  snapshot(): BotState;
  subscribe(listener: (state: BotState) => void, onError?: (error: Error) => void): () => void;
  mount(container: HTMLElement, options?: KanbanConversationMountOptions & { mode?: BotLayout; requestId?:string; ui?: KanbanConversationUi }): Promise<BotView>;
  create(): Promise<void>;
  select(conversationId: string): Promise<void>;
  rename(title: string): Promise<void>;
  pin(pinned: boolean): Promise<void>;
  delete(): Promise<void>;
  setDraft(text: string): Promise<void>;
  setParams(params: BotParams): Promise<void>;
  send(text: string, options?: { params?: BotParams; requestId?: string; mode?: 'followUp' | 'steer' | 'reject'; editingQueueId?: string }): Promise<{ requestId: string; status: 'queued' | 'accepted' }>;
  stop(): Promise<void>;
  retry(messageId: string): Promise<void>;
  trace(messageId: string): Promise<unknown>;
  logs(messageId: string): Promise<unknown>;
  queue: { edit(id: string): Promise<void>; cancelEdit(): Promise<void>; remove(id: string): Promise<void>;
    promote(id: string): Promise<void>; reorder(ids: string[]): Promise<void>; run(): Promise<void> };
  dispose(): void;
}
export interface BotSessionSource {
  list(): Promise<BotSummary[]>;
  open(options?: BotOpenOptions & { existingOnly?: boolean; receiptId?:string }): Promise<BotSession>;
}
interface BotSession extends BotClient {
  requestTurn(requestId:string, stop?:boolean):Promise<BotTurn>;
}
export interface KanbanBotReceipt {
  readonly entryId:string;
  readonly conversationId:string;
  readonly requestId:string;
  readonly status:'accepted'|'queued';
  snapshot():Promise<BotTurn>;
  subscribe(listener:(state:BotTurn)=>void,onError?:(reason:Error)=>void):()=>void;
  wait(options?:{signal?:AbortSignal}):Promise<BotTurn>;
  stop():Promise<void>;
}
export interface KanbanBotEntry {
  list():Promise<BotSummary[]>;
  open(options?:BotOpenOptions):Promise<Omit<BotClient,'send'> & {
    send(text:string, options?:Parameters<BotClient['send']>[1]):Promise<KanbanBotReceipt>;
  }>;
  ask(text:string,options?:{conversationId?:string;requestId?:string;params?:BotParams;signal?:AbortSignal}):Promise<BotTurn>;
  reconnect(reference:Pick<BotTurn,'conversationId'|'requestId'> & {entryId?:string}):Promise<KanbanBotReceipt>;
}

/** Serialized with the page SDK. Receipts follow a request, not the visible chat selection. */
export function createBoardBot(entryId:string, source:BotSessionSource, turn:typeof botTurn):KanbanBotEntry {
  const existing = (conversationId:string,receiptId:string,signal?:AbortSignal) => source.open({conversationId,existingOnly:true,receiptId,signal});
  const receipt = (conversationId:string,requestId:string,status:'accepted'|'queued'):KanbanBotReceipt => {
    const read = async (stop = false) => {
      const session = await existing(conversationId,requestId);
      try { return await session.requestTurn(requestId,stop); } finally { session.dispose(); }
    };
    const subscribe:KanbanBotReceipt['subscribe'] = (listener,onError) => {
      const controller = new AbortController();
      const close = () => controller.abort();
      const fail = (reason:Error) => { if (!controller.signal.aborted) { close(); onError?.(reason); } };
      void existing(conversationId,requestId,controller.signal).then(session => {
        if (!controller.signal.aborted) session.subscribe(state => listener(turn(state,requestId)),fail);
      }).catch(fail);
      return close;
    };
    return Object.freeze({entryId,conversationId,requestId,status,subscribe,snapshot:()=>read(),
      async stop(){ await read(true); },
      wait({signal}={}) {
        return new Promise<BotTurn>((resolve,reject) => {
          signal?.throwIfAborted();
          const done = () => { off(); signal?.removeEventListener('abort',abort); };
          const abort = () => { done(); reject(signal!.reason); };
          const off = subscribe(state => {
            if (state.status !== 'running' && state.status !== 'queued') { done(); resolve(state); }
          },reason => { done(); reject(reason); });
          signal?.addEventListener('abort',abort,{once:true});
        });
      },
    } satisfies KanbanBotReceipt);
  };
  const open:KanbanBotEntry['open'] = async options => {
    const session = await source.open(options);
    const {requestTurn:_,...client} = session;
    return Object.freeze({...client,get conversationId(){return session.conversationId;},
      async send(text:string,options?:Parameters<BotClient['send']>[1]) {
        const id = session.conversationId;
        const sent = await session.send(text,options);
        return receipt(id,sent.requestId,sent.status);
      }});
  };
  return Object.freeze({list:source.list,open,
    async ask(text,options={}) {
      options.signal?.throwIfAborted();
      const chat = await open({conversationId:options.conversationId});
      let task:KanbanBotReceipt;
      try {
        options.signal?.throwIfAborted();
        task = await chat.send(text,{params:options.params,requestId:options.requestId});
      }
      finally { chat.dispose(); }
      try { return await task.wait({signal:options.signal}); }
      catch (error) { if (options.signal?.aborted) await task.stop().catch(()=>{}); throw error; }
    },
    async reconnect(ref) {
      if (ref.entryId !== undefined && ref.entryId !== entryId) throw new Error('The Bot receipt belongs to another entry.');
      const session = await existing(ref.conversationId,ref.requestId);
      try {
        const result = await session.requestTurn(ref.requestId);
        if (result.status === 'missing') throw new Error('Bot request no longer exists.');
        return receipt(result.conversationId,result.requestId,result.status === 'queued' ? 'queued' : 'accepted');
      } finally { session.dispose(); }
    },
  } satisfies KanbanBotEntry);
}

// Serialized into each Kanban sandbox. Keep this factory self-contained: no imports at runtime.
export function createBotClients(transport: {
  request(operation: string, input: Record<string, unknown>): Promise<any>;
  connect(target: Record<string, unknown>, receive: (state: BotState) => void, error: (reason: Error) => void, invalidate: () => void): {
    start(): Promise<void>; close(): void; command(message: Record<string, unknown>): Promise<any[]>;
    mount: BotClient['mount'];
  };
}): { bot(entryId:string): BotSessionSource } {
  return Object.freeze({
    bot: (entryId: string) => Object.freeze({
      list: () => transport.request('conversations.list', { entryId }),
      async open({ conversationId = crypto.randomUUID(), draft, locale, submit, signal, existingOnly,receiptId }: BotOpenOptions & {existingOnly?: boolean;receiptId?:string} = {}): Promise<BotSession> {
        signal?.throwIfAborted();
        const subscribers = new Map<(state: BotState) => void, ((reason: Error) => void) | undefined>();
        let state!: BotState, closed = false;
        const check = () => { if (closed) throw new Error('Bot client is closed.'); };
        const receive = (next: BotState) => {
          if (closed || next.entryId !== entryId || state && next.revision <= state.revision) return;
          state = next;
          for (const [listener, onError] of subscribers) {
            try { listener(structuredClone(state)); } catch (error) { onError?.(error as Error); }
          }
        };
        const dispose = () => {
          if (closed) return;
          closed = true; signal?.removeEventListener('abort', dispose); subscribers.clear(); channel.close();
        };
        const notifyError = (reason:Error) => { for (const onError of subscribers.values()) onError?.(reason); };
        const channel = transport.connect({ entryId, conversationId, draft, locale, submit, existingOnly,...(receiptId && {receiptId}) }, receive,
          notifyError, () => { try { notifyError(new Error('Bot session expired.')); } finally { dispose(); } });
        signal?.addEventListener('abort', dispose, { once: true });
        try { await channel.start(); check(); if (!state) throw new Error('Bot did not return its initial state.'); }
        catch (error) { dispose(); throw error; }
        const command = async (message: Record<string, unknown>) => {
          check();
          const replies = await channel.command({ ...message, sessionId: state.conversationId });
          check();
          return replies;
        };
        const act = async (type: string, fields?: Record<string, unknown>) => { await command({ type, ...fields }); };
        const manage = (action: string, data?: Record<string, unknown>) => act('session-action', { action, id: state.conversationId, ...data });
        const inspect = async (type: string, messageId: string) => (await command({ type, messageId })).find(reply => reply.type === 'preview')?.content;
        return Object.freeze({
          entryId, get conversationId() { return state.conversationId; },
          snapshot() { check(); return structuredClone(state); },
          subscribe(listener, onError) {
            check(); subscribers.set(listener, onError);
            try { listener(structuredClone(state)); } catch (error) { subscribers.delete(listener); throw error; }
            return () => { subscribers.delete(listener); };
          },
          mount: channel.mount,
          async requestTurn(requestId,stop=false) {
            const result = (await command({type:'view-turn',requestId,stop})).find(reply=>reply.type==='bot-turn');
            if (!result) throw new Error('Missing Bot turn.');
            return result.value;
          },
          create: () => act('view-select', { id: crypto.randomUUID(), create: true }),
          select: (id: string) => act('view-select', { id }),
          rename: (title: string) => manage('rename', { title }), pin: (pinned: boolean) => manage('pin', { pinned }),
          delete: () => manage('delete'), setDraft: (text: string) => act('draft', { text }),
          async setParams(params: BotParams) {
            const reply = (await command({ type: 'resolve', params: { ...state.params, ...params }, trigger: { kind: 'init' } })).find(item => item.type === 'params');
            if (!reply || reply.stale || reply.error) throw new Error(reply?.error ?? 'Bot parameters changed.');
          },
          async send(text, options = {}) {
            const requestId = options.requestId ?? crypto.randomUUID();
            const replies = await command({ type: 'send', text, requestId, params: { ...state.params, ...options.params },
              mode: options.mode ?? 'followUp', ...(options.editingQueueId && { editingQueueId: options.editingQueueId }) });
            const receipt = replies.find(item => item.type === 'sent' && item.requestId === requestId);
            if (!receipt) throw new Error('Missing Bot receipt.');
            const admitted = receipt.nativeRequestId ?? requestId;
            return { requestId:admitted, status: state.queue.some(item => item.requestId === admitted) ? 'queued' : 'accepted' };
          },
          stop: () => act('stop'), retry: (messageId: string) => act('retry', { messageId }),
          trace: (id: string) => inspect('trace', id), logs: (id: string) => inspect('logs', id),
          queue: Object.freeze({ edit: (id: string) => act('queue-edit', { id }), cancelEdit: () => act('queue-cancel-edit'),
            remove: (id: string) => act('queue-remove', { id }), promote: (id: string) => act('queue-promote', { id }),
            reorder: (ids: string[]) => act('queue-reorder', { ids }), run: () => act('queue-run') }),
          dispose,
        } satisfies BotSession);
      },
    }),
  });
}
