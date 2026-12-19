import type { WorkflowRunHandle } from '@steamharness/kanban-project';
import type { EntryCallIdentity } from './index';
import type { EntryKanbanClient } from './kanban';
import type { EntryChat, BotTurn, BotReceipt } from './bots';

export interface EntryPresentation { cardId?: string; title?: string; preview?: boolean }
type Presentable = EntryKanbanClient | WorkflowRunHandle | EntryChat | BotTurn | BotReceipt;
type Reference = {kind:'kanban';entryId:string} | {kind:'run';entryId:string;runId:string;title:string}
  | {kind:'bot';entryId:string;conversationId:string;title:string};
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
      if (!ref || ref.identity !== identity) throw new Error('Use a resource from this execution context.');
      if (!present) throw Object.assign(new Error('Open this project in local CLI Web or Studio.'),{code:'ENTRY_RUNTIME_UNAVAILABLE'});
      identity.abortSignal?.throwIfAborted();
      if (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).some(key => !['title','cardId','preview'].includes(key))
        || (ref.target.kind !== 'kanban' && options.preview !== undefined)) throw new Error('Invalid entry presentation options.');
      await present(ref.target,structuredClone(options));
    },
  });
}
