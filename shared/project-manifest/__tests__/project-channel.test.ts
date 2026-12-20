import {expect,it,vi} from 'vitest';
import {authorizeProjectOperation,projectChannel,projectError,type ProjectCapabilities,type ProjectOperation} from '../index';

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
