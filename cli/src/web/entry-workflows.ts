import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { prepareRunInput, validateWorkflowCall } from '@steamharness/kanban-project';
import { t } from './localization';
import type { Controller } from './workflow-controller';
import type { RunRecord } from './workflow-workspace';
import type { Runtime, Project, ParamState } from './workflow-types';
import { readEntrypointOutput } from 'steamharness';
import { projectError } from '@steamharness/project-manifest';
import { historyText } from './project-isolation';
import { projectParamsToMcpJsonSchema, type McpParamDefinition } from '@steamharness/workflow-mcp';

/** Both calls and durable runs obey the target's declared form, never a caller-provided argv. */
export async function workflowInput(project: Project, runtime: Runtime, operation: string, input: Record<string, unknown>, signal?: AbortSignal) {
  const target = project.entrypoints.find(item => item.id === operation);
  if (!target) throw new Error('Unknown Workflow operation.');
  const fields = target.fields ?? [];
  return prepareRunInput<ParamState>(fields, input, target.paramResolver?.enabled ? async args =>
    (await runtime.resolveParams(project, {args, draftText:'', inputMode:'form', trigger:{kind:'init'}}, operation)).params : undefined, signal, t);
}

/** Reuses the entry's native controller, journal and execution lease. */
export class EntryWorkflows {
  private readonly pending = new Map<string, { signature: string; result: Promise<unknown> }>();
  constructor(private readonly controller: Controller, private readonly project: Project, private readonly runtime: Runtime,
    private readonly localCopy?:string) {}
  private summary(run: RunRecord) {
    return { id: run.id, title: run.title, entrypointId: run.entrypointId, status: run.status, createdAt: run.createdAt,
      updatedAt: run.updatedAt, total: run.outputSummary?.total ?? run.items.length, revision: run.outputSummary?.revision ?? run.updatedAt, error: run.error,
      pendingInput: run.pendingInput && { requestId: run.pendingInput.requestId, title: run.pendingInput.title } };
  }
  describe(operation: string) {
    const entry = this.project.entrypoints.find(item => item.id === operation);
    if (!entry) throw new Error('Unknown Workflow operation.');
    // Only describe public inputs. Runtime defaults and user credentials never belong in the model's schema.
    const fields = entry.fields.filter(field => field.fixedValue === undefined && field.userSetting?.mode !== 'fixed' && field.userSetting?.key !== 'agent.permissionPolicy');
    const schema = projectParamsToMcpJsonSchema(fields.map(({name,type,control,label,description,required,options,multiple,range}) =>
      ({name,type,control,label,description,required,options,multiple,range} as McpParamDefinition)), 'server');
    for (const field of fields) if (field.format === 'json') schema.properties[field.name] = {description:field.description ?? field.label ?? field.name};
    return {description:entry.description || entry.title || entry.id,inputSchema:schema};
  }
  async invoke(input: Record<string, unknown>, sourceEntryId: string, readOnly = false, signal?: AbortSignal,
    source?: {conversationId?:string;runId?:string;projectId?:string}, entryChain?: string[], bindingId?:string,
    access?: {targetCopy:string;allow:readonly string[]}): Promise<unknown> {
    signal?.throwIfAborted();
    validateWorkflowCall(input);
    if (input.entryId !== this.project.entryId) throw new Error('Workflow entry identity changed.');
    if (readOnly && !['list', 'snapshot', 'page', 'timeline', 'file'].includes(String(input.action))) throw new Error('Read-only views cannot control a Workflow.');
    const visible = (run:RunRecord) => (!this.localCopy || run.historyCopy === this.localCopy) && (!bindingId
      || ((!access || run.historyCopy === access.targetCopy) && (run.entryRequest?.bindingId === bindingId || access?.allow.includes('readAllHistory'))));
    const summary = (run:RunRecord) => {
      const state = this.summary(run);
      if (!access) return state;
      if (!access.allow.includes('read')) return {id:run.id,status:run.status};
      if (run.entryRequest?.bindingId !== bindingId) return {...state,pendingInput:undefined,error:undefined};
      return state;
    };
    if (input.action === 'list') {
      const offset = Number(input.offset ?? 0), limit = Number(input.limit ?? 50);
      const runs = this.controller.runs.filter(visible);
      const activeRunIds = this.controller.occupiedRuns.filter(visible).map(run => run.id);
      return { runs: runs.slice(offset, offset + limit).map(summary), total: runs.length,
        activeRunId: activeRunIds[0], activeRunIds,
        nextOffset: offset + limit < runs.length ? offset + limit : undefined };
    }
    if (input.action === 'start' || input.action === 'call') {
      const requestId = String(input.requestId), entrypointId = String(input.entrypointId), params = input.params as Record<string, unknown>;
      if (!this.project.entrypoints.some(entry => entry.id === entrypointId)) throw new Error('Unknown Workflow operation.');
      const signature = createHash('sha256').update(JSON.stringify([entrypointId, Object.entries(params).sort(([a], [b]) => a.localeCompare(b)), input.title ?? null])).digest('hex');
      const key = JSON.stringify([bindingId,sourceEntryId,source?.conversationId,input.action,requestId]);
      const pending = this.pending.get(key);
      if (pending) {
        if (pending.signature !== signature) throw new Error('Request id already has different parameters.');
        return pending.result;
      }
      const existing = input.action === 'start' && this.controller.runs.find(run => run.entryRequest?.sourceEntryId === sourceEntryId && run.entryRequest.bindingId === bindingId
        && run.entryRequest.conversationId === source?.conversationId && run.entryRequest.requestId === requestId);
      if (existing) {
        if (!visible(existing)) throw projectError('PROJECT_HISTORY_DENIED');
        if (existing.entryRequest!.signature !== signature) throw new Error('Request id already has different parameters.');
        return summary(existing);
      }
      const result = (async () => {
        const prepared = await workflowInput(this.project, this.runtime, entrypointId, params, signal);
        signal?.throwIfAborted();
        if (input.action === 'call') {
          const runId = crypto.randomUUID();
          const report = await this.runtime.run({ project: this.project, runId, conversationId: runId, entrypointId, args: prepared.args,
            transientCall: true, toolPermissionPolicies:this.controller.entryPolicies(entrypointId),
            entryCall: { entryId: sourceEntryId, ...source }, entryChain, abortSignal: signal }, () => {});
          if (report.status === 'waiting_for_input') throw new Error('This operation requires user input. Use workflow.start() instead.');
          if (report.status !== 'success') throw new Error(report.error?.message ?? report.result?.error?.message ?? 'Workflow operation failed.',
            { cause: report.error ?? report.result?.error });
          return readEntrypointOutput(report.result?.data ?? report.output);
        }
        return summary(await this.controller.start({ entrypointId, params: prepared.params, states: prepared.states,
          title: input.title as string | undefined, inputMode: 'form', entryRequest: { sourceEntryId, ...source, requestId, signature, entryChain, ...(bindingId && {bindingId}) } },signal));
      })();
      this.pending.set(key, { signature, result });
      try { return await result; } finally { this.pending.delete(key); }
    }
    const run = this.controller.runs.find(run => run.id === input.runId);
    const foreign = bindingId && run?.entryRequest?.bindingId !== bindingId;
    if ((bindingId || this.localCopy) && (!run || !visible(run) || foreign && !['snapshot','page'].includes(String(input.action)))) throw projectError('PROJECT_HISTORY_DENIED');
    if (!run) throw new Error('Run no longer exists.');
    if (input.action === 'snapshot') return summary(run);
    if (input.action === 'stop') {
      if (this.controller.isOccupied(run.id)) await this.controller.stopRun(run.id);
      return summary(run);
    }
    if (input.action === 'page') {
      const page = await this.controller.outputPage(run.id, input.page as number | undefined);
      if (foreign) return {run:summary(run),runId:run.id,page:page.page,pageSize:page.pageSize,total:page.total,revision:page.revision,
        items:historyText(page.items),files:[]};
      return { ...page, run: summary(run), files:page.files.map(file => ({ id: file.id, name: file.name, mimeType: file.mimeType, size: file.size })) };
    }
    if (input.action === 'timeline') {
      const { from, to, at, limit, position, direction } = input;
      const timeline = await this.controller.outputTimeline(run.id, { from, to, at, limit, position, direction } as import('steamharness/runtime-storage').RuntimeTimelineQuery);
      return { ...timeline, run: this.summary(run) };
    }
    if (input.action === 'file') {
      const file = await this.runtime.readFile(this.project, String(input.fileId));
      if (file.reference.conversationId !== run.scopeId || !/^image\/(png|jpeg|webp|gif|avif)$/.test(file.reference.mimeType)) throw new Error('Image does not belong to this run.');
      if ((await stat(file.path)).size > 10 * 1024 * 1024) throw new Error('Run image is too large.');
      const bytes = await readFile(file.path);
      return { mimeType: file.reference.mimeType, base64: bytes.toString('base64') };
    }
    throw new Error('Invalid Workflow action.');
  }
}
