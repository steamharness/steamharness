import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { validateWorkflowCall } from '@steamharness/kanban-project';
import type { Controller } from './workflow-controller';
import type { RunRecord } from './workflow-workspace';
import { projectParamArgs, projectFormValue, validateProjectValues, type Runtime, type Project, type ParamValues, type ParamState } from './workflow-types';
import { readEntrypointOutput } from 'steamharness';
import { projectParamsToMcpJsonSchema, type McpParamDefinition } from '@steamharness/workflow-mcp';

/** Both calls and durable runs obey the target's declared form, never a caller-provided argv. */
export async function workflowInput(project: Project, runtime: Runtime, operation: string, input: Record<string, unknown>, signal?: AbortSignal) {
  const target = project.entrypoints.find(item => item.id === operation);
  if (!target) throw new Error('Unknown Workflow operation.');
  const fields = target.fields ?? [];
  if (Object.keys(input).some(name => !fields.some(field => field.name === name))) throw new Error('Unknown Workflow parameter.');
  const params: ParamValues = Object.fromEntries(fields.map(field => {
    const value = Object.hasOwn(input, field.name) ? input[field.name] : undefined;
    if (value !== undefined && (field.userSetting?.key === 'agent.permissionPolicy' || field.userSetting?.mode === 'fixed')) {
      throw new Error('The host manages this parameter.');
    }
    if (value != null && field.format !== 'json' && field.type !== 'file' && field.control !== 'audio') {
      const many = field.multiple || field.control === 'checkboxes';
      if (Array.isArray(value) ? !many || value.some(item => !['string','boolean','number'].includes(typeof item)) : typeof value === 'object') throw new Error('Invalid Workflow parameter.');
    }
    return [field.name, projectFormValue(field, value ?? field.defaultValue ?? (field.type === 'boolean' ? 'false' : ''))];
  }));
  let states: Record<string, ParamState> = {};
  if (target.paramResolver?.enabled) {
    signal?.throwIfAborted();
    const result = await runtime.resolveParams(project, { args: projectParamArgs(fields, params), draftText: '', inputMode: 'form', trigger: { kind: 'init' } }, operation);
    states = result.params ?? {};
    for (const field of fields) {
      const patch = states[field.name];
      if (patch?.value === null) delete params[field.name];
      else if (patch?.value !== undefined) params[field.name] = patch.value;
      else if (patch?.disabled) delete params[field.name];
    }
  }
  signal?.throwIfAborted();
  validateProjectValues(fields, params, states);
  return { params, states, args: projectParamArgs(fields, params, states) };
}

/** Reuses the entry's native controller, journal and execution lease. */
export class EntryWorkflows {
  private readonly pending = new Map<string, { signature: string; result: Promise<unknown> }>();
  constructor(private readonly controller: Controller, private readonly project: Project, private readonly runtime: Runtime) {}
  private summary(run: RunRecord) {
    return { id: run.id, title: run.title, entrypointId: run.entrypointId, status: run.status, createdAt: run.createdAt,
      updatedAt: run.updatedAt, total: run.outputSummary?.total ?? run.items.length, revision: run.outputSummary?.revision ?? run.updatedAt, error: run.error,
      pendingInput: run.pendingInput && { requestId: run.pendingInput.requestId, title: run.pendingInput.title } };
  }
  describe(operation: string) {
    const entry = this.project.entrypoints.find(item => item.id === operation);
    if (!entry) throw new Error('Unknown Workflow operation.');
    // Only describe public inputs. Runtime defaults and user credentials never belong in the model's schema.
    const fields = entry.fields.filter(field => field.userSetting?.mode !== 'fixed' && field.userSetting?.key !== 'agent.permissionPolicy');
    const schema = projectParamsToMcpJsonSchema(fields.map(({name,type,control,label,description,required,options,multiple,range}) =>
      ({name,type,control,label,description,required,options,multiple,range} as McpParamDefinition)), 'server');
    for (const field of fields) if (field.format === 'json') schema.properties[field.name] = {description:field.description ?? field.label ?? field.name};
    return {description:entry.description || entry.title || entry.id,inputSchema:schema};
  }
  async invoke(input: Record<string, unknown>, sourceEntryId: string, readOnly = false, signal?: AbortSignal, source?: {conversationId?:string;runId?:string}): Promise<unknown> {
    signal?.throwIfAborted();
    validateWorkflowCall(input);
    if (input.entryId !== this.project.entryId) throw new Error('Workflow entry identity changed.');
    if (readOnly && !['list', 'snapshot', 'page', 'timeline', 'file'].includes(String(input.action))) throw new Error('Read-only views cannot control a Workflow.');
    if (input.action === 'list') {
      const offset = Number(input.offset ?? 0), limit = Number(input.limit ?? 50);
      return { runs: this.controller.runs.slice(offset, offset + limit).map(run => this.summary(run)), total: this.controller.runs.length,
        activeRunId: this.controller.occupied?.id, nextOffset: offset + limit < this.controller.runs.length ? offset + limit : undefined };
    }
    if (input.action === 'start' || input.action === 'call') {
      const requestId = String(input.requestId), entrypointId = String(input.entrypointId), params = input.params as Record<string, unknown>;
      if (!this.project.entrypoints.some(entry => entry.id === entrypointId)) throw new Error('Unknown Workflow operation.');
      const signature = createHash('sha256').update(JSON.stringify([entrypointId, Object.entries(params).sort(([a], [b]) => a.localeCompare(b)), input.title ?? null])).digest('hex');
      const key = JSON.stringify([sourceEntryId,source?.conversationId,input.action,requestId]);
      const pending = this.pending.get(key);
      if (pending) {
        if (pending.signature !== signature) throw new Error('Request id already has different parameters.');
        return pending.result;
      }
      const existing = input.action === 'start' && this.controller.runs.find(run => run.entryRequest?.sourceEntryId === sourceEntryId
        && run.entryRequest.conversationId === source?.conversationId && run.entryRequest.requestId === requestId);
      if (existing) { if (existing.entryRequest!.signature !== signature) throw new Error('Request id already has different parameters.'); return this.summary(existing); }
      const result = (async () => {
        const prepared = await workflowInput(this.project, this.runtime, entrypointId, params, signal);
        signal?.throwIfAborted();
        if (input.action === 'call') {
          const runId = crypto.randomUUID();
          const report = await this.runtime.run({ project: this.project, runId, conversationId: runId, entrypointId, args: prepared.args,
            entryCall: { entryId: sourceEntryId, ...source }, abortSignal: signal }, () => {});
          if (report.status !== 'success') throw new Error(report.error?.message ?? report.result?.error?.message ?? 'Workflow operation failed.',
            { cause: report.error ?? report.result?.error });
          return readEntrypointOutput(report.result?.data ?? report.output);
        }
        return this.summary(await this.controller.start({ entrypointId, params: prepared.params, states: prepared.states,
          title: input.title as string | undefined, inputMode: 'form', entryRequest: { sourceEntryId, ...source, requestId, signature } },signal));
      })();
      this.pending.set(key, { signature, result });
      try { return await result; } finally { this.pending.delete(key); }
    }
    const run = this.controller.runs.find(run => run.id === input.runId);
    if (!run) throw new Error('Run no longer exists.');
    if (input.action === 'snapshot') return this.summary(run);
    if (input.action === 'stop') {
      if (this.controller.occupied?.id === run.id) await this.controller.stop();
      return this.summary(run);
    }
    if (input.action === 'page') {
      const page = await this.controller.outputPage(run.id, input.page as number | undefined);
      return { ...page, run: this.summary(run), files: page.files.map(file => ({ id: file.id, name: file.name, mimeType: file.mimeType, size: file.size })) };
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
