import { createKanbanBridgeError, KANBAN_BRIDGE_MAX_PENDING_REQUESTS, KANBAN_BRIDGE_REQUEST_MESSAGE,
  KANBAN_BRIDGE_RESPONSE_MESSAGE, KANBAN_METHOD_CATALOG_MESSAGE, KANBAN_METHOD_RESULT_MESSAGE,
  KANBAN_PREVIEW_READY_MESSAGE, parseKanbanBridgeCall } from '@steamharness/kanban-project';

type Message = Record<string, any>;
type Request = (message: Message) => Promise<Message>;

/** The child transfers its port straight to the authenticated page, skipping all project frames. */
export function createBoardPorts(request: Request, copyText: (text: string) => Promise<boolean>, notifyRoot: (message: Message) => void) {
  const views = new Map<string, { port: MessagePort; source: Window; parentId?: string; send: Request; deliver(message: Message): void }>();
  const closing = new Map<string, Request>();
  let generation = 0;
  const close = (id: string) => { views.get(id)?.port.close(); views.delete(id); };
  const release = async (id: string, send: Request) => {
    close(id);
    closing.set(id,send);
    try { await send({type:'steamharness:board-close'}); }
    catch (error) { if ((error as {code?:string}).code === 'KANBAN_BRIDGE_UNAVAILABLE') return; }
    closing.delete(id);
  };
  const clear = () => {
    generation++;
    for (const [id,view] of views) {
      if (view.parentId) close(id);
      else void release(id,view.send);
    }
  };
  const removed = (viewId: string, parentId?: string) => {
    close(viewId); closing.delete(viewId);
    const event = {type:'steamharness:board-closed',viewId};
    if (parentId) views.get(parentId)?.deliver(event);
    else notifyRoot(event);
  };
  const theme = () => ({type:'steamharness:kanban-theme',theme:document.documentElement.dataset.theme});
  const broadcast = (message: Message) => { for (const view of views.values()) view.deliver(message); };
  new MutationObserver(() => broadcast(theme())).observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']});
  addEventListener('pagehide',clear);
  async function connect(source: Window, port: MessagePort, {viewId,proof}: Message) {
    if (typeof viewId !== 'string' || typeof proof !== 'string' || views.has(viewId) || views.size >= 32) return port.close();
    const epoch = generation;
    const send = async (message: Message) => (await request({type:'kanban-board',viewId,proof,message})).value;
    let nonce: string, parentId: string | undefined;
    try { ({nonce,parentId} = await send({type:'connect'})); } catch { return port.close(); }
    if (epoch !== generation || views.has(viewId)) return port.close();
    const deliver = (message: Message) => port.postMessage({...message,nonce});
    views.set(viewId,{port,source,parentId,send,deliver});
    deliver(theme());
    let pending = 0, catalog = Promise.resolve();
    port.onmessage = ({data}) => {
      if (epoch !== generation || views.get(viewId)?.port !== port || !data) return;
      if (data.type === 'steamharness:board-close') { void release(viewId,send); return; }
      if (data.nonce !== nonce) return;
      if (data.type === 'steamharness:kanban-copy' && typeof data.text === 'string' && data.text.length <= 1_000_000) {
        void copyText(data.text).then(ok => deliver({ type:'steamharness:kanban-copy-result', version:1, requestId:data.requestId, ok })); return;
      }
      if ([KANBAN_PREVIEW_READY_MESSAGE,KANBAN_METHOD_CATALOG_MESSAGE].includes(data.type)) {
        // Registration happens both before and after DOMContentLoaded. Preserve document order over HTTP.
        catalog = catalog.then(async () => { if (views.get(viewId)?.port === port) await send(data); }).catch(() => {});
        return;
      }
      if (data.type === KANBAN_METHOD_RESULT_MESSAGE) { void send(data).catch(() => {}); return; }
      if (data.type !== KANBAN_BRIDGE_REQUEST_MESSAGE) return;
      const reply = (result: Message) => deliver({type:KANBAN_BRIDGE_RESPONSE_MESSAGE,requestId:data.requestId,
        ok:result.ok,value:result.value,error:result.error});
      if (pending >= KANBAN_BRIDGE_MAX_PENDING_REQUESTS) return reply({ok:false,error:{code:'KANBAN_BRIDGE_BUSY'}});
      try {
        const call = parseKanbanBridgeCall({operation:data.operation,requestId:data.requestId,input:data.input});
        pending++;
        void send({type:'kanban-bridge',nonce,call,requestId:data.requestId}).then(reply)
          .catch(error => reply({ok:false,error:createKanbanBridgeError(error)})).finally(() => pending--);
      } catch (error) { reply({ok:false,error:createKanbanBridgeError(error)}); }
    };
  }
  return { clear, connect, broadcast,
    reconnect() {
      // A target may have closed while the event stream was offline. Never replay a page method.
      for (const [id,send] of closing) void release(id,send);
      for (const [id,view] of views) {
        if (view.source.closed) { void release(id,view.send); continue; }
        void view.send({type:'connect'}).catch(error => {
          if (views.get(id) === view && error.code !== 'KANBAN_BRIDGE_UNAVAILABLE') removed(id,view.parentId);
        });
      }
    },
    forNative(source: Window) { return [...views.values()].find(view => view.source === source.parent)?.send ?? request; },
    receive(message: Message) {
      if (message.type === 'kanban-board-event') { views.get(message.viewId)?.deliver(message.message); return true; }
      if (message.type === 'kanban-board-closed') {
        removed(message.viewId,message.parentId);
        return true;
      }
      return false;
    },
  };
}
