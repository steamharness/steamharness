import assert from 'node:assert/strict';
import test from 'node:test';
import { withBotRequest } from '../agent/bot-lifecycle';
import { createEntriesContext, type EntryCallIdentity, type ProjectCapabilities, type ProjectManifest } from '../entries';

const contract = {entries:{
  assistant:{type:'bot',allow:['ask','send']},
  render:{type:'workflow',allow:['call','start','read']},
  dashboard:{type:'kanban',allow:['mount']},
}} satisfies ProjectCapabilities;
const manifest:ProjectManifest = {projectId:crypto.randomUUID(),name:'Project',defaultEntry:'render',entries:[
  {entryId:'assistant',name:'Bot',type:'bot',root:'.',entry:'bot.ts'},
  {entryId:'render',name:'Run',type:'workflow',root:'.',entry:'render.ts'},
  {entryId:'dashboard',name:'Board',type:'kanban',root:'.',entry:'index.html'},
],imports:{tools:contract}};
const identity:EntryCallIdentity = {projectId:manifest.projectId,sourceEntryId:'render',actor:{userId:'alice',isSystemAdmin:false},sourceRunId:'run'};

test('wire clients preserve handles locally, pin their binding and never send caller-supplied identity',async()=>{
  const requests:unknown[]=[];
  let bindingId='original';
  const entries = createEntriesContext(manifest,identity,{projects:{async request(operation,caller){
    requests.push(operation);
    assert.equal(caller.sourceEntryId,'render');
    return {bindingId,value:{id:'child',status:'running'}};
  }}});
  const handle=await entries.project('tools').workflow('render').start('work');
  assert.equal(handle.id,'child');
  assert.equal((await handle.snapshot()).status,'running');
  assert.deepEqual(requests[1],{bindingId,kind:'workflow',entryId:'render',alias:'tools',input:{action:'snapshot',runId:'child',entryId:'render'}});
  bindingId='replacement';
  await assert.rejects(handle.snapshot(),{code:'PROJECT_BINDING_CHANGED'});
  const next=await entries.project('tools').workflow('render').start('work');
  assert.equal((requests[3] as any).bindingId,undefined);
  assert.notEqual((requests[3] as any).input.requestId,(requests[0] as any).input.requestId);
  next.dispose();
  handle.dispose();
});

test('import lookup never falls through to local entries, tools, or transitive dependencies',async()=>{
  const source = structuredClone(manifest);
  const entries = createEntriesContext(source,identity,{runs:{observe:()=>()=>{},invoke:async()=> 'local'}});
  assert.equal(await entries.workflow('render').call('get'),'local');
  assert.throws(()=>entries.project('missing'),{code:'PROJECT_IMPORT_UNKNOWN'});
  assert.throws(()=>entries.project('__proto__'),{code:'PROJECT_IMPORT_UNKNOWN'});
  const tools = entries.project('tools');
  assert.equal(tools.alias,'tools');
  assert.equal('project' in tools,false);
  assert.equal('tools' in tools.bot('assistant'),false);
  assert.equal('mount' in tools.kanban('dashboard'),false);
  assert.throws(()=>tools.workflow('dashboard'),{code:'PROJECT_ENTRY_TYPE_MISMATCH'});
  assert.throws(()=>tools.bot('missing'),{code:'PROJECT_ENTRY_NOT_IMPORTED'});
  delete source.imports!.tools;
  const dashboard = tools.list().find(entry=>entry.entryId==='dashboard')!;
  (dashboard.allow as string[]).push('call');
  assert.deepEqual(entries.project('tools').list().at(-1)?.allow,['mount']);
  await assert.rejects(tools.kanban('dashboard').call('query'),{code:'PROJECT_CAPABILITY_DENIED'});
  await assert.rejects(tools.bot('assistant').list(),{code:'PROJECT_CAPABILITY_DENIED'});
  await assert.rejects(tools.bot('assistant').ask('hello'),{code:'PROJECT_DEPENDENCY_UNBOUND'});
  await assert.rejects(tools.workflow('render').call('get'),{code:'PROJECT_DEPENDENCY_UNBOUND'});
  const mountOnly = createEntriesContext({...manifest,imports:{tools:{entries:{assistant:{type:'bot',allow:['mount']}}}}},identity);
  await assert.rejects(mountOnly.project('tools').bot('assistant').open(),{code:'PROJECT_CAPABILITY_DENIED'});
});

test('rechecks target type, exports and grants for every dispatch and carries the original trusted identity',async()=>{
  let bound=false, offered:ProjectCapabilities=contract, grant:ProjectCapabilities=contract;
  const calls:unknown[] = [];
  const owner=new AbortController();
  const entries=createEntriesContext(manifest,{...identity,sourceEntryId:'assistant',abortSignal:owner.signal},{projects:{
    async resolve(alias,caller){
      assert.equal(alias,'tools');
      if(!bound) return;
      return {exports:offered,grant,async invoke(operation,args){
        calls.push({operation,args,source:caller.sourceEntryId,run:caller.sourceRunId,userId:caller.actor.userId});
        return 'external';
      }};
    },
  }});
  const render=entries.project('tools').workflow('render');
  await assert.rejects(render.call('query'),{code:'PROJECT_DEPENDENCY_UNBOUND'});
  bound=true;
  const result=await withBotRequest('turn',()=>render.call('query',{term:'Q'}),{projectId:manifest.projectId,entryId:'assistant'});
  assert.equal(result,'external');
  assert.deepEqual(calls,[{operation:{...contract.entries.render,alias:'tools',entryId:'render',method:'call'},
    args:['query',{term:'Q'}],source:'assistant',run:'turn',userId:'alice'}]);
  grant={entries:{}};
  await assert.rejects(render.call('query'),{code:'PROJECT_CAPABILITY_DENIED'});
  grant=contract;offered={entries:{render:{type:'workflow',allow:['start']}}};
  await assert.rejects(render.call('query'),{code:'PROJECT_CAPABILITY_DENIED'});
  offered={entries:{render:contract.entries.assistant}};
  await assert.rejects(render.open('run'),{code:'PROJECT_CAPABILITY_DENIED'});
  offered=contract;owner.abort(new Error('Parent stopped'));
  await assert.rejects(render.operations(),/Parent stopped/);
  assert.equal(calls.length,1);
});
