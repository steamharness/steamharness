import assert from 'node:assert/strict';
import test from 'node:test';
import { createEntriesContext, type EntryCallIdentity, type ProjectManifest } from '../entries/index';
import { createEntryUI } from '../entries/presentation';
import { createProjectToolPermissionContext } from '../tool-permissions/index';
import { withBotRequest } from '../agent/bot-lifecycle';
import { createExecutorResources } from '../executor/entry-resources';
import type { RunContext } from '../types/context';

const manifest:ProjectManifest = {projectId:crypto.randomUUID(),name:'Sprint',defaultEntry:'bot',entries:[
  {entryId:'bot',name:'Bot',type:'bot',root:'.',entry:'bot.ts'},
  {entryId:'tasks',name:'Board',type:'kanban',root:'.',entry:'index.html',businessMethods:{'tasks.list':{entryId:'api',entrypointId:'read'}}},
  {entryId:'api',name:'API',type:'workflow',root:'.',entry:'api.ts'},
]};
function fixture(disabled?:string) {
  const controller = new AbortController();
  const identity:EntryCallIdentity = {projectId:manifest.projectId,sourceEntryId:'bot',actor:{isSystemAdmin:false},sourceRunId:'original',abortSignal:controller.signal,
    toolPermissions:createProjectToolPermissionContext({projectName:'bot',runId:'original',definitions:['list_tasks','focus','entry:tasks:tasks.list','entry:api:read'].map(name => ({name,enabled:name !== disabled,autoApprove:true}))})};
  const calls: Array<{input:Record<string,unknown>;source:EntryCallIdentity}> = [];
  const page = {instanceId:'page',configurationId:'config'};
  const entries = createEntriesContext(manifest,identity,{boards:{async invoke(_entry,input,source) {
    calls.push({input,source});
    const spec = {description:'Selected method',inputSchema:{type:'object',properties:{id:{type:'string'}}}};
    if (input.action === 'instances') return [{...page,methods:[{name:'focusTask',...spec}]}];
    if (input.action === 'describe') return spec;
    return {success:true};
  }}});
  return {entries,board:entries.kanban('tasks'),identity,calls,controller,page};
}
test('Bot calls and page tools retain source, selected instance and cancellation',async () => {
  const {board,entries,identity,calls,controller,page} = fixture();
  assert.throws(() => entries.kanban('api'),/not a Kanban/);
  assert.equal('mount' in board,false);
  await withBotRequest('follow-up',() => board.call('tasks.list',{limit:1},{requestId:'request'}),{projectId:manifest.projectId,entryId:'bot'});
  assert.equal(calls[0].source.sourceRunId,'follow-up');
  assert.deepEqual(calls[0].input,{entryId:'tasks',action:'call',method:'tasks.list',params:{limit:1},requestId:'request'});
  await assert.rejects(board.call('constructor'),{code:'KANBAN_METHOD_UNAVAILABLE'});
  const tools = await board.tools({list_tasks:'tasks.list',focus:{method:'focusTask',instance:page},unregistered:'tasks.list'});
  assert.deepEqual(tools.map(tool => tool.name),['list_tasks','focus']);
  page.instanceId = 'another';
  await tools[1].execute('call',{id:'UX-12'});
  assert.deepEqual(calls.at(-1)?.input,{entryId:'tasks',action:'invoke',method:'focusTask',args:{id:'UX-12'},instanceId:'page',configurationId:'config'});
  const stop = new AbortController(); stop.abort(new Error('cancelled'));
  await assert.rejects(tools[0].execute('call',{},stop.signal),/cancelled/);
  assert.equal(identity.abortSignal?.aborted,false);
  controller.abort(new Error('owner closed'));
  await assert.rejects(board.instances(),/owner closed/);
});
test('disabled direct and mapped operations cannot be invoked by alias or tools',async () => {
  for (const name of ['entry:tasks:tasks.list','entry:api:read']) {
    const {board,calls} = fixture(name);
    await assert.rejects(board.call('tasks.list'),/disabled/);
    await assert.rejects(board.tools({list_tasks:'tasks.list'}),/disabled/);
    assert.equal(calls.length,0);
  }
  const {identity} = fixture();
  await assert.rejects(createEntriesContext(manifest,identity).kanban('tasks').instances(),{code:'ENTRY_RUNTIME_UNAVAILABLE'});
});
test('only an issued client can present a card on its own current turn',async () => {
  const {identity,board} = fixture();
  const cards:string[] = [];
  const ui = createEntryUI(identity,async ref => { cards.push(ref.entryId); });
  await ui.present(board,{preview:false,params:{port:'EMB',tons:16}});
  for(const params of [{apiKey:'secret'},{nested:{access_token:'x'}},{html:'<script>'},{payload:'x'.repeat(4097)},{value:Infinity}])
    await assert.rejects(ui.present(board,{params}),/public JSON/);
  await assert.rejects(ui.present(fixture().board),/this execution/);
  await assert.rejects(ui.present({...board}),/this execution/);
  await assert.rejects(ui.present(board,{url:'https://example.invalid'} as any),/Invalid/);
  assert.deepEqual(cards,['tasks']);
});

test('Workflow authorizes both sides of a board mapping and fences preview and cancelled requests',async () => {
  const registration = {entryId:'summary',type:'workflow' as const,name:'Summary',root:'.',entry:'summary.ts'};
  const declaration = {manifest:{...manifest,entries:[...manifest.entries,registration]},registration,
    projectId:manifest.projectId,entryId:registration.entryId,projectDir:'.',rootDir:'.',modulePath:'summary.ts'};
  const actor = {userId:'alice',isSystemAdmin:false}, parent = new AbortController();
  const context = {metadata:{runId:'untrusted'},abortSignal:parent.signal} as unknown as RunContext;
  const checks:string[] = [], calls:EntryCallIdentity[] = [];
  const create = (readOnly:boolean,deny?:string) => createExecutorResources(declaration,{
    actor, readOnly, runId:'parent', entryKanbanHost:{async invoke(_entry,_input,identity) { calls.push(identity); return []; }},
    authorizeEntry(id,operation,user) {
      checks.push(`${id}:${operation}:${user.userId}`);
      if (id === deny) throw new Error('Not authorized');
    },
  },()=>context);
  const preview = create(true), disabled = preview.entries.kanban('tasks');
  await assert.rejects(disabled.instances(),{code:'ENTRY_RUNTIME_UNAVAILABLE'});
  await assert.rejects(preview.ui.present(disabled),{code:'ENTRY_RUNTIME_UNAVAILABLE'});
  assert.deepEqual(checks,[]);
  await assert.rejects(create(false,'api').entries.kanban('tasks').call('tasks.list'),/Not authorized/);
  assert.deepEqual(checks,['tasks:tasks.list:alice','api:read:alice']);
  assert.equal(calls.length,0);
  const board = create(false).entries.kanban('tasks'), stop = new AbortController();
  await board.call('tasks.list',{}, {signal:stop.signal});
  stop.abort(new Error('Stopped'));
  assert.equal(calls[0].abortSignal?.aborted,true);
  assert.equal(calls[0].sourceRunId,'parent');
  assert.equal(calls[0].sourceConversationId,'parent');
  await assert.rejects(board.instances({signal:stop.signal}),/Stopped/);
  await assert.rejects(board.invoke({instanceId:'page',configurationId:'config'},'focus',{}, {signal:stop.signal}),/Stopped/);
  await board.instances();
  assert.equal(calls[1].abortSignal?.aborted,false);
  parent.abort();
  assert.equal(calls[1].abortSignal?.aborted,true);
});
