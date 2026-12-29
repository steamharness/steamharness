import { compactionAccepted, conversationMessageRequestId, conversationModelName, type ConversationMessage, type ConversationQueuedInput, type ConversationSession } from '../workflow-types';

export interface ConversationSubmission {
  projectUri: string;
  sessionId: string;
  input: ConversationQueuedInput;
  gitStart?: import('../bot-git-types').GitStart;
  queued: boolean;
  modelName?: string;
  replacesId?: string;
  mode?: 'followUp' | 'steer';
  phase: 'pending' | 'sending' | 'accepted' | 'failed';
  error?: string;
  receiptId?: string;
}

export class ConversationSubmissions {
  private readonly entries = new Map<string, ConversationSubmission>();
  private readonly previews = new Map<string, ConversationMessage[]>();
  private readonly localMessages = new WeakSet<ConversationMessage>();
  private readonly localInputs = new WeakSet<ConversationQueuedInput>();

  constructor(saved: ConversationSubmission[] = [], interrupted = '') {
    for (const entry of saved) {
      if (typeof entry?.projectUri !== 'string' || typeof entry.sessionId !== 'string' || typeof entry.input?.id !== 'string'
        || typeof entry.input.text !== 'string' || !Array.isArray(entry.input.attachments) || !entry.input.params) continue;
      const restored = this.add({ ...entry, input: structuredClone(entry.input), phase: 'failed', error: entry.error || interrupted });
      this.fail(restored.input.id, restored.error!);
    }
  }

  add(entry: ConversationSubmission): ConversationSubmission {
    this.entries.set(entry.input.id, entry);
    this.localInputs.add(entry.input);
    const pair: ConversationMessage[] = [
      { id: `submission:${entry.input.id}:input`, role: 'user', content: entry.input.text, attachments: entry.input.attachments, references: entry.input.references, createdAt: entry.input.createdAt },
      { id: `submission:${entry.input.id}:answer`, role: 'assistant', content: '', status: 'sending', createdAt: entry.input.createdAt,
        model: entry.modelName ?? conversationModelName(entry.input) },
    ];
    for (const message of pair) this.localMessages.add(message);
    this.previews.set(entry.input.id, pair);
    return entry;
  }

  list(): ConversationSubmission[] { return [...this.entries.values()]; }
  get(id: string): ConversationSubmission | undefined { return this.entries.get(id); }
  acknowledgeExternal(id: string): void { this.entries.delete(id); this.previews.delete(id); }
  discardPending(id: string): boolean {
    if (this.entries.get(id)?.phase !== 'pending') return false;
    this.entries.delete(id); this.previews.delete(id);
    return true;
  }
  retain(projectUri: string, sessionIds: Set<string>): void {
    for (const entry of this.entries.values()) {
      if (entry.projectUri === projectUri && !sessionIds.has(entry.sessionId)) {
        this.entries.delete(entry.input.id); this.previews.delete(entry.input.id);
      }
    }
  }
  busy(projectUri: string, sessionId: string): boolean {
    return this.list().some(entry => entry.projectUri === projectUri && entry.sessionId === sessionId && entry.phase !== 'failed');
  }
  local(message: ConversationMessage): boolean { return this.localMessages.has(message); }
  forMessage(message: ConversationMessage): ConversationSubmission | undefined {
    return this.list().find(entry => this.previews.get(entry.input.id)?.includes(message));
  }
  accept(id: string, receiptId?: string): void {
    const entry = this.entries.get(id);
    if (entry && entry.phase !== 'failed') { entry.phase = 'accepted'; entry.receiptId = receiptId; }
  }
  fail(id: string, error: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.phase = 'failed'; entry.error = error;
    const answer = this.previews.get(id)![1]; answer.status = 'failed'; answer.error = error;
  }
  retry(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || entry.phase !== 'failed') return;
    entry.phase = 'pending'; delete entry.error;
    const answer = this.previews.get(id)![1]; answer.status = 'sending'; delete answer.error;
  }

  project(projectUri: string, session: ConversationSession, reconcile: boolean): ConversationSession {
    // Local previews survive unrelated snapshots until the backend confirms this exact input.
    const entries = this.list().filter(entry => entry.projectUri === projectUri && entry.sessionId === session.id);
    if (!entries.length && !session.messages.some(message => this.localMessages.has(message))
      && !session.queuedInputs?.some(input => this.localInputs.has(input))) return session;
    const messages = session.messages.filter(message => !this.localMessages.has(message));
    const queuedInputs = (session.queuedInputs ?? []).filter(input => !this.localInputs.has(input));
    for (const entry of entries) {
      const id = entry.receiptId ?? entry.input.id;
      const confirmed = messages.some(message => message.id === id || conversationMessageRequestId(message) === id || message.input?.requestId === id)
        || queuedInputs.some(input => input.id === id || input.requestId === id) || compactionAccepted(session, entry.input, id);
      if (reconcile && confirmed) {
        this.entries.delete(entry.input.id); this.previews.delete(entry.input.id); continue;
      }
      if (entry.queued && entry.phase !== 'failed') {
        // A local rerender may already contain the replacement instead of the original row.
        const at = entry.replacesId ? queuedInputs.findIndex(input => input.id === entry.replacesId) : -1;
        const previous = entry.replacesId ? session.queuedInputs?.indexOf(entry.input) ?? -1 : -1;
        if (at >= 0) queuedInputs[at] = entry.input;
        else if (previous >= 0) queuedInputs.splice(previous, 0, entry.input);
        else queuedInputs.push(entry.input);
      } else {
        const preview = this.previews.get(entry.input.id)!;
        const steering = entry.mode === 'steer' && entry.phase !== 'failed';
        preview[0].status = steering ? 'steer' : undefined;
        preview[0].sessionRequestId = id;
        const position = messages.findIndex(message => (message.createdAt ?? 0) > entry.input.createdAt);
        messages.splice(position < 0 ? messages.length : position, 0, ...(steering ? preview.slice(0, 1) : preview));
      }
    }
    const first = messages.find(message => message.role === 'user');
    return { ...session, messages, queuedInputs,
      ...(!session.messages.length && first ? { title: (first.content || first.attachments?.[0]?.name || first.references?.[0]?.name || session.title).slice(0, 80) } : {}) };
  }
}
