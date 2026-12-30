import { WebAppPreview, type WebAppBinding } from "./web-app-preview";
import { createLocalProjectConfigurationStore, resolveProjectEntrySync, readCachedConfigurationFile } from 'steamharness';
import { configurationSnapshot, type ProjectConfigurationState } from '@steamharness/project-configuration';
import { watch, type FSWatcher } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { createKanbanBridgeError, parseKanbanBridgeCall, validateBoardOperation, type KanbanBridgeCall, type KanbanInjectedConfiguration, type KanbanParamDefinition } from '@steamharness/kanban-project';
import { KanbanPreview } from './kanban-preview';
import { KanbanMethodHub } from './kanban-methods';
import { KanbanDiagnostics, failureCategory, failureLogReason, type KanbanReadAttempt } from './kanban-diagnostics';
import { getCurrentLocale } from '@steamharness/i18n';
import type { WebConnection } from './runtime';
import type { Project, Runtime } from './workflow-types';
import { readConfigurationFile } from './configuration-files';
import { requestStudioAnalysis } from './local-analysis';
import type { WorkflowView, WorkflowTarget } from './workflow-view';

type Message = Record<string, any>;
interface Hooks { changed(): void; emit(message: Record<string, unknown>, clientId?: string): void; connection(): WebConnection | undefined; log(message: string): void; webAppBinding?(): WebAppBinding | undefined; webAppLogin?(configuration: KanbanInjectedConfiguration): void;
  boards?: import('./board-views').BoardViews;
  userId?(): string | undefined;
  openRunView?(target: WorkflowTarget, signal: AbortSignal): Promise<WorkflowView>;
}
interface WorkflowOwner {
  clientId: string; entryId: string; lifetime: AbortController; ticket?: string; expires: number; proof: string; view?: WorkflowView;
}
export class KanbanController {
  workspace!: ProjectConfigurationState;
  params: KanbanParamDefinition[] = [];
  preview!: KanbanPreview;
  private webApp?: WebAppPreview;
  private webAppEpoch = 0;
  private binding?: WebAppBinding;
  private watcher?: FSWatcher;
  private previewDeclarations = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private generation = 0;
  private readonly requests = new Map<AbortController, string | undefined>();
  private readonly diagnostics = new KanbanDiagnostics();
  private readonly viewOwners = new Map<string, { clientId: string; documentId: string; lifetime: AbortController;
    mountId?: number; document?: { ticket?: string; expires: number; proof: string } }>();
  private readonly conversationViews = new Map<string, import("./conversation-view").ConversationView>();
  private readonly workflowViews = new Map<string, WorkflowOwner>();
  private businessMethods?: import('@steamharness/project-manifest').KanbanBusinessMethods;
  get userId() { return this.hooks.userId?.(); }
  emitTo(clientId: string, message: Message) { this.hooks.emit(message, clientId); }
  async boardOperation(input: Record<string,unknown>, signal: AbortSignal, execute: (call: KanbanBridgeCall, signal: AbortSignal) => Promise<unknown>) {
    signal.throwIfAborted();
    validateBoardOperation(this.project.entryId,input);
    if (this.disposed) throw Object.assign(new Error('Kanban closed.'),{code:'KANBAN_METHOD_INSTANCE_UNAVAILABLE'});
    if (input.action === 'instances') return this.methods.list().filter(item => item.ready);
    if (input.action === 'invoke') {
      const {instanceId,configurationId,method,args} = input;
      return this.methods.invoke({instanceId,configurationId,method,args},{signal});
    }
    const method = String(input.method), requestId = input.action === 'describe' ? randomUUID() : String(input.requestId);
    const mapping = this.businessMethods && Object.hasOwn(this.businessMethods, method) && this.businessMethods[method];
    if (!mapping) throw Object.assign(new Error('Unknown Kanban business method.'), {code:'KANBAN_METHOD_UNAVAILABLE'});
    const call = parseKanbanBridgeCall({ operation:'entries.workflow', requestId,
      input:{action:'call',...mapping,params:input.params ?? {},requestId} });
    const generation = this.generation;
    const lifetime = new AbortController(); this.requests.set(lifetime, undefined);
    try {
      // The target owns the declaration, but the original caller owns the request and its permissions.
      const result = await execute(call,AbortSignal.any([signal,lifetime.signal]));
      if (generation !== this.generation || this.disposed) throw new Error('The Kanban configuration changed.');
      return result;
    } finally { this.requests.delete(lifetime); }
  }
  callMappedOperation(call: KanbanBridgeCall, signal: AbortSignal, targetId:string) {
    if (!this.runtime.kanbanBridge) throw Object.assign(new Error('Execution host unavailable.'),{code:'ENTRY_RUNTIME_UNAVAILABLE'});
    return this.runtime.kanbanBridge(this.project,call,signal,targetId === this.project.entryId ? undefined : targetId);
  }
  workflowChanged(entryId: string) {
    if (!this.disposed && this.preview) this.hooks.emit({ type: 'kanban-workflow-changed', entryId, nonce: this.preview.nonce });
  }
  private releaseRunView(id: string) {
    this.workflowViews.get(id)?.lifetime.abort(); this.workflowViews.delete(id);
  }
  private async mountRunView(target: WorkflowTarget, clientId: string) {
    if (!this.hooks.openRunView) throw Object.assign(new Error('Workflow host unavailable.'), { code: 'ENTRY_RUNTIME_UNAVAILABLE' });
    for (const [id, owner] of this.workflowViews) if (owner.ticket && owner.expires < Date.now()) this.releaseRunView(id);
    if (this.workflowViews.size >= 8 || this.workflowViews.has(target.viewId)) throw Object.assign(new Error('Too many Workflow views.'), { code: 'KANBAN_BRIDGE_BUSY' });
    const owner: WorkflowOwner = { clientId, entryId: target.entryId, lifetime: new AbortController(), proof: randomUUID(), expires: 0 };
    this.workflowViews.set(target.viewId, owner);
    try {
      owner.view = await this.hooks.openRunView(target, owner.lifetime.signal);
      owner.lifetime.signal.throwIfAborted();
      owner.ticket = randomUUID(); owner.expires = Date.now() + 30_000;
      return { url: `/entries/${this.project.entryId}/kanban/${this.preview.nonce}/.workflow/${owner.ticket}` };
    } catch (error) {
      if (this.workflowViews.get(target.viewId) === owner) this.releaseRunView(target.viewId);
      throw error;
    }
  }
  async workflowDocument(ticket: string) {
    const owner = [...this.workflowViews.values()].find(item => item.ticket === ticket);
    if (!owner?.view || owner.expires < Date.now()) return;
    delete owner.ticket;
    const html = await owner.view.render(owner.proof,this.hooks.boards?.depth(owner.clientId));
    if (!owner.lifetime.signal.aborted) return html;
  }
  private closeView(id: string): void {
    const owner = this.viewOwners.get(id), view = this.conversationViews.get(id);
    this.viewOwners.delete(id); this.conversationViews.delete(id);
    owner?.lifetime.abort(); view?.close();
  }
  // Only an iframe navigation can redeem this ticket. The board never receives the native input proof.
  async botDocument(ticket: string): Promise<string | undefined> {
    for (const [id, owner] of this.viewOwners) {
      const document = owner.document;
      if (!document || document.ticket !== ticket || document.expires < Date.now()) continue;
      delete document.ticket;
      const html = await this.conversationViews.get(id)?.render(document.proof,this.hooks.boards?.depth(owner.clientId));
      if (owner.document === document && !owner.lifetime.signal.aborted) return html;
    }
  }
  private closeViews() {
    this.hooks.boards?.invalidate(this);
    for (const request of this.requests.keys()) request.abort();
    for (const id of this.viewOwners.keys()) this.closeView(id);
    for (const id of this.workflowViews.keys()) this.releaseRunView(id);
  }
  disconnectClient(clientId: string) {
    this.hooks.boards?.invalidate(this,clientId);
    for (const [request, owner] of this.requests) if (owner === clientId) request.abort();
    for (const [id, owner] of this.workflowViews) if (owner.clientId === clientId) this.releaseRunView(id);
    for (const [id, owner] of this.viewOwners) if (owner.clientId === clientId) this.closeView(id);
  }
  readonly methods: KanbanMethodHub;
  constructor(readonly project: Project, private readonly runtime: Runtime, private readonly storageDir: string, private readonly hooks: Hooks) {
    this.methods = new KanbanMethodHub(() => this.configuration(), (message, owner) => hooks.emit(message, owner),
      () => { if (!this.disposed) hooks.changed(); });
  }
  configuration(): KanbanInjectedConfiguration { const snapshot = configurationSnapshot(this.workspace, undefined, false); return { id: snapshot.id, name: snapshot.name, params: snapshot.values }; }
  configurationChanged(state: ProjectConfigurationState): void {
    const previous = this.workspace && JSON.stringify(this.configuration());
    this.workspace = state;
    if (this.preview) {
      if (!this.project.kanban?.webApp || previous !== JSON.stringify(this.configuration())) this.newPreview();
      this.hooks.changed();
    }
  }
  state() { return { ...this.workspace, params: this.params, configuration: this.configuration(), preview: { url: this.project.kanban?.webApp ? this.webApp?.url ?? "about:blank" : this.preview.url, nonce: this.preview.nonce, webApp: !!this.project.kanban?.webApp, permissions: this.project.kanban?.webApp?.permissions ?? [], accountUrl: this.binding?.accountUrl } }; }
  get hostedPreview() { return this.webApp; }
  async initialize(): Promise<void> {
    this.workspace ??= await (await createLocalProjectConfigurationStore(this.project.folderPath, { entryId: this.project.entryId })).read();
    await this.refresh();
    if (this.project.kanban?.webApp) await this.setWebAppBinding(this.hooks.webAppBinding?.());
    try {
      this.watcher = watch(this.project.folderPath, { recursive: true }, (_event, filename) => {
        const file = String(filename).replaceAll('\\', '/');
        if (!file || file.split('/').some(part => part.startsWith('.') || part === 'node_modules')) return;
        const artifact = path.posix.normalize(this.project.kanban?.artifactDir ?? '.');
        if (artifact !== '.' && file !== artifact && !file.startsWith(`${artifact}/`) && !this.previewDeclarations.has(file)) return;
        clearTimeout(this.timer); this.timer = setTimeout(() => void this.refresh().catch(error => this.hooks.log(String(error))), 400);
      });
      this.watcher.on('error', error => this.hooks.log(String(error)));
    } catch (error) { this.hooks.log(String(error)); }
  }
  async refresh(): Promise<void> {
    const declaration = resolveProjectEntrySync(this.project.folderPath, this.project.entryId);
    this.previewDeclarations = new Set([
      path.join(this.project.folderPath, 'steamharness.json'), path.join(this.project.folderPath, 'package.json'),
      path.join(declaration.rootDir, 'steamharness.json'), path.join(declaration.rootDir, 'package.json'), declaration.configurationPath,
    ].filter((file): file is string => typeof file === 'string').map(file => path.relative(this.project.folderPath, file).replaceAll('\\', '/')));
    this.project.entryRoot = declaration.rootDir;
    this.project.imports = declaration.manifest.imports;
    this.project.exports = declaration.manifest.exports;
    this.businessMethods = declaration.registration.businessMethods;
    this.project.kanban = { artifactDir: path.posix.dirname(declaration.registration.entry), entry: path.posix.basename(declaration.registration.entry), webApp: declaration.registration.webApp };
    this.newPreview();
    if (this.webApp) await this.setWebAppBinding(this.binding);
    this.hooks.changed();
  }
  async setWebAppBinding(binding: WebAppBinding | undefined): Promise<void> {
    const epoch = ++this.webAppEpoch;
    const previous = this.webApp; this.webApp = undefined;
    this.binding = binding;
    void previous?.close();
    if (!this.preview || !this.project.kanban?.webApp || this.disposed) return;
    this.hooks.changed();
    if (binding && binding.service !== this.project.kanban.webApp.service) throw new Error('Web application service does not match its registration.');
    this.newPreview();
    const configuration = this.configuration();
    const app = new WebAppPreview(() => this.preview, binding, this.hooks.webAppLogin ? () => this.hooks.webAppLogin!(configuration) : undefined);
    await app.start();
    if (this.disposed || epoch !== this.webAppEpoch) { await app.close(); return; }
    this.webApp = app; this.hooks.changed();
  }
  private newPreview() { this.generation++; this.closeViews(); this.methods.clear(); this.diagnostics.clear(); this.preview = new KanbanPreview(this.project.folderPath, this.project.kanban!, () => this.configuration(), undefined, this.project.imports); }
  async handle(message: Message): Promise<Message[]> {
    if (message.pageRevision !== undefined || message.type === 'kanban-page-close') {
      if (message.nonce !== this.preview.nonce || !this.methods.acceptPage(message.clientId, message.pageRevision, () => this.disconnectClient(message.clientId))) {
        if (message.type === 'kanban-page-close' || message.type === 'kanban-method-state') return [];
        throw Object.assign(new Error('Kanban preview changed.'), { code: 'KANBAN_BRIDGE_SESSION_INVALID' });
      }
      if (message.type === 'kanban-page-close') return [];
    }
    if (message.type === 'kanban-board') {
      if (!this.hooks.boards) throw new Error('Embedded Kanban unavailable.');
      return [{type:'kanban-board-result',requestId:message.requestId,value:await this.hooks.boards.receive(this,message)}];
    }
    if (message.type === 'kanban-workflow-native') {
      const owner = this.workflowViews.get(message.viewId);
      if (!owner?.view || owner.ticket || owner.clientId !== message.clientId || owner.proof !== message.proof) {
        throw Object.assign(new Error('Invalid native Workflow view.'), { code: 'KANBAN_BRIDGE_SESSION_INVALID' });
      }
      const messages = await owner.view.request(message.message);
      owner.lifetime.signal.throwIfAborted();
      return [{ type: 'kanban-workflow-result', requestId: message.requestId, messages }];
    }
    if (message.type === 'kanban-native') {
      const owner = this.viewOwners.get(message.viewId), view = this.conversationViews.get(message.viewId);
      const document = owner?.document;
      if (!view || !owner || !document || document.ticket || owner.clientId !== message.clientId || document.proof !== message.proof
        || !['resume', 'tool-policy', 'open-entry-card', 'preview-entry-card', 'trace', 'open-user-setting'].includes(message.message?.type)) throw new Error('Invalid native Bot view.');
      const replies = await view.request(message.message, true);
      if (owner.lifetime.signal.aborted || owner.document !== document) throw new Error('Invalid native Bot view.');
      return [{ type: 'kanban-native-result', requestId: message.requestId, messages: replies }];
    }
    if (message.type === 'kanban-diagnostics') {
      const generation = this.generation;
      const result = message.call === undefined ? undefined : await this.methods.invoke(message.call, { readOnly: true });
      if (this.disposed || generation !== this.generation) throw new Error('Kanban preview changed. Read diagnostics again.');
      const { id, name } = this.configuration();
      return [{ type: 'kanban-diagnostics-result', requestId: message.requestId, value: {
        available: true, projectId: this.project.id, entryId: this.project.entryId,
        configuration: { id, name }, generation, instances: this.methods.list(), requests: this.diagnostics.snapshot(),
        ...(message.call === undefined ? {} : { result }),
      } }];
    }
    if (message.type === 'kanban-method-state') {
      // A replaced preview can still have a debounced catalog update in flight.
      if (message.nonce !== this.preview.nonce) return [];
      this.methods.publish(message); return [];
    }
    if (message.type === 'kanban-method-reply') { this.methods.reply(message); return []; }
    if (message.type === 'kanban-methods') return [{ type: 'kanban-methods-result', requestId: message.requestId, value: message.action === 'list' ? this.methods.list() : message.action === 'invoke' ? await this.methods.invoke(message.call) : (() => { throw new Error('Invalid Kanban methods action.'); })() }];
    if (message.type === 'kanban-bridge') {
      const diagnosticId = randomUUID(), started = Date.now();
      let call: KanbanBridgeCall | undefined;
      try {
        if (message.nonce !== this.preview.nonce) throw Object.assign(new Error('Kanban preview changed.'), { code: 'KANBAN_BRIDGE_SESSION_INVALID' });
        try { call = parseKanbanBridgeCall(message.call); }
        catch (cause) { throw Object.assign(new Error('Invalid Kanban bridge request.', { cause }), { code: 'KANBAN_BRIDGE_INVALID_REQUEST' }); }
        return [{ type: 'kanban-bridge-result', requestId: message.requestId, ok: true, value: await this.bridge(call, message.clientId, diagnosticId) }];
      }
      catch (error) {
        const category = failureCategory(error), safe = createKanbanBridgeError(error);
        if (call && !this.diagnostics.has(diagnosticId)) this.diagnostics.record(call, this.configuration().id, started, [], error, false, diagnosticId);
        this.hooks.log(`Kanban bridge ${diagnosticId}: ${call?.operation ?? 'invalid request'} ${safe.code} (${category}): ${failureLogReason(error)}`);
        return [{ type: 'kanban-bridge-result', requestId: message.requestId, ok: false, error: { ...safe, category, ...(call ? { diagnosticId } : {}) } }];
      }
    }
    if (message.type === 'kanban-refresh') { await this.refresh(); return [{ type: 'kanban-updated', requestId: message.requestId, kanban: this.state() }]; }
    throw new Error(`Unsupported Kanban action: ${message.type}`);
  }
  async bridge(call: Parameters<NonNullable<Runtime['kanbanBridge']>>[1], clientId = 'local', diagnosticId?: string): Promise<unknown> {
    if (this.disposed) throw new Error('Kanban has closed.');
    if (call.operation === 'entries.workflow') {
      if (call.input.action === 'mount') return this.mountRunView(call.input as unknown as WorkflowTarget, clientId);
      if (call.input.action === 'unmount') {
        const id = String(call.input.viewId), owner = this.workflowViews.get(id);
        if (owner && (owner.clientId !== clientId || owner.entryId !== call.input.entryId)) throw new Error('Invalid Workflow view.');
        this.releaseRunView(id); return { closed: true };
      }
    }
    if (call.operation === 'conversations.closeView' && !this.viewOwners.has(String(call.input.viewId))) return { closed: true };
    if (call.operation === 'conversations.viewMessage' && !this.viewOwners.has(String(call.input.viewId))) {
      const message = call.input.message as Message;
      if (message.type === 'view-unmount') return [];
      if (message.type === 'resolve') return [{ type: 'params', stale: true, sessionId: message.sessionId, requestId: message.requestId }];
    }
    if (['conversations.closeView', 'conversations.viewMessage'].includes(call.operation) && this.viewOwners.get(String(call.input.viewId))?.clientId !== clientId) throw Object.assign(new Error('The conversation view expired.'), { code: 'KANBAN_BRIDGE_SESSION_INVALID' });
    if (call.operation === 'conversations.closeView') {
      this.closeView(String(call.input.viewId)); return { closed: true };
    }
    if (call.operation === 'conversations.viewMessage') {
      const id = String(call.input.viewId), view = this.conversationViews.get(id);
      if (!view) throw Object.assign(new Error('The conversation view expired.'), { code: 'KANBAN_BRIDGE_SESSION_INVALID' });
      const input = call.input.message as Message;
      const owner = this.viewOwners.get(id)!;
      try {
        // HTTP calls can arrive out of order when a component unmounts and immediately remounts.
        if (input.type === 'view-mount') {
          if (!Number.isSafeInteger(input.mountId) || input.mountId <= (owner.mountId ?? 0)) throw new Error('Invalid Bot mount.');
          owner.mountId = input.mountId;
          delete owner.document;
        } else if (input.type === 'view-unmount') {
          if (input.mountId !== owner.mountId) return [];
          delete owner.document;
        } else if ((input.type === 'view-mode' || input.type === 'view-ui') && (!owner.document || input.mountId !== owner.mountId)) {
          throw new Error('The native Bot view changed.');
        }
        const replies = await view.request(input);
        if (input.type === 'view-mount' && input.mountId === owner.mountId && !owner.lifetime.signal.aborted) {
          const ticket = randomUUID();
          owner.document = { ticket, proof: randomUUID(), expires: Date.now() + 30_000 };
          replies.push({ type: 'view-document', url: `/entries/${this.project.entryId}/kanban/${this.preview.nonce}/.bot/${ticket}` });
        }
        return replies;
      }
      catch (error) {
        if ((error as { code?: string }).code === 'KANBAN_BRIDGE_SESSION_INVALID' && this.conversationViews.get(id) === view) this.closeView(id);
        throw error;
      }
    }
    if (call.operation === 'conversations.openView') {
      if (!this.runtime.openConversationView) throw Object.assign(new Error('Local execution host unavailable.'), { code: 'ENTRY_RUNTIME_UNAVAILABLE' });
      const id = String(call.input.viewId), nonce = this.preview.nonce, generation = this.generation;
      const documentId = String(call.input.documentId ?? clientId);
      for (const [key, owner] of this.viewOwners) if (owner.clientId === clientId && owner.documentId !== documentId) this.closeView(key);
      if (this.viewOwners.has(id) || this.viewOwners.size >= 8) throw Object.assign(new Error('Too many conversation views.'), { code: 'KANBAN_CONVERSATION_VIEW_LIMIT' });
      const owner = { clientId, documentId, lifetime: new AbortController() }; this.viewOwners.set(id, owner);
      try {
      const view = await this.runtime.openConversationView({ projectId: this.project.id, entryId: this.project.entryId, clientId, signal: owner.lifetime.signal },
        call.input as unknown as Parameters<NonNullable<Runtime['openConversationView']>>[1], messages => {
          if (!this.disposed && generation === this.generation && this.viewOwners.get(id) === owner) {
            const event = { type:'kanban-conversation-view',nonce,viewId:id,messages };
            if (!this.hooks.boards?.deliver(clientId, {...event,type:'steamharness:kanban-conversation-view'})) this.hooks.emit(event,clientId);
          }
        });
      if (this.disposed || generation !== this.generation || this.viewOwners.get(id) !== owner) { view.close(); throw Object.assign(new Error('Kanban preview changed.'), { code: 'KANBAN_BRIDGE_SESSION_INVALID' }); }
      this.conversationViews.set(id, view);
      return { messages: await view.request({ type: 'view-state' }) };
      } catch (error) { if (this.viewOwners.get(id) === owner) this.closeView(id); throw error; }
    }
    if (call.operation === 'runtime.getLocale') return getCurrentLocale();
    const generation = this.generation;
    const configurationId = this.configuration().id, started = Date.now(), attempts: KanbanReadAttempt[] = [];
    const diagnostic = this.diagnostics.start(call, configurationId, started, attempts, diagnosticId);
    const abort = new AbortController(); this.requests.set(abort, clientId);
    const parent = this.hooks.boards?.signal(clientId);
    const signal = parent ? AbortSignal.any([parent,abort.signal]) : abort.signal;
    try {
      let result:unknown;
      if (call.operation === 'files.readFile') {
        attempts.push({ source: 'configuration-cache' });
        result = await readCachedConfigurationFile(this.project.folderPath, String(call.input.fileId), {entryId:this.project.entryId});
        if (result === undefined) result = await readConfigurationFile(this.project.id, this.workspace, String(call.input.fileId), this.hooks.connection(), {
          entryId:this.project.entryId,target:this.workspace.template?.projectVersion,signal,
          onRequest: () => attempts.push({ source: 'configuration-attachment' }),
          onResponse: status => { attempts.at(-1)!.status = status; },
        });
      }
      if (result === undefined) {
        attempts.push({ source: call.operation === 'studio.getLocalAnalysis' ? 'host' : 'local' });
        if (call.operation === 'entries.kanban') {
          if (!this.hooks.boards) throw Object.assign(new Error('Local aggregate required.'),{code:'ENTRY_RUNTIME_UNAVAILABLE'});
          result = await this.hooks.boards.invoke(this,clientId,call.input,signal);
        } else result = call.operation === 'studio.getLocalAnalysis' ? await requestStudioAnalysis(process.env, signal) : await this.runtime.kanbanBridge!(this.project, call, signal);
      }
      if (signal.aborted || generation !== this.generation || this.disposed) throw Object.assign(new Error('Kanban preview changed.'), { code: 'KANBAN_BRIDGE_SESSION_INVALID' });
      this.diagnostics.finish(diagnostic);
      return result;
    } catch (error) {
      this.diagnostics.finish(diagnostic, error);
      throw error;
    } finally { this.requests.delete(abort); }
  }
  authenticationChanged(clearWebApp = true) { if (clearWebApp && this.project.kanban?.webApp) void this.setWebAppBinding(undefined); this.generation++; this.closeViews(); this.methods.clear(); this.diagnostics.clear(); }
  async close() { this.disposed = true; ++this.webAppEpoch; await this.webApp?.close(); this.closeViews(); this.watcher?.close(); clearTimeout(this.timer); this.methods.clear(); this.diagnostics.clear(); }
}
