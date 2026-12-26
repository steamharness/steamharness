import type { KanbanJsonValue } from './index';

export type WorkflowParams = Record<string, KanbanJsonValue>;
export type WorkflowMountOptions = { mode?: 'workspace'; runId?: string } | { mode: 'run' | 'preview'; runId: string };
export interface WorkflowView { dispose(): void }
export interface KanbanWorkflowRun {
  id: string; title: string; entrypointId?: string; createdAt: number; updatedAt: number;
  status: 'running' | 'waiting_for_input' | 'success' | 'failed' | 'aborted' | 'timed_out' | 'interrupted';
  total: number; revision: number; error?: string;
  pendingInput?: { title: string; requestId: string };
}
export interface KanbanWorkflowPage {
  run: KanbanWorkflowRun; items: Record<string, unknown>[]; total: number; page: number; pageSize: number; revision: number;
  files: { id: string; name: string; mimeType: string; size?: number }[];
}
export type WorkflowCompletion = KanbanWorkflowRun & { output?: KanbanWorkflowPage };
export interface KanbanTimelineQuery {
  from?: number; to?: number; at?: number; limit?: number;
  position?: number; direction?: 'previous' | 'next';
}
export interface KanbanTimelinePoint {
  id: string; position: number; timestamp: number; kind: string; title: string;
  imageFileId?: string; fields: {label: string; value: string}[];
}
export interface KanbanWorkflowTimeline {
  run: KanbanWorkflowRun; runId: string; total: number; revision: number;
  bounds: {from: number; to: number} | null; from: number; to: number;
  frames: KanbanTimelinePoint[];
  buckets: {from: number; to: number; snapshot: number; click: number; input: number}[];
  selection: {point: KanbanTimelinePoint; item: Record<string, unknown>; frame: KanbanTimelinePoint | null; nearby: KanbanTimelinePoint[]} | null;
}
export interface WorkflowRunHandle {
  readonly id: string;
  snapshot(): Promise<KanbanWorkflowRun>;
  subscribe(listener: (state: KanbanWorkflowRun) => void, onError?: (error: Error) => void): () => void;
  wait(options?: { signal?: AbortSignal }): Promise<WorkflowCompletion>;
  page(options?: { page?: number }): Promise<KanbanWorkflowPage>;
  timeline(query?: KanbanTimelineQuery): Promise<KanbanWorkflowTimeline>;
  stop(): Promise<KanbanWorkflowRun>;
  readImage(fileId: string): Promise<{mimeType: string; buffer: ArrayBuffer}>;
  dispose(): void;
}
export interface RunOperations {
  list(options?: {offset?: number; limit?: number}): Promise<{runs: KanbanWorkflowRun[]; total: number; activeRunId?: string; activeRunIds?: string[]; nextOffset?: number}>;
  call(operation: string, params?: WorkflowParams, options?: { requestId?: string }): Promise<unknown>;
  start(operation: string, params?: WorkflowParams, options?: { requestId?: string; title?: string }): Promise<WorkflowRunHandle>;
  open(runId: string): Promise<WorkflowRunHandle>;
}
export interface WorkflowClient extends RunOperations {
  mount(container: HTMLElement, options?: WorkflowMountOptions): Promise<WorkflowView>;
}

/** Serialized into the sandbox. Only reads are refreshed on reconnect. */
export function createRunClients(request: (operation: string, input: Record<string, unknown>) => Promise<any>, invalid: () => Error,
  observe?: (entryId: string, refresh: () => void) => () => void,
  issued?: (handle: WorkflowRunHandle, state: KanbanWorkflowRun) => void,
  preview?:ReturnType<typeof import('./preview').createPreviewMount>) {
  const subscriptions = new Map<string, Set<() => void>>();
  const active = new Set<() => void>();
  const views = new Set<() => Promise<void>>();
  let generation = 0;
  const clear = () => {
    generation++;
    for (const dispose of [...active]) dispose();
  };
  const changed = (entryId?: string) => {
    for (const [id, listeners] of subscriptions) if (!entryId || id === entryId) for (const refresh of listeners) refresh();
  };
  const reconnect = () => {
    changed();
    for (const reload of views) void reload().catch(() => {});
  };
  function workflow(entryId: string): WorkflowClient {
    const invoke = (action: string, data: Record<string, unknown> = {}) => request('entries.workflow', { ...data, entryId, action });
    const handle = async (opening: Promise<KanbanWorkflowRun>): Promise<WorkflowRunHandle> => {
      const epoch = generation;
      const initial = await opening;
      const { id } = initial;
      if (epoch !== generation || !id) throw invalid();
      let disposed = false, reading = false, dirty = false, last = '';
      let unwatch: (() => void) | undefined;
      const listeners = new Set<{ next: (state: KanbanWorkflowRun) => void; error?: (error: Error) => void }>();
      const check = () => { if (disposed || epoch !== generation) throw new Error('Workflow handle expired.'); };
      const read = async (action: string, options?: object) => {
        check();
        const result = await invoke(action, { ...options, runId: id });
        check();
        return result;
      };
      const refresh = async () => {
        if (reading) { dirty = true; return; }
        reading = true;
        try {
          do {
            dirty = false;
            const state = await read('snapshot');
            const signature = JSON.stringify(state);
            if (signature === last) continue;
            last = signature;
            for (const listener of listeners) {
              try { listener.next(structuredClone(state)); } catch (error) { listener.error?.(error as Error); }
            }
          } while (dirty && listeners.size);
        } catch (error) {
          if ((error as {code?: string}).code !== 'KANBAN_BRIDGE_UNAVAILABLE') {
            for (const listener of listeners) listener.error?.(error as Error);
          }
        } finally {
          reading = false;
          if (dirty && listeners.size) void refresh();
        }
      };
      const detach = () => {
        unwatch?.(); unwatch = undefined;
        const set = subscriptions.get(entryId);
        set?.delete(refresh);
        if (!set?.size) subscriptions.delete(entryId);
        active.delete(dispose);
      };
      const dispose = () => {
        if (disposed) return;
        disposed = true; detach();
        const pending = [...listeners]; listeners.clear();
        for (const listener of pending) listener.error?.(new Error('Workflow handle expired.'));
      };
      const subscribe: WorkflowRunHandle['subscribe'] = (next, error) => {
        check();
        const listener = { next, error };
        listeners.add(listener); last = '';
        if (!subscriptions.has(entryId)) subscriptions.set(entryId, new Set());
        subscriptions.get(entryId)!.add(refresh); active.add(dispose);
        if (!unwatch && observe) unwatch = observe(entryId,refresh);
        void refresh();
        return () => { listeners.delete(listener); if (!listeners.size) detach(); };
      };
      const run = Object.freeze({
        id, snapshot: () => read('snapshot'), subscribe, dispose,
        wait: ({ signal } = {}) => new Promise<WorkflowCompletion>((resolve, reject) => {
          signal?.throwIfAborted();
          let loadingOutput = false;
          const done = () => { unsubscribe(); signal?.removeEventListener('abort', abort); };
          const abort = () => { done(); reject(signal!.reason); };
          const unsubscribe = subscribe(state => {
            if (loadingOutput || state.status === 'running') return;
            if (state.status === 'waiting_for_input') { done(); resolve(state); return; }
            // Stay registered until the last page arrives so disposal also rejects this wait.
            loadingOutput = true;
            void read('page').then(output => resolve({ ...state, output }), reject).finally(done);
          }, error => { done(); reject(error); });
          signal?.addEventListener('abort', abort, { once: true });
        }),
        page: options => read('page', options), timeline: query => read('timeline', query), stop: () => read('stop'),
        async readImage(fileId) {
          const file = await read('file', { fileId });
          return { mimeType: file.mimeType, buffer: Uint8Array.from(atob(file.base64), c => c.charCodeAt(0)).buffer };
        },
      } satisfies WorkflowRunHandle);
      issued?.(run,initial);
      return run;
    };
    return Object.freeze({
      list: options => invoke('list', { ...options }),
      call: (entrypointId, params = {}, options = {}) => invoke('call', { entrypointId, params, requestId: options.requestId ?? crypto.randomUUID() }),
      start: (entrypointId, params = {}, options = {}) => handle(invoke('start', { entrypointId, params, title: options.title, requestId: options.requestId ?? crypto.randomUUID() })),
      open: runId => handle(invoke('snapshot', { runId })),
      async mount(container, options = {}) {
        if (!(container instanceof HTMLElement)) throw invalid();
        const epoch = generation, { mode = 'workspace', runId } = options;
        if (mode==='preview') {
          if (!runId || !preview) throw invalid();
          return preview(container,{entryId,kind:'workflow',runId});
        }
        let viewId = crypto.randomUUID();
        const frame = document.createElement('iframe');
        frame.title = 'Workflow'; frame.setAttribute('sandbox', 'allow-scripts');
        frame.style.cssText = 'display:block;width:100%;height:100%;border:0';
        const release = (id: string) => invoke('unmount', { viewId: id }).catch(() => {});
        const load = async (id: string) => {
          const { url } = await invoke('mount', { mode, runId, viewId: id });
          if (epoch !== generation || !active.has(dispose) || viewId !== id || !url) {
            void release(id); throw invalid();
          }
          frame.src = new URL(url, location.href).href;
        };
        const reload = async () => {
          const old = viewId;
          await release(old);
          if (active.has(dispose) && old === viewId) await load(viewId = crypto.randomUUID());
        };
        const dispose = () => {
          if (!active.delete(dispose)) return;
          views.delete(reload); frame.remove(); void release(viewId);
        };
        active.add(dispose);
        try {
          await load(viewId);
          views.add(reload);
          container.append(frame);
          return Object.freeze({ dispose });
        } catch (error) { dispose(); throw error; }
      },
    } satisfies WorkflowClient);
  }
  return { workflow, changed, reconnect, clear };
}

/** Worker calls have no browser, native input channel or permission to submit a confirmation. */
export function validateRunOperation(entryId: string, input: Record<string, unknown>) {
  if (input.entryId !== entryId || input.action === 'mount' || input.action === 'unmount') throw new Error('Invalid run operation.');
  if (input.action === 'operations') {
    if (Object.keys(input).some(key => !['entryId','action'].includes(key))) throw new Error('Invalid operation lookup.');
    validateWorkflowCall({entryId,action:'list'});
    return;
  }
  if (input.action === 'describe') {
    if (Object.keys(input).some(key => !['entryId','action','entrypointId'].includes(key))) throw new Error('Invalid operation lookup.');
    validateWorkflowCall({...input,action:'call',requestId:'describe',params:{}});
    return;
  }
  validateWorkflowCall(input);
}
export function validateWorkflowCall(input: Record<string, unknown>): void {
  if (typeof input.entryId !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(input.entryId)) throw new Error('Invalid Workflow entry.');
  const fields: Record<string, string[]> = {
    list: ['offset','limit'], call: ['entrypointId','params','requestId'], start: ['entrypointId','params','requestId','title'],
    snapshot: ['runId'], stop: ['runId'], page: ['runId','page'], file: ['runId','fileId'],
    timeline: ['runId','from','to','at','position','direction','limit'], mount: ['mode','runId','viewId'], unmount: ['viewId'],
  };
  if (typeof input.action !== 'string' || !Object.hasOwn(fields, input.action)
    || Object.keys(input).some(key => !['entryId', 'action', ...fields[String(input.action)]!].includes(key))) throw new Error('Invalid Workflow action.');
  if (JSON.stringify(input).length > 262144) throw new Error('Workflow request is too large.');
  const text = (value: unknown, name: string) => { if (typeof value !== 'string' || !value.trim() || value.length > 200) throw new Error(`Invalid ${name}.`); };
  const integer = (value: unknown, name: string, min: number, max: number) => { if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) throw new Error(`Invalid ${name}.`); };
  if (input.action === 'mount' || input.action === 'unmount') {
    if (typeof input.viewId !== 'string' || !/^[a-f0-9-]{36}$/.test(input.viewId)) throw new Error('Invalid Workflow view.');
    if (input.action === 'mount') {
      if (!['workspace', 'run'].includes(String(input.mode)) || typeof input.mode !== 'string') throw new Error('Invalid Workflow layout.');
      if (input.mode === 'run' || input.runId !== undefined) text(input.runId, 'runId');
    }
  }
  if (input.action === 'start' || input.action === 'call') {
    text(input.requestId, 'requestId');
    if (input.title !== undefined) text(input.title, 'title');
    if (typeof input.entrypointId !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_.-]{0,99}$/.test(input.entrypointId)) throw new Error('Invalid Workflow operation.');
    if (!input.params || typeof input.params !== 'object' || Array.isArray(input.params)) throw new Error('Invalid Workflow parameters.');
  }
  if (['snapshot', 'page', 'timeline', 'stop', 'file'].includes(String(input.action))) text(input.runId, 'runId');
  if (input.action === 'timeline') {
    for (const key of ['from', 'to', 'at', 'position']) if (input[key] !== undefined) integer(input[key], key, 0, 8_640_000_000_000_000);
    if (input.from !== undefined && input.to !== undefined && Number(input.from) > Number(input.to)) throw new Error('Invalid timeline range.');
    if (input.direction !== undefined && (!['previous', 'next'].includes(String(input.direction)) || input.position === undefined)) throw new Error('Invalid timeline direction.');
    if (input.limit !== undefined) integer(input.limit, 'limit', 1, 48);
  }
  if (input.action === 'file') text(input.fileId, 'fileId');
  if (input.page !== undefined) integer(input.page, 'page', 1, Number.MAX_SAFE_INTEGER);
  if (input.offset !== undefined) integer(input.offset, 'offset', 0, Number.MAX_SAFE_INTEGER);
  if (input.limit !== undefined && input.action !== 'timeline') integer(input.limit, 'limit', 1, 100);
}
