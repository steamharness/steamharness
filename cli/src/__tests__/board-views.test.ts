import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { KANBAN_METHOD_CATALOG_MESSAGE, KANBAN_PREVIEW_READY_MESSAGE, parseKanbanBridgeCall } from '@steamharness/kanban-project';
import { BoardViews } from '../web/board-views';
import { KanbanController } from '../web/kanban-controller';
import type { Project, Runtime } from '../web/workflow-types';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { vi.useRealTimers(); for (const close of cleanup.splice(0)) await close(); });

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(),'board-views-'));
  const id = randomUUID(), controllers = new Map<string,KanbanController>();
  const views = new BoardViews(entryId => controllers.get(entryId));
  const emit = vi.fn(), bridge = vi.fn(async () => 'ok');
  const entries = ['sprint','tasks','details'].map(entryId => ({entryId, name:entryId, type:'kanban',root:'.',
    businessMethods:{'tasks.list':{entryId:'api',entrypointId:'list'}}}));
  cleanup.push(async () => {
    for (const controller of controllers.values()) await controller.close();
    await rm(root,{force:true,recursive:true});
  });
  await writeFile(path.join(root,'steamharness.json'),JSON.stringify({id,name:'Boards',version:'0.1.0', defaultEntry:'sprint',
    entries:[...entries,{entryId:'api',name:'API',type:'workflow',root:'.',entry:'index.ts'}]}));
  for (const {entryId} of entries) {
    const dir = path.join(root,'dist/steamharness/build',entryId);
    await mkdir(dir,{recursive:true}); await writeFile(path.join(dir,'index.html'),'<html><head></head><body>Board</body></html>');
  }
  for (const {entryId} of entries) {
    const controller = new KanbanController({id,entryId,folderPath:root,name:entryId} as Project,
      {kanbanBridge:bridge} as unknown as Runtime, root, {boards:views,emit,connection:()=>undefined,changed:vi.fn(),log:vi.fn()});
    controllers.set(entryId,controller);
    await controller.initialize();
  }
  const main = controllers.get('sprint')!, tasks = controllers.get('tasks')!, details = controllers.get('details')!;
  const clientId = randomUUID();
  const call = (action:string, args:object={}, owner=clientId) => main.bridge(parseKanbanBridgeCall({operation:'entries.kanban',
    requestId:'outer',input:{entryId:'tasks',action,...args}}),owner);
  async function open() {
    const viewId = randomUUID(), ticket = await call('mount',{viewId}) as {url:string};
    const url = new URL(ticket.url.replace('/entries/tasks',''),'http://localhost');
    expect(await views.asset(tasks,url,false)).toBeUndefined();
    expect(await views.asset(details,url,true)).toBeUndefined();
    const asset = await views.asset(tasks,url,true);
    expect(asset?.headers['Content-Security-Policy']).toContain('sandbox allow-scripts');
    expect(await views.asset(tasks,url,true)).toBeUndefined();
    const proof = /"proof":"([a-f\d-]+)"/.exec(String(asset?.content))![1];
    const envelope = {viewId,clientId,proof};
    const {nonce} = await views.receive(main,{...envelope,message:{type:'connect'}});
    const send = (message:object) => views.receive(main,{...envelope,message:{nonce,...message}});
    const documentId = 'document';
    await send({type:KANBAN_PREVIEW_READY_MESSAGE,documentId});
    await send({type:KANBAN_METHOD_CATALOG_MESSAGE,documentId,configurationId:tasks.configuration().id,revision:1,
      methods:[{name:'focusTask',description:'Select a task',inputSchema:{type:'object'}}]});
    const target = await call('ready',{viewId}) as {instanceId:string; configurationId:string};
    return {target,viewId,send,envelope,url};
  }
  return {views,main,tasks,details,call,open,emit,bridge};
}

it('uses the real source and declared mapping without a document, and rejects undeclared or foreign targets', async () => {
  const {call,bridge,main,tasks} = await fixture();
  await expect(call('instances')).resolves.toEqual([]);
  await expect(call('call',{method:'tasks.list',params:{limit:3},requestId:'r'})).resolves.toBe('ok');
  expect(bridge).toHaveBeenCalledWith(main.project, {operation:'entries.workflow',requestId:'r',input:{action:'call',
    entryId:'api',entrypointId:'list',requestId:'r',params:{limit:3}}}, expect.any(AbortSignal),'tasks');
  expect(()=>call('call',{method:'tasks.list',params:{},requestId:'r',viaBoard:'forged'})).toThrow(/unsupported fields/);
  await expect(call('call',{method:'constructor',params:{},requestId:'r'})).rejects.toMatchObject({code:'KANBAN_METHOD_UNAVAILABLE'});
  await expect(call('instances',{entryId:'api'})).rejects.toMatchObject({code:'KANBAN_METHOD_INSTANCE_UNAVAILABLE'});
  vi.spyOn(tasks,'userId','get').mockReturnValue('another-user');
  await expect(call('instances')).rejects.toMatchObject({code:'KANBAN_METHOD_INSTANCE_UNAVAILABLE'});
  expect(bridge).toHaveBeenCalledOnce();
});

it('authenticates each navigation, allows another level and releases the subtree on target refresh', async () => {
  const {open,views,main,tasks,call,emit} = await fixture();
  const {target,send,envelope,viewId,url} = await open();
  for (const override of [{proof:randomUUID()},{clientId:randomUUID()},{viewId:randomUUID()}]) {
    await expect(views.receive(main,{...envelope,...override,message:{type:'connect'}})).rejects.toThrow('expired');
  }
  await expect(call('unmount',{viewId},randomUUID())).rejects.toThrow('expired');
  await expect(send({type:'kanban-board'})).rejects.toThrow('expired');
  await expect(send({type:'kanban-native',viewId,proof:envelope.proof,message:{type:'resume'}})).rejects.toThrow('Invalid native');
  const nested = (entryId:string) => send({type:'kanban-bridge',call:{requestId:'request',operation:'entries.kanban',
    input:{entryId,action:'mount',viewId:randomUUID()}}});
  await expect(nested('sprint')).resolves.toMatchObject({ok:false,error:{code:'KANBAN_EMBED_CYCLE'}});
  await expect(nested('details')).resolves.toMatchObject({ok:true,value:{url:expect.stringContaining('/entries/details/')}});
  const pending = expect(call('invoke',{...target,method:'focusTask',args:{}})).rejects.toMatchObject({code:'KANBAN_METHOD_INSTANCE_UNAVAILABLE'});
  await tasks.refresh(); await pending;
  expect(emit.mock.calls.filter(([event]) => event.type === 'kanban-board-closed')).toHaveLength(2);
  expect(await views.asset(tasks,url,true)).toBeUndefined();
  await expect(call('instances')).resolves.toEqual([]);
  await expect(call('invoke',{...target,method:'focusTask',args:{}})).rejects.toThrow('changed');
});

it('expires unredeemed tickets and releases a pending ready request when its owner leaves', async () => {
  const {call,emit} = await fixture();
  vi.useFakeTimers();
  const viewId = randomUUID(); await call('mount',{viewId});
  const pending = expect(call('ready',{viewId})).rejects.toThrow('expired');
  await vi.advanceTimersByTimeAsync(15_000); await pending;
  expect(emit).toHaveBeenCalledWith(expect.objectContaining({type:'kanban-board-closed',viewId}),expect.any(String));
  await expect(call('unmount',{viewId})).resolves.toEqual({closed:true});
});
