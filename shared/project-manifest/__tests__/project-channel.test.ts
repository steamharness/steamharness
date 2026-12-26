import {expect,it,vi} from 'vitest';
import {authorizeProjectOperation,parseProjectDependencies,projectChannel,projectError,scopedProjectGrant,type ProjectCapabilities,type ProjectOperation} from '../index';

it('keeps optional history out of ordinary grants and restricts session reads to receipts',()=>{
  const declaration:ProjectCapabilities = {entries:{chat:{type:'bot',allow:['read','readAllHistory']},jobs:{type:'workflow',allow:['read','readAllHistory']}}};
  expect(scopedProjectGrant(declaration,['chat']).entries.jobs?.allow).toEqual(['read']);
  expect(scopedProjectGrant(declaration,['chat']).entries.chat?.allow).toEqual(['read','readAllHistory']);
  for (const type of ['bot','workflow','kanban']) expect(()=>parseProjectDependencies({exports:{entries:{test:{type,allow:['readAllHistory']}}}})).toThrow();
  for(const capability of ['ask','send','manage','stop'] as const) {
    const grant:ProjectCapabilities={entries:{chat:{type:'bot',allow:[capability]}}};
    const read=(requestId?:string)=>authorizeProjectOperation({alias:'other',kind:'bot',entryId:'chat',input:{type:'snapshot',requestId}},grant,grant);
    expect(()=>read()).toThrow(/not authorized/);
    if (capability==='ask'||capability==='send') expect(read(crypto.randomUUID())).toEqual(grant.entries.chat);
    else expect(()=>read(crypto.randomUUID())).toThrow(/not authorized/);
  }
});

it('admits only matching operation types, grants and exports, never native approvals or mounts',()=>{
  const grant:ProjectCapabilities = {entries:{bot:{type:'bot',allow:['ask']},job:{type:'workflow',allow:['start','read']},
    board:{type:'kanban',allow:['call','mount']}}};
  const ask:ProjectOperation = {alias:'tools',entryId:'bot',kind:'bot',input:{type:'ask'}};
  const job:ProjectOperation = {alias:'tools',entryId:'job',kind:'workflow',input:{entryId:'job',action:'start'}};
  expect(authorizeProjectOperation(ask,grant,grant)).toEqual(grant.entries.bot);
  expect(authorizeProjectOperation(job,grant,grant)).toEqual(grant.entries.job);
  for (const denied of [{...ask,alias:'constructor'},{...ask,kind:'kanban' as const},
    ...['send','open','list','trace','approve','resolveInput','tool-policy','stop'].map(type=>({...ask,input:{type}})),
    {...job,input:{entryId:'other',action:'start'}}, {...job,input:{entryId:'job',action:'stop'}},
    {alias:'tools',kind:'kanban' as const,entryId:'board',input:{entryId:'board',action:'mount'}}]) {
    expect(()=>authorizeProjectOperation(denied,grant,grant)).toThrow(/not authorized/);
  }
  expect(()=>authorizeProjectOperation(ask,grant)).toThrow(/not authorized/);
});

it('routes nested stdio requests, propagates aborts, scrubs failures and never replays writes',async()=>{
  const receive = vi.fn(async (request:string,signal:AbortSignal):Promise<unknown>=>{
    if (request==='cancel') return new Promise(resolve=>signal.addEventListener('abort',()=>resolve(0)));
    if (request==='fail') throw new Error('Private exception');
    if (request==='deny') throw projectError('PROJECT_CAPABILITY_DENIED');
    return request;
  });
  const controller = new AbortController();
  const client = projectChannel<string,string>('project-call',frame=>server.handle(structuredClone(frame)),async value=>value);
  const server = projectChannel<string,string>('project-dispatch',frame=>client.handle(structuredClone(frame)),receive);
  try {
    await expect(client.request('one',controller.signal)).resolves.toBe('one');
    await expect(client.request('fail',controller.signal)).rejects.toMatchObject({code:'PROJECT_CALL_FAILED',message:'The target project could not complete this operation.'});
    await expect(client.request('deny',controller.signal)).rejects.toMatchObject({code:'PROJECT_CAPABILITY_DENIED'});
    const waiting = client.request('cancel',controller.signal);
    await Promise.resolve();
    controller.abort();
    await expect(waiting).rejects.toThrow();
    expect(receive.mock.calls.at(-1)?.[1].aborted).toBe(true);
    expect(receive).toHaveBeenCalledTimes(4);
    await expect(client.request('a'.repeat(1_600_000),new AbortController().signal)).rejects.toMatchObject({code:'PROJECT_HOST_UNAVAILABLE'});
  } finally { client.close();server.close(); }
});

it('separates view leases from history, mutations and binding access',()=>{
  const grant:ProjectCapabilities={entries:{chat:{type:'bot',allow:['mount']},board:{type:'kanban',allow:['mount']},
    run:{type:'workflow',allow:['mount','read']}}};
  const check=(entryId:string,input:Record<string,unknown>)=>authorizeProjectOperation({entryId,alias:'tools',
    kind:grant.entries[entryId]!.type,input:{...input,entryId}},grant,grant);
  expect(()=>check('chat',{type:'mount',mode:['preview']})).toThrow(/authorized/);
  expect(check('chat',{type:'mount',mode:'check'})).toBe(grant.entries.chat);
  expect(()=>check('chat',{type:'mount',mode:'preview',requestId:crypto.randomUUID()})).toThrow(/authorized/);
  expect(()=>check('chat',{type:'send'})).toThrow(/authorized/);
  expect(()=>check('board',{action:'invoke'})).toThrow(/authorized/);
  expect(check('board',{action:'mount',mode:'asset'})).toBe(grant.entries.board);
  expect(check('run',{action:'mount',mode:'preview'})).toBe(grant.entries.run);
  expect(()=>check('run',{action:'mount',mode:'asset'})).toThrow(/authorized/);
  expect(()=>check('run',{action:'start'})).toThrow(/authorized/);
});
