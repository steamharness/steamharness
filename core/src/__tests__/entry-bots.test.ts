import assert from 'node:assert/strict';
import test from 'node:test';
import {createEntriesContext,type EntryCallIdentity,type EntryBotHost,type ProjectManifest,type BotState} from '../entries';
import {createEntryUI} from '../entries/presentation';
import {createProjectToolPermissionContext} from '../tool-permissions';

const manifest:ProjectManifest = {projectId:crypto.randomUUID(),name:'Team',defaultEntry:'bot',entries:[
  {entryId:'bot',type:'bot',name:'Writer',root:'.',entry:'index.ts'},
  {entryId:'reviewer',type:'bot',name:'Reviewer',root:'.',entry:'reviewer.ts'},
  {entryId:'report',type:'workflow',name:'Report',root:'.',entry:'report.ts'},
]};
function fixture(disabled?:string, runId?:string) {
  const lifetime=new AbortController();
  const identity:EntryCallIdentity = {actor:{isSystemAdmin:false},sourceEntryId:runId ? 'report' : 'bot',sourceRunId:runId,sourceConversationId:'conversation',
    projectId:manifest.projectId,abortSignal:lifetime.signal,toolPermissions:createProjectToolPermissionContext({projectName:'Team',runId:'r',
      definitions:['review','entry:reviewer:send'].map(name=>({name,autoApprove:true,enabled:name!==disabled}))})};
  const cards:string[]=[],observers=new Set<()=>void>(),states=new Map<string,BotState>();
  const ui=createEntryUI(identity,async target=>{if(target.kind==='bot')cards.push(target.conversationId);});
  const host:EntryBotHost={observe(_id,fn){observers.add(fn);return ()=>observers.delete(fn);},present: resource=>ui.present(resource),
    async invoke(entryId,input,source){
      assert.equal(source.sourceConversationId,'conversation');
      const conversationId=String(input.sessionId),requestId=String(input.requestId);
      const state:BotState=states.get(conversationId)??{entryId,conversationId,revision:1,pinned:false,running:false,updatedAt:1,queuePaused:false,readOnly:false,
        title:'Team',messages:[],params:{},draft:'',queue:[]};
      states.set(conversationId,state);
      if(input.type==='send'||input.type==='ask')state.messages.push({role:'assistant',id:requestId,requestId,content:'review',status:input.text==='slow'?'running':'success'});
      return {state:structuredClone(state),replies:[{type:'sent',requestId}]};
    }};
  const create=(bots?:EntryBotHost)=>createEntriesContext(manifest,identity,{bots});
  const entries=create(host);
  return {entries,bot:entries.bot('reviewer'),create,lifetime,cards,observers,states,ui};
}

test('Bot clients use host resources and cannot access raw approvals or present foreign cards',async()=>{
  const {bot,create,entries,ui,cards,observers}=fixture();
  assert.throws(()=>entries.bot('report'),/not a Bot/);
  assert.ok(!('conversations' in entries));
  await assert.rejects(create().bot('reviewer').open(),{code:'ENTRY_RUNTIME_UNAVAILABLE'});
  const result=await bot.ask('check');await ui.present(result);
  assert.notEqual((await bot.ask('check')).conversationId,result.conversationId);
  await assert.rejects(fixture().ui.present(result),/execution context/);
  await assert.rejects(ui.present({...result}),/execution context/);
  await assert.rejects(ui.present(result,{params:{}}),/Invalid/);
  const chat=await bot.open({conversationId:'task-001'});
  assert.ok(!('mount' in chat)&&!('resolveInput' in chat));
  const receipt=await chat.send('continue');await ui.present(chat,{preview:false});await ui.present(receipt,{preview:true});
  assert.deepEqual(cards,[result.conversationId,chat.conversationId,chat.conversationId]);
  await chat.create();assert.notEqual(chat.conversationId,receipt.conversationId);
  await chat.select('task-001');assert.equal(chat.conversationId,receipt.conversationId);
  chat.dispose();assert.equal(observers.size,0);
  const restored=await bot.reconnect(JSON.parse(JSON.stringify(receipt)));
  assert.equal((await restored.wait()).text,'review');assert.equal(observers.size,0);
  await assert.rejects(bot.open({conversationId:'../outside'}),/identity/);
});

test('a Workflow replay keeps the same Bot receipts across client lookups, but a new run starts independently',async()=>{
  const execute=async (id:string)=>{
    const {bot,entries,ui,cards}=fixture(undefined,id);
    const first=await bot.ask('review');
    const second=await entries.bot('reviewer').ask('another');
    const chat=await bot.open();
    const receipt=await chat.send('background');
    await ui.present(receipt);
    assert.deepEqual(cards,[chat.conversationId]);
    await chat.create();
    const other=await chat.send('second conversation');
    chat.dispose();
    const turns=[first,second,receipt,other];
    assert.equal(new Set(turns.map(item=>item.conversationId)).size,4);
    return turns.map(({conversationId,requestId})=>({conversationId,requestId}));
  };
  const initial=await execute('one');
  assert.deepEqual(await execute('one'),initial);
  assert.notDeepEqual(await execute('two'),initial);
});

test('only explicitly enabled message tools can run and the model cannot redirect them',async()=>{
  const {bot,cards}=fixture();
  const binding={action:'ask' as const,description:'Review',present:true};
  const tools=await bot.tools({review:binding,unknown:binding});
  assert.equal(tools.length,1);
  assert.equal((await fixture('review').bot.tools({review:binding})).length,0);
  await assert.rejects(tools[0]!.execute('id',{text:'secret',entryId:'other'}),/Invalid Bot/);
  await tools[0]!.execute('id',{text:'hello'});assert.equal(cards.length,1);
  const chat=await fixture('entry:reviewer:send').bot.open();
  await assert.rejects(chat.send('hello'),/disabled/);chat.dispose();
});

test('a wait detaches on approval, subscription disposal and cancellation',async()=>{
  const {bot,states,observers,lifetime}=fixture();
  const chat=await bot.open(),receipt=await chat.send('slow');
  const stop=new AbortController(),pending=receipt.wait({signal:stop.signal});
  stop.abort(new Error('Stopped'));await assert.rejects(pending,/Stopped/);
  const waiting=receipt.wait();
  states.get(chat.conversationId)!.messages[0]!.pendingInput={title:'Review',requestId:'approval'};
  observers.forEach(fn=>fn());
  assert.equal((await waiting).status,'waiting_for_input');assert.equal(observers.size,1);
  lifetime.abort();assert.equal(observers.size,0);assert.throws(()=>chat.snapshot(),/closed/);
});

test('a failed or cancelled Bot wait detaches and does not stop a different request',async()=>{
  const {bot,observers,states}=fixture();
  const chat=await bot.open(), pending=await chat.send('slow');
  chat.dispose();
  const signal=AbortSignal.abort(new Error('No longer needed'));
  await assert.rejects(pending.wait({signal}),/No longer needed/);
  assert.equal(observers.size,0);
  states.get(pending.conversationId)!.messages[0]!.status='cancelled';
  assert.equal((await pending.wait()).status,'aborted');
  assert.equal(observers.size,0);
});
