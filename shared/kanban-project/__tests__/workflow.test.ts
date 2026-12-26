import {it,expect,vi} from 'vitest';
import {createRunClients,parseKanbanBridgeCall,validateRunOperation} from '../index';

it('keeps browser, user-input and foreign identity fields off the worker interface', () => {
  const valid = {entryId:'analysis',action:'describe',entrypointId:'estimate'};
  expect(() => validateRunOperation('analysis',valid)).not.toThrow();
  expect(() => parseKanbanBridgeCall({requestId:'r',operation:'entries.workflow',input:valid})).toThrow();
  for (const input of [{...valid,entryId:'another'},{...valid,actor:{}},{...valid,args:[]},{...valid,entrypointId:'../path'},
    {entryId:'analysis',action:'start',entrypointId:'estimate',requestId:'r',params:{},sourceEntryId:'bot'},
    ...['mount','unmount','resume','approve','resolveInput'].map(action => ({action,entryId:'analysis',viewId:crypto.randomUUID()}))]) {
    expect(() => validateRunOperation('analysis',input)).toThrow();
  }
});
it('validates local Workflow controls without accepting identity or paths',()=>{
 const parse=(input:unknown)=>parseKanbanBridgeCall({requestId:'bridge',operation:'entries.workflow',input});
 expect(parse({entryId:'capture',action:'start',entrypointId:'listen',requestId:'stable',params:{windowId:'42',recordActions:'true'}}).operation).toBe('entries.workflow');
 expect(()=>parse({entryId:'capture',action:'page',runId:'run',page:0})).toThrow();
 expect(()=>parse({entryId:'capture',action:'list',limit:101})).toThrow();
 expect(parse({entryId:'capture',action:'start',entrypointId:'listen',params:{recordActions:true,size:12,filter:{tags:['a']}},requestId:'stable'}).input.action).toBe('start');
 for (const input of [{action:'call',entrypointId:'listen',params:{},args:[],requestId:'bad'}, {action:'resume',runId:'run'}, {action:'mount',mode:'run',viewId:crypto.randomUUID()}, {action:'snapshot',runId:'run',params:{}}]) {
   expect(()=>parse({entryId:'capture',...input})).toThrow();
 }
 expect(()=>parse({entryId:'capture',action:'file',runId:'run',fileId:'image',projectId:'another'})).toThrow();
 expect(()=>parse({entryId:'capture',action:'file',runId:'run',fileId:'image',path:'/tmp/private'})).toThrow();
});

it('watches one run, resumes after user input, and never replays writes on reconnect', async () => {
  let status = 'running';
  const request = vi.fn(async (_name: string, input: Record<string, unknown>) => ({ id: 'run', status, title: 'test', input }));
  const clients = createRunClients(request, () => new Error('invalid'));
  const client = clients.workflow('report');
  const run = await client.start('prepare', { size: 7 });
  const next = vi.fn(), stop = run.subscribe(next);
  await vi.waitFor(() => expect(next).toHaveBeenCalledOnce());
  clients.changed('other');
  expect(request).toHaveBeenCalledTimes(2);
  const waiting = run.wait();
  status = 'waiting_for_input'; clients.changed('report');
  await expect(waiting).resolves.toMatchObject({ status });
  stop();
  status = 'success'; clients.changed();
  await expect((await client.open('run')).wait()).resolves.toMatchObject({ status });
  expect(request.mock.calls.filter(([, input]) => input.action === 'start')).toHaveLength(1);
  const abort = new AbortController();
  status = 'running';
  const cancelled = run.wait({signal: abort.signal}); abort.abort();
  await expect(cancelled).rejects.toMatchObject({name:'AbortError'});
  const expired = run.wait(); clients.clear();
  await expect(expired).rejects.toThrow('expired');
  await expect(run.stop()).rejects.toThrow('expired');
});
it('expires a wait during the final output read without replaying or stopping a run',async()=>{
  let page!:()=>void;
  const request = vi.fn(async (_operation:string,input:Record<string,unknown>) => {
    if (input.action === 'page') return new Promise<void>(resolve=>{page=resolve;});
    return {id:'run',status:'success'};
  });
  const clients = createRunClients(request,()=>new Error('invalid'));
  const run = await clients.workflow('entry').open('run');
  const pending = run.wait();
  await vi.waitFor(()=>expect(page).toBeTypeOf('function'));
  clients.changed('entry');
  clients.clear();
  await expect(pending).rejects.toThrow('expired');
  page();
  expect(request.mock.calls.filter(([,input])=>input.action==='page')).toHaveLength(1);
  expect(request.mock.calls.some(([,input])=>input.action==='stop')).toBe(false);
});
it('accepts bounded readonly time ranges and rejects malformed or foreign timeline fields',()=>{
 const parse=(input:Record<string,unknown>)=>parseKanbanBridgeCall({requestId:'bridge',operation:'entries.workflow',input:{entryId:'capture',action:'timeline',runId:'run',...input}});
 expect(parse({from:1000,to:2000,at:1500,limit:24}).input.at).toBe(1500);
 expect(parse({position:100,direction:'next'}).input.position).toBe(100);
 for(const input of [{from:-1},{from:2,to:1},{at:NaN},{limit:49},{limit:1.2},{position:-1},{direction:'next'},{position:1,direction:'wrong'},{path:'/private'},{projectId:'foreign'}])expect(()=>parse(input)).toThrow();
});
