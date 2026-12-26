import { AsyncLocalStorage } from 'node:async_hooks';
import { prepareRunInput } from '@steamharness/kanban-project';
import type { EntryRunHost } from '../entries';
import type { RunLocalProjectOptions } from './index';

const ancestry = new AsyncLocalStorage<readonly string[]>();

/** A single-shot Core/CLI invocation has no persistent controller or UI. */
export function localRunHost(projectDir: string, options: RunLocalProjectOptions): EntryRunHost {
  return {
    observe: () => () => {},
    async invoke(entryId, input, identity) {
      if (input.action !== 'call' && input.action !== 'operations') {
        throw Object.assign(new Error('Persistent runs require local CLI Web or Studio.'), {code:'ENTRY_RUNTIME_UNAVAILABLE'});
      }
      const {inspectLocalProjectStructure,resolveLocalProjectParams,runLocalProjectWithReport} = await import('./index');
      const operations = inspectLocalProjectStructure({projectDir,entryId}).entrypoints ?? [];
      if (input.action === 'operations') return operations.map(({id,title,description}) => ({id,title,description}));
      const chain = [...(ancestry.getStore() ?? []), identity.sourceEntryId];
      if (chain.includes(entryId) || chain.length > 16) throw Object.assign(new Error('Circular Workflow call or maximum call depth exceeded.'),{code:'ENTRY_CALL_CYCLE'});
      const target = operations.find(operation => operation.id === input.entrypointId);
      if (!target) throw new Error('Unknown Workflow operation.');
      const {abortSignal,actor} = identity;
      const scope = {projectDir,entryId,entrypointId:target.id,abortSignal,env:options.env,storage:options.storage};
      const {args} = await prepareRunInput(target.params ?? [],input.params as Record<string,unknown>,
        target.paramResolver?.enabled ? async args => (await resolveLocalProjectParams({...scope,
          request:{args,draftText:'',inputMode:'form',trigger:{kind:'init'}}})).params : undefined, abortSignal);
      const report = await ancestry.run(chain, () => runLocalProjectWithReport({
        ...scope, args, actor, authorizeEntry:options.authorizeEntry,entryProjectHost:options.entryProjectHost,
        toolPermissionPolicies:Object.fromEntries((target.tools ?? []).map(tool => [tool.name, {
          enabled: tool.enabled !== false && identity.toolPermissions?.getTool(tool.name)?.enabled !== false, autoApprove:false,
        }])),
        workdir:options.workdir, providers:options.providers, nodeHooks:options.nodeHooks, runtimeHost:options.runtimeHost,
        entryCall:{entryId:identity.sourceEntryId,conversationId:identity.sourceConversationId,runId:identity.sourceRunId},
      }));
      if (report.status === 'waiting_for_input') throw new Error('This operation requires user input. Use workflow.start() instead.');
      if (!report.result.ok) throw new Error(report.result.error.message);
      if (report.status !== 'success') throw new Error(report.error?.message ?? 'Workflow operation failed.');
      const { readEntrypointOutput } = await import('../workflow/index');
      return readEntrypointOutput(report.result.data);
    },
  };
}
