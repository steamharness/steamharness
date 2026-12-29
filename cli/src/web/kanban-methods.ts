import { randomUUID } from 'node:crypto';
import type { KanbanMethodClient } from '@steamharness/kanban-project';
import { assertKanbanMethodJson, parseKanbanMethodDefinitions, parseKanbanMethodInvocation, type KanbanInjectedConfiguration, type KanbanMethodState, type KanbanJsonValue } from '@steamharness/kanban-project';

export class KanbanMethodHub {
  private readonly embedded = new Map<string, KanbanMethodClient>();
  registerView(client: KanbanMethodClient) {
    if (this.instances.has(client.instanceId) || this.embedded.has(client.instanceId)) throw new Error('Duplicate Kanban instance.');
    this.embedded.set(client.instanceId,client);
    return () => { this.embedded.delete(client.instanceId); };
  }
  private readonly clients = new Map<string, { revision: number; running: boolean }>();
  private readonly instances = new Map<string, KanbanMethodState & { seen: number; clientId: string }>();
  private readonly pending = new Map<string, { clientId: string; instanceId: string; finish(error?: Error, value?: KanbanJsonValue): void }>();
  constructor(private readonly configuration: () => KanbanInjectedConfiguration, private readonly emit: (message: Record<string, unknown>, clientId: string) => void,
    private readonly activityChanged?: () => void) {}
  // A background tab can throttle its method heartbeat. The event stream, not the
  // shorter method discovery timeout, owns the lifetime of a running board.
  get running(): boolean { return this.hasRunningPage(); }
  hasRunningPage(excludeClient?: string): boolean {
    for (const [id, client] of this.clients) if (id !== excludeClient && client.running) return true;
    return false;
  }
  private setRunning(clientId: string, running: boolean): void {
    const client = this.clients.get(clientId);
    if (!client || client.running === running) return;
    client.running = running;
    this.activityChanged?.();
  }
  /** A late heartbeat or stop from the previous iframe must not replace the new one. */
  acceptPage(clientId: string, revision: number, release: () => void): boolean {
    const client = this.clients.get(clientId);
    if (!client || !Number.isSafeInteger(revision) || revision < 1 || revision < client.revision) return false;
    if (revision > client.revision) {
      client.revision = revision;
      this.unpublish(clientId);
      release();
    }
    return true;
  }
  connect(clientId: string): () => void {
    if (!/^[a-zA-Z0-9-]{1,200}$/.test(clientId)) { throw new Error('Invalid Kanban client.'); }
    this.disconnect(clientId);
    const connection = { revision: 0, running: false };
    this.clients.set(clientId, connection);
    return () => { if (this.clients.get(clientId) === connection) { this.disconnect(clientId); } };
  }
  private remove(instanceId: string): void {
    this.instances.delete(instanceId);
    for (const [requestId, request] of this.pending) {
      if (request.instanceId !== instanceId) { continue; }
      request.finish(Object.assign(new Error('Kanban preview changed or closed.'), {code:'KANBAN_METHOD_INSTANCE_UNAVAILABLE'}));
      this.emit({ type: 'kanban-method-cancel', requestId, instanceId },request.clientId);
    }
  }
  private disconnect(clientId: string): void {
    this.unpublish(clientId);
    this.clients.delete(clientId);
  }
  private unpublish(clientId: string): void {
    this.setRunning(clientId, false);
    for (const [instanceId, instance] of this.instances) { if (instance.clientId === clientId) { this.remove(instanceId); } }
  }
  publish(value: Record<string, any>): void {
    if (!this.clients.has(value.clientId) || typeof value.instanceId !== 'string' || !value.instanceId || value.instanceId.length > 200 || value.configurationId !== this.configuration().id
      || typeof value.ready !== 'boolean' || !['fullscreen', 'phone', 'tablet', 'card'].includes(value.presentation?.mode)) { throw new Error('Invalid Kanban method instance.'); }
    const existing = this.instances.get(value.instanceId);
    if (this.embedded.has(value.instanceId) || existing && existing.clientId !== value.clientId) { throw new Error('Kanban method instance belongs to another client.'); }
    const methods = parseKanbanMethodDefinitions(value.methods);
    // A browser client owns one root document; embedded boards have their own sessions.
    for (const [id, instance] of this.instances) {
      if (instance.clientId === value.clientId && id !== value.instanceId) this.remove(id);
    }
    this.instances.set(value.instanceId, { ready: value.ready, configurationId: value.configurationId, configurationName: this.configuration().name, presentation: value.presentation,
      methods, seen: Date.now(), clientId: value.clientId });
    this.setRunning(value.clientId, value.ready);
  }
  list() {
    for (const [id, instance] of this.instances) { if (Date.now() - instance.seen > 15_000) { this.remove(id); } }
    const tabs = [...this.instances].map(([instanceId, { seen: _, clientId: __, ...state }]) => ({ instanceId, ...state }));
    return [...tabs, ...[...this.embedded.values()].map(view => ({instanceId:view.instanceId,...view.getState()}))];
  }
  async invoke(value: unknown, options: { readOnly?: boolean; signal?: AbortSignal } = {}): Promise<KanbanJsonValue> {
    options.signal?.throwIfAborted();
    const call = parseKanbanMethodInvocation(value); this.list();
    const embedded = this.embedded.get(call.instanceId);
    const tab = this.instances.get(call.instanceId);
    const instance = embedded?.getState() ?? tab;
    if (!instance?.ready || instance.configurationId !== call.configurationId || call.configurationId !== this.configuration().id) { throw Object.assign(new Error('Kanban method instance changed. List instances again.'), {code:'KANBAN_METHOD_INSTANCE_UNAVAILABLE'}); }
    const method = instance.methods.find(method => method.name === call.method);
    if (!method) { throw Object.assign(new Error('Kanban page did not register this method.'), {code:'KANBAN_METHOD_UNAVAILABLE'}); }
    if (options.readOnly && method.readOnly !== true) { throw new Error('Kanban diagnostics can only invoke methods declared readOnly.'); }
    if (embedded) return embedded.invoke(call,options.signal);
    const {clientId} = tab!;
    if ([...this.pending.values()].filter(item => item.instanceId === call.instanceId).length >= 4) { throw Object.assign(new Error('Too many Kanban method calls.'), {code:'KANBAN_METHOD_BUSY'}); }
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const cancel = () => {
        this.pending.get(requestId)?.finish(options.signal?.reason ?? Object.assign(new Error('Kanban method timed out. Inspect state before retrying.'), {code:'KANBAN_METHOD_TIMEOUT'}));
        this.emit({ type: 'kanban-method-cancel', requestId, instanceId: call.instanceId },clientId);
      };
      const timer = setTimeout(cancel, 15_000);
      options.signal?.addEventListener('abort',cancel,{once:true});
      this.pending.set(requestId, { clientId, instanceId: call.instanceId, finish: (error, result) => {
        if (!this.pending.delete(requestId)) return;
        clearTimeout(timer); options.signal?.removeEventListener('abort',cancel);
        error ? reject(error) : resolve(result!);
      } });
      this.emit({ type: 'kanban-method-invoke', requestId, ...call },clientId);
    });
  }
  reply(message: Record<string, any>): void {
    const request = this.pending.get(message.requestId);
    if (!request || request.instanceId !== message.instanceId || this.instances.get(message.instanceId)?.clientId !== message.clientId) { throw new Error('Kanban method request changed.'); }
    if (message.ok === true) { assertKanbanMethodJson(message.value); request.finish(undefined, message.value); }
    else { request.finish(new Error(typeof message.error === 'string' ? message.error.slice(0, 2_000) : 'Kanban method failed.')); }
  }
  clear(): void {
    for (const clientId of this.clients.keys()) this.setRunning(clientId, false);
    this.embedded.clear();
    for (const id of this.instances.keys()) this.remove(id);
  }
}
