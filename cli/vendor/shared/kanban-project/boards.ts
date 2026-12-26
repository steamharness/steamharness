import type { KanbanJsonValue } from './index';
import { assertKanbanMethodJson, parseKanbanMethodInvocation, type KanbanMethodState } from './methods';

type Args = Record<string, KanbanJsonValue>;
export type KanbanInstance = KanbanMethodState & { instanceId: string };
export interface KanbanView {
  readonly instanceId: string;
  readonly configurationId: string;
  invoke(method: string, args?: Args): Promise<KanbanJsonValue>;
  dispose(): Promise<void>;
}
export interface KanbanOperations {
  call(method: string, params?: Args, options?: { requestId?: string }): Promise<unknown>;
  instances(): Promise<KanbanInstance[]>;
  invoke(target: Pick<KanbanInstance, 'instanceId' | 'configurationId'>, method: string, args?: Args): Promise<KanbanJsonValue>;
}
export interface KanbanClient extends KanbanOperations {
  mount(container: HTMLElement, options?: { signal?: AbortSignal; mode?:'preview'|'workspace'; params?:Args }): Promise<KanbanView>;
}

/** Only the local execution host can describe a declared business method. No DOM controls over IPC. */
export function validateBoardOperation(entryId: string, input: Record<string, unknown>) {
  if (input.entryId !== entryId || !['call','instances','invoke','describe'].includes(String(input.action))) {
    throw new Error('Invalid Kanban operation.');
  }
  if (input.action === 'describe') {
    if (Object.keys(input).some(key => !['entryId','action','method'].includes(key))) throw new Error('Invalid Kanban method lookup.');
    validateBoardCall({...input, action:'call', requestId:'describe', params:{}});
  } else validateBoardCall(input);
}

const fields: Record<string, string[]> = {
  call: ['method','params','requestId'], instances: [], invoke: ['instanceId','configurationId','method','args'],
  mount: ['viewId'], ready: ['viewId'], unmount: ['viewId'],
};
export function validateBoardCall(input: Record<string, unknown>) {
  const { entryId, action, ...data } = input;
  if (typeof entryId !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(entryId) || typeof action !== 'string'
    || !Object.hasOwn(fields, action) || Object.keys(data).some(key => !fields[action]!.includes(key))) throw new Error('Invalid Kanban entry call.');
  if (action === 'invoke') { parseKanbanMethodInvocation(data); return; }
  if (action === 'call') {
    if (typeof data.method !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/.test(data.method)
      || typeof data.requestId !== 'string' || !data.requestId.trim() || data.requestId.length > 200
      || !data.params || typeof data.params !== 'object' || Array.isArray(data.params)) throw new Error('Invalid Kanban business call.');
    assertKanbanMethodJson(data.params);
  } else if (action !== 'instances' && (typeof data.viewId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(data.viewId))) {
    throw new Error('Invalid Kanban view identity.');
  }
}

/** This factory runs inside the project sandbox. Only the host resolves the target. */
export function createBoardClients(request: (operation: string, input: Record<string, unknown>) => Promise<any>, invalid: () => Error,
  preview?:ReturnType<typeof import('./preview').createPreviewMount>) {
  const views = new Map<string, { dispose(): Promise<void>; detach(): void }>();
  function kanban(entryId: string): KanbanClient {
    const send = (action: string, input?: object) => request('entries.kanban', { ...input, entryId, action });
    const invoke: KanbanClient['invoke'] = ({ instanceId, configurationId }, method, args = {}) =>
      send('invoke', { instanceId, configurationId, method, args });
    return Object.freeze({
      call: (method, params = {}, options = {}) => send('call', { method, params, requestId: options.requestId ?? crypto.randomUUID() }),
      instances: () => send('instances'), invoke,
      async mount(container, { signal,mode,params } = {}) {
        if (mode==='preview') {
          if (!preview) throw invalid();
          return preview(container,{entryId,kind:'kanban'},{signal,params});
        }
        signal?.throwIfAborted();
        if (!(container instanceof HTMLElement)) throw invalid();
        const viewId = crypto.randomUUID(), frame = document.createElement('iframe');
        frame.setAttribute('sandbox', 'allow-scripts'); frame.referrerPolicy = 'no-referrer';
        frame.style.cssText = 'display:block;width:100%;height:100%;border:0';
        const release = () => send('unmount', { viewId }).then(() => {}, () => {});
        let closing: Promise<void> | undefined;
        const detach = () => {
          views.delete(viewId);
          signal?.removeEventListener('abort', dispose);
          frame.remove();
        };
        const dispose = () => {
          if (views.has(viewId)) { detach(); closing = release(); }
          return closing ?? Promise.resolve();
        };
        const check = () => {
          signal?.throwIfAborted();
          if (!views.has(viewId)) throw Object.assign(new Error('Kanban view closed.'), {code:'KANBAN_METHOD_INSTANCE_UNAVAILABLE'});
        };
        views.set(viewId, {dispose, detach}); signal?.addEventListener('abort', dispose, { once:true });
        try {
          const result = await send('mount', {viewId});
          if (!views.has(viewId)) void release();
          check();
          frame.title = result.title; frame.src = new URL(result.url, location.href).href; container.append(frame);
          const { instanceId, configurationId } = await send('ready', {viewId});
          check();
          return Object.freeze({ instanceId, configurationId, dispose,
            async invoke(method: string, args?: Args) {
              check(); const result = await invoke({ instanceId, configurationId }, method, args); check(); return result;
            },
          });
        } catch (error) { void dispose(); signal?.throwIfAborted(); throw error; }
      },
    } satisfies KanbanClient);
  }
  return { kanban, closed(id: string) { views.get(id)?.detach(); }, clear() { for (const view of views.values()) void view.dispose(); } };
}
