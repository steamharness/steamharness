import type { ConversationTraceBatch } from 'steamharness/runtime-storage';
import { ConversationState } from './conversation-state';
import { userSettingsJsonReplacer } from './user-settings';
import type { ConversationMessage, ConversationSession } from './workflow-types';

type Events = NonNullable<ConversationMessage['events']>;
interface Cursor { key: string; messageId: string; count: number }
const messageKey = (message: ConversationMessage, index: number) => message.id ?? `message:${index}`;

/**
 * The controller appends events while a save is in flight. Keep a cursor on each
 * event array, never on a message position (steering can reorder the transcript).
 * Only a committed prefix may be replaced by its small display projection.
 */
export class ConversationTraces {
  private readonly projection = new ConversationState();
  private readonly written = new WeakMap<Events, Cursor>();
  private readonly latest = new WeakMap<Events, object>();

  restore(session: ConversationSession): void {
    session.messages.forEach((message, index) => {
      const events = message.events ??= [];
      this.written.set(events, { key: session.id, messageId: messageKey(message, index), count: events.length });
    });
  }

  private cursor(events: Events, key: string, messageId: string): number | undefined {
    const cursor = this.written.get(events);
    if (cursor?.key === key && cursor.messageId === messageId && events.length >= cursor.count) return cursor.count;
  }

  project(session: ConversationSession): ConversationSession {
    return { ...session, messages: session.messages.map(message => message.events
      ? { ...message, events: this.projection.events(message.events) } : message) };
  }

  capture(session: ConversationSession) {
    const key = session.id;
    const checkpoint = {};
    const pending = session.messages.flatMap((message, index) => {
      const events = message.events;
      if (!events) return [];
      const messageId = messageKey(message, index), end = events.length;
      const start = this.cursor(events, key, messageId);
      if (start === end) return [];
      this.latest.set(events, checkpoint);
      const tail: Events = [];
      // Bound transient JSON even when upgrading an old single-row conversation.
      for (let i = start ?? 0; i < end; i += 128) {
        tail.push(...JSON.parse(JSON.stringify(events.slice(i, i + 128), userSettingsJsonReplacer)));
      }
      return [{ message, messageId, events, start, end, tail, summary: this.projection.events(events).slice() }];
    });
    return {
      batches: (): ConversationTraceBatch[] => pending.flatMap(({ messageId, events, start, end, tail }) => {
        // A previous queued checkpoint may have committed since capture.
        const cursor = this.cursor(events, key, messageId);
        if (cursor !== undefined && cursor >= end) return [];
        return [{ messageId, append: tail.slice((cursor ?? 0) - (start ?? 0)), replace: cursor === undefined }];
      }),
      commit: () => {
        for (const { message, messageId, events, end, summary } of pending) {
          this.written.set(events, { key, messageId, count: end });
          if (this.latest.get(events) !== checkpoint || message.events !== events || events.length < end) continue;
          message.events = summary.concat(events.slice(end));
          this.written.set(message.events, { key, messageId, count: summary.length });
        }
      },
    };
  }

  async details(session: ConversationSession, message: ConversationMessage, load: (messageId: string) => Promise<Events>): Promise<Events | undefined> {
    if (!message.events) return;
    const events = message.events, messageId = messageKey(message, session.messages.indexOf(message));
    const count = this.cursor(events, session.id, messageId);
    if (count === undefined) return events;
    const tail = events.slice(count);
    return (await load(messageId)).concat(tail);
  }
}
