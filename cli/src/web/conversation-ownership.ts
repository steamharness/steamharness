import type { RuntimeHistoryLease, RuntimePersistence } from 'steamharness/runtime-storage';
import { t } from './localization';

export interface ConversationAccess { readOnly: boolean; reason?: 'pending' | 'opened' | 'running' | 'host'; canTakeOver?: true; writerVersion?: string }
interface Writer { id: string; version: string }
interface Edit { writer: string; count: number; owner: Owner }
interface Owner { lease: RuntimeHistoryLease; clients: Map<string, Writer>; edits: Map<string, Edit>; executing: boolean; running: boolean; retained: number; viewed?: true; parking?: Promise<void> }
const ownershipConflict = () => Object.assign(new Error(t('This conversation is open or running in another window. You can read it here or start a new conversation.')), { code: 'CONVERSATION_OWNED_ELSEWHERE' });
function setWriter(owner: Owner, id: string, writer: string): void {
  owner.viewed = true;
  if (owner.clients.get(id)?.id !== writer) owner.clients.set(id, { id: writer, version: crypto.randomUUID() });
}

/** Persistence owners protect execution across windows, processes and restarts. */
export class ConversationOwnership {
  private readonly owners = new Map<string, Owner>();
  private readonly pending = new Map<string, Promise<Owner | undefined>>();
  private readonly conflicts = new Set<string>();
  private readonly releasing = new Map<string, Promise<void>>();
  private readonly selections = new Map<string, string>();
  private readonly writerGroups = new Map<string, string>();
  private readonly disconnects = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly acquired = new Set<string>();
  private readonly scopes = new Map<string, string>();
  private closed = false;
  private epoch = 0;
  constructor(private readonly persistence: () => RuntimePersistence | undefined, private readonly resolveScope: (id: string) => string = id => id,
    private readonly changed: () => void = () => undefined, private readonly lost: (scope: string, error: unknown) => void = () => undefined) {}

  scope(id: string): string {
    const scope = this.resolveScope(id);
    if (scope !== id) this.scopes.set(id, scope);
    return this.scopes.get(id) ?? scope;
  }
  rememberScope(id: string, scope: string): void { this.scopes.set(id, scope); }
  hasWriter(id: string): boolean {
    const scope = this.scope(id), owner = this.owners.get(scope);
    return this.conflicts.has(scope) || !!owner?.clients.has(id) || !!owner?.edits.has(id);
  }
  shareWriter(clientId: string, groupId: string): void { this.writerGroups.set(clientId, groupId); }
  private writer(clientId: string): string { return this.writerGroups.get(clientId) ?? clientId; }
  owns(id: string): boolean {
    const scope = this.scope(id), owner = this.owners.get(scope);
    if (!owner) return false;
    try { owner.lease.assertOwned(); return true; }
    catch (error) { this.release(scope); this.lost(scope, error); return false; }
  }
  lease(id: string): RuntimeHistoryLease {
    if (!this.owns(id)) throw ownershipConflict();
    return this.owners.get(this.scope(id))!.lease;
  }
  takeAcquired(): Set<string> { const acquired = new Set(this.acquired); this.acquired.clear(); return acquired; }
  retryAcquired(scopes: ReadonlySet<string>): void {
    for (const scope of scopes) if (this.owners.has(scope)) this.acquired.add(scope);
  }
  async acquire(id: string): Promise<Owner | undefined> {
    if (this.closed) return;
    const scope = this.scope(id);
    if (this.owns(id)) return this.owners.get(scope);
    const existing = this.pending.get(scope); if (existing) return existing;
    const persistence = this.persistence(); if (!persistence) return;
    const epoch = this.epoch;
    let acquiredLease: RuntimeHistoryLease | undefined;
    const pending = (async () => {
      await this.releasing.get(scope);
      if (this.closed || epoch !== this.epoch) return;
      return acquiredLease = await persistence.acquire(scope, error => {
        if (epoch === this.epoch && (!acquiredLease || this.owners.get(scope)?.lease === acquiredLease)) {
          this.release(scope); this.lost(scope, error);
        }
      });
    })().then(async lease => {
      if (!lease) return;
      if (this.closed || epoch !== this.epoch) { await lease.close(); return; }
      const owner: Owner = { lease, clients: new Map(), edits: new Map(), executing: false, running: false, retained: 0 };
      this.conflicts.delete(scope);
      this.owners.set(scope, owner); this.acquired.add(scope); this.changed(); return owner;
    }).catch(error => {
      if (epoch === this.epoch) {
        if ((error as { code?: string }).code === 'RUNTIME_STORAGE_OWNER_CONFLICT') {
          // Publish the confirmed conflict once; subsequent snapshots may retry acquisition.
          if (!this.conflicts.has(scope)) { this.conflicts.add(scope); this.changed(); }
        } else this.lost(scope, error);
      }
      return undefined;
    }).finally(() => { if (this.pending.get(scope) === pending) this.pending.delete(scope); });
    this.pending.set(scope, pending); return pending;
  }
  select(clientId: string, id: string): ConversationAccess {
    clearTimeout(this.disconnects.get(clientId)); this.disconnects.delete(clientId);
    const previous = this.selections.get(clientId);
    if (previous !== id) { if (previous) this.releaseClient(previous, clientId); this.selections.set(clientId, id); }
    if (!this.owns(id)) {
      void this.acquire(id).then(owner => {
        if (owner && this.selections.get(clientId) === id && !owner.clients.has(id) && !owner.edits.has(id)) setWriter(owner, id, this.writer(clientId));
      });
      return { readOnly: true, reason: this.conflicts.has(this.scope(id)) ? 'opened' : 'pending' };
    }
    const owner = this.owners.get(this.scope(id))!;
    const current = owner.clients.get(id), writer = owner.edits.get(id)?.writer ?? current?.id;
    const requested = this.writer(clientId);
    if (writer && writer !== requested) {
      // A replaced document's admitted operation still fences writes until it settles.
      if (current?.id === requested) return { readOnly: true, reason: 'pending' };
      return { readOnly: true, reason: owner.running ? 'running' : 'opened', ...(current && { canTakeOver: true, writerVersion: current.version }) };
    }
    setWriter(owner, id, requested);
    return owner.parking ? { readOnly: true, reason: 'pending' } : { readOnly: false };
  }
  selectHostHistory(clientId: string): ConversationAccess {
    clearTimeout(this.disconnects.get(clientId)); this.disconnects.delete(clientId);
    const previous = this.selections.get(clientId);
    this.selections.delete(clientId);
    if (previous) this.releaseClient(previous, clientId);
    return { readOnly: true, reason: 'host' };
  }
  async assertWritable(id: string, clientId?: string): Promise<void> {
    const owner = await this.acquire(id);
    if (owner?.parking) await owner.parking;
    this.assertWriter(owner, id, clientId);
    if (clientId) setWriter(owner, id, this.writer(clientId));
  }
  private assertWriter(owner: Owner | undefined, id: string, clientId?: string): asserts owner is Owner {
    const writer = owner?.edits.get(id)?.writer ?? owner?.clients.get(id)?.id;
    if (!owner || clientId && writer && writer !== this.writer(clientId)) throw ownershipConflict();
    owner.lease.assertOwned();
  }
  /** Admit a request without pinning the conversation to a page that hasn't selected it. */
  async edit(id: string, clientId: string | undefined, check: () => void): Promise<() => void> {
    check();
    const owner = await this.acquire(id);
    if (owner?.parking) await owner.parking;
    check(); this.assertWriter(owner, id, clientId);
    const edit = clientId ? owner.edits.get(id) ?? { writer: this.writer(clientId), count: 0, owner } : undefined;
    if (edit) { edit.count++; owner.edits.set(id, edit); }
    owner.retained++;
    return () => {
      const current = edit?.owner ?? owner;
      current.retained--;
      if (edit && --edit.count === 0) current.edits.delete(id);
      const writer = current.clients.get(id);
      if (!writer || edit && !edit.count && writer.id !== edit.writer) this.changed();
    };
  }
  takeOver(id: string, clientId: string, expectedVersion: unknown): void {
    if (this.selections.get(clientId) !== id || !this.owns(id)) throw ownershipConflict();
    const owner = this.owners.get(this.scope(id))!, current = owner.clients.get(id);
    if (current?.id === this.writer(clientId)) return;
    if (typeof expectedVersion !== 'string') throw new Error(t('Refresh this page before taking over the conversation.'));
    if (!current || current.version !== expectedVersion) throw new Error(t('The editing window changed. Check the conversation before taking over again.'));
    if (owner.retained) throw new Error(t('Another window is updating this conversation. Try again shortly.'));
    setWriter(owner, id, this.writer(clientId));
    this.changed();
  }
  async hold(id: string): Promise<() => void> {
    const owner = await this.acquire(id);
    if (!owner) throw ownershipConflict();
    owner.retained++;
    return () => {
      owner.retained--;
      if (!owner.retained && !owner.clients.size) this.changed();
    };
  }
  execute(id: string): boolean {
    if (!this.owns(id)) { void this.acquire(id); return false; }
    this.owners.get(this.scope(id))!.executing = true; return true;
  }
  async independent(id: string): Promise<() => void> {
    const epoch = this.epoch, previous = this.scopes.get(id) ?? id; this.scopes.set(id, id);
    const owner = await this.acquire(id);
    if (epoch !== this.epoch) throw ownershipConflict();
    if (!owner) { this.scopes.set(id, previous); throw ownershipConflict(); }
    owner.retained++;
    const parent = this.owners.get(previous);
    if (parent && parent !== owner) {
      const client = parent.clients.get(id), edit = parent.edits.get(id);
      if (client) { parent.clients.delete(id); owner.clients.set(id, client); }
      // An admitted fork edit can outlive both isolation and its original page.
      if (edit) {
        parent.edits.delete(id); parent.retained -= edit.count;
        edit.owner = owner; owner.edits.set(id, edit); owner.retained += edit.count;
      }
    }
    return () => {
      owner.retained--;
      if (!owner.retained && !owner.executing && !owner.clients.size && this.owners.get(id) === owner) this.release(id);
    };
  }
  update(executing: Set<string>, running: Set<string>, parkIdle?: (scope: string) => Promise<void> | undefined): void {
    const executingScopes = new Set([...executing].map(id => this.scope(id)));
    const runningScopes = new Set([...running].map(id => this.scope(id)));
    for (const [id, owner] of this.owners) {
      if (!this.owns(id)) continue;
      owner.executing = executingScopes.has(id); owner.running = runningScopes.has(id);
      if (owner.retained || owner.clients.size || owner.parking) continue;
      if (!owner.executing) { this.release(id); continue; }
      // Another page may still be observing this scope and about to become its writer.
      if (!parkIdle || !owner.viewed || owner.running || [...this.selections.values()].some(selected => this.scope(selected) === id)) continue;
      const parking = parkIdle(id);
      if (parking) owner.parking = parking.finally(() => {
        owner.parking = undefined;
        if (this.owners.get(id) === owner) this.changed();
      });
    }
  }
  disconnect(clientId: string, changed: () => void): void {
    clearTimeout(this.disconnects.get(clientId));
    this.disconnects.set(clientId, setTimeout(() => {
      this.detach(clientId);
      changed();
    }, 1_000));
  }
  /** Move a returning page's writer without releasing the lease to another window. */
  handoff(previous: string, next: string, fallbackSelection?: string): void {
    const id = this.selections.get(previous) ?? fallbackSelection;
    const owner = id ? this.owners.get(this.scope(id)) : undefined;
    if (id && owner && (owner.clients.get(id)?.id ?? owner.edits.get(id)?.writer) === previous) {
      setWriter(owner, id, next);
      this.selections.set(next, id);
    }
    this.detach(previous);
  }
  /** A destroyed view cannot reconnect; release its writer without the SSE grace period. */
  detach(clientId: string): void {
    clearTimeout(this.disconnects.get(clientId)); this.disconnects.delete(clientId); this.selections.delete(clientId);
    for (const owner of this.owners.values()) for (const [id, writer] of owner.clients) if (writer.id === this.writer(clientId)) this.releaseClient(id, clientId);
    this.writerGroups.delete(clientId);
  }
  private releaseClient(id: string, clientId: string): void {
    const writer = this.writer(clientId);
    if ([...this.selections].some(([other, selected]) => other !== clientId && selected === id && this.writer(other) === writer)) return;
    for (const [scope, owner] of this.owners) {
      if (owner.clients.get(id)?.id !== writer) continue;
      owner.clients.delete(id); if (!owner.retained && !owner.executing && !owner.clients.size) this.release(scope);
    }
  }
  private release(id: string): void {
    const owner = this.owners.get(id); this.owners.delete(id); this.acquired.delete(id);
    if (!owner) return;
    const epoch = this.epoch;
    const closing = owner.lease.close().catch(error => { if (epoch === this.epoch) this.lost(id, error); })
      .finally(() => { if (this.releasing.get(id) === closing) this.releasing.delete(id); });
    this.releasing.set(id, closing);
  }
  async reset(): Promise<void> {
    for (const timer of this.disconnects.values()) clearTimeout(timer); this.disconnects.clear();
    this.epoch++; this.scopes.clear(); this.acquired.clear(); this.conflicts.clear(); this.selections.clear(); this.writerGroups.clear();
    const owners = [...this.owners.values()]; this.owners.clear();
    const pending = [...this.pending.values()]; this.pending.clear();
    const releasing = [...this.releasing.values()];
    await Promise.allSettled([...owners.map(owner => owner.lease.close()), ...pending, ...releasing]);
  }
  async close(): Promise<void> {
    this.closed = true; await this.reset();
  }
}
