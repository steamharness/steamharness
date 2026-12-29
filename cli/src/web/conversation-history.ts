import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ConversationTraces } from './conversation-traces';
import { emptyRuntimeRecord, type RuntimeHistoryRecord, type RuntimePersistence } from 'steamharness/runtime-storage';
import { userSettingsJsonReplacer } from './user-settings';
import type { ConversationDraftUpdate, ConversationMessage, ConversationSession } from './workflow-types';
import type { ConversationOwnership } from './conversation-ownership';

interface History { sessions?: ConversationSession[]; drafts?: ConversationDraftUpdate[]; activeId?: string; selectionVersion?: number; lastWorkdir?: string | null }
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value, userSettingsJsonReplacer)).digest('hex');

/** Memory projection of persisted history. Every changed session is fenced and versioned. */
export class ConversationHistory {
  private records = new Map<string, RuntimeHistoryRecord>();
  private versions = new Map<string, string>();
  private readonly journaled = new Set<string>();
  private readonly traces = new ConversationTraces();
  private folderRevision?: number | null;
  private pending: Promise<unknown> = Promise.resolve();
  private epoch = 0;
  constructor(private readonly persistence: () => RuntimePersistence | undefined, private readonly ownership: ConversationOwnership) {}
  async reset(): Promise<void> {
    this.epoch++;
    await this.pending;
    this.records.clear(); this.versions.clear(); this.journaled.clear(); this.folderRevision = undefined;
  }
  private backend(): RuntimePersistence { const backend = this.persistence(); if (!backend) throw new Error('Conversation history is not ready.'); return backend; }
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.pending.then(operation, operation); this.pending = next.catch(() => undefined); return next;
  }
  private forget(id: string): void {
    this.records.delete(id); this.versions.delete(id); this.journaled.delete(id);
  }
  private async load(acquired?: ReadonlySet<string>, checkVersions = false): Promise<{ replace: boolean; drafts?: ConversationDraftUpdate[] }> {
    const backend = this.backend();
    if (!backend.readConversationChanges) {
      const unchanged = (rows: Pick<RuntimeHistoryRecord, 'key' | 'revision'>[]) =>
        rows.length === this.records.size && rows.every(row => this.records.get(row.key)?.revision === row.revision);
      if (checkVersions && backend.listRevisions && unchanged(await backend.listRevisions('conversation'))) return { replace: false };
      const records = await backend.list('conversation');
      if (checkVersions && unchanged(records)) return { replace: false };
      const next = new Map(records.map(record => [record.key, record]));
      for (const id of this.records.keys()) if (!next.has(id)) this.forget(id);
      this.records = next;
      return { replace: true };
    }
    // A newly acquired scope must reload committed data even at an unchanged
    // revision. Revision zero predates the first snapshot and still detects deletion.
    const known = new Map([...this.records].map(([id, row]) => [id, !acquired || acquired.has(row.scope) ? 0 : row.revision]));
    const { changed, drafts, removed } = await backend.readConversationChanges(known);
    for (const id of removed) this.forget(id);
    for (const { record, journaled } of changed) {
      this.records.set(record.key, record);
      if (journaled) this.journaled.add(record.key); else this.journaled.delete(record.key);
    }
    for (const { key, revision, draft } of drafts) {
      const previous = this.records.get(key)!;
      this.records.set(key, { ...previous, revision, state: { ...previous.state, draft } });
    }
    if (changed.length || removed.length) return { replace: true };
    return { replace: false, drafts: drafts.map(({ key, draft }) => ({ id: key, draft: draft as ConversationDraftUpdate['draft'] })) };
  }
  private decode(acquired?: Set<string>): ConversationSession[] {
    return [...this.records.values()].map(record => {
      const session = decodeSession(record);
      this.ownership.rememberScope(session.id, session.agentOwnerId ?? session.id);
      if (this.journaled.has(session.id)) this.traces.restore(session);
      if (!acquired || !this.ownership.owns(session.id) || acquired.has(this.ownership.scope(session.id))) {
        const view = this.backend().readConversationChanges ? this.traces.project(session) : session;
        this.versions.set(session.id, digest({ ...view, draft: undefined }));
      }
      return session;
    });
  }
  read(): Promise<History> { return this.enqueue(async () => {
    await this.load();
    const history: History = { sessions: this.decode() };
    const workflow = await this.backend().list('workflow');
    const selection = workflow.find(record => record.key === 'conversation-selection');
    if (typeof selection?.state.activeId === 'string') { history.activeId = selection.state.activeId; history.selectionVersion = 1; }
    const folder = workflow.find(record => record.key === 'conversation-folder-selection');
    this.folderRevision = folder?.revision ?? null;
    if (folder && (typeof folder.state.lastWorkdir === 'string' || folder.state.lastWorkdir === null)) history.lastWorkdir = folder.state.lastWorkdir;
    return history;
  }); }
  refresh(acquired: Set<string> = new Set()): Promise<History | undefined> {
    const epoch = this.epoch;
    return this.enqueue(async () => {
      const folder = (await this.backend().list('workflow')).find(record => record.key === 'conversation-folder-selection');
      const folderRevision = folder?.revision ?? null;
      const checkVersions = !acquired.size && folderRevision === this.folderRevision;
      const { replace, drafts } = await this.load(acquired, checkVersions);
      if (!replace && checkVersions) return drafts?.length ? { drafts } : undefined;
      const history: History = { sessions: this.decode(acquired) };
      this.folderRevision = folderRevision;
      if (folder && (typeof folder.state.lastWorkdir === 'string' || folder.state.lastWorkdir === null)) history.lastWorkdir = folder.state.lastWorkdir;
      return history;
    }).catch(error => {
      // A failed check must not consume a pending ownership transfer.
      if (epoch === this.epoch) this.ownership.retryAcquired(acquired);
      throw error;
    });
  }
  /** Detailed stream events are needed only for explicit trace and export requests. */
  events(session: ConversationSession, message: ConversationMessage) {
    return this.enqueue(() => this.traces.details(session, message, id =>
      this.backend().readConversationEvents!(session.id, this.records.get(session.id)!.revision, id)));
  }
  saveLastWorkdir(lastWorkdir: string | null): Promise<void> {
    const epoch = this.epoch;
    return this.enqueue(async () => {
      if (epoch !== this.epoch) return;
      let lease;
      try { lease = await this.backend().acquire('conversation-folder-selection'); }
      catch (error) { if ((error as { code?: string }).code !== 'RUNTIME_STORAGE_OWNER_CONFLICT') throw error; }
      if (lease) try {
        const previous = (await this.backend().list('workflow')).find(record => record.key === 'conversation-folder-selection');
        if (previous?.state.lastWorkdir !== lastWorkdir) {
          await lease.write({ ...emptyRuntimeRecord('workflow', 'conversation-folder-selection'), revision: previous?.revision ?? 0, state: { lastWorkdir } });
        }
      } finally { await lease.close(); }
    });
  }
  private async select(activeId: string): Promise<void> {
    if (!this.ownership.owns(activeId)) return;
    let lease;
    try { lease = await this.backend().acquire('conversation-selection'); }
    catch (error) { if ((error as { code?: string }).code !== 'RUNTIME_STORAGE_OWNER_CONFLICT') throw error; }
    if (lease) try {
      const previous = (await this.backend().list('workflow')).find(record => record.key === 'conversation-selection');
      if (previous?.state.activeId !== activeId) await lease.write({ ...emptyRuntimeRecord('workflow', 'conversation-selection'), revision: previous?.revision ?? 0, state: { activeId } });
    } finally { await lease.close(); }
  }
  private capture(session: ConversationSession) {
    const local = !!this.backend().readConversationChanges;
    const trace = local ? this.traces.capture(session) : undefined;
    const view = local ? this.traces.project(session) : session;
    const snapshot: ConversationSession = JSON.parse(JSON.stringify(view, userSettingsJsonReplacer));
    const version = digest({ ...snapshot, draft: undefined });
    return async () => {
      const id = snapshot.id, previous = this.records.get(id);
      const batches = trace?.batches();
      if (previous && !batches?.length && this.versions.get(id) === version && isDeepStrictEqual(previous.state.draft, snapshot.draft)) return;
      this.ownership.rememberScope(id, snapshot.agentOwnerId ?? id);
      const release = await this.ownership.hold(id);
      try {
        const record = encodeSession(snapshot, previous?.revision ?? 0);
        const lease = this.ownership.lease(id);
        if (trace && batches) {
          record.revision = await lease.writeConversation!(record, batches);
          trace.commit();
          this.journaled.add(id);
          this.records.set(id, record);
        } else {
          this.records.set(id, await lease.write(record));
        }
        this.versions.set(id, version);
      } finally { release(); }
    };
  }
  /** A navigation never infers deletions, serializes unrelated sessions or touches their execution leases. */
  saveNavigation(changed: ConversationSession[], activeId?: string, initial?: ConversationSession): Promise<void> {
    const epoch = this.epoch;
    // The first empty tab has no row yet. An embedded composer can create the
    // first stored session before that tab ever types or acquires its writer.
    if (!this.records.size && initial && !initial.messages.length && !initial.origin && changed.length && !changed.includes(initial)) {
      changed = [initial, ...changed];
    }
    const saves = changed.map(session => {
      const key = session.id;
      if (!this.records.has(key) || !this.backend().readConversationChanges) return this.capture(session);
      const draft = structuredClone(session.draft);
      return async () => {
        const previous = this.records.get(key);
        if (!previous) throw new Error('Conversation no longer exists.');
        if (isDeepStrictEqual(previous.state.draft, draft)) return;
        const lease = this.ownership.lease(key);
        const revision = await lease.writeConversationDraft!(key, previous.revision, draft);
        this.records.set(key, { ...previous, revision, state: { ...previous.state, draft } });
      };
    });
    return this.enqueue(async () => {
      for (const save of saves) {
        if (this.epoch !== epoch) return;
        await save();
      }
      if (epoch === this.epoch && activeId) await this.select(activeId);
    });
  }
  save(sessions: ConversationSession[], activeId: string): Promise<void> {
    const epoch = this.epoch;
    const incoming = new Set(sessions.map(session => session.id));
    const saves = sessions.filter(session => this.ownership.owns(session.id) || !this.versions.has(session.id))
      .map(session => this.capture(session));
    return this.enqueue(async () => {
      for (const save of saves) {
        if (epoch !== this.epoch) return;
        await save();
      }
      if (epoch !== this.epoch) return;
      for (const [id, record] of this.records) if (!incoming.has(id) && this.ownership.owns(id)) {
        await this.ownership.lease(id).delete(record); this.forget(id);
      }
      if (incoming.has(activeId)) await this.select(activeId);
    });
  }
}
export function encodeSession(session: ConversationSession, revision: number): RuntimeHistoryRecord {
  const { messages, queuedInputs, agentInputs, agentCommands, ...state } = session;
  const record = emptyRuntimeRecord('conversation', session.id, session.agentOwnerId ?? session.id);
  record.revision = revision; record.state = state;
  record.messages = messages.map((message, index) => { const { events, ...value } = message; return { id: message.id ?? `message:${index}`, value }; });
  record.events = messages.flatMap((message, messageIndex) => (message.events ?? []).map((event, index) => ({ id: `${messageIndex}:${index}`, value: { messageIndex, event } })));
  record.queue = [ ...(queuedInputs ?? []).map(value => ({ id: `queued:${value.id}`, value: { type: 'queued', input: value } })),
    ...Object.entries(agentInputs ?? {}).map(([id, value]) => ({ id: `input:${id}`, value: { type: 'input', key: id, input: value } })),
    ...(agentCommands ?? []).map((value, index) => ({ id: `command:${index}`, value: { type: 'command', command: value } })) ];
  return record;
}
export function decodeSession(record: RuntimeHistoryRecord): ConversationSession {
  const session = { ...record.state, messages: record.messages.map(item => ({ ...item.value })), queuedInputs: [] } as unknown as ConversationSession;
  for (const { value } of record.events) { const message = session.messages[Number(value.messageIndex)]; if (message) (message.events ??= []).push(value.event as Record<string, unknown>); }
  for (const { value } of record.queue) {
    if (value.type === 'queued') session.queuedInputs!.push(value.input as never);
    else if (value.type === 'input') (session.agentInputs ??= {})[String(value.key)] = value.input as never;
    else if (value.type === 'command') (session.agentCommands ??= []).push(value.command as never);
  }
  return session;
}
