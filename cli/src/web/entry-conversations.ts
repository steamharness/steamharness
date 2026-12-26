import type { BotParams, BotState, BotSummary } from '@steamharness/kanban-project';
import { sessionRunning, type Attachment, type ConversationSession, type ConversationQueuedInput } from './workflow-types';
import type { ConversationController } from './conversation-controller';
import { isDeepStrictEqual } from 'node:util';

export interface AggregateEntryCall {
  readOnly?: boolean;
  entryId: string;
  action: 'preview' | 'kanban-bot-list' | 'workflow-control' | 'workflow-description' | 'kanban' | 'runs' | 'bot' | 'project';
  dependency?: {bindingId:string; sourceProjectId:string; targetCopy:string; allow:readonly string[]};
  entryChain?: string[];
  /** Added only by the Kanban controller when forwarding a business call. */
  viaBoard?: string;
  input: Record<string, unknown>;
  sourceEntryId: string;
  sourceConversationId?: string;
  sourceRunId?: string;
  projectId: string;
  actor: import("@steamharness/project-access").AccessActor;
  abortSignal?: AbortSignal;
}
export function botSummary(session: ConversationSession): BotSummary {
  return {conversationId:session.id,title:session.title,pinned:!!session.pinnedAt,
    running:!session.recoveryPaused && sessionRunning(session),updatedAt:session.updatedAt ?? session.createdAt ?? 0};
}

/** Only the native view can read and answer an approval. */
export function conversationProjection(entryId: string, session: ConversationSession, revision: number, readOnly: boolean, params: BotParams,
  admitted?: (id: string) => boolean): BotState {
  const messages = session.messages.map(message => ({
    id: message.id ?? '', role: message.role, content: message.content, status: session.recoveryPaused && message.recovering ? 'paused' : message.status,
    requestId: message.sessionRequestId ?? message.input?.requestId ?? (message.role === 'assistant' ? message.id : undefined), runId: message.runId, error: message.error,
    items: message.items, pendingInput: message.pendingInput && {requestId:message.pendingInput.requestId,title:message.pendingInput.title},
  }));
  // Editing keeps the queue ID but admits a new request ID.
  const queue = (session.queuedInputs ?? []).map((input, index) => ({id:input.id,requestId:input.requestId ?? input.id,text:input.text,position:index+1}));
  // A durable Agent can acknowledge the input before its next frame arrives.
  const admittedRequestIds: string[] = [];
  for (const input of Object.values(session.agentInputs ?? {})) {
    const requestId = input.requestId ?? input.id;
    if (input.botOrigin && !queue.some(item => item.requestId === requestId) && !messages.some(message => message.requestId === requestId)) {
      if (admitted?.(requestId)) admittedRequestIds.push(requestId);
    }
  }
  return {...botSummary(session),entryId,revision,readOnly,params,messages,queue,queuePaused:!!session.queuePaused,
    ...(admittedRequestIds.length && {admittedRequestIds,running:true}),
    editingQueueId:session.draft?.editingQueueId,draft:session.draft?.text ?? ''};
}
function required(value: unknown, name: string, max = 200): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`Invalid conversation ${name}.`);
  return value;
}

interface Admission {
  signal?: AbortSignal;
  files?: { keys: string[]; load(): Promise<Attachment[]> };
  allowHostCredentials?: true;
  origin?: ConversationQueuedInput['botOrigin'];
}

/** Shared durable submission for the trusted host and the scoped Bot route. */
export class EntryConversations {
  private readonly admissions = new Map<string, { signature: Record<string, unknown>; result: Promise<unknown> }>();
  constructor(private readonly controller: ConversationController,
    private readonly prepare?: (session: ConversationSession, text: string, params: Record<string, string | string[]>) => Promise<Pick<ConversationQueuedInput, "params" | "states" | "configurationSelection">>) {}
  async submit(input: Record<string, unknown>, {signal, files, allowHostCredentials, origin}: Admission = {}): Promise<unknown> {
    signal?.throwIfAborted();
    const id = required(input.conversationId, 'id');
    let session = this.controller.sessions.find(session => session.id === id);
    if (!session) {
      await this.controller.navigate(id, [{ id, create: true, draft: { text: '', attachments: [] } }], false);
      session = this.controller.sessions.find(session => session.id === id);
    }
    signal?.throwIfAborted();
    if (!session) throw new Error('Conversation no longer exists.');
    if (origin && session.origin) throw new Error('This conversation is managed by the host.');
    const requestId = required(input.requestId, 'requestId');
    const key = JSON.stringify([id, requestId]);
    const signature = structuredClone({ ...input, fileKeys: files?.keys, source: origin?.caller.entryId });
    const pending = this.admissions.get(key);
    if (pending) {
      if (!isDeepStrictEqual(pending.signature, signature)) throw new Error('A requestId cannot be reused with different content.');
      return pending.result;
    }
    const operation = this.admit(session, requestId, input, {signal,files,allowHostCredentials,origin});
    this.admissions.set(key, { signature, result: operation });
    // Persisted controller IDs provide durable submit deduplication after eviction/restart.
    if (this.admissions.size > 512) this.admissions.delete(this.admissions.keys().next().value!);
    try { return await operation; } catch (error) { this.admissions.delete(key); throw error; }
  }

  private async admit(target: ConversationSession, requestId: string, input: Record<string,unknown>, {signal,files,allowHostCredentials,origin}: Admission) {
    const text = input.text === '' && files?.keys.length ? '' : required(input.text, 'text', 200_000);
    const params = input.params ?? {};
    if (!params || typeof params !== 'object' || Array.isArray(params) || !Object.values(params).every(value => typeof value === 'string' || Array.isArray(value) && value.every(item => typeof item === 'string'))) throw new Error('Invalid conversation parameters.');
    const previous = target.queuedInputs?.find(item => (item.requestId ?? item.id) === requestId)
      ?? target.agentInputs?.[requestId]
      ?? target.messages.find(message => message.role === 'user' && (message.id === requestId || message.sessionRequestId === requestId || message.input?.requestId === requestId));
    if (previous) {
      const prior = 'text' in previous ? previous : previous.input;
      if (prior?.botOrigin?.caller.entryId !== origin?.caller.entryId || !isDeepStrictEqual(prior?.entrySubmission?.fileKeys, files?.keys)
        || ('text' in previous ? previous.text : previous.content) !== text || !isDeepStrictEqual(prior?.entrySubmission?.params ?? prior?.params ?? {},params)) {
        throw new Error('A requestId cannot be reused with different content.');
      }
      await this.controller.persist();
    } else {
      const submitted = params as BotParams;
      const prepared = this.prepare ? await this.prepare(target, text, submitted) : {params: submitted};
      signal?.throwIfAborted();
      const attachments = files ? await files.load() : [];
      signal?.throwIfAborted();
      if (origin && target.origin) throw new Error('This conversation is managed by the host.');
      const mode = origin ? input.mode as 'steer' | 'reject' | 'followUp' : undefined;
      await this.controller.send({text, ...prepared, botOrigin:origin, entrySubmission:{params:structuredClone(submitted), ...(files && {fileKeys:files.keys})}, attachments,
        ...(allowHostCredentials && target.origin === 'host' && {allowBotCredentialInput:true})}, target, true, requestId, mode, origin ? input.editingQueueId as string | undefined : undefined);
    }
    return {conversationId:target.id, requestId, messageId:requestId,
      status:target.queuedInputs?.some(item => (item.requestId ?? item.id) === requestId) ? 'queued' : 'accepted'};
  }
}
