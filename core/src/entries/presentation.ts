import type { WorkflowRunHandle } from '@steamharness/kanban-project';
import type { EntryCallIdentity } from './index';
import type { EntryKanbanClient } from './kanban';
import type { EntryChat, BotTurn, BotReceipt } from './bots';

export interface EntryPresentation { cardId?: string; title?: string; preview?: boolean; params?: Record<string, unknown> }
type Presentable = EntryKanbanClient | WorkflowRunHandle | EntryChat | BotTurn | BotReceipt;
type Reference = ( {kind:'kanban';entryId:string} | {kind:'run';entryId:string;runId:string;title:string}
  | {kind:'bot';entryId:string;conversationId:string;requestId?:string;title:string}) & { dependency?: {alias:string; bindingId:string} };
function validatePresentationParams(params: unknown) {
  const invalid = () => { throw new Error('Expected small, public JSON presentation parameters.'); };
  let count = 0;
  const check = (value:unknown, depth:number):void => {
    if (depth > 8 || ++count > 512) return invalid();
    if (value === null || typeof value === 'boolean' || Number.isFinite(value)) return;
    if (typeof value === 'string') {
      if (value.length > 4096 || /<\/?[a-z!]|\bBearer\s+\S+/i.test(value)) invalid();
      return;
    }
    if (Array.isArray(value)) { for (const item of value) check(item,depth + 1); return; }
    if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return invalid();
    for (const [key,item] of Object.entries(value)) {
      if (!key || key.length > 100 || /^(?:__proto__|constructor|prototype)$|password|token|secret|credential|authorization|api[_-]?key/i.test(key)) invalid();
      check(item,depth + 1);
    }
  };
  if (!params || typeof params !== 'object' || Array.isArray(params)) invalid();
  check(params,0);
  if (JSON.stringify(params).length > 16384) invalid();
}

export interface EntryUI {
  present(resource: Presentable, options?: EntryPresentation): Promise<void>;
}
const references = new WeakMap<Presentable,{identity: EntryCallIdentity; target: Reference}>();
export function registerReference(resource: Presentable, identity: EntryCallIdentity, target: Reference) {
  references.set(resource,{identity,target});
}
export function createEntryUI(identity: EntryCallIdentity, present?: (target: Reference, options: EntryPresentation) => Promise<void>): EntryUI {
  return Object.freeze({
    async present(resource: Presentable, options: EntryPresentation = {}) {
      const ref = references.get(resource);
      const foreign = ref?.identity.presentation;
      if (!ref || (foreign?.owner ?? ref.identity) !== identity) throw new Error('Use a resource from this execution context.');
      if (!present) throw Object.assign(new Error('Open this project in local CLI Web or Studio.'),{code:'ENTRY_RUNTIME_UNAVAILABLE'});
      identity.abortSignal?.throwIfAborted();
      if (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).some(key => !['title','cardId','preview','params'].includes(key))
        || (ref.target.kind !== 'kanban' && options.params !== undefined)) throw new Error('Invalid entry presentation options.');
      if (options.params !== undefined) validatePresentationParams(options.params);
      const dependency = foreign && { alias:foreign.alias,bindingId:await foreign.binding(ref.target.entryId) };
      identity.abortSignal?.throwIfAborted();
      await present({...ref.target,dependency},structuredClone(options));
    },
  });
}
