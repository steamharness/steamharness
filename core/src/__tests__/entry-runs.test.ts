import assert from 'node:assert/strict';
import test from 'node:test';
import {createEntriesContext,type EntryCallIdentity,type EntryRunHost,type ProjectManifest} from '../entries';
import {createEntryUI} from '../entries/presentation';
import {createProjectToolPermissionContext} from '../tool-permissions';

const manifest:ProjectManifest = {projectId:crypto.randomUUID(),name:'Report',defaultEntry:'bot',entries:[
  {entryId:'bot',type:'bot',name:'Assistant',root:'.',entry:'index.ts'},
  {entryId:'analysis',type:'workflow',name:'Reports',root:'.',entry:'reports.ts'},
]};
function fixture(disabled?:string) {
  const lifetime = new AbortController();
  const identity:EntryCallIdentity = {actor:{isSystemAdmin:false},sourceEntryId:'bot',sourceConversationId:'conversation',
    projectId:manifest.projectId,abortSignal:lifetime.signal,toolPermissions:createProjectToolPermissionContext({projectName:'Bot',runId:'r',
      definitions:['generate_report','estimate_report','entry:analysis:generate'].map(name=>({name,autoApprove:true,enabled:name!==disabled}))})};
  const inputs:Record<string,unknown>[] = [], cards:string[] = [], observers = new Set<()=>void>();
  const ui = createEntryUI(identity,async ref => {if (ref.kind==='run') cards.push(ref.runId);});
  const host:EntryRunHost = {observe(_id,fn){observers.add(fn);return ()=>observers.delete(fn);},present: run=>ui.present(run),
    async invoke(_id,input,source){
      inputs.push(input);assert.equal(source.sourceConversationId,'conversation');
      if(input.action==='describe') return {description:'Reports',inputSchema:{type:'object',properties:{topic:{type:'string'}}}};
      return {id:'issued',status:'running',title:input.title ?? 'Report'};
    }};
  const create = (runs?:EntryRunHost) => createEntriesContext(manifest,identity,{runs});
  const entries = create(host);
  return {entries,api:entries.workflow('analysis'),create,lifetime,inputs,cards,observers,ui};
}
test('only a local execution host can issue a presentable run and Bot callers cannot send CLI arguments',async()=>{
  const {entries,api,create,inputs,ui,cards} = fixture();
  assert.ok(!('get' in entries));
  assert.throws(()=>entries.workflow('bot'),/not a Workflow/);
  assert.equal('mount' in api,false);
  await assert.rejects(create().workflow('analysis').list(),{code:'ENTRY_RUNTIME_UNAVAILABLE'});
  await assert.rejects(api.call('estimate',{count:Infinity}));
  await assert.rejects(api.call('estimate',['--topic','sample'] as any));
  assert.equal(inputs.length,0);
  const run=await api.open('issued');
  await ui.present(run);assert.deepEqual(cards,['issued']);
  await assert.rejects(ui.present({...run}),/this execution/);
  await assert.rejects(fixture().ui.present(run),/this execution/);
  await ui.present(run,{preview:true});
  await ui.present(run,{preview:false});
  await assert.rejects(ui.present(run,{params:{}}),/Invalid/);
});
test('a waiter can be cancelled without stopping the task and all observers detach with their owner',async()=>{
  const {api,inputs,observers,lifetime} = fixture();
  const run=await api.start('generate',{topic:'A'},{requestId:'request'});
  const child = new AbortController();
  const waiting=run.wait({signal:child.signal});child.abort(new Error('stop waiting'));
  await assert.rejects(waiting,/stop waiting/);assert.equal(observers.size,0);
  const pending = run.wait();assert.equal(observers.size,1);
  lifetime.abort();await assert.rejects(pending,/expired/);assert.equal(observers.size,0);
  assert.ok(!inputs.some(item=>item.action==='stop'));
});
test('a resumed Workflow reuses its ordered start IDs across lookups and preserves explicit IDs',async()=>{
  const execute = async (sourceRunId:string) => {
    const ids:string[]=[];
    const entries=createEntriesContext({...manifest,entries:[...manifest.entries,
      {entryId:'parent',type:'workflow',name:'Parent',root:'.',entry:'parent.ts'}]},
      {actor:{isSystemAdmin:false},projectId:manifest.projectId,sourceEntryId:'parent',sourceRunId},
      {runs:{observe:()=>()=>{},async invoke(_,input){ids.push(String(input.requestId));return {id:'child',title:'Child'};}}});
    await entries.workflow('analysis').start('generate');
    await entries.workflow('analysis').start('generate',{}, {requestId:'custom'});
    await entries.workflow('analysis').start('generate');
    return ids;
  };
  const ids = await execute('parent-run');
  assert.equal(ids[1],'custom');assert.notEqual(ids[0],ids[2]);
  assert.deepEqual(await execute('parent-run'),ids);
  assert.notDeepEqual(await execute('different-run'),ids);
});
test('run tools bind one operation, expose only registered names and retain the receipt',async()=>{
  const {api,cards,inputs}=fixture();
  const tools = await api.tools({generate_report:{start:'generate',present:true,titleFrom:'topic'},missing:{call:'estimate'}});
  assert.equal(tools.length,1);await tools[0].execute('id',{topic:'Weekly'});
  assert.deepEqual(cards,['issued']);assert.equal(inputs.find(item=>item.action==='start')?.title,'Weekly');
  const denied=fixture('entry:analysis:generate');
  await assert.rejects(denied.api.start('generate'),/disabled/);
  await assert.rejects(denied.api.tools({generate_report:{start:'generate'}}),/disabled/);
  assert.equal(denied.inputs.length,0);
  await assert.rejects(api.tools({generate_report:{start:'generate',titleFrom:'secret'}}),/Invalid/);
});
