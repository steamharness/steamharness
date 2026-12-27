import { Controller } from './workflow-controller';
import { compareHistoryPins } from './history-pins';
import { t } from './localization';
import { parseProjectArgs, type Draft, type RunRecord } from './workflow-workspace';
import { describeRunArguments } from './workflow-arguments';
import {
  projectParameters, projectParamArgs, projectParamValue, redactProjectData,
  type Runtime, type Project, type ParamState, type ParamValues,
} from './workflow-types';

type Message = Record<string, any>;
export function createProjectActions(controller: Controller, runtime: Runtime, project: Project, revision: () => number, changed: () => void,
  localSelection = false, publicArgs: (args: string[]) => string[] = args => args) {
  const states = new Map<string, Record<string, ParamState>>();
  const epochs = new Map<string, number>();
  let limit = 30, query = '';
  const entry = (id: unknown): string | undefined => {
    const value = typeof id === 'string' && id ? id : project.defaultEntrypoint ?? project.entrypoints[0]?.id;
    if (value && !project.entrypoints.some(item => item.id === value)) { throw new Error('Unknown entrypoint.'); }
    return value;
  };
  const values = (supplied: unknown, id?: string): ParamValues => {
    if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)
      || Object.values(supplied).some(value => typeof value !== 'string' && !(Array.isArray(value) && value.every(item => typeof item === 'string')))) { throw new Error('Invalid parameters.'); }
    return Object.fromEntries(projectParameters(project, id).fields.map(field => [field.name,
      projectParamValue(field, (supplied as ParamValues)[field.name] ?? field.defaultValue ?? (field.type === 'boolean' ? 'false' : ''))]));
  };
  const resolve = async (message: Message, id?: string) => {
    const key = id ?? '', parameters = projectParameters(project, id);
    const params = values(message.params ?? controller.draft(id).values, id);
    const mode = message.inputMode === 'raw' ? 'raw' as const : 'form' as const;
    const epoch = (epochs.get(key) ?? 0) + 1; epochs.set(key, epoch);
    const auth = revision();
    await controller.updateDraft(id, { values: params, rawArgs: String(message.rawArgs ?? controller.draft(id).rawArgs).slice(0, 100_000), inputMode: mode });
    const args = mode === 'raw' ? parseProjectArgs(String(message.rawArgs ?? '[]')) : projectParamArgs(parameters.fields, params, states.get(key));
    const trigger = message.trigger?.kind === 'param' && parameters.fields.some(field => field.name === message.trigger.paramName)
      ? { kind: 'param' as const, paramName: String(message.trigger.paramName) } : { kind: message.trigger?.kind === 'input' ? 'input' as const : 'init' as const };
    const result = parameters.paramResolver?.enabled ? await runtime.resolveParams(project, { args, inputMode: mode, draftText: '', trigger }, id) : { params: {} };
    if (epoch !== epochs.get(key) || auth !== revision()) { throw new Error('Parameters changed. Try again.'); }
    const next = { ...(states.get(key) ?? {}) };
    for (const [name, patch] of Object.entries(result.params ?? {})) {
      if (!parameters.fields.some(field => field.name === name)) { continue; }
      next[name] = { ...next[name], ...patch, options: { ...next[name]?.options, ...patch.options } };
      if (patch.value !== undefined) { params[name] = patch.value === null ? projectParamValue(parameters.fields.find(field => field.name === name)!) : patch.value; }
    }
    states.set(key, next);
    await controller.updateDraft(id, { values: params, rawArgs: String(message.rawArgs ?? controller.draft(id).rawArgs).slice(0, 100_000), inputMode: mode });
    return { params, states: next };
  };
  const publicRun = (record: RunRecord | undefined) => record && ({ ...record,
    outputSummary: record.outputSummary ?? { total: record.items.length, revision: record.updatedAt }, items: [], events: [],
    files: record.files.slice(-100), report: record.report && { ...record.report, output: undefined, result: undefined, files: [] },
  });
  // The arguments are immutable. Streaming updates only need the short preview.
  let previews = new WeakMap<RunRecord, string>(), previewRevision = revision();
  const describe = (record: RunRecord) => {
    // Mask host credentials before shortening a value, so a preview cannot leak a prefix.
    const details = describeRunArguments(publicArgs(record.args), projectParameters(project, record.entrypointId).fields);
    previews.set(record, details.preview);
    return details;
  };
  const state = (selection?: { id?: string }) => {
    if (previewRevision !== revision()) { previews = new WeakMap(); previewRevision = revision(); }
    const selectedId = selection ? selection.id : controller.workspace.selectedId;
    const normalizedQuery = query.toLocaleLowerCase();
    const filtered = controller.runs.filter(record => {
      if (!normalizedQuery) return true;
      const { args, preview } = describe(record);
      return [record.title, record.entrypointId, record.id, preview, args.join(' ')].join(' ').toLocaleLowerCase().includes(normalizedQuery);
    });
    const runs = filtered.sort(compareHistoryPins).slice(0, limit).map(record => {
      const { id, title, pinnedAt, entrypointId, status, createdAt, updatedAt, durationMs, schedule } = record;
      return { id, title, pinnedAt, entrypointId, status, createdAt, updatedAt, durationMs, schedule,
        argumentPreview: previews.get(record) ?? describe(record).preview };
    });
    const occupiedRuns = controller.occupiedRuns.map(record => publicRun(record)!);
    return { runs, selectedId, run: publicRun(controller.runs.find(item => item.id === selectedId)),
      occupiedId: controller.workspace.occupiedId, occupiedIds: controller.occupiedIds,
      occupiedRun: publicRun(controller.occupied), occupiedRuns,
      running: controller.running, runningCount: controller.runs.filter(run => run.status === 'running').length, drafts: controller.workspace.drafts,
      history: { pageSize: 30, total: filtered.length, hasMore: filtered.length > limit, query }, migratedConversations: controller.workspace.migratedConversations };
  };
  return {
    state,
    invalidate: () => { previews = new WeakMap(); states.clear(); for (const [key, value] of epochs) { epochs.set(key, value + 1); } },
    async handle(message: Message): Promise<Message[]> {
      const replies: Message[] = [];
      const id = entry(message.entrypointId);
      if (message.projectUri && message.projectUri !== project.uri) { throw new Error('Project changed.'); }
      switch (message.type) {
        case 'ready': break;
        case 'workflow-history': {
          const nextQuery = String(message.query ?? '').slice(0, 200);
          if (query !== nextQuery || !message.more) { limit = 30; } else { limit = Math.min(limit + 30, 30_000); }
          query = nextQuery; changed(); break;
        }
        case 'workflow-select': await controller.select(message.id ? String(message.id) : undefined, !localSelection); break;
        case 'workflow-rename': {
          if (typeof message.id !== 'string') throw new Error(t('Run no longer exists.'));
          if (typeof message.title !== 'string') throw new Error(t('Enter a run name.'));
          await controller.rename(message.id, message.title);
          break;
        }
        case 'workflow-pin': {
          if (typeof message.id !== 'string' || typeof message.pinned !== 'boolean') throw new Error(t('Invalid pin request.'));
          await controller.setPinned(message.id, message.pinned);
          break;
        }
        case 'workflow-output-page': {
          try { replies.push({ type: 'workflow-output-page', requestId: message.requestId, ...(await controller.outputPage(String(message.runId), message.page, message.pageSize ?? 100)) }); }
          catch (error) { replies.push({ type: 'workflow-output-page', requestId: message.requestId, runId: message.runId, error: (error as Error).message }); }
          break;
        }
        case 'workflow-trace': {
          const run = await controller.materialize(String(message.id));
          if (!run) { throw new Error('Run no longer exists.'); }
          replies.push({ type: 'trace-run', runId: run.id, run }); break;
        }
        case 'workflow-draft': {
          const draft: Partial<Draft> = { values: values(message.params ?? {}, id) };
          if (message.inputMode !== undefined) { draft.inputMode = message.inputMode === 'raw' ? 'raw' : 'form'; }
          if (message.rawArgs !== undefined) { draft.rawArgs = String(message.rawArgs).slice(0, 100_000); }
          epochs.set(id ?? '', (epochs.get(id ?? '') ?? 0) + 1);
          await controller.updateDraft(id, draft); break;
        }
        case 'resolve': {
          try {
            const result = await resolve(message, id);
            replies.push({ type: 'params', projectUri: project.uri, entrypointId: id, requestId: message.requestId, params: result.states, values: result.params });
          } catch (error) { replies.push({ type: 'params', projectUri: project.uri, entrypointId: id, requestId: message.requestId, error: (error as Error).message }); }
          break;
        }
        case 'workflow-run': {
          const resolved = await resolve(message, id);
          const record = await controller.start({ entrypointId: id, params: resolved.params, states: resolved.states,
            inputMode: message.inputMode === 'raw' ? 'raw' : 'form', rawArgs: String(message.rawArgs ?? '[]') });
          replies.push({ type: 'workflow-started', id: record.id }); break;
        }
        case 'workflow-stop':
          if (typeof message.id === 'string' && message.id) await controller.stopRun(message.id);
          else await controller.stop();
          break;
        case 'workflow-resume': await controller.resume(String(message.id), String(message.requestId), message.values ?? {}); break;
        case 'workflow-rerun': await controller.rerun(String(message.id)); break;
        case 'workflow-delete': await controller.remove(String(message.id)); break;
        case 'workflow-export': {
          const record = await controller.materialize(String(message.id));
          if (!record) { throw new Error('Run no longer exists.'); }
          replies.push({ type: 'download', name: `workflow-${record.id}.json`, content: JSON.stringify(redactProjectData(record, [], false), null, 2) }); break;
        }
        case 'tool-policy': {
          const tools = projectParameters(project, id).tools ?? [];
          const policies = Object.fromEntries(tools.map(tool => [tool.name, {
            enabled: typeof message.policies?.[tool.name]?.enabled === 'boolean' ? message.policies[tool.name].enabled : tool.enabled,
            autoApprove: typeof message.policies?.[tool.name]?.autoApprove === 'boolean' ? message.policies[tool.name].autoApprove : tool.autoApprove,
          }]));
          await controller.updateDraft(id, { policies }); break;
        }
        case 'upload': {
          if (!Array.isArray(message.files) || message.files.length > 32 || message.files.some((file: Message) => typeof file?.name !== 'string' || typeof file.data !== 'string' || file.path !== undefined)) { throw new Error('Invalid upload.'); }
          const record = message.runId ? controller.runs.find(record => record.id === message.runId) : undefined;
          if (message.runId && (!record?.pendingInput || record.pendingInput.requestId !== message.requestId || !controller.isOccupied(record.id))) { throw new Error('Input request changed.'); }
          const files = await runtime.uploadFiles(project, record?.scopeId ?? controller.draft(id).scopeId, message.files);
          if (record) { record.files.push(...files); await controller.persist(); changed(); }
          replies.push({ type: 'attachments', entrypointId: id, runId: message.runId, requestId: message.requestId, paramName: message.paramName, files }); break;
        }
        default: throw new Error(`Unsupported workflow action: ${message.type}`);
      }
      return replies;
    },
  };
}
