import assert from 'node:assert/strict';
import {test} from 'node:test';
import {register} from 'tsx/esm/api';
import {fixture} from './helpers/project-dependencies.mjs';
register();
const {ProjectExecutionHost} = await import('../extensions/studio-workstation/src/project-execution-host.ts');

for (const separate of [false,true]) test(`revoking a binding aborts an in-flight dispatch (${separate?'other':'same'} window)`,async t=>{
  const {manager,caller,first,edit,open,create,command} = await fixture(fn=>t.after(fn));
  const source = {id:caller.projectId,folderPath:caller.directory,entries:caller.document.entries};
  const target = {id:first.projectId,folderPath:first.directory,entryId:'stock',projectType:'workflow',entries:first.document.entries};
  const owner = new AbortController(); t.after(()=>owner.abort());
  const started = Promise.withResolvers();
  const host=new ProjectExecutionHost(manager,{
    inspect:async()=>({projects:[target]}),
    start:async()=>({ready:{project:target},onExit(){},closed:new Promise(()=>{}),close:async()=>{},dispatchProject:async (_,signal)=>{
      started.resolve();
      return new Promise((_,reject)=>{
        const timer=setTimeout(()=>reject(new Error('Cancellation timeout')),4000);
        signal.addEventListener('abort',()=>{clearTimeout(timer);reject(signal.reason);},{once:true});
      });
    }}),
  },async()=>true,owner.signal);
  await edit(first);
  const result=host.route(source,owner.signal)({alias:'inventory',sourceEntryId:'order',entryId:'stock',kind:'workflow',entryChain:[],
    input:{entryId:'stock',action:'call',entrypointId:'lookup',params:{sku:'A-17'},requestId:'pending'}},owner.signal);
  const assertion=assert.rejects(result,{code:'PROJECT_DEPENDENCY_UNBOUND'});
  await started.promise;
  const other=open();
  const editor=separate?create(()=>other):manager;
  assert.equal(await editor.edit(command(await editor.snapshot()),()=>true),true);
  await assertion;
});

test('routes from a bound copy only, checks trust before launch and refuses stale replies, spoofing or cycles',async t=>{
  const {manager,caller,first,edit} = await fixture(fn=>t.after(fn));
  const source = {id:caller.projectId,folderPath:caller.directory,entries:caller.document.entries};
  const target = {id:first.projectId,folderPath:first.directory,entryId:'stock',projectType:'workflow',entries:first.document.entries};
  const owner = new AbortController(); t.after(()=>owner.abort());
  const calls=[];
  let dispatch=async request=>request.input.params, launched=0, trusted=false;
  const host=new ProjectExecutionHost(manager,{
    inspect:async()=>({projects:[target]}),
    start:async()=>{
      launched++;
      return {ready:{project:target},dispatchProject:(request,signal)=>{calls.push(request);return dispatch(request,signal);},
        onExit(){},closed:new Promise(()=>{}),close:async()=>{}};
    },
  },async()=>trusted,owner.signal);
  const route=host.route(source,owner.signal);
  const invoke=(fields={},signal=owner.signal)=>route({alias:'inventory',sourceEntryId:'order',entryId:'stock',kind:'workflow',entryChain:[],
    input:{entryId:'stock',action:'call',entrypointId:'lookup',params:{sku:'A-17'},requestId:'one'},...fields},signal);
  await assert.rejects(invoke(),{code:'PROJECT_DEPENDENCY_UNBOUND'});
  await edit(first);
  await assert.rejects(invoke(),{code:'PROJECT_CAPABILITY_DENIED'});
  trusted=true;
  for(const fields of [{sourceEntryId:'unknown'},{entryId:'other'},{input:{entryId:'stock',action:'start'}},{entryChain:['bad:path']}]) {
    await assert.rejects(invoke(fields),{code:'PROJECT_CAPABILITY_DENIED'});
  }
  assert.equal(launched,0);
  const result=await invoke({projectId:'forged',sourceProjectId:'fake',grant:{},directory:'unknown'});
  assert.equal(calls[0].projectId,target.id);
  assert.equal(calls[0].sourceProjectId,source.id);
  assert.equal(calls[0].directory,undefined);
  assert.deepEqual(result.value,{sku:'A-17'});
  await assert.rejects(invoke({entryChain:calls[0].entryChain}),{code:'ENTRY_CALL_CYCLE'});
  assert.equal(calls.length,1);
  dispatch=async()=>{await edit();return 'revoked result';};
  await assert.rejects(invoke(),{code:'PROJECT_DEPENDENCY_UNBOUND'});
  assert.equal(launched,1);
  await edit(first);
  await assert.rejects(invoke({bindingId:result.bindingId}),{code:'PROJECT_BINDING_CHANGED'});
  assert.equal(calls.length,2);
});
