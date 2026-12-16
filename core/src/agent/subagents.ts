import { defineDoc, defineDocFamily, type JsonObject, type RegistrySnapshot, type Task, type TaskId, type TaskOptions, type ToolExecutionApi, type Tx } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord";
import type { JsonValue } from "@earendil-works/chord";
import type { AgentWorkInput } from "./session-types";
import { withCancel } from "@earendil-works/chord/context";

/** Repair only unused fields, before Pi validates the call and asks for approval. */
export function prepareSubagentArguments(args: unknown): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const input: Record<string, unknown> = { ...args };
  if (input.action) {
    if (input.resultOffset != null && input.resultOffset !== 0 && ["spawn", "send", "stop", "retry"].includes(String(input.action))) {
      throw new Error("Do not combine a subagent management command with a result continuation. Use resultTaskId, resultOffset and resultHash only.");
    }
    // Explicit management actions have their own taskId, never result pagination.
    for (const key of ["resultTaskId", "resultOffset", "resultLimit", "resultHash"]) delete input[key];
    if (input.action !== "spawn" && input.action !== "send") delete input.task;
    if (input.action === "spawn" || input.action === "list") delete input.taskId;
    if (input.action !== "spawn") {
      delete input.agentId;
      delete input.workId;
      delete input.background;
    }
    if (input.action !== "send") delete input.mode;
    return input;
  }
  if (input.resultLimit === 0) delete input.resultLimit;
  const firstPage = input.resultOffset == null || input.resultOffset === 0;
  if (input.resultHash === "" && firstPage) delete input.resultHash;
  if (input.resultTaskId === 0 && firstPage && input.resultHash == null) delete input.resultTaskId;
  if (input.resultTaskId == null) {
    if (input.resultOffset === 0) delete input.resultOffset;
  } else if (input.task == null || (typeof input.task === "string" && !input.task.trim())) {
    delete input.task;
    if (input.background === false) delete input.background;
  }
  return input;
}

/** A gateway may fill the entire result selector, including the minimum ID
 * and a zero digest. This pattern is only a candidate until we check storage. */
export function isPaddedDelegation(input: Record<string, unknown>): boolean {
  return typeof input.task === "string" && !!input.task.trim() && typeof input.background === "boolean"
    && input.resultTaskId === 1 && input.resultOffset === 0 && input.resultHash === "0".repeat(64)
    && input.action === undefined && input.agentId === undefined && input.workId === undefined && input.taskId === undefined;
}

/** Release losing subscriptions before the next admission attempt. */
export async function waitForAgentWorkChange(ids: readonly TaskId[], wait: (id: TaskId, context: Context) => Promise<unknown>, context: Context): Promise<void> {
  const child = withCancel(context);
  try { await Promise.race(ids.map(id => wait(id, child.context))); }
  finally { child.cancel(); }
}

export const AgentDefinitionsDoc = defineDoc({ kind: "project.agent-definitions", version: 1, scope: "conversation",
  history: "latest", fork: "initial", initial: () => ({ definitions: {} as Record<string, JsonObject> }) });
export const AgentRoleDoc = defineDoc({ kind: "project.agent-role", version: 1, scope: "conversation",
  history: "rewindable", fork: "initial", initial: () => ({ definition: null as JsonObject | null, workId: "", attempt: 0,
    metadata: {} as JsonObject }) });
// Task-scoped documents retire at settlement. Keep progress under the parent
// conversation, keyed by task ID, so completed/failed work remains inspectable.
export const AgentWorkProgressDoc = defineDocFamily({ kind: "project.agent-work-progress", version: 1, scope: "conversation", history: "latest", fork: "initial", family: true,
  initial: () => ({ completed: 0, total: 0, phase: "", error: "", data: null as JsonValue,
    retryable: null as boolean | null }) });
/** Work retries survive task settlement and host reconnection; never mix with business progress. */
export const AgentWorkRetryDoc = defineDocFamily({ kind: "project.agent-work-retries", version: 1, scope: "conversation", history: "latest", fork: "initial", family: true,
  initial: () => ({ attempt: 0, maxAttempts: 1, failures: [] as { attempt: number; error: string }[] }) });
/** True only while a new host interrupts the previous execution tree before accepting input. */
export const AgentSessionLifecycleDoc = defineDoc({ kind: "project.agent-lifecycle", version: 1, scope: "conversation",
  history: "latest", fork: "initial", initial: () => ({ interrupted: false as boolean }) });
/** One durable notification per drained work queue; admission and delivery survive recovery. */
export const AgentWorkIdleDoc = defineDoc({ kind: "project.agent-work-idle", version: 1, scope: "conversation",
  history: "latest", fork: "initial", initial: () => ({ version: 0, deliveredVersion: 0 }) });

export type DelegationInput = {
  prompt: string; background: boolean; model: { provider: string; modelId: string } | null; sourceId: string;
  workId?: string; agentId?: string; definition?: JsonObject; label?: string; metadata?: Record<string, JsonValue>;
  reportToParent?: boolean; attempt?: number; retryOf?: number; retryChildId?: number;
  retry?: { maxAttempts: number; delayMs?: number };
  requireProgress?: boolean;
};
export type DelegationState = { phase: "create" } | { phase: "wait"; childId: number; attempt?: number }
  | { phase: "report"; childId: number; answer: string; failed?: boolean; retryable?: boolean; attempt?: number }
  | { phase: "retry"; childId: number; attempt: number; wakeAt: number; error: string };

/** Identify the authorized role/work owning a native tool, without inspecting internal task inputs. */
export async function readAgentWorkContext(api: ToolExecutionApi, context: Context) {
  return api.commit(async tx => {
    const conversation = await tx.conversation(api.conversationId);
    if (!conversation?.owner) throw new Error("This tool requires an owned agent work item.");
    const role = await tx.doc(AgentRoleDoc, api.conversationId);
    if (!role.definition || !role.workId) throw new Error("The conversation has no named agent role.");
    return { agentId: String(role.definition.id), workId: role.workId, attempt: role.attempt,
      taskId: conversation.owner.taskId, parentConversationId: conversation.owner.conversationId, metadata: JSON.parse(JSON.stringify(role.metadata)) as JsonObject };
  }, context);
}

/** Atomically enqueue a batch. All table reads precede the first table write. */
export async function enqueueAgentWorks(tx: Tx, registry: RegistrySnapshot, inputs: readonly AgentWorkInput[],
  options: TaskOptions): Promise<TaskId<string>[]> {
  if (!inputs.length || inputs.length > 1000) throw new Error("Provide 1-1000 agent work items.");
  for (const input of inputs) if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,255}$/.test(input.workId) || !input.prompt?.trim() || input.prompt.length > 100_000) {
    throw new Error("Agent work requires a bounded stable workId and a non-empty prompt.");
  }
  const conversationId = options.conversationId;
  if (!conversationId) throw new Error("Agent work must name its parent conversation.");
  const parent = await tx.conversation(conversationId);
  if (!parent || parent.owner) throw new Error("Subagents cannot delegate again.");
  const definitions = await tx.doc(AgentDefinitionsDoc, conversationId);
  const task = registry.task("project.delegation") as Task<DelegationInput, DelegationState, string, object> | undefined;
  if (!task) throw new Error("Agent delegation is not enabled.");
  let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
  const matches = new Map<string, { id: TaskId; input: DelegationInput }>();
  do {
    const page = await tx.scanTasks({ conversationId, kind: "project.delegation" }, 100, cursor);
    for (const record of page.items) {
      const input = record.input as DelegationInput;
      if (input.workId && (!matches.has(input.workId) || matches.get(input.workId)!.id < record.id)) matches.set(input.workId, { id: record.id, input });
    }
    cursor = page.next;
  } while (cursor);
  const ids: TaskId<string>[] = [];
  for (const input of inputs) {
    const definition = definitions.definitions[input.agentId];
    if (!definition) throw new Error(`Unknown or unavailable agent role: ${input.agentId}`);
    const existing = matches.get(input.workId);
    if (existing) {
      if (existing.input.agentId !== input.agentId || existing.input.prompt !== input.prompt) throw new Error("The workId was already used for different agent work.");
      ids.push(existing.id as TaskId<string>); continue;
    }
    const stored: DelegationInput = { prompt: input.prompt, background: options.background === true, model: null,
      sourceId: input.workId, workId: input.workId, agentId: input.agentId, definition: JSON.parse(JSON.stringify(definition)),
      ...(definition.retry ? { retry: definition.retry as DelegationInput["retry"] } : {}),
      attempt: 1, label: input.label, metadata: input.metadata, requireProgress: input.requireProgress, reportToParent: input.reportToParent ?? false };
    const id = await tx.createTask(task, JSON.parse(JSON.stringify(stored)) as DelegationInput, options);
    matches.set(input.workId, { id, input: stored }); ids.push(id);
  }
  return ids;
}

/** Enqueue from a native tool or registered durable task, inside its atomic commit. */
export async function enqueueAgentWork(tx: Tx, registry: RegistrySnapshot, input: AgentWorkInput,
  options: TaskOptions): Promise<TaskId<string>> {
  return (await enqueueAgentWorks(tx, registry, [input], options))[0]!;
}
