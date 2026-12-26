import { compareProjectCapabilities, type ProjectCapabilities, type ProjectCapability, type ProjectEntryAccess } from './dependencies';
import { isProjectEntryId, PROJECT_ENTRY_ID_PATTERN, PROJECT_UUID_PATTERN } from './identity';

/** Only the entry selection and operation cross the project sandbox boundary. */
export interface ProjectOperation {
  alias: string;
  entryId: string;
  kind: ProjectEntryAccess['type'];
  input: Record<string, unknown>;
  bindingId?: string;
}
export interface ProjectInvocation extends ProjectOperation {
  sourceEntryId: string;
  sourceRunId?: string;
  sourceConversationId?: string;
  entryChain: string[];
}
export interface ProjectDispatch extends ProjectInvocation {
  projectId: string;
  targetCopy: string;
  sourceProjectId: string;
  bindingId: string;
  grant: ProjectCapabilities;
}
export const PROJECT_CALL_PROTOCOL = 2;
export type ProjectResult = { bindingId: string; value: unknown };
export type ProjectRoute = (request: ProjectInvocation, signal: AbortSignal) => Promise<ProjectResult>;
export type ProjectEndpoint = (request: ProjectDispatch, signal: AbortSignal) => Promise<unknown>;

const failures = {
  PROJECT_DEPENDENCY_UNBOUND: 'Project dependency is not bound or no longer available.',
  PROJECT_CAPABILITY_DENIED: 'This operation is not authorized for the project dependency.',
  PROJECT_BINDING_CHANGED: 'The project dependency changed. Open it again.',
  PROJECT_HISTORY_DENIED: 'This resource does not belong to the project dependency.',
  PROJECT_HOST_UNAVAILABLE: 'The local project execution host is unavailable.',
  PROJECT_CALL_FAILED: 'The target project could not complete this operation.',
  ENTRY_CALL_CYCLE: 'Circular entry call or maximum call depth exceeded.',
  ENTRY_RUNTIME_TIMEOUT: 'Entry request timed out. Check its result before retrying.',
  KANBAN_METHOD_INSTANCE_UNAVAILABLE: 'The selected Kanban instance is no longer available.',
  KANBAN_METHOD_UNAVAILABLE: 'The Kanban does not declare this method.',
};
export function projectError(code: keyof typeof failures) {
  return Object.assign(new Error(failures[code]), {code});
}

/** Repeat this check on both sides of the host, including every operation on a returned handle. */
export function authorizeProjectOperation(request: ProjectOperation, grant?: ProjectCapabilities, offered?: ProjectCapabilities) {
  const {alias,entryId,kind,input} = request;
  const deny = (): never => { throw projectError('PROJECT_CAPABILITY_DENIED'); };
  if (typeof alias !== 'string' || !PROJECT_ENTRY_ID_PATTERN.test(alias) || alias === 'constructor' || !isProjectEntryId(entryId)
    || !input || typeof input !== 'object' || Array.isArray(input) || !grant || !Object.hasOwn(grant.entries,entryId)) return deny();
  const access = grant.entries[entryId]!;
  if (access.type !== kind || compareProjectCapabilities({entries:{[entryId]:access}},offered).length) return deny();
  const allowed: readonly ProjectCapability[] = access.allow;
  const action = kind === 'bot' ? input.type : input.action;
  if (typeof action !== 'string' || kind !== 'bot' && input.entryId !== entryId) return deny();
  if (action === 'mount') {
    if (!allowed.includes('mount') || typeof input.mode!=='string' || !['check','preview','asset'].includes(input.mode)) return deny();
    if (input.mode === 'asset' && kind !== 'kanban') return deny();
    if (input.mode === 'preview' && kind !== 'kanban' && !allowed.includes('read')
      && !(kind === 'bot' && typeof input.requestId === 'string' && (allowed.includes('send') || allowed.includes('ask')))) return deny();
    return access;
  }
  let needed: ProjectCapability[];
  if (kind === 'workflow') {
    if (action === 'call' || action === 'start' || action === 'stop') needed = [action];
    else if (['list','operations','snapshot','page','timeline','file'].includes(action)) needed = ['read'];
    else return deny();
  } else if (kind === 'kanban') {
    if (action !== 'call' && action !== 'instances' && action !== 'invoke') return deny();
    needed = [action];
  } else if (kind === 'bot') {
    if (action === 'ask' || action === 'send' || action === 'stop') needed = [action];
    else if (action === 'open') needed = ['read','send','manage','stop'];
    else if (action === 'snapshot') needed = typeof input.requestId === 'string' ? ['read','send','ask'] : ['read'];
    else if (['trace','logs','list'].includes(action)) needed = ['read'];
    else if (['retry','queue-run','queue-promote'].includes(action)) needed = ['send'];
    else if (['draft','resolve','session-action','queue-edit','queue-cancel-edit','queue-reorder','queue-remove'].includes(action)) needed = ['manage'];
    else return deny();
  } else return deny();
  if (!needed.some(value=>allowed.includes(value))) return deny();
  if (kind === 'bot' && input.editingQueueId !== undefined && !allowed.includes('manage')) return deny();
  return access;
}

export const projectFrameLimit = 1_500_000;
type Frame = Record<string, any>;
/** Duplex, request-scoped stdio RPC. The two directions use separate message names. Never replay a write. */
export function projectChannel<I, O>(outbound: 'project-call' | 'project-dispatch', send: (frame:Frame)=>void,
  receive: (request:I, signal:AbortSignal)=>Promise<unknown>) {
  const inbound = outbound === 'project-call' ? 'project-dispatch' : 'project-call';
  const pending = new Map<string,(error?:Error,value?:O)=>void>();
  const running = new Map<string,AbortController>();
  let closed = false;
  const write = (frame: Frame) => {
    if (closed || JSON.stringify(frame).length > projectFrameLimit) throw projectError('PROJECT_HOST_UNAVAILABLE');
    send(frame);
  };
  return {
    request(request: unknown, signal: AbortSignal): Promise<O> {
      return new Promise((resolve,reject)=>{
        signal.throwIfAborted();
        if (closed || pending.size >= 64) throw projectError('PROJECT_HOST_UNAVAILABLE');
        const requestId = crypto.randomUUID();
        const finish = (error?:Error,value?:O) => {
          if (!pending.delete(requestId)) return;
          clearTimeout(timer); signal.removeEventListener('abort',abort);
          if (error) reject(error); else resolve(value as O);
        };
        const cancel = (reason:Error) => {
          finish(reason);
          try { write({type:`${outbound}-cancel`,requestId}); } catch { /* disconnected */ }
        };
        const abort = () => cancel(signal.reason);
        const timer = setTimeout(()=>cancel(projectError('ENTRY_RUNTIME_TIMEOUT')),115_000);
        pending.set(requestId,finish); signal.addEventListener('abort',abort,{once:true});
        try { write({type:outbound,requestId,request}); } catch { finish(projectError('PROJECT_HOST_UNAVAILABLE')); }
      });
    },
    handle(frame: Frame) {
      const {type,requestId} = frame;
      if (closed || typeof requestId !== 'string' || !PROJECT_UUID_PATTERN.test(requestId)) return false;
      if (type === `${outbound}-result`) {
        pending.get(requestId)?.(frame.code ? projectError(Object.hasOwn(failures,frame.code)?frame.code:'PROJECT_CALL_FAILED') : undefined,frame.value);
      } else if (type === `${inbound}-cancel`) running.get(requestId)?.abort();
      else if (type === inbound) {
        if (running.has(requestId)) return true;
        const task = new AbortController();
        const result = (data:Frame) => write({type:`${inbound}-result`,requestId,...data});
        if (running.size >= 64) { result({code:'PROJECT_HOST_UNAVAILABLE'}); return true; }
        running.set(requestId,task);
        void Promise.resolve().then(()=>receive(frame.request,task.signal)).then(value=>{
          if (!task.signal.aborted) result({value});
        }).catch(error=>{
          if (!task.signal.aborted) result({code:Object.hasOwn(failures,error?.code) ? error.code : 'PROJECT_CALL_FAILED'});
        }).catch(()=>{}).finally(()=>running.delete(requestId));
      } else return false;
      return true;
    },
    close() {
      closed = true;
      for (const task of running.values()) task.abort();
      for (const finish of pending.values()) finish(projectError('PROJECT_HOST_UNAVAILABLE'));
    },
  };
}
