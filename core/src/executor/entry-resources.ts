import { AsyncLocalStorage } from "node:async_hooks";
import { createEntriesContext, selectProjectEntry, type EntryCallIdentity, type ResolvedProjectEntry } from "../entries/index";
import { createEntryUI } from '../entries/presentation';
import { currentBotRequestId } from '../agent/bot-lifecycle';
import { runPresentationCardAction } from '../agent/capabilities/presentation-card';
import type { ProjectRuntimeInfo } from "../runtime-info";
import type { RunContext } from "../types/context";
import type { RunLocalProjectOptions } from "./index";

const entryCallDepth = new AsyncLocalStorage<number>();

export type EntryDeclaration = ResolvedProjectEntry & { projectId: string; entryId: string };

export function createExecutorResources(declaration: EntryDeclaration, options: RunLocalProjectOptions, context: () => RunContext) {
  const { manifest, projectDir, registration } = declaration;
  const identity: EntryCallIdentity = {
    actor: options.actor ?? { isSystemAdmin: false }, projectId: declaration.projectId, sourceEntryId: declaration.entryId,
    get sourceConversationId() { return context().conversation.conversationId; },
    get sourceRunId() { return String(context().metadata?.runId ?? ''); },
    get abortSignal() { return context().abortSignal; },
    get toolPermissions() { return context().toolPermissions; },
  };
  const boards = registration.type === 'bot' && !options.readOnly ? options.entryKanbanHost : undefined;
  const runs = registration.type === 'bot' && !options.readOnly ? options.entryRunHost : undefined;
  const bots = registration.type === 'bot' && !options.readOnly ? options.entryBotHost : undefined;
  const ui = createEntryUI(identity, (boards || runs || bots) && options.onRuntimeEvent && (async (ref, presentation) => {
    const {entryId} = ref, target = selectProjectEntry(manifest,entryId);
    if (ref.kind === 'run' ? !runs || target.type !== 'workflow' : ref.kind === 'bot' ? !bots || target.type !== 'bot' : !boards || target.type !== 'kanban') throw new Error('Entry unavailable.');
    await options.authorizeEntry?.(entryId, 'present', identity.actor);
    const descriptor = await runPresentationCardAction(context(), {action:'upsert',kind:ref.kind === 'kanban' ? 'kanban' : 'project',
      cardId:presentation.cardId ?? (ref.kind === 'run' ? `run:${ref.runId}` : ref.kind === 'bot' ? `bot:${ref.conversationId}` : `kanban:${entryId}`),
      title:presentation.title ?? (ref.kind === 'kanban' ? target.name : ref.title || target.name).slice(0,200),
      preview:presentation.preview ?? false, pinned:false, target:{source:'current',entryId}});
    const card = ref.kind === 'run' ? {...descriptor as object,kind:'run',runId:ref.runId}
      : ref.kind === 'bot' ? {...descriptor as object,kind:'bot',conversationId:ref.conversationId} : descriptor;
    identity.abortSignal?.throwIfAborted();
    await options.onRuntimeEvent!({type:'entry_presented', projectName:manifest.name, runId:options.runId!,
      requestId:currentBotRequestId(identity.projectId,identity.sourceEntryId) ?? options.runId!,card});
  }));
  return {
    projectId: declaration.projectId,
    entryId: declaration.entryId,
    runtimeInfo: {
      host: options.runtimeHost,
      uploadDirectory: options.uploadDirectory,
      project: {
        name: manifest.name,
        version: manifest.version,
        directory: projectDir,
        entry: { entryId: registration.entryId, name: registration.name, type: registration.type },
      },
    } satisfies ProjectRuntimeInfo,
    actor: options.actor,
    ui,
    entries: createEntriesContext(manifest, identity, {
      async list(entryId, identity) {
        await options.authorizeEntry?.(entryId, undefined, identity.actor);
        const { inspectLocalProjectStructure } = await import("./index");
        return inspectLocalProjectStructure({ projectDir: declaration.projectDir, entryId }).entrypoints ?? [];
      },
      async run(entryId, entrypointId, args, identity) {
        if (identity.abortSignal?.aborted) throw identity.abortSignal.reason;
        const depth = entryCallDepth.getStore() ?? 0;
        if (depth >= 16) throw new Error("Cross-entry call depth exceeds 16.");
        await options.authorizeEntry?.(entryId, entrypointId, identity.actor);
        const policy = identity.toolPermissions?.getTool(`entry:${entryId}:${entrypointId}`);
        if (policy?.enabled === false) throw new Error("The caller disabled this entry operation.");
        if (policy) await identity.toolPermissions!.requireToolApproval({ name: `entry:${entryId}:${entrypointId}`, arguments: args });
        const { runLocalProjectWithReport } = await import("./index");
        // Keep host permissions; the Bot engine check belongs to the parent conversation.
        const report = await entryCallDepth.run(depth + 1, () => runLocalProjectWithReport({ ...options, uploadDirectory: undefined, expectedBotEngine: undefined, entryCall: { entryId: identity.sourceEntryId, conversationId: identity.sourceConversationId, runId: identity.sourceRunId }, projectDir: declaration.projectDir, entryId, entrypointId, args: [...args], configuration: undefined, configurationRunId: undefined, runId: undefined, conversationId: undefined, hostInput: undefined, actor: identity.actor, abortSignal: identity.abortSignal, inheritedToolPermissions: identity.toolPermissions, onRuntimeEvent: undefined, onDefinedNodes: undefined }));
        if (report.status !== "success") throw new Error(`Entry "${entryId}" operation "${entrypointId}" failed: ${JSON.stringify(report.result)}`);
        if (!report.result.ok) throw new Error(report.result.error.message);
        const { readEntrypointOutput } = await import("../workflow/index");
        return readEntrypointOutput(report.result.data);
      },
    }, options.entryConversationHost && { async invoke(entryId, action, input, identity) {
      if (options.readOnly && action !== "list" && action !== "snapshot") throw new Error("Resource readers cannot mutate conversations.");
      await options.authorizeEntry?.(entryId, action, identity.actor);
      identity.abortSignal?.throwIfAborted();
      return options.entryConversationHost!.invoke(entryId, action, input, identity);
    } }, options.entryCall, boards && {async invoke(entryId,input,caller) {
      await options.authorizeEntry?.(entryId,String(input.method ?? input.action),caller.actor);
      if (input.action === 'call' || input.action === 'describe') {
        const target = selectProjectEntry(manifest,entryId).businessMethods![String(input.method)]!;
        await options.authorizeEntry?.(target.entryId,target.entrypointId,caller.actor);
      }
      caller.abortSignal?.throwIfAborted();
      return boards.invoke(entryId,input,caller);
    }}, runs && {
      observe: (entryId,refresh) => runs.observe(entryId,refresh),
      present: run => ui.present(run),
      async invoke(entryId,input,caller) {
        await options.authorizeEntry?.(entryId,String(input.entrypointId ?? input.action),caller.actor);
        caller.abortSignal?.throwIfAborted();
        return runs.invoke(entryId,input,caller);
      },
    }, bots && {
      observe: (entryId,refresh) => bots.observe(entryId,refresh),
      present: resource => ui.present(resource),
      async invoke(entryId,input,caller) {
        await options.authorizeEntry?.(entryId,String(input.action ?? input.type),caller.actor);
        caller.abortSignal?.throwIfAborted();
        return bots.invoke(entryId,input,caller);
      },
    }),
  };
}
