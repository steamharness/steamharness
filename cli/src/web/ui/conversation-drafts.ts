import type { ConversationDraftUpdate } from '../workflow-types';

interface Attempt {
  update: ConversationDraftUpdate;
  requestId?: number;
  failures: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** One outstanding write per conversation. An acknowledgement only covers the exact edit sent. */
export class ConversationDraftWriter {
  private readonly attempts = new Map<string, Attempt>();
  private sequence = 0;

  constructor(private readonly wake: () => void) {}

  reset(): void {
    for (const attempt of this.attempts.values()) clearTimeout(attempt.timer);
    this.attempts.clear();
  }

  failed(id: string): boolean { return !!this.attempts.get(id)?.failures; }
  pending(id: string): boolean { return !!this.attempts.get(id)?.requestId; }

  send(update: ConversationDraftUpdate, post: (requestId: number) => void): void {
    const previous = this.attempts.get(update.id);
    if (previous?.requestId || previous?.update === update && previous.timer !== undefined) return;
    clearTimeout(previous?.timer);
    const requestId = ++this.sequence;
    const attempt = { update, requestId, failures: previous?.update === update ? previous.failures : 0,
      timer: setTimeout(() => this.fail(update.id, requestId), 12_000) };
    this.attempts.set(update.id, attempt);
    post(requestId);
  }

  acknowledge(id: string, requestId: number): ConversationDraftUpdate | undefined {
    const attempt = this.attempts.get(id);
    if (!attempt?.requestId || attempt.requestId !== requestId) return;
    clearTimeout(attempt.timer);
    this.attempts.delete(id);
    return attempt.update;
  }

  fail(id: string, requestId: number): void {
    const attempt = this.attempts.get(id);
    if (!attempt?.requestId || attempt.requestId !== requestId) return;
    clearTimeout(attempt.timer);
    attempt.requestId = undefined;
    const delay = Math.min(30_000, 1000 * 2 ** attempt.failures++);
    attempt.timer = setTimeout(() => { attempt.timer = undefined; this.wake(); }, delay);
    this.wake();
  }
}
