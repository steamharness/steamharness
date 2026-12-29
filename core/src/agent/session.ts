import { createHash, randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { copyJson, type JsonValue } from "@earendil-works/chord";
import { Type, clampThinkingLevel, type AssistantMessage, type Models, type Usage } from "@earendil-works/pi-ai";
import { AGENT_EFFORT_LEVELS } from "./types";
import { durableThinkingLevel, supportsPersistentModel, unsupportedPersistent } from "./persistent-reasoning";
import {
  AgentDoc, CompactionTask, GenerationTask, InboxDoc, LiveDoc, ProviderDoc, ToolTask, UsageDoc, configure, defineDoc, defineExtension, defineTask, hook,
  type Conversation, type ConversationId, type ConversationWatch, type EntryDraft, type EntryId, type EntryRecord,
  type Harness, type InputSubmissionDraft, type JsonObject, type Registry, type TaskId, type Storage, type SubmissionRecord,
  type ToolRegistration, type TaskGraphWatch, type Cursor, type Tx, type AgentChange, type TaskRecord, type RegistryReader, type TaskOutcome,
} from "@earendil-works/pi-durable";
import type { RunOutputItemInput } from "../node/output/index";
import type { TokenUsageAggregate } from "../token-usage/index";
import { measureAgentContextOccupancy, readAgentContextUsage } from "./compaction";
import { durableContextMessages, withStreamingMessage } from "./durable-context";
import { botArtifactItem, BOT_ARTIFACT_TOOL } from "./bot-artifact";
import { createAgentRetryChunks, formatAgentSearchSources } from "./output-items";
import { createAgentStreamRetryText } from "./plan";
import type { AgentTurnContinuationKind } from "./types";
import type { AgentSearchMessage } from "./web-search";
import type { AgentDefinition, AgentPlanItem, AgentSessionCommand, AgentSessionOptions, AgentSessionReceipt, AgentSessionResources, AgentSessionSnapshot, AgentSessionTask, AgentSessionTurn, AgentSubagentAction, AgentWorkInfo } from "./session-types";
import { AgentDefinitionsDoc, AgentRoleDoc, AgentWorkProgressDoc, AgentWorkRetryDoc, AgentSessionLifecycleDoc, AgentWorkIdleDoc, enqueueAgentWork, isPaddedDelegation, prepareSubagentArguments, waitForAgentWorkChange, type DelegationInput, type DelegationState } from "./subagents";
import { awaitWithContext, withCancel } from "@earendil-works/chord/context";
import { waitForAgentSleep } from "./tools";
import { pageJsonResult, RESULT_PAGE_DESCRIPTION, RESULT_PAGE_PROPERTIES, validateResultPageArgs, type ResultPageArgs } from "./result-pages";
import { SessionDoc, canonical, forkSessionConversation, sessionTarget } from "./session-state";
import { compactionItem, compactionsByTurn, sessionCompactions, type SessionCompaction } from "./session-compaction";
import { waitBeforeRetry } from "./provider-retry";
import { deferAgentNotifications, submitAgentNotification } from "./notifications";
const initialPlan = () => ({ version: 0, items: [] as { id: string; text: string; status: string }[] });
const PlanAsOf = defineDoc({ kind: "project.plan.as-of", version: 1, scope: "conversation", history: "rewindable", fork: "asOf", initial: initialPlan });
const PlanCurrent = defineDoc({ kind: "project.plan.current", version: 1, scope: "conversation", history: "rewindable", fork: "current", initial: initialPlan });
const PlanInitial = defineDoc({ kind: "project.plan.initial", version: 1, scope: "conversation", history: "rewindable", fork: "initial", initial: initialPlan });
const DelegationDoc = defineDoc({ kind: "project.delegation", version: 1, scope: "task", initial: () => ({ taskId: 0 }) });

const plain = <T>(value: T): T => value === undefined ? value : JSON.parse(JSON.stringify(value)) as T;
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const textOf = (message: AssistantMessage | undefined): string => message?.content.flatMap(block => block.type === "text" ? [block.text] : []).join("") ?? "";

/** An idle conversation has no future tool boundary at which to consume a promoted input. */
async function startPromotedInput(tx: Tx, conversationId: ConversationId, requestId: string): Promise<boolean> {
  const record = await tx.submissionByRequest(conversationId, requestId);
  const live = await tx.doc(LiveDoc, conversationId);
  if (record?.type !== "input" || record.status !== "queued" || live.run) return false;
  const inbox = await tx.doc(InboxDoc, conversationId);
  const item = inbox.items.find(item => item.id === record.id);
  if (!item || item.mode === "write") throw new Error("The queued input does not exist.");
  const input = plain(item);
  input.entry ??= { kind: "project.input" };
  input.entry.data = { ...object(input.entry.data) as JsonObject, requestId, mode: "followUp" };
  await placePriorityInput(tx, conversationId, requestId, input, record.id);
  return true;
}

/** Start only the selected input, preserving older follow-ups and applying queued context writes first. */
async function placePriorityInput(tx: Tx, conversationId: ConversationId, requestId: string,
  input: Pick<InputSubmissionDraft, "content" | "entry">, queuedId?: SubmissionRecord["id"]) {
  const live = await tx.doc(LiveDoc, conversationId);
  const inbox = await tx.doc(InboxDoc, conversationId);
  let head = (await tx.latestHeadMarker(conversationId))?.head;
  await deferAgentNotifications(tx, conversationId, queuedId);
  for (const write of inbox.items.filter(queued => queued.mode === "write")) {
    if (write.mode !== "write") continue;
    if (typeof write.entry.head === "number" && head !== undefined && write.entry.head < head) {
      tx.settleSubmission(write.id, { status: "unanswered", reason: "stale" });
      continue;
    }
    const entry = await tx.appendEntry(conversationId, plain(write.entry) as unknown as EntryDraft);
    tx.placeSubmission(write.id, entry.id);
    if (write.entry.head !== undefined) head = write.entry.head === "self" ? entry.id : write.entry.head as EntryId;
  }
  const entry = await tx.appendEntry(conversationId, { kind: input.entry?.kind ?? "project.input", data: input.entry?.data,
    model: [{ role: "user", content: input.content, timestamp: Date.now() }] });
  if (queuedId !== undefined) tx.placeSubmission(queuedId, entry.id);
  const id = queuedId ?? (await tx.createSubmission({ conversationId, requestId, type: "input", status: "placed", entry: entry.id })).id;
  inbox.items = inbox.items.filter(queued => queued.mode !== "write" && queued.id !== id);
  live.run = { taskId: await tx.createTask(GenerationTask, {}, { conversationId, ownership: { kind: "conversation" } }), inputs: [id] };
  return id;
}
const validConcurrency = (value: number | null | undefined) => value == null || Number.isSafeInteger(value) && value > 0;
const concurrencyLimit = (value: number | null | undefined) => value === null ? Infinity : value ?? 3;
type WorkIdleNotice = { version: number; taskIds: number[]; completed: number; failed: number; stopped: number };
const validWorkRetry = (retry: AgentDefinition["retry"]) => !retry || Number.isSafeInteger(retry.maxAttempts)
  && retry.maxAttempts >= 1 && retry.maxAttempts <= 10 && Number.isSafeInteger(retry.delayMs ?? 1000)
  && (retry.delayMs ?? 1000) >= 0 && (retry.delayMs ?? 1000) <= 60_000;

function delegationOutput(taskId: number, outcome: TaskOutcome<unknown>, args: ResultPageArgs) {
  const answer = outcome.status === "completed" ? String(outcome.result)
    : `Subagent ${outcome.status}: ${outcome.error?.message ?? outcome.reason ?? "no result"}`;
  const result = pageJsonResult({ taskId, status: outcome.status, answer }, args, { taskId });
  const paged = result as { paged?: boolean };
  const text = paged.paged || Object.values(args).some(value => value !== undefined) || answer.split("\n").length >= 1800
    ? JSON.stringify(result) : answer;
  return { output: [{ type: "text" as const, text }], isError: outcome.status !== "completed" };
}

/** A projection and command adapter over the one executing Harness. No second queue or task scheduler. */
export class DurableAgentSession {
  readonly ownerId = randomUUID();
  private revision = 0;
  private graph?: TaskGraphWatch;
  private readonly watches = new Map<number, ConversationWatch>();
  private snapshots = Promise.resolve();
  private commands = Promise.resolve();
  private readonly workMutations = new Map<number, Promise<void>>();
  private stopped = false;
  private stopping = new AbortController();
  private pending = false;
  private dirty = false;
  private timerDelay = 0;
  private dirtyDelay = 50;
  private timer?: ReturnType<typeof setTimeout>;
  private notify?: () => void;
  private readonly planDoc;
  private readonly delegation;
  private readonly idleNotification;
  private readonly replays = new Map<string, "safe" | "never">();
  private readonly submissions = new Map<number, SubmissionRecord>();
  private readonly tables = new Map<number, { entries: Map<number, EntryRecord>; tasks: Map<number, TaskRecord<JsonValue, JsonValue, JsonValue>> }>();
  private readonly contextCache = new Map<number, { signature: string; baseMessages: readonly import("@earendil-works/pi-agent-core").AgentMessage[];
    occupancy: ReturnType<typeof measureAgentContextOccupancy> }>();
  private readonly settledTurns = new Map<string, AgentSessionTurn>();
  private readonly terminalTaskProgress = new Map<string, { completed: number; total: number; phase?: string } | null>();
  private lastRootContextVersion?: string;
  private unsubscribe?: () => void;
  private unsubscribeRegistry?: () => void;
  tools: ToolRegistration[] = [];

  constructor(private readonly harness: Harness, private readonly root: Conversation, private readonly options: AgentSessionOptions,
    private readonly publish: (snapshot: AgentSessionSnapshot, rootContextVersion?: string) => Promise<void>, private readonly report: (error: unknown) => void,
    private readonly models: Models, private readonly storage: Storage, private readonly registry: RegistryReader,
    private readonly resources: (loaded: readonly string[]) => AgentSessionResources,
    private readonly contextWindow: (provider: string, model: string) => number | undefined = (provider, model) => models.getModel(provider, model)?.contextWindow,
    private readonly retryDelayMs = 500) {
    this.planDoc = options.planFork === "initial" ? PlanInitial : options.planFork === "current" ? PlanCurrent : PlanAsOf;
    this.idleNotification = this.createIdleNotificationTask();
    this.delegation = this.createDelegationTask();
  }

  install(registry: Registry): void {
    if (this.options.subagents && !validConcurrency(this.options.subagents.maxAgents)) throw new Error("maxAgents must be a positive integer or null.");
    if (this.options.subagents?.model && !this.allowedChildModel(this.options.subagents.model)) throw this.childModelError();
    if (!validWorkRetry(this.options.subagents?.retry)) throw new Error("Agent work retry requires maxAttempts (1-10) and delayMs (0-60000).");
    const definitions = this.options.subagents?.definitions ?? [];
    if (new Set(definitions.map(item => item.id)).size !== definitions.length) throw new Error("Agent role ids must be unique.");
    for (const definition of definitions) {
      if (!/^[a-z][a-z0-9-]{0,63}$/.test(definition.id) || !definition.description?.trim() || !definition.systemPrompt?.trim()
        || definition.systemPrompt.length > 100_000 || !Array.isArray(definition.tools)
        || definition.tools.some(name => !this.options.subagents!.tools.includes(name) || ["subagent", "update_plan"].includes(name))
        || !validConcurrency(definition.maxConcurrency)
        || !validWorkRetry(definition.retry) || definition.requireProgress !== undefined && typeof definition.requireProgress !== "boolean"
        || !this.options.subagents?.model && definition.model && !this.allowedChildModel(definition.model)
        || definition.effort && !AGENT_EFFORT_LEVELS.some(level => level === definition.effort)) {
        throw new Error(`Invalid agent role definition: ${definition.id}`);
      }
    }
    const names = this.options.nativeTools?.map(tool => tool.name) ?? [];
    if (new Set(names).size !== names.length || names.some(name => name === "subagent" || name === "update_plan")) throw new Error("Native session tool names must be unique and cannot replace session tools.");
    const tools: ToolRegistration[] = [...(this.options.nativeTools ?? []), {
      name: "update_plan", description: "Save the current task plan and its progress.", replay: "safe",
      parameters: Type.Object({ items: Type.Array(Type.Object({ id: Type.String(), text: Type.String(), status: Type.Union([
        Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("completed"),
      ]) }), { maxItems: 100 }) }),
      execute: async (args, api, ctx) => {
        const items = validatePlan((args as { items: AgentPlanItem[] }).items);
        await api.commit(async tx => {
          const plan = await tx.doc(this.planDoc, api.conversationId);
          plan.items = items; plan.version++;
          await tx.appendEntry(api.conversationId, { kind: "project.plan", data: { version: plan.version, count: items.length } });
        }, ctx);
        return { output: [{ type: "text", text: "Plan saved." }] };
      },
    }];
    const childModels = this.options.subagents?.model ? [] : this.options.subagents?.models?.filter(model => this.models.getModel(model.provider, model.modelId)) ?? [];
    if (this.options.subagents) tools.push({
      name: "subagent", description: [
        "Delegate a focused task with task and optional background. Omit all result fields when starting work. Background results return to this conversation. Subagents cannot delegate again.",
        "Excess work queues automatically. Use sleep for a timed pause before checking background progress; do not use bash to sleep.",
        ...(definitions.length ? ["Named work: action=spawn, agentId, stable workId, task, background=true. Capacity limits queue work durably.",
          "Management actions: list; get/wait/stop/retry with taskId; send with taskId, task and mode (steer/followUp). Retry continues committed context and requires reconciliation of uncertain side effects.",
          "Project-configured automatic work retries are bounded. Wait while they run; after the budget is exhausted, report the failure and stop retrying. Do not create a new workId or batch to bypass the limit.",
          "Send only to running work. A not_running delivery receipt returns its current state without starting work: get completed results, wait for queued work, or explicitly retry failed/cancelled work. Batch task IDs are not subagent task IDs; use the project's batch tools for batch controls.",
          `Roles: ${definitions.map(item => `${item.id}: ${item.description}`).join("; ")}`] : []),
        `Child tools are restricted to the parent's enabled tools intersected with: ${this.options.subagents.tools.join(", ") || "(none)"}. Only delegate tasks those tools can perform.`,
        this.options.subagents.model ? "Omit model. The project has selected a shared model for all subagents."
          : "Omit model to inherit the current parent's model and credentials, unless the role defines its own default.",
        "To read an existing delegation result, provide resultTaskId=taskId without task, background or model. This never starts another child. For a paged result, keep resultTaskId and continue with resultOffset=nextOffset and resultHash.",
        RESULT_PAGE_DESCRIPTION,
        childModels.length ? `Allowed model overrides: ${childModels.map(model => `${model.provider}/${model.modelId}`).join(", ")}. Use only these exact provider/modelId pairs.`
          : "Model overrides are disabled for this project; do not supply model or guess model names.",
      ].join("\n"), replay: "safe",
      parameters: Type.Object({ task: Type.Optional(Type.String({ minLength: 1, maxLength: 100_000 })), background: Type.Optional(Type.Boolean()),
        ...(definitions.length ? {
          action: Type.Optional(Type.Union(["spawn", "list", "get", "wait", "send", "stop", "retry"].map(value => Type.Literal(value)))),
          agentId: Type.Optional(Type.String()), workId: Type.Optional(Type.String()), taskId: Type.Optional(Type.Integer({ minimum: 1 })),
          mode: Type.Optional(Type.Union([Type.Literal("steer"), Type.Literal("followUp")])),
        } : {}),
        resultTaskId: Type.Optional(Type.Integer({ minimum: 1, description: "Read only: use a previously returned taskId. Never invent an ID for new work." })),
        ...Object.fromEntries(Object.entries(RESULT_PAGE_PROPERTIES).map(([name, schema]) => [name, Type.Optional(Type.Unsafe(schema))])),
        ...(childModels.length ? { model: Type.Optional(Type.Union(childModels.map(model => Type.Object({
          provider: Type.Literal(model.provider), modelId: Type.Literal(model.modelId),
        })))) } : {}) }),
      prepareArguments: prepareSubagentArguments,
      execute: async (args, api, ctx) => {
        const parent = await this.harness.commit(tx => tx.conversation(api.conversationId), ctx);
        if (!parent || parent.owner !== undefined) throw new Error("Subagents cannot delegate again.");
        const input = args as ResultPageArgs & { task?: string; background?: boolean; model?: { provider: string; modelId: string }; resultTaskId?: number };
        const managed = args as { action?: AgentSubagentAction["action"]; agentId?: string; workId?: string; taskId?: number; task?: string; background?: boolean; mode?: "steer" | "followUp" };
        // An implicit named spawn must not consume an incomplete result read.
        if (!managed.action) validateResultPageArgs(input, input.resultTaskId !== undefined);
        if (managed.action || (managed.agentId && input.resultTaskId === undefined)) {
          // An explicit action selects the managed command. Models sometimes
          // populate every optional legacy result field; those fields must not
          // redirect or reject a named operation. Model overrides remain forbidden.
          if (input.model != null) throw new Error("Named agent management cannot override the role model.");
          const action = managed.action ?? "spawn";
          const command = action === "spawn" ? { action, agentId: managed.agentId!, workId: managed.workId!, prompt: managed.task!, background: managed.background,
            reportToParent: true } : action === "send" ? { action, taskId: managed.taskId!, prompt: managed.task!, mode: managed.mode }
            : action === "list" ? { action } : { action, taskId: managed.taskId! };
          const result = await this.manageAgents(api.conversationId, command as AgentSubagentAction, `tool:${api.taskId}`, ctx,
            managed.background ? undefined : api.taskId);
          await api.details({ agents: plain(result) } as unknown as JsonObject, ctx);
          const wait = action === "wait" || action === "spawn" && !managed.background;
          if (wait && result[0]) {
            const settled = await api.waitForTask(result[0].taskId as TaskId<string>, ctx);
            return delegationOutput(result[0].taskId, settled.state.outcome, {});
          }
          return { output: [{ type: "text", text: JSON.stringify(result) }] };
        }
        if (input.resultTaskId !== undefined) {
          if (input.task !== undefined || input.background !== undefined || input.model !== undefined || managed.agentId) throw new Error("Read an existing result with resultTaskId only; omit task, background and model.");
          const result = await api.getTask(input.resultTaskId as TaskId<string>, ctx);
          if (!result || result.kind !== "project.delegation" || result.conversationId !== api.conversationId) throw new Error("Unknown subagent result for this conversation.");
          if (result.state.status !== "terminal") throw new Error("The subagent is still running; read its result after it settles.");
          return delegationOutput(input.resultTaskId, result.state.outcome, input);
        }
        if (typeof input.task !== "string" || input.task.trim() === "") throw new Error("A subagent task is required to start a child; use resultTaskId to read an existing result.");
        const prompt = input.task;
        if (input.model && !this.allowedChildModel(input.model)) throw this.childModelError();
        const id = await api.commit(async tx => {
          const memo = await tx.doc(DelegationDoc, api.taskId);
          if (memo.taskId) return memo.taskId;
          memo.taskId = await tx.createTask(this.delegation, { prompt, background: input.background === true, model: input.model ?? null, sourceId: api.callId,
            ...(this.options.subagents?.retry ? { retry: this.options.subagents.retry } : {}) },
            { conversationId: api.conversationId, ownership: input.background ? { kind: "conversation" } : { kind: "task", taskId: api.taskId }, background: input.background === true });
          return memo.taskId;
        }, ctx);
        await api.details({ taskId: id, background: input.background === true }, ctx);
        if (input.background) return { output: [{ type: "text", text: `Background task ${id} started. Its result will return here.` }] };
        const result = await api.waitForTask(id as TaskId<string>, ctx);
        return delegationOutput(id, result.state.outcome, {});
      },
    });
    registry.install(defineExtension({ name: "project.session", tools, tasks: [this.delegation, this.idleNotification],
      // Resolve the ambiguous selector before approval and the durable intent checkpoint.
      hooks: this.options.subagents ? [hook(ToolTask, { beforeTool: async (call, _api, ctx) => {
        if (call.name !== "subagent" || !isPaddedDelegation(call.arguments)) return;
        const { resultTaskId, resultOffset, resultLimit, resultHash, ...start } = call.arguments;
        if (await this.harness.commit(tx => tx.task(resultTaskId as TaskId), ctx)) return;
        return { arguments: copyJson(start) as JsonObject };
      } })] : [],
    }));
    this.tools = tools;
    this.setTools(tools);
  }

  setTools(tools: readonly ToolRegistration[]): void {
    for (const tool of tools) this.replays.set(tool.name, tool.replay === "safe" ? "safe" : "never");
  }

  private allowedChildModel(model: { provider: string; modelId: string }): boolean {
    return !!this.models.getModel(model.provider, model.modelId) && !!this.options.subagents?.models?.some(allowed => allowed.provider === model.provider && allowed.modelId === model.modelId);
  }

  private childModelError(): Error {
    const allowed = this.options.subagents?.models?.filter(model => this.models.getModel(model.provider, model.modelId)) ?? [];
    return new Error(`The subagent model is not allowed by the project. Omit model to inherit the parent's model and credentials.${allowed.length
      ? ` Allowed overrides: ${allowed.map(model => `${model.provider}/${model.modelId}`).join(", ")}.`
      : " Model overrides are disabled."}`);
  }

  /** Re-check restored children against today's project and parent authorization. */
  async authorizeChild(conversationId: ConversationId, toolName?: string): Promise<void> {
    const record = await this.harness.commit(tx => tx.conversation(conversationId), context);
    if (!record?.owner) return;
    if (!this.options.subagents) throw new Error("Delegation is no longer enabled for this project.");
    const role = await this.harness.snapshot(AgentRoleDoc, conversationId, context);
    const definition = role?.definition as unknown as AgentDefinition | null;
    const current = definition && this.options.subagents.definitions?.find(item => item.id === definition.id);
    if (definition && !current) throw new Error("The agent role is no longer authorized by this project.");
    if (!this.options.subagents.model && definition?.model && !this.allowedChildModel(definition.model)) throw this.childModelError();
    if (toolName) {
      const parent = await this.harness.conversation(record.owner.conversationId, context);
      const tools = (await parent?.agent(context))?.tools ?? [];
      if (toolName === "subagent" || !tools.some(tool => tool.name === toolName)
        || !this.options.subagents.tools.includes(toolName)
        || definition && (!definition.tools.includes(toolName) || !current?.tools.includes(toolName))) {
        throw new Error(`Tool is not authorized for this agent role: ${toolName}`);
      }
    }
  }

  private async mutateWork<T>(taskId: number, change: () => Promise<T>): Promise<T> {
    const previous = this.workMutations.get(taskId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const current = previous.then(() => gate);
    this.workMutations.set(taskId, current);
    await previous;
    try { return await change(); }
    finally { release(); if (this.workMutations.get(taskId) === current) this.workMutations.delete(taskId); }
  }

  private submitManagedInput(child: Conversation, input: InputSubmissionDraft, ctx: typeof context): Promise<Pick<SubmissionRecord, "id">>;
  private submitManagedInput(child: Conversation, input: InputSubmissionDraft, ctx: typeof context, returnSettled: true): Promise<Pick<SubmissionRecord, "id"> | undefined>;
  private async submitManagedInput(child: Conversation, input: InputSubmissionDraft, ctx: typeof context, returnSettled = false) {
    const submit = async () => {
      // After cancelling just the generation, Pi's normal idle boundary would
      // start the oldest queued follow-up instead of this immediate request.
      const { requestId } = input;
      if (input.whenBusy === "reject" && requestId) {
        const id = await child.commit(async tx => {
          if ((await tx.doc(LiveDoc, child.id)).run || !(await tx.doc(InboxDoc, child.id)).items.some(item => item.mode !== "write")
            || await tx.submissionByRequest(child.id, requestId)) return;
          return placePriorityInput(tx, child.id, requestId, input);
        }, ctx);
        if (id !== undefined) { this.harness.resume(); return { id }; }
      }
      return child.submit(input, ctx);
    };
    const record = await this.harness.commit(tx => tx.conversation(child.id), ctx);
    const role = record?.owner && await this.harness.snapshot(AgentRoleDoc, child.id, ctx);
    if (!record?.owner || !role?.workId) return submit();
    return this.mutateWork(record.owner.taskId, async () => {
      // A tool replay after settlement must still acknowledge a message that
      // was already admitted, rather than turn its successful delivery red.
      if (input.requestId && await this.harness.commit(tx => tx.submissionByRequest(child.id, input.requestId!), ctx)) return child.submit(input, ctx);
      const task = await this.harness.commit(tx => tx.task(record.owner!.taskId), ctx);
      if (!task || task.abortRequested || !["running", "waiting", "pending"].includes(task.state.status)
        || object(task.state.checkpoint).phase !== "wait") {
        if (returnSettled) return undefined;
        throw new Error("The agent is settling or stopped. Retry settled work before sending more input.");
      }
      return submit();
    });
  }

  private createDelegationTask() {
    return defineTask<DelegationInput, DelegationState, string>({
      name: "project.delegation", version: 1, initial: () => ({ phase: "create" }),
      phases: {
        create: async (task, runtime, ctx) => {
          const parent = await this.harness.conversation(task.conversationId, ctx);
          if (!parent || !this.options.subagents) throw new Error("Delegation is not enabled for this conversation.");
          const parentAgent = await parent.agent(ctx);
          const definition = task.input.definition as unknown as AgentDefinition | undefined;
          const currentDefinition = this.options.subagents.definitions?.find(item => item.id === definition?.id);
          const allowed = new Set((definition?.tools ?? this.options.subagents.tools).filter(name =>
            this.options.subagents!.tools.includes(name) && (!definition || currentDefinition?.tools.includes(name))));
          const tools = parentAgent.tools.filter(tool => allowed.has(tool.name) && tool.name !== "subagent");
          if (definition && (!this.options.subagents.definitions?.some(item => item.id === definition.id)
            || definition.tools.some(name => !this.options.subagents!.tools.includes(name)))) throw new Error("The agent role is no longer authorized by this project.");
          const model = this.options.subagents.model ?? definition?.model ?? task.input.model;
          if (model && !this.allowedChildModel(model)) throw this.childModelError();
          // Admission and child creation share the Session commit line. Waiters have
          // no slot until admitted; a restart reconstructs this queue from task IDs.
          while (true) {
            let admitted = false;
            let blockers: TaskId[] = [];
            await runtime.commit(async tx => {
              const live = (await scanAll(cursor => tx.scanTasks({ conversationId: task.conversationId, kind: "project.delegation" }, 100, cursor)))
                .filter(item => item.state.status !== "terminal").sort((left, right) => left.id - right.id);
              const active = live.filter(item => object(item.state.checkpoint).phase !== "create");
              const selected = [...active];
              for (const candidate of live.filter(item => object(item.state.checkpoint).phase === "create")) {
                const candidateInput = candidate.input as DelegationInput;
                const currentRole = this.options.subagents!.definitions?.find(item => item.id === candidateInput.agentId);
                const savedLimit = object(candidateInput.definition).maxConcurrency as number | null | undefined;
                const roleLimit = concurrencyLimit(currentRole?.maxConcurrency !== undefined ? currentRole.maxConcurrency
                  : savedLimit !== undefined ? savedLimit : this.options.subagents!.maxAgents);
                if (selected.length < concurrencyLimit(this.options.subagents!.maxAgents)
                  && selected.filter(item => (item.input as DelegationInput).agentId === candidateInput.agentId).length < roleLimit) selected.push(candidate);
              }
              if (!selected.some(item => item.id === task.id)) {
                blockers = selected.map(item => item.id);
                return;
              }
              const existing = (await tx.scanConversations({ ownerTaskId: task.id }, 1)).items[0];
              let child = existing;
              if (!child && task.input.retryChildId) {
                const last = (await tx.scanEntries({ conversationId: task.input.retryChildId as ConversationId, order: "descending" }, 1)).items[0];
                if (last) child = await tx.forkConversation(task.input.retryChildId as ConversationId, last.id, { ownership: { kind: "task", taskId: task.id } });
              }
              child ??= await tx.createConversation({ ownership: { kind: "task", taskId: task.id } });
              const childModel = model ?? parentAgent.model!;
              const registered = this.models.getModel(childModel.provider, childModel.modelId);
              const effort = AGENT_EFFORT_LEVELS.find(level => level === (definition?.effort ?? parentAgent.thinkingLevel)) ?? "off";
              const persistent = effort === "persistent" && registered && supportsPersistentModel(registered);
              if (definition?.effort === "persistent" && !persistent) throw unsupportedPersistent();
              const fixed = effort === "persistent" ? "high" : effort;
              const thinkingLevel = persistent ? durableThinkingLevel("persistent") : registered ? clampThinkingLevel(registered, fixed) : fixed;
              await configure(tx, child.id, { tools: tools as ToolRegistration[], modelTools: tools as ToolRegistration[],
                model: childModel, thinkingLevel,
                ...(parentAgent.cwd ? { cwd: parentAgent.cwd } : {}) });
              if (definition) {
                const role = await tx.doc(AgentRoleDoc, child.id);
                role.definition = task.input.definition!; role.workId = task.input.workId!; role.attempt = task.input.attempt ?? 1;
                role.metadata = task.input.metadata ?? {};
              }
              const info = await tx.doc(SessionDoc, child.id);
              info.title = task.input.label ?? task.input.prompt.slice(0, 120); info.background = task.input.background;
              admitted = true;
              const retries = await tx.doc(AgentWorkRetryDoc, task.conversationId, String(task.id), null);
              retries.attempt = task.input.attempt ?? 1;
              retries.maxAttempts = this.workRetryPolicy(task.input).maxAttempts;
              return { status: "running", checkpoint: { phase: "wait", childId: child.id, attempt: retries.attempt } };
            }, ctx);
            if (admitted) break;
            if (!blockers.length) throw new Error("Agent work cannot acquire a concurrency slot.");
            await waitForAgentWorkChange(blockers, (id, waitContext) => runtime.waitForTask(id, waitContext), ctx);
          }
        },
        wait: async (task, runtime, ctx) => {
          const child = (await runtime.conversation(task.state.checkpoint.childId as ConversationId, ctx))!;
          const attempt = task.state.checkpoint.attempt ?? task.input.attempt ?? 1;
          const content = task.input.retryOf || attempt > (task.input.attempt ?? 1) ? `Continue the previous work from its committed context. Inspect uncertain external writes before repeating them. Do not repeat completed actions. Complete and verify the remaining work.\n\n${task.input.prompt}` : task.input.prompt;
          const requestId = attempt === (task.input.attempt ?? 1) ? `delegate:${task.id}` : `delegate:${task.id}:attempt:${attempt}`;
          const settled = await (await child.submit({ type: "input", content, requestId,
            entry: { kind: "project.input", data: { requestId, mode: "followUp" } } }, ctx)).wait(ctx);
          while (true) {
            await child.waitForIdle(ctx);
            // Message admission and settlement share a short lock. A message
            // accepted at the idle boundary must finish before releasing its slot.
            const closed = await this.mutateWork(task.id, async () => {
              const submissions = await scanAll(cursor => this.storage.scanSubmissions({ conversationId: child.id }, 100, cursor, ctx));
              if (submissions.some(input => input.status === "queued" || input.status === "placed")) return false;
              const history = await runtime.context(child.id, ctx);
              const message = [...history.messages].reverse().find(message => message.role === "assistant");
              const progress = await runtime.snapshot(AgentWorkProgressDoc, task.conversationId, String(task.id), ctx);
              const unanswered = [...submissions].reverse().find(input => input.id >= settled.id && input.type === "input" && input.status === "unanswered");
              const failure = unanswered?.status === "unanswered" ? unanswered : settled.status !== "done" ? settled : undefined;
              const incomplete = (task.input.requireProgress === true || object(task.input.definition).requireProgress === true)
                && !(progress && progress.total > 0 && progress.completed >= progress.total);
              const failed = !!failure || !!progress?.error || incomplete;
              const answer = failure ? `Subagent failed: ${failure.reason}${failure.detail ? `: ${String(failure.detail)}` : ""}` : progress?.error
                || (incomplete ? "Subagent ended without verified progress completion. Save the required evidence/result and its completion receipt." : textOf(message));
              // A project receipt can prove a tool request was never sent (for
              // example, a signed media URL returned 403). It may then repair
              // the input on the next attempt. Authority failures and Stop
              // always remain barriers, regardless of business retryability.
              const retryable = progress?.retryable !== false && !/^(aborted|cancelled|interrupted|orphaned)$/.test(failure?.reason ?? "")
                && !/\bHTTP (?:401|402)\b|not authorized|not allowed|permission denied|invalid api key|insufficient (?:quota|balance)|configuration is not available to this account/i.test(answer)
                && (progress?.retryable === true || !/\bHTTP (?:400|403|404)\b/i.test(answer));
              await runtime.commit(() => ({ status: "running", checkpoint: { phase: "report", childId: child.id, answer, failed, retryable, attempt } }), ctx);
              return true;
            });
            if (closed) break;
          }
        },
        report: async (task, runtime, ctx) => {
          const { childId, failed } = task.state.checkpoint;
          const attempt = task.state.checkpoint.attempt ?? task.input.attempt ?? 1;
          const policy = this.workRetryPolicy(task.input);
          let answer = task.state.checkpoint.answer;
          if (failed && task.state.checkpoint.retryable !== false && attempt < policy.maxAttempts) {
            await runtime.commit(async tx => {
              const retries = await tx.doc(AgentWorkRetryDoc, task.conversationId, String(task.id), null);
              if (!retries.failures.some(item => item.attempt === attempt)) retries.failures.push({ attempt, error: answer });
              await tx.appendEntry(task.conversationId, { kind: "project.subagent-retry", data: { taskId: task.id, attempt: attempt+1, maxAttempts: policy.maxAttempts, error: answer } });
              return { status: "running", checkpoint: { phase: "retry", childId, attempt: attempt+1,
                wakeAt: runtime.now() + Math.min((policy.delayMs ?? 1000) * 2 ** (attempt-1), 60_000), error: answer } };
            }, ctx);
            return;
          }
          if (failed) await runtime.commit(async tx => {
            const retries = await tx.doc(AgentWorkRetryDoc, task.conversationId, String(task.id), null);
            if (!retries.failures.some(item => item.attempt === attempt)) retries.failures.push({ attempt, error: answer });
          }, ctx);
          if (failed && task.input.retry && attempt >= policy.maxAttempts) answer = `Retry limit reached (${attempt}/${policy.maxAttempts}). Stop retrying and report this failure. ${answer}`;
          if (task.input.background && task.input.reportToParent !== false) {
            const output = delegationOutput(task.id, failed ? { status: "failed", error: { message: answer } } : { status: "completed", result: answer }, {});
            await runtime.commit(async tx => {
              await submitAgentNotification(tx, task.conversationId, { key: `child:${task.id}`, requestId: `report:${task.id}`,
                content: `Subagent ${failed ? "failed" : "result"} (${childId}, resultTaskId=${task.id}):\n${output.output[0]!.text}`,
                kind: "project.child-result", data: { sourceId: childId } });
            }, ctx);
          }
          await runtime.commit(async tx => {
            await this.notifyIdleWork(tx, task.conversationId, { id: task.id, status: failed ? "failed" : "completed" });
            return { status: "terminal", outcome: failed ? { status: "failed", error: { message: answer } } : { status: "completed", result: answer } };
          }, ctx);
        },
        retry: async (task, runtime, ctx) => {
          const { childId, attempt, wakeAt } = task.state.checkpoint;
          await runtime.sleep(wakeAt, ctx);
          await runtime.commit(async tx => {
            const progress = await tx.doc(AgentWorkProgressDoc, task.conversationId, String(task.id), null);
            if (attempt > this.workRetryPolicy(task.input).maxAttempts || progress.retryable === false) return {
              status: "running", checkpoint: { phase: "report", childId, attempt: attempt-1, failed: true, retryable: false, answer: task.state.checkpoint.error },
            };
            const retries = await tx.doc(AgentWorkRetryDoc, task.conversationId, String(task.id), null);
            retries.attempt = attempt;
            progress.error = ""; progress.retryable = null;
            if (task.input.agentId) (await tx.doc(AgentRoleDoc, childId as ConversationId)).attempt = attempt;
            return { status: "running", checkpoint: { phase: "wait", childId, attempt } };
          }, ctx);
        },
      },
      abort: async (_task, runtime, ctx) => { await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx); },
    });
  }

  /** Record the empty-queue transition in the same commit as the final child outcome. */
  private async notifyIdleWork(tx: Tx, conversationId: ConversationId, settling?: { id: number; status: "completed" | "failed" }): Promise<boolean> {
    const tasks = await scanAll(cursor => tx.scanTasks({ conversationId, kind: "project.delegation" }, 100, cursor));
    if (!tasks.length || tasks.some(task => task.id !== settling?.id && task.state.status !== "terminal")
      || tasks.some(task => task.id === settling?.id && task.abortRequested)) return false;
    // Foreground delegation already resumes its waiting tool round. Individual
    // background reports also carry the wakeup; neither needs a second model turn.
    const background = tasks.filter(task => (task.input as DelegationInput).background);
    if (!background.length) return false;
    const lifecycle = await tx.doc(AgentSessionLifecycleDoc, conversationId);
    if (lifecycle.interrupted) return false;
    const idle = await tx.doc(AgentWorkIdleDoc, conversationId);
    const version = background.reduce((latest, task) => Math.max(latest, task.id), 0);
    if (idle.version < version) {
      const work = background.filter(task => task.id > idle.version);
      if (work.every(task => (task.input as DelegationInput).reportToParent !== false)) {
        idle.version = version; idle.deliveredVersion = version;
        return true;
      }
      const notice: WorkIdleNotice = { version, taskIds: work.slice(-50).map(task => task.id), completed: 0, failed: 0, stopped: 0 };
      for (const task of work) {
        const status = task.id === settling?.id ? settling.status : task.state.status === "terminal" ? task.state.outcome.status : undefined;
        if (status === "completed") notice.completed++;
        else if (status === "aborted" || status === "orphaned") notice.stopped++;
        else notice.failed++;
      }
      idle.version = version;
      await tx.createTask(this.idleNotification, notice, { conversationId, ownership: { kind: "conversation" }, background: true });
    }
    return idle.deliveredVersion >= version;
  }

  private createIdleNotificationTask() {
    return defineTask<WorkIdleNotice, { phase: "notify" }, null>({
      name: "project.subagents-idle", version: 1, initial: () => ({ phase: "notify" }),
      phases: { notify: async (task, runtime, ctx) => {
        let send = false;
        await runtime.commit(async tx => {
          const tasks = await scanAll(cursor => tx.scanTasks({ conversationId: task.conversationId, kind: "project.delegation" }, 100, cursor));
          const lifecycle = await tx.doc(AgentSessionLifecycleDoc, task.conversationId);
          const idle = await tx.doc(AgentWorkIdleDoc, task.conversationId);
          send = !lifecycle.interrupted && idle.version === task.input.version && idle.deliveredVersion < task.input.version
            && tasks.every(work => work.state.status === "terminal");
          if (!send) return { status: "terminal", outcome: { status: "completed", result: null } };
        }, ctx);
        if (!send) return;
        const requestId = `subagents-idle:${task.conversationId}:${task.input.version}`;
        await runtime.commit(async tx => {
          await submitAgentNotification(tx, task.conversationId, { key: "subagents-idle", requestId,
            content: `The subagent queue is idle: no children are running or queued. Since the previous idle notification: ${task.input.completed} completed, ${task.input.failed} failed, ${task.input.stopped} stopped. Recent work task IDs: ${task.input.taskIds.join(", ")}. Inspect their results and any business batch receipts, then continue the existing user's request. Do not keep sleeping for these settled agents. This is an internal status notification, not a new user request or permission to expand the task; failures and stopped work are not successful completion.`,
            kind: "project.subagents-idle", data: { mode: "steer", version: task.input.version } });
          const idle = await tx.doc(AgentWorkIdleDoc, task.conversationId);
          idle.deliveredVersion = Math.max(idle.deliveredVersion, task.input.version);
          return { status: "terminal", outcome: { status: "completed", result: null } };
        }, ctx);
      } },
      abort: async (_task, runtime, ctx) => { await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx); },
    });
  }

  /** A timed pause may end early once the corresponding child work has drained. */
  async sleep(api: import("@earendil-works/pi-durable").ToolExecutionApi, wakeAt: number, ctx: typeof context): Promise<boolean> {
    if (!this.options.subagents) { await waitForAgentSleep(wakeAt, ctx.abortSignal); return false; }
    const scope = await api.memo("subagent-wait-scope", await api.commit(async tx => {
      const live = await tx.doc(LiveDoc, api.conversationId);
      const input = live.run?.inputs[0];
      const tasks = await scanAll(cursor => tx.scanTasks({ conversationId: api.conversationId, kind: "project.delegation" }, 100, cursor));
      return { after: (input === undefined ? undefined : this.submissions.get(input)?.entry) ?? tasks.reduce((latest, task) => Math.max(latest, task.id), 0),
        activeIds: tasks.filter(task => task.state.status !== "terminal").map(task => task.id as number) };
    }, ctx), ctx);
    const waiting = withCancel(ctx);
    let revision = 0, changed: (() => void) | undefined;
    const unsubscribe = this.harness.subscribeCommits(publication => {
      if (publication.changes.some(change => change.type === "task" && change.value.conversationId === api.conversationId
        && ["project.delegation", "project.subagents-idle"].includes(change.value.kind))) { revision++; changed?.(); }
    });
    const queue = (async () => {
      while (true) {
        waiting.context.abortSignal?.throwIfAborted();
        const seen = revision;
        const ready = await api.commit(async tx => {
          const tasks = await scanAll(cursor => tx.scanTasks({ conversationId: api.conversationId, kind: "project.delegation" }, 100, cursor));
          if (!tasks.some(task => task.id > scope.after || scope.activeIds.includes(task.id))) return false;
          return this.notifyIdleWork(tx, api.conversationId);
        }, waiting.context);
        if (ready) return true;
        await awaitWithContext(new Promise<void>(resolve => { changed = resolve; if (seen !== revision) resolve(); }), waiting.context);
        changed = undefined;
      }
    })();
    const timer = waitForAgentSleep(wakeAt, waiting.context.abortSignal).then(() => false);
    try { return await Promise.race([queue, timer]); }
    finally { unsubscribe(); waiting.cancel(); await Promise.allSettled([queue, timer]); }
  }

  private workRetryPolicy(input: DelegationInput) {
    const current = this.options.subagents?.definitions?.find(role => role.id === input.agentId)?.retry ?? this.options.subagents?.retry;
    return { maxAttempts: Math.min(input.retry?.maxAttempts ?? 1, current?.maxAttempts ?? 1), delayMs: input.retry?.delayMs ?? 1000 };
  }

  private async agentWorks(conversationId: ConversationId): Promise<AgentWorkInfo[]> {
    const works = await this.harness.commit(async tx => {
      const records = await scanAll(cursor => tx.scanTasks({ conversationId, kind: "project.delegation" }, 100, cursor));
      const results: AgentWorkInfo[] = [];
      for (const task of records) {
        const input = task.input as DelegationInput;
        if (!input.agentId || !input.workId) continue;
        const child = (await tx.scanConversations({ ownerTaskId: task.id }, 1)).items[0];
        const outcome = task.state.status === "terminal" ? task.state.outcome : undefined;
        results.push({ taskId: task.id, workId: input.workId, agentId: input.agentId, label: input.label ?? input.prompt.slice(0, 120),
          status: outcome?.status ?? (object(task.state.checkpoint).phase === "create" ? "queued" : task.state.status),
          attempt: input.attempt ?? 1, ...(child ? { childConversationId: child.id } : {}),
          ...(input.retryOf ? { retryOf: input.retryOf } : {}), ...(input.metadata ? { metadata: plain(input.metadata) } : {}),
          ...(outcome?.status === "completed" ? { result: String(outcome.result) } : {}),
          ...(outcome && outcome.status !== "completed" ? { error: outcome.error?.message ?? outcome.reason ?? outcome.status } : {}) });
      }
      return results;
    }, context);
    // Task documents are immutable after settlement. Read their persisted projection
    // outside a write transaction so listing completed work cannot acquire it.
    return Promise.all(works.map(async work => {
      const progress = await this.harness.snapshot(AgentWorkProgressDoc, conversationId, String(work.taskId), context);
      const retries = await this.harness.snapshot(AgentWorkRetryDoc, conversationId, String(work.taskId), context);
      return { ...work, attempt: Math.max(work.attempt, retries?.attempt ?? 0), ...(work.status === "completed" && progress?.error ? { status: "failed", error: progress.error } : {}),
        ...(progress?.total ? { progress: { completed: progress.completed, total: progress.total,
          ...(progress.phase ? { phase: progress.phase } : {}) } } : {}) };
    }));
  }

  async interrupt(): Promise<void> {
    await this.root.commit(async tx => { (await tx.doc(AgentSessionLifecycleDoc, this.root.id)).interrupted = true; }, context);
    await this.control({ type: "cancel", scope: "all", requestId: `host-interrupted:${this.ownerId}` });
    await this.root.commit(async tx => { (await tx.doc(AgentSessionLifecycleDoc, this.root.id)).interrupted = false; }, context);
  }

  private async manageAgents(conversationId: ConversationId, action: AgentSubagentAction, requestId: string,
    ctx: typeof context = context, ownerTaskId?: TaskId): Promise<AgentWorkInfo[]> {
    const parent = await this.harness.commit(tx => tx.conversation(conversationId), ctx);
    if (!this.options.subagents || !parent || parent.owner) throw new Error("Only a parent agent with delegation enabled can manage subagents.");
    if (action.action === "spawn") {
      const id = await this.harness.commit(tx => enqueueAgentWork(tx, this.registry.snapshot(), action, {
        conversationId, ownership: ownerTaskId ? { kind: "task", taskId: ownerTaskId } : { kind: "conversation" },
        ...(ownerTaskId ? {} : { background: action.background !== false }),
      }), ctx);
      this.harness.resume();
      return (await this.agentWorks(conversationId)).filter(item => item.taskId === id);
    }
    const works = await this.agentWorks(conversationId);
    if (action.action === "list") return works;
    const work = works.find(item => item.taskId === action.taskId);
    if (!work) throw new Error("Unknown agent work for this parent conversation.");
    if (action.action === "stop") {
      await this.harness.abortTask(work.taskId as TaskId, ctx);
      await this.harness.waitForTask(work.taskId as TaskId, ctx);
    }
    if (action.action === "send") {
      if (!action.prompt?.trim() || action.prompt.length > 100_000 || action.mode && !["steer", "followUp"].includes(action.mode)) throw new Error("Invalid agent message.");
      const child = work.childConversationId ? await this.harness.conversation(work.childConversationId as ConversationId, ctx) : undefined;
      const submission = child && await this.submitManagedInput(child, { type: "input", content: action.prompt, whenBusy: action.mode ?? "followUp", requestId: `agent-message:${requestId}`,
        entry: { kind: "project.input", data: { requestId: `agent-message:${requestId}`, mode: action.mode ?? "followUp" } } }, ctx, true);
      const current = (await this.agentWorks(conversationId)).find(item => item.taskId === work.taskId)!;
      return [{ ...current, messageDelivery: submission ? { status: "accepted" } : { status: "not_running",
        nextAction: current.status === "queued" || ["running", "waiting", "pending"].includes(current.status) ? "wait" : current.status === "completed" ? "get" : "retry" } }];
    }
    if (action.action === "retry") {
      if (!["failed", "faulted", "aborted", "orphaned"].includes(work.status)) throw new Error("Only failed or cancelled agent work can be retried.");
      const id = await this.harness.commit(async tx => {
        const records = await scanAll(cursor => tx.scanTasks({ conversationId, kind: "project.delegation" }, 100, cursor));
        const existing = records.find(record => (record.input as DelegationInput).sourceId === `retry:${requestId}`);
        if (existing) return existing.id;
        const later = records.find(record => (record.input as DelegationInput).retryOf === work.taskId);
        if (later) return later.id;
        const originalRecord = records.find(record => record.id === work.taskId)!;
        const original = originalRecord.input as DelegationInput;
        if (original.retry && work.attempt >= this.workRetryPolicy(original).maxAttempts) throw new Error("Agent work retry limit reached. Stop retrying and report the failure; do not bypass it with a new workId.");
        if (originalRecord.owner && (await tx.task(originalRecord.owner))?.state.status === "terminal") throw new Error("Resume the owning batch before retrying this work.");
        return tx.createTask(this.delegation, { ...original, attempt: Math.max(...works.filter(item => item.workId === work.workId).map(item => item.attempt)) + 1,
          retryOf: work.taskId, ...(work.childConversationId ? { retryChildId: work.childConversationId } : {}), sourceId: `retry:${requestId}` },
        { conversationId, ownership: originalRecord.owner ? { kind: "task", taskId: originalRecord.owner } : { kind: "conversation" },
          ...(originalRecord.owner ? {} : { background: true }) });
      }, ctx);
      this.harness.resume();
      return (await this.agentWorks(conversationId)).filter(item => item.taskId === id);
    }
    return (await this.agentWorks(conversationId)).filter(item => item.taskId === work.taskId);
  }

  async start(prompt: string): Promise<void> {
    this.stopped = false;
    this.stopping = new AbortController();
    this.unsubscribe?.();
    this.unsubscribeRegistry?.();
    this.unsubscribeRegistry = this.registry.subscribe(() => this.schedule());
    const changes = new Map<number, SubmissionRecord>();
    this.unsubscribe = this.harness.subscribeCommits(publication => {
      let structural = false;
      for (const change of publication.changes) {
        if (change.type === "submission") {
          structural = true;
          this.submissions.set(change.value.id, change.value); changes.set(change.value.id, change.value);
        } else if (change.type === "entry") {
          structural = true;
          this.tables.get(change.value.conversationId)?.entries.set(change.value.id, change.value);
        } else if (change.type === "task") {
          structural = true;
          this.tables.get(change.value.conversationId)?.tasks.set(change.value.id, change.value);
        } else if (change.type !== "document" || change.record.kind !== "pi.live") {
          structural = true;
        }
      }
      if (publication.changes.length) this.schedule(structural ? 40 : 120);
    });
    for (const record of await scanAll(cursor => this.storage.scanSubmissions({}, 200, cursor, context))) {
      this.submissions.set(record.id, changes.get(record.id) ?? record);
    }
    await this.root.commit(async tx => {
      const roles = await tx.doc(AgentDefinitionsDoc, this.root.id);
      roles.definitions = Object.fromEntries((this.options.subagents?.definitions ?? []).map(item => [item.id, plain({ ...item,
        ...(item.retry ?? this.options.subagents?.retry ? { retry: item.retry ?? this.options.subagents?.retry } : {}) }) as unknown as JsonObject]));
      const doc = await tx.doc(SessionDoc, this.root.id);
      const hash = createHash("sha256").update(prompt).digest("hex");
      if (doc.promptHash !== hash) {
        doc.promptHash = hash; doc.promptVersion++;
        await tx.appendEntry(this.root.id, { kind: "project.prompt", data: { hash, version: doc.promptVersion } });
      }
      await tx.doc(this.planDoc, this.root.id);
    }, context);
    this.graph = await this.harness.watchTaskGraph(context);
    this.graph.start(async () => { this.notify?.(); this.schedule(); });
    await this.attach(this.root);
    await this.emit();
  }

  async configureRoot(change: AgentChange): Promise<void> {
    await this.root.commit(async tx => {
      const info = await tx.doc(SessionDoc, this.root.id);
      const hash = createHash("sha256").update(canonical({ model: change.model, thinkingLevel: change.thinkingLevel, cwd: change.cwd })).digest("hex");
      const changed = info.hostConfigurationHash !== hash;
      await configure(tx, this.root.id, changed ? change : { tools: change.tools, cwd: change.cwd });
      if (changed && info.hostConfigurationHash) {
        info.configurationVersion++;
        await tx.appendEntry(this.root.id, { kind: "project.configuration", data: { version: info.configurationVersion } });
      }
      info.hostConfigurationHash = hash;
    }, context);
  }

  async requestIdFor(id: ConversationId): Promise<string> {
    const live = await this.harness.snapshot(LiveDoc, id, context);
    const input = live?.run?.inputs[0];
    return input === undefined ? `conversation:${id}` : this.submissions.get(input)?.requestId ?? `submission:${input}`;
  }

  async botSystemPromptFor(id: ConversationId): Promise<string | undefined> {
    const live = await this.harness.snapshot(LiveDoc, id, context);
    const input = live?.run?.inputs[0];
    const submission = input === undefined ? undefined : this.submissions.get(input);
    if (submission?.type !== "input" || submission.entry === undefined) return;
    const entry = await this.storage.entry(submission.entry, context);
    const prompt = object(entry?.entry.data).botSystemPrompt;
    return typeof prompt === "string" ? prompt : undefined;
  }

  async canRetryTool(id: ConversationId, callContext: typeof context): Promise<boolean> {
    const record = await this.harness.commit(tx => tx.conversation(id), callContext);
    if (!record?.owner) return true;
    const progress = await this.harness.snapshot(AgentWorkProgressDoc, record.owner.conversationId, String(record.owner.taskId), callContext);
    // A business checkpoint may require new input or reconciliation. Its work
    // retry policy owns recovery; repeating the same tool must not clear it.
    return !progress?.error && progress?.retryable !== false;
  }

  async recordCompactionUsage(sessionId: string | undefined, recordId: string, usage: Usage): Promise<void> {
    if (!sessionId) return;
    for (const id of this.watches.keys()) {
      const provider = await this.harness.snapshot(ProviderDoc, id as ConversationId, context);
      if (provider?.sessionId !== sessionId) continue;
      const requestId = await this.requestIdFor(id as ConversationId);
      await this.harness.commit(tx => tx.appendEntry(id as ConversationId, {
        kind: "project.compaction-usage", data: { requestId, recordId, usage: plain(usage) as unknown as JsonValue },
      }), context);
      return;
    }
  }

  private async attach(conversation: Conversation): Promise<void> {
    if (this.watches.has(conversation.id)) return;
    const watch = await conversation.watch(context);
    this.watches.set(conversation.id, watch);
    watch.start(async () => { this.notify?.(); this.schedule(120); });
  }

  private schedule(delayMs = 40): void {
    if (this.stopped) return;
    this.dirty = true;
    this.dirtyDelay = this.pending ? Math.min(this.dirtyDelay, delayMs) : delayMs;
    if (this.pending) {
      // Upgrade a slower streaming partial timer when a structural update arrives.
      if (this.timer && delayMs < this.timerDelay) {
        clearTimeout(this.timer); this.timer = undefined; this.pending = false;
      } else return;
    }
    this.pending = true;
    this.timerDelay = delayMs;
    this.dirtyDelay = 120;
    this.timer = setTimeout(() => {
      this.timer = undefined; this.dirty = false;
      void this.emit(false).catch(error => this.report(error)).finally(() => {
        this.pending = false;
        if (this.dirty) this.schedule(this.dirtyDelay);
      });
    }, delayMs);
  }

  emit(force = true): Promise<void> {
    const next = this.snapshots.then(async () => {
      if (this.stopped && !force) return;
      for (let attempt = 0; ; attempt++) {
        if (this.stopped && !force) return;
        try {
          const snapshot = await this.snapshot();
          if (this.stopped && !force) return;
          await this.publish(snapshot, this.lastRootContextVersion);
          return;
        }
        catch (error) {
          // Snapshots are replaceable projections. Retrying delivery never replays
          // a model request or a committed tool, and never drops a final failure.
          if (attempt >= 3 || this.stopped || !await waitBeforeRetry(attempt + 1, this.stopping.signal, this.retryDelayMs)) throw error;
        }
      }
    });
    this.snapshots = next.catch(() => undefined);
    return next;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.stopping.abort();
    clearTimeout(this.timer); this.timer = undefined; this.pending = false;
    this.unsubscribe?.(); this.unsubscribe = undefined;
    this.unsubscribeRegistry?.(); this.unsubscribeRegistry = undefined;
    await this.graph?.stop(); this.graph = undefined;
    for (const watch of this.watches.values()) await watch.stop();
    this.watches.clear();
    await this.snapshots;
  }

  async drain(): Promise<void> {
    while (true) {
      const live = await this.harness.inspect(context);
      if (live.tasks.length === 0) { await this.snapshots; await this.emit(); return; }
      if (live.tasks.some(task => task.state.kind === "blocked") && live.tasks.every(task => !["running", "ready"].includes(task.state.kind))) throw new Error("Agent tasks are blocked by an unavailable task definition. Inspect or stop the affected tasks.");
      await Promise.race(live.tasks.map(task => this.harness.waitForTask(task.record.id, context)));
    }
  }

  control(command: AgentSessionCommand): Promise<AgentSessionReceipt> {
    if (this.stopped) return Promise.reject(Object.assign(new Error("The agent session is closed."), { code: "AGENT_NOT_READY" }));
    const next = this.commands.catch(() => undefined).then(() => this.perform(command));
    this.commands = next.then(() => undefined, () => undefined);
    // Waiting for work must not hold the command line: stop/send remain usable.
    return next.then(async receipt => {
      if (command.type === "snapshot") { await this.emit(true); return receipt; }
      if (command.type === "cancel" && command.scope === "all") {
        clearTimeout(this.timer); this.timer = undefined; this.dirty = false; this.pending = false;
        const flushed = this.emit(true).catch(error => this.report(error));
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([flushed, new Promise<void>(resolve => { timer = setTimeout(resolve, 150); timer.unref?.(); })]);
        clearTimeout(timer);
        return receipt;
      }
      if (command.type !== "subagent" || command.action !== "wait" || !receipt.taskId) return receipt;
      await this.harness.waitForTask(receipt.taskId as TaskId, context);
      return { ...receipt, agents: (await this.agentWorks(receipt.conversationId as ConversationId)).filter(item => item.taskId === receipt.taskId) };
    });
  }

  private async target(id?: number): Promise<Conversation> {
    return sessionTarget(this.harness, this.root, id);
  }

  private async perform(command: AgentSessionCommand): Promise<AgentSessionReceipt> {
    if (command.type === "fork") {
      const receipt = await forkSessionConversation(this.harness, this.root, command);
      await this.attach((await this.harness.conversation(receipt.forkId as ConversationId, context))!);
      this.schedule();
      return receipt;
    }
    if (typeof command.requestId !== "string" || !command.requestId || command.requestId.length > 256 || ["__proto__", "constructor", "prototype"].includes(command.requestId)) throw new Error("A bounded stable requestId is required.");
    const target = await this.target(command.targetId);
    const previous = (await this.harness.snapshot(SessionDoc, target.id, context))?.commands[command.requestId];
    const fingerprint = createHash("sha256").update(canonical({ ...command, targetId: target.id })).digest("hex");
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new Error("The requestId was already used for another command.");
      if (previous.receipt) {
        const receipt = plain(previous.receipt) as unknown as AgentSessionReceipt;
        // A promotion can be acknowledged while busy, then lose its tool boundary
        // to a failed turn. Retrying that command starts the still-unplaced input.
        if (command.type === "promote" && receipt.status === "accepted"
          && await target.commit(tx => startPromotedInput(tx, target.id, command.inputId), context)) this.harness.resume();
        this.schedule(); return receipt;
      }
    }
    if ((await this.harness.snapshot(SessionDoc, target.id, context))?.deleted) throw new Error("The target conversation was deleted.");
    const receipt: AgentSessionReceipt = { requestId: command.requestId, status: "accepted", conversationId: target.id };
    if (command.type !== "snapshot" && !previous) await target.commit(async tx => {
      (await tx.doc(SessionDoc, target.id)).commands[command.requestId] = { fingerprint };
    }, context);
    let saved = false;
    const save = async (tx: Tx) => {
      (await tx.doc(SessionDoc, target.id)).commands[command.requestId] = plain({ fingerprint, receipt }) as unknown as JsonObject;
      await tx.appendEntry(target.id, { kind: `workflow.command.${command.type}`, data: { requestId: command.requestId } });
      saved = true;
    };
    switch (command.type) {
      case "subagent": {
        receipt.agents = await this.manageAgents(target.id, command, command.requestId);
        receipt.taskId = receipt.agents[0]?.taskId;
        if (receipt.agents[0]?.messageDelivery?.status === "not_running") receipt.status = "settled";
        break;
      }
      case "task": {
        const task = this.options.registry?.snapshot().task(command.name);
        if (!task || /^(pi|project)\./.test(command.name)) throw new Error("The project has not registered this task.");
        await target.commit(async tx => {
          receipt.taskId = await tx.createTask(task as import("@earendil-works/pi-durable").Task<JsonValue, { phase: string }, JsonValue, object>, command.input,
            { conversationId: target.id, ownership: { kind: "conversation" }, background: command.background === true });
          await save(tx);
        }, context);
        this.harness.resume();
        break;
      }
      case "submit": {
        if (typeof command.prompt !== "string" || command.prompt.length > 100_000 || !["steer", "followUp", "reject"].includes(command.mode)) throw new Error("Invalid agent input.");
        const content = command.images?.length ? [{ type: "text" as const, text: command.prompt }, ...command.images.map(image => ({ type: "image" as const, ...image }))] : command.prompt;
        await target.commit(tx => deferAgentNotifications(tx, target.id), context);
        const submission = await this.submitManagedInput(target, { type: "input", content, requestId: command.requestId, whenBusy: command.mode,
          entry: { kind: "project.input", data: { requestId: command.requestId, mode: command.mode,
            ...((command as { botSystemPrompt?: string }).botSystemPrompt === undefined ? {} : { botSystemPrompt: (command as unknown as { botSystemPrompt: string }).botSystemPrompt }) } } }, context);
        receipt.submissionId = submission.id;
        break;
      }
      case "withdraw": {
        const record = await this.harness.commit(tx => tx.submissionByRequest(target.id, command.inputId), context);
        if (!record) throw new Error("The queued input does not exist.");
        receipt.status = await this.harness.abortSubmission(record.id, context, target.id) as AgentSessionReceipt["status"];
        break;
      }
      case "promote": {
        await target.commit(async tx => {
          const record = await tx.submissionByRequest(target.id, command.inputId);
          if (!record || record.type !== "input") throw new Error("The queued input does not exist.");
          receipt.submissionId = record.id;
          if (record.status !== "queued") {
            receipt.status = record.status === "placed" ? "already_placed" : "settled";
          } else {
            const inbox = await tx.doc(InboxDoc, target.id);
            const item = inbox.items.find(item => item.id === record.id);
            if (!item || item.mode === "write") throw new Error("The queued input does not exist.");
            item.mode = "steer";
            item.entry ??= { kind: "project.input", data: { requestId: command.inputId } };
            item.entry.data = { ...object(item.entry.data) as JsonObject, mode: "steer" };
            await startPromotedInput(tx, target.id, command.inputId);
          }
          await save(tx);
        }, context);
        this.harness.resume();
        break;
      }
      case "reset": {
        const submission = await target.submit({ type: "write", requestId: command.requestId, entry: { kind: "pi.reset", head: "self",
          ...(command.handoff === undefined ? {} : { model: [{ role: "user" as const, content: command.handoff, timestamp: Date.now() }] }) } }, context);
        receipt.submissionId = submission.id;
        break;
      }
      case "compact": {
        await target.commit(async tx => {
          const id = await tx.createTask(CompactionTask, { reason: "manual" as const, ...(command.instructions ? { instructions: command.instructions } : {}) },
            { conversationId: target.id, ownership: { kind: "conversation" }, background: true });
          const live = await tx.doc(LiveDoc, target.id);
          (live.compactions ??= []).push({ taskId: id, reason: "manual", blocking: false, attempt: 1 });
          receipt.taskId = id; await save(tx);
        }, context);
        this.harness.resume();
        break;
      }
      case "delete": {
        if (target.id === this.root.id) throw new Error("The host must delete the root session and its storage.");
        await target.abort(context, { background: true });
        await target.commit(async tx => { (await tx.doc(SessionDoc, target.id)).deleted = true; await save(tx); }, context);
        break;
      }
      case "configure": {
        const current = await this.harness.snapshot(SessionDoc, target.id, context);
        if (command.expectedVersion !== (current?.configurationVersion ?? 0)) throw new Error("The agent configuration changed. Refresh before editing.");
        const effort = AGENT_EFFORT_LEVELS.find(level => level === command.effort);
        if (command.effort !== undefined && !effort) throw new Error("Invalid reasoning effort.");
        const targetAgent = await target.agent(context);
        const ref = command.model ?? targetAgent.model;
        const selected = ref && this.models.getModel(ref.provider, ref.modelId);
        if (command.model && !selected) throw new Error("Unknown agent model.");
        if ((effort ?? targetAgent.thinkingLevel) === "persistent" && (!selected || !supportsPersistentModel(selected))) {
          throw unsupportedPersistent();
        }
        const record = await this.harness.commit(tx => tx.conversation(target.id), context);
        if (command.model && record?.owner) {
          if ((targetAgent.model?.provider !== command.model.provider || targetAgent.model.modelId !== command.model.modelId) && !this.allowedChildModel(command.model)) throw this.childModelError();
        }
        await target.commit(async tx => {
          await configure(tx, target.id, { ...(command.model ? { model: command.model } : {}), ...(effort ? { thinkingLevel: durableThinkingLevel(effort) } : {}) });
          (await tx.doc(SessionDoc, target.id)).configurationVersion++;
          await tx.appendEntry(target.id, { kind: "project.configuration", data: { version: command.expectedVersion + 1 } });
          await save(tx);
        }, context);
        break;
      }
      case "plan": {
        const items = validatePlan(command.items);
        await target.commit(async tx => {
          const doc = await tx.doc(this.planDoc, target.id);
          if (doc.version !== command.expectedVersion) throw new Error("The plan changed. Refresh before editing.");
          doc.items = items; doc.version++;
          await tx.appendEntry(target.id, { kind: "project.plan", data: { version: doc.version, count: items.length } });
          await save(tx);
        }, context);
        break;
      }
      case "cancel": {
        if (!["all", "foreground", "task"].includes(command.scope)) throw new Error("Unknown cancellation scope.");
        if (command.scope === "task") {
          const frame = await this.snapshot();
          const owned = new Set([target.id as number]);
          let size = 0;
          while (size !== owned.size) {
            size = owned.size;
            for (const conversation of frame.conversations) if (conversation.parentId !== undefined && conversation.forkEntryId === undefined && owned.has(conversation.parentId)) owned.add(conversation.id);
          }
          const task = frame.tasks.find(task => task.id === command.taskId) ?? frame.history.find(task => task.id === command.taskId);
          if (!task || !owned.has(task.conversationId)) throw new Error("The task does not belong to the target conversation.");
          await this.harness.abortTask(task.id as TaskId, context);
          await this.harness.waitForTask(task.id as TaskId, context);
        } else {
          // Durable marks the whole ownership tree and withdraws queued inputs
          // atomically. Cancelling a snapshot one task at a time lets coordinators
          // dispatch replacement work between marks and leave it running.
          await target.abort(context, { background: command.scope === "all" });
        }
        break;
      }
      case "snapshot": break;
      default: throw new Error("Unknown agent session command.");
    }
    if (command.type !== "snapshot" && !saved) await target.commit(save, context);
    // The command is durable now. A slow snapshot/observer must not hold up its
    // receipt, subsequent controls, or cause the host to report a false failure.
    this.schedule();
    return receipt;
  }

  async snapshot(): Promise<AgentSessionSnapshot> {
    const rootTable = !this.stopped ? this.tables.get(this.root.id) : undefined;
    const hasDelegations = !rootTable || [...rootTable.tasks.values()].some(task => task.kind === "project.delegation");
    const agents = hasDelegations ? await this.agentWorks(this.root.id) : [];
    const workByTask = new Map(agents.map(item => [item.taskId, item]));
    // All table reads precede document creation and share the Session mutation line.
    const frame = await this.harness.commit(async tx => {
      // A final failure snapshot is read after live subscriptions have stopped.
      if (this.stopped) {
        this.tables.clear(); this.submissions.clear();
        this.contextCache.clear(); this.settledTurns.clear(); this.terminalTaskProgress.clear();
        for (const record of await scanAll(cursor => this.storage.scanSubmissions({}, 200, cursor, context))) this.submissions.set(record.id, record);
      }
      const conversations = await scanAll(cursor => tx.scanConversations({}, 100, cursor));
      const byId = new Map(conversations.map(record => [record.id, record]));
      const allowed = conversations.filter(record => {
        const seen = new Set<number>();
        let current: typeof record | undefined = record;
        while (current && !seen.has(current.id)) {
          if (current.id === this.root.id) return true;
          seen.add(current.id);
          const parent: ConversationId | undefined = current.owner?.conversationId ?? current.parent?.conversationId;
          current = parent === undefined ? undefined : byId.get(parent);
        }
        return false;
      });
      const tables = [];
      for (const record of allowed) {
        let cache = this.tables.get(record.id);
        if (!cache) {
          cache = { entries: new Map((await scanAll(cursor => tx.scanEntries({ conversationId: record.id, order: "ascending" }, 200, cursor))).map(entry => [entry.id, entry])),
            tasks: new Map((await scanAll(cursor => tx.scanTasks({ conversationId: record.id }, 200, cursor))).map(task => [task.id, task])) };
          this.tables.set(record.id, cache);
        }
        tables.push({ record, entries: [...cache.entries.values()].sort((a, b) => a.id - b.id), allTasks: [...cache.tasks.values()].sort((a, b) => a.id - b.id),
          submitted: [...this.submissions.values()].filter(submission => submission.conversationId === record.id) });
      }
      const rows = [];
      for (const table of tables) rows.push({ ...table,
        live: plain(await tx.doc(LiveDoc, table.record.id)), inbox: plain(await tx.doc(InboxDoc, table.record.id)),
        spend: plain(await tx.doc(UsageDoc, table.record.id)), info: plain(await tx.doc(SessionDoc, table.record.id)),
        agent: plain(await tx.doc(AgentDoc, table.record.id)), plan: plain(await tx.doc(this.planDoc, table.record.id)),
      });
      return { rows, agent: plain(await tx.doc(AgentDoc, this.root.id)), plan: plain(await tx.doc(this.planDoc, this.root.id)) };
    }, context);
    const inspections = new Map((await this.harness.inspect(context)).tasks.map(task => [task.record.id, task.state]));
    const tasks: AgentSessionTask[] = [], history: AgentSessionTask[] = [], turns: AgentSessionTurn[] = [], receipts: AgentSessionReceipt[] = [];
    const records: AgentSessionSnapshot["records"] = [], usage: AgentSessionSnapshot["usage"] = [], infos: AgentSessionSnapshot["conversations"] = [], contexts: AgentSessionSnapshot["contexts"] = [];
    let rootLive: unknown;
    let epoch = 0;
    const deleted = new Set(frame.rows.filter(row => row.info.deleted).map(row => row.record.id));
    let deletedCount = -1;
    while (deletedCount !== deleted.size) {
      deletedCount = deleted.size;
      for (const { record } of frame.rows) if (record.owner && deleted.has(record.owner.conversationId)) deleted.add(record.id);
    }
    const delegationChildren = new Map(frame.rows.filter(row => row.record.owner && !deleted.has(row.record.id))
      .map(row => [row.record.owner!.taskId, row.record.id]));
    // Usage belongs to execution ownership, never to a fork's history. Keep
    // deleted child ledgers in these totals: hiding a view cannot undo spend.
    const rowsById = new Map(frame.rows.map(row => [row.record.id, row]));
    const ownTotals = new Map(frame.rows.map(row => [row.record.id,
      projectConversationUsage(row.spend, row.entries.filter(entry => entry.conversationId === row.record.id))]));
    const totals = new Map([...ownTotals].map(([id, own]) => [id, { ...own }]));
    for (const row of frame.rows) {
      const own = ownTotals.get(row.record.id)!;
      const seen = new Set<number>([row.record.id]);
      let parent = row.record.owner?.conversationId;
      while (parent !== undefined && !seen.has(parent)) {
        seen.add(parent);
        const total = totals.get(parent);
        if (!total) break;
        for (const key of usageCounters) total[key] += own[key];
        parent = rowsById.get(parent)?.record.owner?.conversationId;
      }
    }
    const ownedChildren = new Map(frame.rows.filter(row => row.record.owner).map(row => [row.record.owner!.taskId, row]));
    for (const { record, live, inbox, spend, info, entries, submitted, allTasks, agent, plan } of frame.rows) {
      if (deleted.has(record.id)) continue;
      const conversation = (await this.harness.conversation(record.id, context))!;
      if (this.graph) await this.attach(conversation);
      const entrySignature = entries.length ? `${entries.length}:${entries[entries.length - 1]!.id}` : "0";
      if (record.id === this.root.id) { rootLive = live; epoch = entries.filter(entry => entry.kind === "pi.reset").length; this.lastRootContextVersion = entrySignature; }
      infos.push({ id: record.id, ...(record.owner ? { parentId: record.owner.conversationId } : record.parent ? { parentId: record.parent.conversationId, forkEntryId: record.parent.at } : {}),
        title: info?.title || (record.id === this.root.id ? "Main" : "Subagent"), background: info?.background ?? false });
      usage.push({ conversationId: record.id, ...(record.owner ? { parentId: record.owner.conversationId } : {}), models: plain(spend?.models ?? {}), tools: plain(spend?.tools ?? {}) });
      let cachedContext = this.contextCache.get(record.id);
      if (!cachedContext || cachedContext.signature !== entrySignature) {
        const view = await conversation.context(context);
        const baseMessages = durableContextMessages(view);
        cachedContext = { signature: entrySignature, baseMessages, occupancy: measureAgentContextOccupancy(baseMessages) };
        this.contextCache.set(record.id, cachedContext);
      }
      const streaming = live.generation?.message as AssistantMessage | undefined;
      const contextUsage = readAgentContextUsage({
        ...(streaming ? measureAgentContextOccupancy(withStreamingMessage(cachedContext.baseMessages, streaming)) : cachedContext.occupancy),
        contextWindow: agent.model && this.contextWindow(agent.model.provider, agent.model.modelId),
      });
      contexts.push({ conversationId: record.id, foreground: !!live.run, backgroundCount: 0, epoch: entries.filter(entry => entry.kind === "pi.reset").length,
        configuration: { version: info.configurationVersion, provider: agent.model?.provider ?? "", model: agent.model?.modelId ?? "", effort: agent.thinkingLevel ?? "off", ...(agent.cwd ? { cwd: agent.cwd } : {}) },
        prompt: { hash: info.promptHash, version: info.promptVersion }, plan: { version: plan.version, items: plan.items as AgentPlanItem[] },
        ...(contextUsage ? { contextUsage } : {}), tokenUsage: totals.get(record.id)! });
      const byId = new Map(entries.map(entry => [entry.id, entry]));
      const tasksById = new Map<number, typeof allTasks[number]>(allTasks.map(task => [task.id, task]));
      for (const task of allTasks) {
        const slots = [...(live?.tools ?? []), ...(live?.nestedTools ?? [])];
        const slot = slots.find(slot => slot.taskId === task.id);
        const input = object(task.input), call = input.kind === "nested" ? object(input.call)
          : byId.get(Number(input.assistant) as EntryId)?.model?.flatMap(message => message.role === "assistant" ? message.content.filter(block => block.type === "toolCall") : [])
            .find(block => block.id === input.callId);
        const tool = slot?.name ?? (typeof call?.name === "string" ? call.name : undefined);
        const model = task.state.status === "running" || task.state.status === "waiting" || task.state.status === "pending" ? task.state.checkpoint : undefined;
        const state = object(model);
        const inspected = inspections.get(task.id);
        const child = task.kind === "project.delegation" ? ownedChildren.get(task.id) : undefined;
        const startedAt = task.kind === "project.delegation"
          ? child?.entries.flatMap(entry => entry.conversationId === child.record.id && (entry.kind === "project.input" || entry.kind === "pi.user")
            ? (entry.model ?? []).flatMap(message => message.role === "user" ? [message.timestamp] : []) : []).at(0)
          : task.startedAt;
        const descriptor: AgentSessionTask = {
          id: task.id, conversationId: record.id, ...(task.owner === undefined ? {} : { parentId: task.owner }), kind: task.kind,
          ...(task.kind === "project.delegation" && delegationChildren.has(task.id) ? { childConversationId: delegationChildren.get(task.id)! } : {}),
          label: tool ?? (task.kind === "project.delegation" ? String(object(task.input).prompt ?? "Subagent").slice(0, 120) : task.kind),
          status: task.state.status === "terminal" ? task.state.outcome.status : inspected?.kind === "blocked" ? "blocked" : task.state.status,
          ...(startedAt === undefined ? {} : { startedAt }), ...(task.endedAt === undefined ? {} : { endedAt: task.endedAt }),
          ...(task.kind === "project.delegation" ? { usage: child ? totals.get(child.record.id)! : aggregateUsage([]) } : {}),
          ...(state.phase ? { phase: String(state.phase) } : {}), background: task.background || info?.background === true,
          definitionVersion: task.version,
          ...(model === undefined || task.kind.startsWith("pi.") ? {} : { checkpoint: plain(model) }),
          ...(typeof state.wakeAt === "number" ? { wakeAt: state.wakeAt } : {}),
          ...(tool === "codemode" && typeof object(call?.arguments).code === "string" ? { script: String(object(call?.arguments).code) } : {}),
          stopping: task.state.status !== "terminal" && task.abortRequested, blockedOn: task.state.status === "waiting" ? [...task.state.on] : [],
          ...(inspected?.kind === "blocked" ? { blockedReason: inspected.reason } : {}),
          ...(tool ? { toolName: tool, callId: slot?.callId ?? String(call?.id ?? input.callId ?? ""),
            ...(call?.arguments === undefined ? {} : { arguments: plain(call.arguments) }),
            replay: state.replay === "safe" ? "safe" : this.replays.get(tool) ?? "never" } : {}),
          ...(slot && "details" in slot ? { details: plain(slot.details) } : task.state.status === "terminal" ? { details: plain(task.state.outcome) } : {}),
          ...(task.kind === "pi.generation" && typeof state.attempt === "number" ? { attempt: state.attempt } : {}),
          ...(workByTask.has(task.id) ? { agent: workByTask.get(task.id)!, status: workByTask.get(task.id)!.status,
            label: workByTask.get(task.id)!.label, attempt: workByTask.get(task.id)!.attempt } : {}),
        };
        if (!task.kind.startsWith("pi.")) {
          const progressKey = `${record.id}:${task.id}`;
          let progress: { completed: number; total: number; phase?: string } | null | undefined =
            task.state.status === "terminal" ? this.terminalTaskProgress.get(progressKey) : undefined;
          if (progress === undefined) {
            const doc = await this.harness.snapshot(AgentWorkProgressDoc, record.id, String(task.id), context);
            progress = doc?.total ? { completed: doc.completed, total: doc.total, ...(doc.phase ? { phase: doc.phase } : {}) } : null;
            if (task.state.status === "terminal") this.terminalTaskProgress.set(progressKey, progress);
          }
          if (progress) descriptor.progress = progress;
        }
        (task.state.status === "terminal" ? history : tasks).push(descriptor);
      }
      const inputs = submitted.flatMap(submission => {
        if (submission.type !== "input" || !submission.requestId) return [];
        const entry = submission.entry === undefined ? undefined : byId.get(submission.entry);
        const queued = inbox?.items.find(item => item.id === submission.id);
        const data = object(entry?.data ?? queued?.entry?.data ?? (submission.status === "unanswered" ? submission.detail : undefined));
        const prompt = entry?.model?.find(message => message.role === "user")?.content ?? (queued && "content" in queued ? queued.content : "");
        let mode = ["steer", "followUp", "reject", "report"].includes(String(data.mode)) ? String(data.mode) as AgentSessionTurn["mode"] : "followUp";
        if (mode === "steer" && (submission.status === "done" && !submitted.some(other => other.id < submission.id && other.type === "input" && other.status === "done" && other.answer === submission.answer)
          || submission.status === "placed" && live.run?.inputs[0] === submission.id)) mode = "followUp";
        return [{ submission, requestId: submission.requestId, entry, data, prompt, mode }];
      });
      const activities = sessionCompactions(entries, allTasks, submitted);
      const compactions = activities.length ? compactionsByTurn(entries, activities,
        new Set(inputs.flatMap(input => input.mode !== "steer" && input.entry ? [input.entry.id] : []))) : undefined;
      for (const { submission, requestId, entry, data, prompt, mode } of inputs) {
        const nextInput = entries.find(candidate => candidate.id > (submission.entry ?? Infinity)
          && (["project.input", "project.child-result", "pi.user"].includes(candidate.kind) || typeof object(candidate.data).notificationKey === "string") && object(candidate.data).mode !== "steer");
        const end = submission.status === "done" ? submission.answer : nextInput?.id;
        const visible = submission.entry === undefined ? [] : entries.filter(candidate => candidate.id > submission.entry! && (end === undefined || candidate.id <= end));
        const turnCompactions = entry ? compactions?.get(entry.id) ?? [] : [];
        const partial = submission.status === "placed" ? live?.generation?.message as unknown as AssistantMessage | undefined : undefined;
        const failure = [...visible].reverse().find(entry => entry.kind === "project.failure" &&
          (object(entry.data).requestId === undefined || object(entry.data).requestId === requestId));
        const planAnswer = data.planMode !== true || failure ? undefined
          : submission.status === "done" ? submission.answer : partial ? "partial" : undefined;
        const detail = failure ? object(failure.data).message : submission.status === "unanswered" ? submission.detail : undefined;
        // Input timestamps are stamped when placed, independently of when a
        // client first opens the conversation. Task spans also survive reopen.
        const startedAt = entry?.model?.find(message => message.role === "user")?.timestamp;
        const runTaskIds = new Set(visible.flatMap(item => item.byTaskId === undefined ? [] : [item.byTaskId]));
        const ends = [...runTaskIds].flatMap(id => {
          const task = tasksById.get(id);
          return task?.kind === "pi.generation" && task.endedAt !== undefined ? [task.endedAt] : [];
        });
        const endedAt = (failure || submission.status === "done" || submission.status === "unanswered") && ends.length ? Math.max(...ends) : undefined;
        const turnTerminal = (submission.status === "done" || submission.status === "unanswered")
          && [...runTaskIds].every(id => tasksById.get(id)?.state.status === "terminal");
        const activityKey = turnCompactions.map(activity => `${activity.position}-${activity.status}`).join(",");
        const turnCacheKey = turnTerminal && !turnCompactions.some(activity => activity.status === "running")
          ? `${record.id}:${submission.id}:${submission.status}:${submission.entry ?? ""}:${end ?? ""}:${visible.length}:${visible.at(-1)?.id ?? ""}:${mode}:${planAnswer ?? ""}:${failure?.id ?? ""}:${endedAt ?? ""}:${activityKey}`
          : undefined;
        const cachedTurn = turnCacheKey ? this.settledTurns.get(turnCacheKey) : undefined;
        if (cachedTurn) {
          turns.push(cachedTurn);
          continue;
        }
        const turn: AgentSessionTurn = { requestId, conversationId: record.id, prompt: typeof prompt === "string" ? prompt : prompt.filter(block => block.type === "text").map(block => block.text).join(""), mode, status: failure ? "unanswered" : submission.status,
          ...(data.hiddenInput === true ? { hiddenInput: true } : {}),
          ...(startedAt === undefined ? {} : { startedAt }), ...(endedAt === undefined ? {} : { endedAt }),
          epoch: entries.filter(entry => entry.kind === "pi.reset" && entry.id < (submission.entry ?? Infinity)).length,
          ...(submission.entry === undefined ? {} : { entryId: submission.entry }), ...(submission.status === "done" ? { answerId: submission.answer } : {}),
          ...(failure ? { reason: typeof object(failure.data).reason === "string" ? String(object(failure.data).reason) : "model_error" } : submission.status === "unanswered" ? { reason: submission.reason } : {}),
          ...(typeof detail === "string" ? { detail } : {}), items: mode === "steer" ? [] : projectSessionEntries(visible, partial, requestId, allTasks, live?.tools, planAnswer, turnCompactions),
          ...(mode === "steer" ? {} : { usage: projectSessionUsage(visible, requestId) }) };
        if (turnCacheKey) this.settledTurns.set(turnCacheKey, turn);
        turns.push(turn);
      }
      for (const entry of entries) if (entry.kind.startsWith("project.") || entry.kind === "pi.reset" || entry.kind === "pi.compaction") {
        const data = plain(entry.data);
        const { botSystemPrompt: _privateBotPrompt, ...publicInput } = object(data);
        records.push({ id: entry.id, conversationId: record.id, kind: entry.kind, label: entry.kind,
          ...(entry.data === undefined ? {} : { data: entry.kind === "project.input" ? publicInput : data }) });
      }
      for (const command of Object.values(info.commands).slice(-200)) if (command.receipt) receipts.push(plain(command.receipt) as unknown as AgentSessionReceipt);
    }
    for (const scope of contexts) scope.backgroundCount = tasks.filter(task => task.background && task.parentId === undefined && task.conversationId === scope.conversationId).length;
    const agent = frame.agent, info = frame.rows.find(row => row.record.id === this.root.id)?.info, plan = frame.plan;
    const live = rootLive as unknown as { run?: unknown; compactionFailure?: { error: string } } | undefined;
    return { version: 1, capturedAt: Date.now(), ownerId: this.ownerId, revision: ++this.revision, conversationId: this.root.id, foreground: !!live?.run,
      backgroundCount: tasks.filter(task => task.background && task.parentId === undefined && task.conversationId === this.root.id).length, epoch,
      configuration: { version: info?.configurationVersion ?? 0, provider: agent.model?.provider ?? "", model: agent.model?.modelId ?? "", effort: agent.thinkingLevel ?? "off", ...(agent.cwd ? { cwd: agent.cwd } : {}) },
      prompt: { hash: info?.promptHash ?? "", version: info?.promptVersion ?? 0 }, plan: { version: plan?.version ?? 0, items: plain(plan?.items ?? []) as AgentPlanItem[] },
      tasks, history: [...history.filter(task => !task.kind.startsWith("pi.")), ...history.filter(task => task.kind.startsWith("pi.")).slice(-200)]
        .sort((a, b) => a.id - b.id), turns, conversations: infos, contexts, receipts, records: records.sort((a, b) => a.id - b.id).slice(-200), usage, agents,
      resources: this.resources([...new Set(frame.rows.flatMap(row => (row.agent.modelTools && !Array.isArray(row.agent.modelTools) ? row.agent.modelTools.add : row.agent.modelTools) ?? []))]),
      ...(live?.compactionFailure ? { compactionFailure: live.compactionFailure.error } : {}) };
  }
}

async function scanAll<T>(read: (cursor: Cursor | undefined) => Promise<{ items: readonly T[]; next?: Cursor }>): Promise<T[]> {
  const items: T[] = []; let cursor: Cursor | undefined;
  do { const page = await read(cursor); items.push(...page.items); cursor = page.next; } while (cursor);
  return items;
}

function validatePlan(items: AgentPlanItem[]): AgentPlanItem[] {
  if (!Array.isArray(items) || items.length > 100 || items.some(item => typeof item?.id !== "string" || !item.id || item.id.length > 128 || typeof item.text !== "string" || item.text.length > 10_000 || !["pending", "in_progress", "completed"].includes(item.status)) || new Set(items.map(item => item.id)).size !== items.length) throw new Error("Invalid task plan.");
  return plain(items);
}

export function projectSessionUsage(entries: readonly EntryRecord[], requestId: string): TokenUsageAggregate {
  const usages = entries.flatMap(entry => entry.kind === "pi.assistant"
    ? (entry.model ?? []).flatMap(message => message.role === "assistant" ? [message.usage] : [])
    : entry.kind === "project.compaction-usage" && object(entry.data).requestId === requestId
      ? [object(entry.data).usage as unknown as Usage] : []);
  return aggregateUsage(usages);
}

const usageCounters = ["inputTokens", "outputTokens", "totalTokens", "cachedInputTokens", "cacheCreationTokens", "reasoningTokens", "calls"] as const;

/** The ledger includes retries, resets and idle compaction, independent of visible turn history. */
export function projectConversationUsage(spend: { models: Record<string, Usage>; tools: Record<string, Usage> }, entries: readonly EntryRecord[]): TokenUsageAggregate {
  const total = aggregateUsage([...Object.values(spend.models), ...Object.values(spend.tools)]);
  total.calls = entries.reduce((count, entry) => count + (entry.kind === "pi.assistant"
    ? (entry.model ?? []).filter(message => message.role === "assistant").length : entry.kind === "project.compaction-usage" ? 1 : 0), 0);
  return total;
}

function aggregateUsage(usages: readonly Usage[]): TokenUsageAggregate {
  return usages.reduce<TokenUsageAggregate>((total, usage) => ({
    inputTokens: total.inputTokens + (usage.input ?? 0),
    outputTokens: total.outputTokens + (usage.output ?? 0),
    totalTokens: total.totalTokens + (usage.totalTokens || (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)),
    cachedInputTokens: total.cachedInputTokens + (usage.cacheRead ?? 0),
    cacheCreationTokens: total.cacheCreationTokens + (usage.cacheWrite ?? 0),
    reasoningTokens: total.reasoningTokens + (usage.reasoning ?? 0),
    calls: total.calls + 1,
  }), { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0, calls: 0 });
}

/** Reuse the existing output contract: answers stay flat; reasoning and tools stay details. */
export function projectSessionEntries(entries: readonly EntryRecord[], partial: AssistantMessage | undefined, scope: string,
  tasks: readonly TaskRecord<JsonValue, JsonValue, JsonValue>[] = [], liveTools: readonly { taskId?: number; details?: unknown }[] = [], planAnswerId?: number | "partial",
  compactions: readonly SessionCompaction[] = sessionCompactions(entries, [], [])): RunOutputItemInput[] {
  const items: RunOutputItemInput[] = [];
  const calls = new Map<string, RunOutputItemInput>();
  const deliveries = new Set<string>();
  const toolTasks = new Map(tasks.flatMap(task => {
    const input = object(task.input);
    return input.kind === "model" && typeof input.callId === "string" ? [[`${input.assistant}:${input.callId}`, task] as const] : [];
  }));
  const span = (value: unknown): Record<string, number> => {
    const timing = object(value);
    return Object.fromEntries(["startedAt", "endedAt"].flatMap(key => typeof timing[key] === "number" && Number.isFinite(timing[key]) ? [[key, timing[key]]] : []));
  };
  const append = (message: AssistantMessage, id: string, live = false) => {
    const timing = span((message as AssistantMessage & { projectTiming?: unknown }).projectTiming);
    const status = live ? "running" : message.stopReason === "error" ? "failed" : message.stopReason === "aborted" ? "aborted" : "success";
    const search = (message as AgentSearchMessage).projectWebSearch;
    for (const activity of search?.searches ?? []) items.push({ id: `agent-session-${scope}-${id}-search-${activity.id}`,
      title: "Web search", content: { tool: "web_search", input: activity.query ? { query: activity.query } : {},
        output: { sources: activity.sources }, status: activity.status, ...(activity.error ? { error: activity.error } : {}) },
      contentType: "json", collapsed: true, metadata: { kind: "agent-part", partType: "tool", status: activity.status } });
    // A live draft is presentation only. A tool call turns its preamble back
    // into ordinary text; only the committed answer can become a final plan.
    const plan = planAnswerId !== undefined && id === String(planAnswerId)
      && message.stopReason !== "error" && message.stopReason !== "aborted"
      && !message.content.some(block => block.type === "toolCall")
      ? message.content.map(block => block.type === "text" ? block.text : "").join("") : "";
    for (const [index, block] of message.content.entries()) {
      const itemId = `agent-session-${scope}-${id}-${index}`;
      if (block.type === "text" && plan.trim()) {
        if (index === message.content.findIndex(part => part.type === "text")) items.push({ id: itemId, title: "Plan", content: plan,
          contentType: "markdown", collapsed: false, metadata: { kind: "agent-notice", plan: true, status, ...timing } });
      }
      else if (block.type === "text") items.push({ id: itemId, title: "Output", content: block.text, contentType: "markdown", collapsed: false, metadata: { kind: "agent-part", partType: "text", status, ...timing } });
      else if (block.type === "thinking") items.push({ id: itemId, title: "Thinking", content: { text: block.thinking }, contentType: "json", collapsed: true, metadata: { kind: "agent-part", partType: "reasoning", status, ...timing } });
      else if (block.type === "toolCall" && message.stopReason !== "error" && message.stopReason !== "aborted" && message.stopReason !== "pending") {
        const task = toolTasks.get(`${id}:${block.id}`);
        const progress = task && task.state?.status !== "terminal" ? liveTools.find(slot => slot.taskId === task.id)?.details : undefined;
        const item: RunOutputItemInput = { id: itemId, title: block.name, content: { tool: block.name, input: block.arguments, status: "running",
          ...(progress === undefined ? {} : { output: progress }) }, contentType: "json", collapsed: true, metadata: { kind: "agent-part", partType: "tool", status: "running", ...span(task) } };
        calls.set(block.id, item); items.push(item);
      }
    }
    if (search?.sources.length) items.push({ id: `agent-session-${scope}-${id}-sources`, title: "Search sources",
      content: formatAgentSearchSources(search.sources), contentType: "markdown", collapsed: false, metadata: { kind: "agent-notice", status: "success" } });
  };
  let nextCompaction = 0;
  const appendCompactions = (through: number) => {
    while (nextCompaction < compactions.length && compactions[nextCompaction]!.position <= through) {
      items.push(compactionItem(compactions[nextCompaction++]!, scope));
    }
  };
  for (const entry of entries) {
    appendCompactions(entry.id);
    if (entry.kind === "project.retry") {
      const data = object(entry.data), attempt = Number(data.attempt), maxAttempts = Number(data.maxAttempts ?? 10);
      const retry = createAgentStreamRetryText({ attempt, maxAttempts, kind: data.kind as AgentTurnContinuationKind | undefined });
      for (const chunk of createAgentRetryChunks({ itemId: `agent-session-${scope}-${entry.id}-retry`, attempt, maxAttempts,
        retryAt: typeof data.retryAt === "number" ? data.retryAt : undefined,
        reason: String(data.reason), kind: data.kind as AgentTurnContinuationKind | undefined, title: retry.title, message: retry.content })) {
        if (chunk.type === "output_item_start") items.push(chunk.item);
      }
    }
    for (const message of entry.model ?? []) {
      if (message.role === "assistant") append(message, String(entry.id));
      if (message.role === "toolResult") {
        const item = calls.get(message.toolCallId);
        if (item) { item.content = { ...object(item.content), output: { content: message.content, details: message.details }, status: message.isError ? "failed" : "success" }; item.metadata!.status = message.isError ? "failed" : "success"; }
        // Durable turns rebuild their cards from committed tool results, not the transient stream.
        if (!message.isError && message.toolName === BOT_ARTIFACT_TOOL.name) {
          const delivery = botArtifactItem(message.details);
          if (delivery && !deliveries.has(delivery.id)) { deliveries.add(delivery.id); items.push(delivery); }
        }
      }
    }
  }
  appendCompactions(Infinity);
  if (partial) append(partial, "partial", true);
  return items;
}
