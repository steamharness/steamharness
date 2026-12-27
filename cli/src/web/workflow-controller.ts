import type { WorkflowOutputJournal } from './workflow-history';
import { userSettingsJsonReplacer } from './user-settings';
import { t } from './localization';
import { HistoryUpdates } from './history-pins';
import { entryCardItem } from './resource-cards';
import {
  applyOutputChunk, requirePlanDecision, resolvedProjectValues, validateProjectValues, projectFormValue, projectParameters, projectParamArgs,
  type ConversationSession, type Project, type Runtime, type ResolvedInput, type TimerRecord,
} from './workflow-types';
import {
  parseProjectArgs, projectStorageReferences, type Draft, type RunRecord, type StartInput, type WorkspaceContract,
} from './workflow-workspace';

interface Options {
  historyCopy?: string;
  save(workspace: WorkspaceContract): Promise<void>;
  changed(): void;
  entrySettled?(): void;
  log(message: string): void;
  legacy?: ConversationSession[];
  journal?: WorkflowOutputJournal;
}
interface Task {
  record: RunRecord;
  cancelled: boolean;
  finished: Promise<void>;
  outputWrites: Promise<void>;
  outputFailure?: Error;
}

export class Controller {
  readonly workspace: WorkspaceContract;
  private readonly historyUpdates = new HistoryUpdates();
  private readonly tasks = new Map<string, Task>();
  private disposed = false;
  private eventSave?: ReturnType<typeof setTimeout>;
  private eventSaveUrgent = false;

  constructor(readonly project: Project, private readonly runtime: Runtime, saved: Partial<WorkspaceContract>, private readonly options: Options, observing = false) {
    this.workspace = { version: 1, runs: [], drafts: {}, ...saved };
    for (const record of this.workspace.runs) {
      delete record.submittingInput;
      if (!observing && (record.status === 'running' || record.status === 'waiting_for_input')) {
        record.status = (record.schedule || record.entryRequest) && record.pendingInput ? 'waiting_for_input' : 'interrupted';
        if (record.status === 'interrupted') record.error = t("Run interrupted");
        this.clearTimers(record);
      }
      if (record.status !== 'running' && record.status !== 'waiting_for_input') {
        this.settleNodes(record);
      }
    }
    const savedOccupied = new Set([
      ...(Array.isArray(saved.occupiedIds) ? saved.occupiedIds : []),
      ...(saved.occupiedId ? [saved.occupiedId] : []),
    ]);
    const active = this.workspace.runs.filter(record =>
      observing
        ? record.status === 'running' || record.status === 'waiting_for_input' || !!record.pendingInput
        : !!record.pendingInput,
    );
    const orderedIds = [
      ...active.filter(record => savedOccupied.has(record.id)).map(record => record.id),
      ...active.filter(record => !savedOccupied.has(record.id)).map(record => record.id),
    ];
    this.setOccupiedIds(orderedIds);
    if (!this.workspace.runs.some(record => record.id === this.workspace.selectedId)) { delete this.workspace.selectedId; }
  }

  private setOccupiedIds(ids: string[]): void {
    const unique = [...new Set(ids)];
    if (unique.length) {
      this.workspace.occupiedId = unique[0];
      this.workspace.occupiedIds = unique;
    } else {
      delete this.workspace.occupiedId;
      delete this.workspace.occupiedIds;
    }
  }

  private syncOccupied(): void {
    const ids = this.runs
      .filter(record => this.tasks.has(record.id) || !!record.pendingInput)
      .map(record => record.id);
    this.setOccupiedIds(ids);
  }

  replace(saved: Partial<WorkspaceContract>, options?: { observing?: boolean; preserveSelection?: boolean }): void {
    if (this.tasks.size > 0) throw new Error('Stop executions before replacing workflow history.');
    const restored = new Controller(this.project, this.runtime, options?.preserveSelection ? { ...saved, selectedId: this.workspace.selectedId } : saved,
      this.options, options?.observing);
    for (const key of Object.keys(this.workspace)) delete (this.workspace as unknown as Record<string, unknown>)[key];
    Object.assign(this.workspace, restored.workspace);
  }
  get runs(): RunRecord[] { return this.workspace.runs; }
  get current(): RunRecord | undefined { return this.runs.find(record => record.id === this.workspace.selectedId); }
  get occupiedIds(): string[] { return this.workspace.occupiedIds ?? (this.workspace.occupiedId ? [this.workspace.occupiedId] : []); }
  get occupiedRuns(): RunRecord[] {
    const ids = new Set(this.occupiedIds);
    return this.runs.filter(record => ids.has(record.id));
  }
  get running(): boolean { return this.tasks.size > 0 || this.occupiedIds.length > 0; }
  isExecuting(runId: string): boolean { return this.tasks.has(runId); }
  isOccupied(runId: string): boolean { return this.tasks.has(runId) || this.occupiedIds.includes(runId); }
  get occupied(): RunRecord | undefined { return this.runs.find(record => record.id === this.workspace.occupiedId) ?? this.occupiedRuns[0]; }
  draft(entrypointId?: string): Draft {
    return this.workspace.drafts[entrypointId ?? ''] ??= { scopeId: globalThis.crypto.randomUUID(), values: {}, rawArgs: '[]', inputMode: 'form', policies: {} };
  }
  async persist(): Promise<void> {
    await this.options.save(JSON.parse(JSON.stringify({ ...this.workspace, runs: this.runs.map(({ submittingInput: _, ...record }) => record) }, userSettingsJsonReplacer)));
  }
  private changed(): void { if (!this.disposed) { this.options.changed(); } }
  private scheduleSave(delayMs = 100): void {
    const urgent = delayMs <= 100;
    if (this.eventSave) {
      if (!urgent || this.eventSaveUrgent) { return; }
      clearTimeout(this.eventSave);
    }
    this.eventSaveUrgent = urgent;
    this.eventSave = setTimeout(() => {
      this.eventSave = undefined;
      this.eventSaveUrgent = false;
      void this.persist().catch(error => this.options.log(String(error)));
    }, delayMs);
  }
  async select(id?: string, persist = true): Promise<void> {
    if (id && !this.runs.some(record => record.id === id)) { throw new Error('Run no longer exists.'); }
    this.workspace.selectedId = id; this.changed();
    if (persist) await this.persist();
  }
  rename(id: string, title: string): Promise<void> {
    return this.historyUpdates.run(async () => {
      const record = this.runs.find(item => item.id === id);
      if (!record) throw new Error(t('Run no longer exists.'));
      const name = title.trim().slice(0, 160);
      if (!name) throw new Error(t('Enter a run name.'));
      const previous = record.title;
      if (name === previous) return;
      record.title = name;
      try {
        await this.persist();
      } catch (error) {
        record.title = previous;
        throw error;
      } finally {
        this.changed();
      }
    });
  }
  setPinned(id: string, pinned: boolean): Promise<void> {
    return this.historyUpdates.setPinned(() => {
      const run = this.runs.find(record => record.id === id);
      if (!run) throw new Error(t('Run no longer exists.'));
      return run;
    }, pinned, () => this.persist(), () => this.changed());
  }
  async updateDraft(entrypointId: string | undefined, draft: Partial<Omit<Draft, 'scopeId'>>): Promise<void> {
    Object.assign(this.draft(entrypointId), draft); this.changed(); await this.persist();
  }
  entryPolicies(entrypointId?: string) {
    const saved = this.workspace.drafts[entrypointId ?? '']?.policies;
    return Object.fromEntries((projectParameters(this.project,entrypointId).tools ?? []).map(tool => [tool.name, {
      enabled: saved?.[tool.name]?.enabled ?? tool.enabled, autoApprove: false,
    }]));
  }
  private assertAvailable(): void {
    if (this.disposed) { throw new Error('Workflow workspace has closed.'); }
  }
  async start(input: StartInput, signal?: AbortSignal): Promise<RunRecord> {
    signal?.throwIfAborted();
    const previous = input.schedule && this.runs.find(run => run.id === input.schedule!.fireId);
    if (previous) {
      if (previous.schedule?.scheduleId !== input.schedule?.scheduleId) throw new Error('Scheduled run identity changed.');
      return previous;
    }
    this.assertAvailable();
    const parameters = projectParameters(this.project, input.entrypointId);
    const args = input.inputMode === 'raw' ? parseProjectArgs(input.rawArgs ?? '[]')
      : (validateProjectValues(parameters.fields, input.params, input.states), projectParamArgs(parameters.fields, input.params, input.states));
    const files = await this.inputFiles([input.params, args]);
    signal?.throwIfAborted();
    this.assertAvailable();
    const draft = input.schedule || input.entryRequest ? undefined : this.draft(input.entrypointId);
    const id = input.schedule?.fireId ?? globalThis.crypto.randomUUID(), now = Date.now();
    const policies = input.entryRequest ? this.entryPolicies(input.entrypointId) : draft?.policies
      ?? Object.fromEntries((parameters.tools ?? []).map(tool => [tool.name, { enabled: tool.enabled, autoApprove: false }]));
    const record: RunRecord = {
      ...(this.options.historyCopy && {historyCopy:this.options.historyCopy}),
      id, scopeId: id, entrypointId: input.entrypointId, entryRequest: input.entryRequest,
      title: input.title ?? this.project.entrypoints.find(entry => entry.id === input.entrypointId)?.title ?? this.project.name,
      createdAt: now, updatedAt: now, status: 'running', inputMode: input.inputMode,
      args: [...args], params: structuredClone(input.params), policies: structuredClone(policies),
      ...(input.schedule && { schedule: input.schedule }),
      items: [], events: [], files, nodes: [], logs: '', resolvedInputs: [],
    };
    this.runs.unshift(record);
    if (draft) {
      this.workspace.selectedId = id;
      draft.values = { ...input.params }; draft.rawArgs = input.rawArgs ?? draft.rawArgs; draft.inputMode = input.inputMode ?? 'form';
    }
    await this.launch(record); return record;
  }
  async rerun(previousId: string): Promise<RunRecord> {
    this.assertAvailable();
    const previous = this.runs.find(record => record.id === previousId);
    if (!previous) { throw new Error('Run no longer exists.'); }
    const files = await this.inputFiles([previous.params, previous.args]);
    this.assertAvailable();
    const id = globalThis.crypto.randomUUID(), now = Date.now();
    const record: RunRecord = { id, scopeId: id, title: previous.title, entrypointId: previous.entrypointId, createdAt: now, updatedAt: now,
      status: 'running', rerunOf: previous.id, inputMode: previous.inputMode,
      args: [...previous.args], params: structuredClone(previous.params), policies: structuredClone(previous.policies),
      items: [], events: [], files, nodes: [], logs: '', resolvedInputs: [] };
    this.runs.unshift(record); this.workspace.selectedId = id; await this.launch(record); return record;
  }
  private async inputFiles(value: unknown) {
    return Promise.all([...projectStorageReferences(value).files].map(async id => (await this.runtime.readFile(this.project, id)).reference));
  }
  private launch(record: RunRecord): Promise<void> {
    record.status = 'running'; record.error = undefined; record.updatedAt = Date.now();
    const task: Task = { record, cancelled: false, finished: Promise.resolve(), outputWrites: Promise.resolve() };
    this.tasks.set(record.id, task);
    this.syncOccupied();
    this.changed();
    // Both the caller and the worker wait on the same durable admission.
    const admitted = this.persist();
    task.finished = this.execute(task, admitted).catch(error => this.options.log(`Workflow persistence: ${String(error)}`));
    return admitted;
  }
  private async execute(task: Task, admitted: Promise<void>): Promise<void> {
    const record = task.record, pending = record.pendingInput;
    try {
      await admitted;
      task.outputFailure = undefined;
      if (this.options.journal && !record.outputSummary) {
        record.outputSummary = await this.options.journal.append(record.id, {
          items: record.items as unknown as Record<string, unknown>[], events: record.events, files: record.files as unknown as Record<string, unknown>[],
        });
        record.items = record.items.slice(-100); record.events = record.events.slice(-100);
        await this.persist();
      }
      if (task.cancelled || this.disposed) { throw new Error('Stopped.'); }
      const pendingJournalEvents: Record<string, unknown>[] = [];
      let journalFlushing = false;
      const flushJournal = (): void => {
        if (journalFlushing || !pendingJournalEvents.length || !this.options.journal) return;
        journalFlushing = true;
        task.outputWrites = task.outputWrites.then(async () => {
          try {
            while (pendingJournalEvents.length) {
              if (task.outputFailure) { pendingJournalEvents.length = 0; return; }
              const batch = pendingJournalEvents.splice(0, pendingJournalEvents.length);
              record.outputSummary = await this.options.journal!.append(record.id, { events: batch });
              this.changed(); this.scheduleSave();
            }
          } catch (error) {
            pendingJournalEvents.length = 0;
            task.outputFailure = error instanceof Error ? error : new Error(String(error));
            this.runtime.cancel(record.id);
          } finally {
            journalFlushing = false;
          }
        });
      };
      const queueJournalEvent = (event: Record<string, unknown>): void => {
        const previous = pendingJournalEvents.at(-1);
        const prevChunk = previous?.type === 'node_chunk' ? previous.chunk as { type?: string; itemId?: string; delta?: unknown; item?: Record<string, unknown> } | undefined : undefined;
        const nextChunk = event.type === 'node_chunk' ? event.chunk as { type?: string; itemId?: string; delta?: unknown; item?: Record<string, unknown> } | undefined : undefined;
        if (prevChunk?.type === 'output_item_delta' && nextChunk?.type === 'output_item_delta'
          && typeof prevChunk.itemId === 'string' && prevChunk.itemId === nextChunk.itemId
          && typeof prevChunk.delta === 'string' && typeof nextChunk.delta === 'string') {
          const mergedItem = prevChunk.item || nextChunk.item ? {
            ...prevChunk.item,
            ...nextChunk.item,
            ...(prevChunk.item?.metadata || nextChunk.item?.metadata
              ? { metadata: { ...(prevChunk.item?.metadata as object), ...(nextChunk.item?.metadata as object) } }
              : {}),
          } : undefined;
          pendingJournalEvents[pendingJournalEvents.length - 1] = {
            ...event,
            chunk: {
              ...nextChunk,
              delta: `${prevChunk.delta}${nextChunk.delta}`,
              ...(mergedItem ? { item: mergedItem } : {}),
            },
          };
        } else {
          pendingJournalEvents.push(event);
        }
        flushJournal();
      };
      const result = await this.runtime.run({
        project: this.project, conversationId: record.scopeId, args: record.args, entrypointId: record.entrypointId,
        runId: record.id, toolPermissionPolicies: record.policies,
        entryChain: record.entryRequest?.entryChain,
        entryCall: record.entryRequest ? { entryId: record.entryRequest.sourceEntryId,
          ...(record.entryRequest.projectId && {projectId:record.entryRequest.projectId}),
          conversationId:record.entryRequest.conversationId,runId:record.entryRequest.runId } : undefined,
        resolvedInputs: [...record.resolvedInputs, ...(record.submittingInput ? [record.submittingInput] : [])],
        resumeAfterRequestId: record.submittingInput?.requestId,
      }, event => {
        if (task.cancelled || this.disposed || this.tasks.get(record.id) !== task) { return; }
        if (event.type === 'runtime_log') {
          if (typeof event.text === 'string' && event.text) {
            record.logs = (record.logs + event.text).slice(-200_000);
            record.updatedAt = Date.now();
            this.changed();
            this.scheduleSave(1_000);
          }
          return;
        }
        if (event.type === 'entry_presented') {
          if (event.runId !== record.id || event.requestId !== record.id) return;
          const card = entryCardItem(this.project,event.card,record.id);
          if (!card) return;
          // The journal can replace streamed output on completion or resume.
          // Store only the bounded set of links on the originating run.
          const cards = record.entryCards ??= [];
          const index = cards.findIndex(item => item.id === card.id);
          if (index >= 0) cards[index] = card;
          else if (cards.length < 100) cards.push(card);
          record.updatedAt = Date.now(); this.changed(); this.scheduleSave();
          return;
        }
        record.events.push(event);
        if (this.options.journal) {
          record.events = record.events.slice(-100);
          queueJournalEvent(event);
        }
        if (event.type === 'node_chunk') { applyOutputChunk(record.items, event.chunk); if (this.options.journal) record.items = record.items.slice(-100); }
        if (event.type === 'node_started' || event.type === 'node_finished') {
          const index = record.nodes.findIndex(node => node.executionId === event.executionId);
          const node = { ...(index >= 0 ? record.nodes[index] : {}), ...event, name: event.nodeName, status: event.status ?? 'running' };
          if (index >= 0) { record.nodes[index] = node; } else { record.nodes.push(node); }
        }
        if (event.type === 'user_input_requested') { record.pendingInput = event as unknown as RunRecord['pendingInput']; }
        if (event.type === 'user_input_resolved') {
          this.confirmInput(record, event as unknown as ResolvedInput);
          if (record.pendingInput?.requestId === event.requestId) { delete record.pendingInput; }
        }
        if (event.type === 'token_usage_updated') {
          record.tokenUsage = { enabled: true, display: projectParameters(this.project, record.entrypointId).tokenUsage?.display !== false, run: event.usage as Record<string, unknown> };
        }
        if (event.type === 'file_created') { record.files.push(event.file as unknown as RunRecord['files'][number]); if (this.options.journal) retainRunFiles(record); }
        if (event.type === 'timer_started' || event.type === 'timer_finished') {
          const timer = event.timer as TimerRecord;
          record.timers = [...(record.timers ?? []).filter(entry => entry.timerId !== timer.timerId), timer];
        }
        record.updatedAt = Date.now(); this.changed(); this.scheduleSave();
      });
      const report = record.schedule ? { ...result, ...record.schedule } : result;
      await task.outputWrites;
      if (task.outputFailure) throw task.outputFailure;
      if (task.cancelled || this.disposed) { throw new Error('Stopped.'); }
      record.report = report; record.durationMs = report.durationMs;
      record.status = report.status as RunRecord['status'];
      // Paused reports omit unfinished streams; successful reports replace the replayed snapshot.
      const items = report.output?.items ?? [];
      if (!this.options.journal && report.output && (report.status === 'success' || !record.items.length || (report.status !== 'waiting_for_input' && items.length))) { record.items = items; }
      record.nodes = report.nodes ?? record.nodes;
      record.logs = report.logs ?? record.logs;
      record.tokenUsage = report.tokenUsage ?? record.tokenUsage;
      record.timers = report.timers ?? record.timers;
      record.files = [...new Map([...record.files, ...(report.files ?? [])].map(file => [file.id, file])).values()];
      if (this.options.journal) {
        record.outputSummary = await this.options.journal.append(record.id, {
          items: items as unknown as Record<string, unknown>[], files: record.files as unknown as Record<string, unknown>[],
        });
        record.items = record.items.slice(-100); retainRunFiles(record);
        record.report = compactReport(report);
      }
      record.pendingInput = report.status === 'waiting_for_input' ? report.pendingUserInput : undefined;
      for (const resolved of report.resolvedUserInputs ?? []) { this.confirmInput(record, resolved); }
      if (record.submittingInput && report.status === 'success') { this.confirmInput(record, record.submittingInput); }
      if (report.status === 'failed') {
        const data = report.result?.data;
        record.error = report.result?.error?.message
          || (data && typeof data === 'object' && 'errMessage' in data && typeof data.errMessage === 'string' ? data.errMessage : '')
          || 'Workflow failed.';
      }
      if (record.submittingInput && pending && report.status === 'failed') { record.status = 'waiting_for_input'; record.pendingInput = pending; }
    } catch (error) {
      record.error = error instanceof Error ? error.message : String(error);
      record.status = task.cancelled ? this.disposed ? 'interrupted' : 'aborted' : record.submittingInput && pending ? 'waiting_for_input' : 'failed';
      if (record.status === 'waiting_for_input') { record.pendingInput = pending; }
      else if (this.disposed) { record.pendingInput ??= pending; }
      else { delete record.pendingInput; }
    } finally {
      await task.outputWrites;
      if (task.cancelled) { record.status = this.disposed ? 'interrupted' : 'aborted'; if (!this.disposed) { delete record.pendingInput; } }
      if (task.outputFailure) { record.status = 'failed'; record.error = task.outputFailure.message; delete record.pendingInput; }
      delete record.submittingInput;
      if (this.tasks.get(record.id) === task) { this.tasks.delete(record.id); }
      this.syncOccupied();
      if (record.status !== 'running') {
        if (record.status !== 'waiting_for_input' && record.durationMs === undefined) {
          record.durationMs = Math.max(0, Date.now() - record.createdAt);
        }
        this.clearTimers(record);
        this.settleNodes(record);
      }
      clearTimeout(this.eventSave); this.eventSave = undefined; this.eventSaveUrgent = false;
      record.updatedAt = Date.now(); this.changed(); await this.persist();
      if (!this.disposed && record.entryRequest) this.options.entrySettled?.();
    }
  }
  private clearTimers(record: RunRecord): void {
    record.timers = record.timers?.map(timer => timer.status === 'running'
      ? { ...timer, status: 'cleared', endedAt: new Date().toISOString(), durationMs: Math.max(0, Date.now() - Date.parse(timer.startedAt)) } : timer);
  }
  private settleNodes(record: RunRecord): void {
    if (record.status === 'running' || record.status === 'waiting_for_input' || !record.nodes?.length) { return; }
    const terminalStatus = record.status === 'aborted' ? 'aborted'
      : record.status === 'interrupted' ? 'interrupted'
      : record.status === 'timed_out' ? 'timed_out'
      : record.status === 'failed' ? 'failed'
      : 'success';
    const endedMs = record.updatedAt || Date.now();
    const endedAt = new Date(endedMs).toISOString();
    record.nodes = record.nodes.map(node => {
      if (node.status !== 'running') { return node; }
      const startedAt = typeof node.startedAt === 'string' ? Date.parse(node.startedAt) : NaN;
      const durationMs = Number.isFinite(startedAt) ? Math.max(0, endedMs - startedAt) : undefined;
      return {
        ...node,
        status: terminalStatus,
        endedAt: node.endedAt ?? endedAt,
        ...(node.durationMs === undefined && durationMs !== undefined ? { durationMs } : {}),
      };
    });
  }
  private confirmInput(record: RunRecord, resolved: ResolvedInput): void {
    const previous = record.resolvedInputs.find(input => input.requestId === resolved.requestId)
      ?? (record.submittingInput?.requestId === resolved.requestId ? record.submittingInput : undefined);
    record.resolvedInputs = [...record.resolvedInputs.filter(input => input.requestId !== resolved.requestId),
      { ...previous, ...resolved, precedingOutputItemIds: previous?.precedingOutputItemIds ?? resolved.precedingOutputItemIds }];
    if (record.submittingInput?.requestId === resolved.requestId) { delete record.submittingInput; }
  }
  async resume(id: string, requestId: string, values: Record<string, unknown>): Promise<void> {
    if (this.disposed) { throw new Error('Workflow workspace has closed.'); }
    if (this.tasks.has(id)) { throw new Error('Workflow is already running.'); }
    const record = this.runs.find(record => record.id === id && record.pendingInput?.requestId === requestId);
    if (!record?.pendingInput) { throw new Error('Input request is no longer available.'); }
    const request = record.pendingInput;
    if (request.credential || request.credentialUse) throw new Error('Bot credentials require a local Studio conversation.');
    requirePlanDecision(request, values);
    const allItems = this.options.journal && record.outputSummary ? (await this.options.journal.details(id)).items : record.items;
    const form = Object.fromEntries(request.params.map(field => [field.name, projectFormValue(field, values[field.name] ?? request.defaultValues?.[field.name])]));
    record.submittingInput = { requestId, nodeName: request.nodeName, values: resolvedProjectValues(request.params, form),
      submittedAt: new Date().toISOString(), request, precedingOutputItemIds: allItems.map((item, index) => typeof item.id === 'string' ? item.id : String(index)) };
    await this.launch(record);
  }
  async stopRun(id: string, reason = 'Stopped.'): Promise<void> {
    const task = this.tasks.get(id);
    const record = task?.record ?? this.runs.find(item => item.id === id && this.isOccupied(item.id));
    if (!record) { return; }
    if (task) { task.cancelled = true; this.runtime.cancel(record.id); await task.finished; }
    if (!task?.outputFailure) { record.status = 'aborted'; record.error = reason; }
    if (record.durationMs === undefined) { record.durationMs = Math.max(0, Date.now() - record.createdAt); }
    delete record.pendingInput;
    this.syncOccupied();
    record.updatedAt = Date.now();
    this.clearTimers(record); this.settleNodes(record); this.changed(); await this.persist();
  }
  async stop(reason = 'Stopped.'): Promise<void> {
    const ids = [...new Set([...this.tasks.keys(), ...this.occupiedIds])];
    if (!ids.length) { return; }
    await Promise.all(ids.map(id => this.stopRun(id, reason)));
  }
  remove(id: string): Promise<void> {
    return this.historyUpdates.run(() => this.removeRun(id));
  }
  private async removeRun(id: string): Promise<void> {
    if (this.isOccupied(id)) { throw new Error(t('Stop the workflow before deleting its record.')); }
    const record = this.runs.find(record => record.id === id);
    if (!record) { throw new Error(t('Run no longer exists.')); }
    const other = projectStorageReferences([this.runs.filter(item => item !== record), this.workspace.drafts, this.options.legacy ?? []]);
    const own = projectStorageReferences(record);
    if (this.options.journal) {
      for (const file of await this.options.journal.references(id)) own.files.add(file);
      for (const run of this.runs) if (run.id !== id) for (const file of await this.options.journal.references(run.id)) other.files.add(file);
    }
    for (const session of this.options.legacy ?? []) { other.scopes.add(session.id); }
    let unresolvedOwner = false;
    for (const id of other.files) {
      const file = await this.runtime.readFile(this.project, id).catch(() => undefined);
      if (file?.reference.conversationId) { other.scopes.add(file.reference.conversationId); }
      else { unresolvedOwner = true; }
    }
    const owners = new Map<string, string[]>();
    for (const fileId of own.files) {
      if (other.files.has(fileId)) { continue; }
      const file = await this.runtime.readFile(this.project, fileId).catch(() => undefined);
      if (file?.reference.conversationId) { const ids = owners.get(file.reference.conversationId) ?? []; ids.push(fileId); owners.set(file.reference.conversationId, ids); }
    }
    for (const [scope, ids] of owners) { await this.runtime.deleteFiles(this.project, scope, ids); }
    if (!unresolvedOwner && !other.scopes.has(record.scopeId)) { await this.runtime.deleteConversation(this.project, record.scopeId); }
    this.runs.splice(this.runs.indexOf(record), 1);
    if (this.workspace.selectedId === id) { delete this.workspace.selectedId; }
    this.changed(); await this.persist();
  }
  async outputPage(runId: string, page?: number, pageSize = 100) {
    const run = this.runs.find(run => run.id === runId);
    if (!run) throw new Error('Run no longer exists.');
    if (pageSize !== 100 || page !== undefined && (!Number.isSafeInteger(page) || page < 1)) throw new Error('Invalid output page.');
    await this.tasks.get(runId)?.outputWrites;
    if (this.options.journal && run.outputSummary) {
      const result = await this.options.journal.page(runId, page, pageSize);
      const inputs = projectStorageReferences([run.params, run.args]).files;
      return { ...result, files: [...new Map([...run.files.filter(file => inputs.has(file.id)), ...result.files].map(file => [file.id, file])).values()] };
    }
    const total = run.items.length;
    const selected = Math.min(page ?? Infinity, Math.max(1, Math.ceil(total / pageSize)));
    return { runId, page: selected, pageSize, total, revision: run.updatedAt, items: run.items.slice((selected - 1) * pageSize, selected * pageSize), files: run.files };
  }
  async outputTimeline(runId: string, query: import('steamharness/runtime-storage').RuntimeTimelineQuery) {
    const run = this.runs.find(run => run.id === runId);
    if (!run) throw new Error('Run no longer exists.');
    await this.tasks.get(runId)?.outputWrites;
    if (!this.options.journal?.timeline) throw new Error('Timeline reads are unavailable in this history storage.');
    return this.options.journal.timeline(runId, query);
  }
  async materialize(runId: string): Promise<RunRecord> {
    const run = this.runs.find(run => run.id === runId);
    if (!run) throw new Error('Run no longer exists.');
    await this.tasks.get(runId)?.outputWrites;
    if (!this.options.journal || !run.outputSummary) return run;
    const output = await this.options.journal.details(runId);
    const complete = { ...run, items: output.items as unknown as RunRecord['items'], events: output.events,
      files: [...new Map([...run.files, ...output.files].map(file => [file.id, file])).values()] as RunRecord['files'] };
    if (run.report) complete.report = { ...run.report, output: run.report.output ? { ...run.report.output, items: complete.items } : undefined,
      files: complete.files, result: run.report.result && { ...run.report.result, data: run.report.result.data && typeof run.report.result.data === 'object'
        ? { ...run.report.result.data, items: complete.items } : run.report.result.data } };
    return complete;
  }
  async idle(): Promise<void> {
    while (this.tasks.size) {
      await Promise.all([...this.tasks.values()].map(task => task.finished));
    }
  }
  dispose(): void {
    this.disposed = true; clearTimeout(this.eventSave); this.eventSave = undefined; this.eventSaveUrgent = false;
    for (const task of this.tasks.values()) {
      task.cancelled = true;
      this.runtime.cancel(task.record.id);
    }
    for (const record of this.occupiedRuns) {
      if (this.tasks.has(record.id) || (record.entryRequest && record.pendingInput)) continue;
      record.status = 'interrupted'; record.error = 'Host closed.'; record.updatedAt = Date.now();
      this.clearTimers(record); this.settleNodes(record);
    }
    this.setOccupiedIds([]);
  }
}

function compactReport(report: import('./workflow-types').Report): import('./workflow-types').Report {
  return { ...report, files: [], output: report.output ? { ...report.output, items: [] } : undefined,
    result: report.result && { ...report.result, data: report.result.data && typeof report.result.data === 'object' && 'items' in report.result.data
      ? { ...report.result.data, items: [] } : report.result.data } };
}

function retainRunFiles(record: RunRecord): void {
  const inputIds = projectStorageReferences([record.params, record.args]).files;
  record.files = [...record.files.filter(file => inputIds.has(file.id)), ...record.files.filter(file => !inputIds.has(file.id)).slice(-100)];
}
