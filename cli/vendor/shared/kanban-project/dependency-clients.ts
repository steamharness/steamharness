import type { DependencyOperation } from '@steamharness/project-manifest';
import type { createRunClients } from './workflow';
import type { createBoardClients } from './boards';
import type { createBoardBot, createBotClients, botTurn } from './bots';

/** Serialized in a local board. Only structured operations cross the bridge, never session URLs. */
export function createDependencyClients(request:(operation:string,input:Record<string,unknown>)=>Promise<any>, invalid:()=>Error,
  runs:typeof createRunClients, boards:typeof createBoardClients, bots:typeof createBotClients,
  boardBot:typeof createBoardBot, turn:typeof botTurn,
  preview:ReturnType<typeof import('./preview').createPreviewMount>) {
  const clients = new WeakMap<object,Map<string,object>>();
  const lifetime = new AbortController();
  window.addEventListener('pagehide',()=>lifetime.abort(),{once:true});
  function create({alias,entryId,type:kind,allow}:DependencyOperation,scope:{bindingId?:string}) {
    const invoke = async (input:Record<string,unknown>) => {
      lifetime.signal.throwIfAborted();
      const result = await request('entries.project',{alias,entryId,kind,bindingId:scope.bindingId,
        input:Object.fromEntries(Object.entries(input).filter(([,value])=>value!==undefined))});
      if (!result?.bindingId || scope.bindingId && scope.bindingId !== result.bindingId) throw invalid();
      scope.bindingId = result.bindingId;
      return result.value;
    };
    const observe = (_id:string,refresh:()=>void) => {
      const timer = window.setInterval(refresh,400);
      const stop = () => { window.clearInterval(timer); lifetime.signal.removeEventListener('abort',stop); };
      lifetime.signal.addEventListener('abort',stop,{once:true});
      return stop;
    };
    const mount = async (container:HTMLElement,options:Record<string,any>={},sessionId?:unknown) => {
      if (!(allow as readonly string[]).includes('mount')) throw Object.assign(invalid(),{code:'PROJECT_CAPABILITY_DENIED'});
      return preview(container,{alias,entryId,kind,runId:options.runId,sessionId,requestId:options.requestId},options,scope);
    };
    if (kind === 'workflow') return {...runs((_,input)=>invoke(input),invalid,observe).workflow(entryId),mount};
    if (kind === 'kanban') return {...boards((_,input)=>invoke(input),invalid).kanban(entryId),mount};
    const client = bots({request:()=>invoke({type:'list'}),connect(target,receive,error,invalidate) {
      let id = target.conversationId, revision = 0, closed = false, busy = false;
      let dispose: (()=>void) | undefined;
      let view:Awaited<ReturnType<typeof mount>>|undefined;
      const update = async (input:Record<string,unknown>) => {
        const sequence = ++revision;
        const result = await invoke(input);
        if (result.state && !closed && sequence === revision) { id = result.state.conversationId; receive({...result.state,revision}); }
        return result;
      };
      return {
        async start() {
          if (target.submit) throw invalid();
          await update({type:target.existingOnly?'snapshot':'open',sessionId:id,requestId:target.receiptId});
          if (target.draft !== undefined) await update({type:'draft',sessionId:id,text:target.draft});
          if (!closed && (target.receiptId || (allow as readonly string[]).includes('read'))) dispose = observe(entryId,()=>{
            if (busy || closed) return;
            busy = true;
            void update({type:'snapshot',sessionId:id,requestId:target.receiptId}).catch(reason=>{ if(!closed){error(reason);invalidate();} }).finally(()=>{busy=false;});
          });
        },
        close() { closed = true; dispose?.(); view?.dispose(); },
        async mount(container,options) {
          view?.dispose();
          view=await mount(container,options,id);
          if (closed) {view.dispose();throw invalid();}
          return view;
        },
        async command({trigger:_,...message}) {
          if (message.type === 'view-select') return (await update({type:message.create?'open':'snapshot',sessionId:message.id})).replies;
          if (message.type === 'view-turn') {
            const {state} = await update({type:message.stop?'stop':'snapshot',sessionId:id,requestId:message.requestId});
            return [{type:'bot-turn',value:turn(state,String(message.requestId))}];
          }
          return (await update(message)).replies;
        },
      };
    }}).bot(entryId);
    const bot = boardBot(entryId,client,turn);
    return {...bot,async ask(text:string,options:Parameters<typeof bot.ask>[1]={}) {
      options.signal?.throwIfAborted();
      const {state,replies} = await invoke({type:'ask',sessionId:options.conversationId ?? crypto.randomUUID(),
        requestId:options.requestId ?? crypto.randomUUID(),params:options.params ?? {},text,mode:'followUp'});
      const requestId = replies[0].nativeRequestId ?? replies[0].requestId;
      const receipt = await bot.reconnect({conversationId:state.conversationId,requestId});
      return receipt.wait({signal:options.signal});
    }};
  }
  return (operation:DependencyOperation,args:unknown[],scope:{bindingId?:string}) => {
    const key = operation.entryId;
    const selected = clients.get(scope) ?? new Map<string,object>();
    clients.set(scope,selected);
    let client = selected.get(key);
    if (!client) { client = create(operation,scope); selected.set(key,client); }
    return Reflect.apply(Reflect.get(client,operation.method),client,args);
  };
}
