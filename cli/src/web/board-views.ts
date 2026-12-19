import { randomUUID } from 'node:crypto';
import { createKanbanMethodSession, KANBAN_METHOD_CATALOG_MESSAGE, KANBAN_METHOD_RESULT_MESSAGE,
  KANBAN_PREVIEW_READY_MESSAGE, type KanbanBridgeCall } from '@steamharness/kanban-project';
import type { KanbanController } from './kanban-controller';
import { KanbanPreview } from './kanban-preview';

type Message = Record<string, any>;
interface BoardView {
  id: string; proof: string; parent?: BoardView; source: KanbanController; target: KanbanController;
  owner: string; clientId: string; root: KanbanController; rootClient: string; chain: string[];
  preview: KanbanPreview; session: ReturnType<typeof createKanbanMethodSession>; lifetime: AbortController; timer: NodeJS.Timeout;
  ready: Promise<void>; loaded(): void; publish(message: Message): void; unregister?(): void;
}
const unavailable = () => Object.assign(new Error('Kanban instance expired.'), {code:'KANBAN_METHOD_INSTANCE_UNAVAILABLE'});

/** Per-aggregate view tree. Client IDs and ancestry are never accepted from project scripts. */
export class BoardViews {
  private readonly views = new Map<string, BoardView>();
  private readonly clients = new Map<string, BoardView>();
  private readonly previews = new Map<string, BoardView>();
  constructor(private readonly lookup: (entryId: string) => KanbanController | undefined) {}

  private release(view: BoardView) {
    if (this.views.get(view.id) !== view) return;
    this.views.delete(view.id); this.clients.delete(view.clientId); this.previews.delete(view.preview.nonce);
    clearTimeout(view.timer);
    for (const child of this.views.values()) if (child.parent === view) this.release(child);
    view.unregister?.(); view.session.close(); view.lifetime.abort(); view.loaded();
    view.target.disconnectClient(view.clientId);
    view.root.emitTo(view.rootClient, { type:'kanban-board-closed', viewId:view.id, parentId:view.parent?.id });
  }
  invalidate(board: KanbanController, clientId?: string) {
    for (const view of this.views.values()) {
      if (clientId === undefined ? view.source === board || view.target === board : view.source === board && view.owner === clientId) this.release(view);
    }
  }
  depth(clientId: string) { return (this.clients.get(clientId)?.chain.length ?? 1) - 1; }
  signal(clientId: string) { return this.clients.get(clientId)?.lifetime.signal; }
  deliver(clientId: string, message: Message) {
    const view = this.clients.get(clientId);
    if (!view) return false;
    view.publish(message); return true;
  }
  async asset(target: KanbanController, url: URL, navigation: boolean) {
    const view = this.previews.get(url.pathname.split('/')[2] ?? '');
    if (!view || view.target !== target) return;
    const result = await view.preview.asset(url, navigation);
    if (!view.lifetime.signal.aborted) return result;
  }
  private mount(source: KanbanController, target: KanbanController, owner: string, id: string) {
    const parent = this.clients.get(owner);
    const chain = parent?.chain ?? [source.project.entryId];
    if (chain.includes(target.project.entryId)) throw Object.assign(new Error('Circular Kanban embedding.'), {code:'KANBAN_EMBED_CYCLE'});
    if (chain.length >= 8 || this.views.size >= 32 || this.views.has(id)) throw Object.assign(new Error('Kanban view limit.'), {code:'KANBAN_EMBED_LIMIT'});
    if (target.project.kanban?.webApp || !target.preview) throw unavailable();
    const proof = randomUUID(), clientId = randomUUID(), root = parent?.root ?? source, rootClient = parent?.rootClient ?? owner;
    const lifetime = new AbortController();
    const preview = new KanbanPreview(target.project.folderPath, target.project.kanban!, () => target.configuration(),
      {viewId:id, proof, depth:chain.length});
    const publish = (message: Message) => {
      if (!lifetime.signal.aborted) root.emitTo(rootClient, {type:'kanban-board-event',viewId:id,message:{...message,nonce:preview.nonce}});
    };
    const session = createKanbanMethodSession({nonce:preview.nonce, getConfiguration:() => target.configuration(),
      getPresentation:() => ({mode:'fullscreen'}), postMessage:publish});
    let loaded!: () => void;
    const ready = new Promise<void>(resolve => { loaded = resolve; });
    const view: BoardView = {id, parent, proof, clientId, owner, source, target, root, rootClient, lifetime, preview, session,
      chain:[...chain,target.project.entryId], publish, ready, loaded, timer:setTimeout(() => this.release(view), 15_000)};
    view.timer.unref();
    this.views.set(id,view); this.clients.set(clientId,view); this.previews.set(preview.nonce,view);
    return { title:target.project.name, url:`/entries/${target.project.entryId}${preview.url}` };
  }

  async invoke(source: KanbanController, owner: string, input: KanbanBridgeCall['input'], signal: AbortSignal) {
    signal.throwIfAborted();
    const target = this.lookup(String(input.entryId));
    if (!target || target.project.id !== source.project.id || target.userId !== source.userId) throw unavailable();
    if (input.action === 'instances') return target.methods.list().filter(item => item.ready);
    if (input.action === 'invoke') {
      const { instanceId, configurationId, method, args } = input;
      return target.methods.invoke({instanceId,configurationId,method,args}, {signal});
    }
    if (input.action === 'call') return target.callBusiness(source, String(input.method), input.params, String(input.requestId), signal);
    const id = String(input.viewId);
    if (input.action === 'mount') return this.mount(source,target,owner,id);
    const view = this.views.get(id);
    if (!view && input.action === 'unmount') return {closed:true};
    if (!view || view.owner !== owner || source !== view.source || target !== view.target) throw unavailable();
    if (input.action === 'unmount') { this.release(view); return {closed:true}; }
    if (input.action !== 'ready') throw unavailable();
    const abort = () => this.release(view);
    signal.addEventListener('abort', abort, {once:true});
    try { await view.ready; } finally { signal.removeEventListener('abort',abort); }
    if (view.lifetime.signal.aborted || signal.aborted) throw unavailable();
    return {instanceId:view.session.instanceId,configurationId:target.configuration().id};
  }

  async receive(root: KanbanController, envelope: Message) {
    const view = this.views.get(envelope.viewId);
    if (!view || view.root !== root || view.rootClient !== envelope.clientId || envelope.proof !== view.proof
      || root.userId !== view.target.userId) throw unavailable();
    const {message} = envelope;
    if (message.type === 'connect') return {nonce:view.preview.nonce, parentId:view.parent?.id};
    if (message.type === 'steamharness:board-close') { this.release(view); return {}; }
    if (message.type === 'kanban-native' || message.type === 'kanban-workflow-native') {
      const [result] = await view.target.handle({...message,clientId:view.clientId});
      return result;
    }
    if (message.nonce !== view.preview.nonce) throw unavailable();
    if (message.type === 'kanban-bridge') {
      const [result] = await view.target.handle({type:'kanban-bridge',clientId:view.clientId,nonce:view.target.preview.nonce,
        requestId:message.requestId,call:message.call});
      if (view.lifetime.signal.aborted) throw unavailable();
      return result;
    }
    if (![KANBAN_PREVIEW_READY_MESSAGE,KANBAN_METHOD_CATALOG_MESSAGE,KANBAN_METHOD_RESULT_MESSAGE].includes(message.type)) throw unavailable();
    view.session.receive(message);
    if (message.type === KANBAN_METHOD_CATALOG_MESSAGE && view.session.getState().ready && !view.unregister) {
      view.unregister = view.target.methods.registerView(view.session);
      clearTimeout(view.timer); view.loaded();
    }
    return {};
  }
}
