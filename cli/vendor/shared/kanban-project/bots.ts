import type { KanbanConversationMountOptions, KanbanConversationUi } from './conversation';

export type BotLayout = 'conversation' | 'workspace';
export type BotParams = Record<string, string | string[]>;
export interface BotSummary { conversationId: string; title: string; pinned: boolean; running: boolean; updatedAt: number }
export interface BotState extends BotSummary {
  entryId: string; revision: number; readOnly: boolean; draft: string; params: BotParams;
  messages: { id: string; role: 'user' | 'assistant'; content: string; status?: string; requestId?: string;
    runId?: string; error?: string; items?: unknown[]; pendingInput?: { title: string; requestId: string } }[];
  queue: { id: string; requestId: string; text: string; position: number }[]; queuePaused: boolean;
  editingQueueId?: string;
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
  mount(container: HTMLElement, options?: KanbanConversationMountOptions & { mode?: BotLayout; ui?: KanbanConversationUi }): Promise<BotView>;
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
export interface KanbanBots {
  list(): Promise<{ entryId: string; name: string; status: string }[]>;
  get(entryId: string): { list(): Promise<BotSummary[]>; open(options?: BotOpenOptions): Promise<BotClient> };
}

// Serialized into each Kanban sandbox. Keep this factory self-contained: no imports at runtime.
export function createBotClients(transport: {
  request(operation: string, input: Record<string, unknown>): Promise<any>;
  connect(target: Record<string, unknown>, receive: (state: BotState) => void, error: (reason: Error) => void, invalidate: () => void): {
    start(): Promise<void>; close(): void; command(message: Record<string, unknown>): Promise<any[]>;
    mount: BotClient['mount'];
  };
}): KanbanBots {
  return Object.freeze({
    list: async () => (await transport.request('entries.list', {})).filter((item: { type: string }) => item.type === 'bot'),
    get: (entryId: string) => Object.freeze({
      list: () => transport.request('conversations.list', { entryId }),
      async open({ conversationId = crypto.randomUUID(), draft, locale, submit, signal }: BotOpenOptions = {}): Promise<BotClient> {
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
        const channel = transport.connect({ entryId, conversationId, draft, locale, submit }, receive,
          reason => { for (const onError of subscribers.values()) onError?.(reason); }, dispose);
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
            return { requestId, status: state.queue.some(item => item.requestId === requestId) ? 'queued' : 'accepted' };
          },
          stop: () => act('stop'), retry: (messageId: string) => act('retry', { messageId }),
          trace: (id: string) => inspect('trace', id), logs: (id: string) => inspect('logs', id),
          queue: Object.freeze({ edit: (id: string) => act('queue-edit', { id }), cancelEdit: () => act('queue-cancel-edit'),
            remove: (id: string) => act('queue-remove', { id }), promote: (id: string) => act('queue-promote', { id }),
            reorder: (ids: string[]) => act('queue-reorder', { ids }), run: () => act('queue-run') }),
          dispose,
        } satisfies BotClient);
      },
    }),
  });
}
