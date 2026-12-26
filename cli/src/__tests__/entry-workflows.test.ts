import { it, expect, vi } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Controller } from '../web/workflow-controller';
import { EntryWorkflows } from '../web/entry-workflows';
import { createRunView } from '../web/workflow-view';
import type { Project, Runtime } from '../web/workflow-types';

it('scopes concurrent runs to the binding and never stops siblings from a pinned view', async () => {
  const project = {entryId:'jobs',defaultEntrypoint:'work',fields:[],entrypoints:[{id:'work',fields:[]}]} as unknown as Project;
  const blockers = new Map<string,()=>void>();
  const runtime = {
    async run({runId}:{runId:string}) {
      await new Promise<void>(resolve=>blockers.set(runId,resolve));
      return {status:'aborted',nodes:[]};
    },
    cancel(id:string) { blockers.get(id)?.(); },
  } as unknown as Runtime;
  const controller = new Controller(project,runtime,{}, {save:async()=>{},changed(){},log(){}});
  const client = new EntryWorkflows(controller,project,runtime);
  const call = (binding:string,action:string,fields:object={}) => client.invoke({entryId:'jobs',action,...fields},
    'caller',false,undefined,{conversationId:'same'},['caller'],binding);
  const start = async (binding:string,requestId:string) =>
    (await call(binding,'start',{entrypointId:'work',params:{},requestId}) as {id:string}).id;
  try {
    const first=await start('one','first'), second=await start('one','second'), other=await start('two','first');
    expect(await call('one','list')).toMatchObject({activeRunId:second,activeRunIds:[second,first],total:2});
    expect(await call('two','list')).toMatchObject({activeRunId:other,activeRunIds:[other],total:1});
    const view=createRunView({project,controller,runtime,target:{entryId:'jobs',mode:'run',viewId:'view',runId:first},
      assets:'',language:'en',current:()=>true,revision:()=>1,parameters:()=>0,changed(){},publicState:value=>value,serverInstanceId:'server'});
    expect(await view.request({type:'ready'})).toMatchObject([{occupiedIds:[first],occupiedRuns:[{id:first}],runningCount:1}]);
    await expect(view.request({type:'workflow-stop',id:other})).rejects.toThrow('target changed');
    await view.request({type:'workflow-stop'});
    expect(controller.occupiedIds).toEqual([other,second]);
    await call('one','stop',{runId:second});
    expect(controller.occupiedIds).toEqual([other]);
  } finally { await controller.stop(); }
});

it('partitions durable receipts, list counts and every run operation by the source binding',async()=>{
  const project = {entryId:'job',fields:[],entrypoints:[{id:'work',fields:[]}]} as unknown as Project;
  const runtime = {run:async()=>({status:'success',nodes:[]})} as unknown as Runtime;
  const controller = new Controller(project,runtime,{}, {save:async()=>{},changed(){},log(){}});
  const client = new EntryWorkflows(controller,project,runtime);
  const call = (binding:string|undefined,action:string,fields:object={})=>client.invoke({entryId:'job',action,...fields},'source',false,undefined,
    {projectId:'p',conversationId:'session'},['source'],binding);
  const start = async (binding?:string) => {
    const value = await call(binding,'start',{entrypointId:'work',params:{},requestId:'req'}) as {id:string};
    await controller.idle();return value.id;
  };
  const first=await start('a'), second=await start('b'), local=await start();
  expect(new Set([first,second,local]).size).toBe(3);
  expect(await start('a')).toBe(first);
  await expect(call('a','list')).resolves.toMatchObject({total:1,runs:[{id:first}]});
  await expect(call(undefined,'list')).resolves.toMatchObject({total:3});
  for (const runId of [second,local]) for (const action of ['snapshot','page','timeline','file','stop']) {
    await expect(call('a',action,{runId,...(action==='file' && {fileId:'image'})})).rejects.toMatchObject({code:'PROJECT_HISTORY_DENIED'});
  }
});

it('respects disabled target tools without forwarding a draft or approving on behalf of the user',async()=>{
  const project={entryId:'analysis',fields:[],entrypoints:[{id:'report',fields:[],tools:[{name:'write',enabled:true,autoApprove:true}]}]} as unknown as Project;
  const execute=vi.fn(async()=>({status:'success',result:{ok:true,data:{errCode:0,output:{}}}}));
  const runtime={run:execute} as unknown as Runtime;
  const controller=new Controller(project,runtime,{}, {save:async()=>{},changed(){},log(){}});
  await controller.updateDraft('report',{policies:{write:{enabled:false,autoApprove:true}},values:{private:'draft'}});
  const client=new EntryWorkflows(controller,project,runtime);
  for(const action of ['call','start']) {
    await client.invoke({entryId:'analysis',action,entrypointId:'report',params:{},requestId:'one'},'pipeline');
    await controller.idle();
    expect(execute).toHaveBeenLastCalledWith(expect.objectContaining({args:[],toolPermissionPolicies:{write:{enabled:false,autoApprove:false}}}),expect.any(Function));
  }
  expect(controller.draft('report')).toMatchObject({values:{private:'draft'},policies:{write:{enabled:false,autoApprove:true}}});
});

it('namespaces durable request receipts by the Bot conversation and retains the source through restore', async () => {
  const project = {entryId:'analysis',name:'Reports',fields:[],entrypoints:[{id:'generate',fields:[]}]} as unknown as Project;
  const execute = vi.fn(async () => ({status:'success',nodes:[]}));
  const runtime = {run:execute} as unknown as Runtime;
  const controller = new Controller(project,runtime,{}, {save:async()=>{},changed(){},log(){}});
  const client = new EntryWorkflows(controller,project,runtime);
  const request = {entryId:'analysis',action:'start',entrypointId:'generate',params:{},requestId:'same'};
  const create = (conversationId:string) => client.invoke(request,'bot',false,undefined,{conversationId,runId:'turn'}) as Promise<{id:string}>;
  const one = await create('one'); await controller.idle();
  const two = await create('two'); await controller.idle();
  expect(one.id).not.toBe(two.id);
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({entryCall:{entryId:'bot',conversationId:'two',runId:'turn'}}),expect.any(Function));
  const restored = new Controller(project,runtime,structuredClone(controller.workspace),{save:async()=>{},changed(){},log(){}});
  const again = new EntryWorkflows(restored,project,runtime);
  await expect(again.invoke(request,'bot',false,undefined,{conversationId:'one',runId:'later'})).resolves.toMatchObject({id:one.id});
  expect(execute).toHaveBeenCalledTimes(2);
  await expect(again.invoke({...request,title:'changed'},'bot',false,undefined,{conversationId:'one'})).rejects.toThrow('different parameters');
});

it('uses the declared parameter schema for calls and tasks without clobbering native drafts or selection', async () => {
  const project = { entryId:'analysis', fields:[], entrypoints:[{ id:'report', title:'Report', paramResolver:{ enabled:true }, fields:[
    { name:'count', type:'number', flag:'--count', required:true }, { name:'enabled', type:'boolean', flag:'--enabled' },
    { name:'filter', type:'string', format:'json', flag:'--filter' }, { name:'label', type:'string', flag:'--label', defaultValue:'A' },
    { name:'policy', type:'string', userSetting:{ key:'agent.permissionPolicy' } },
  ] }] } as unknown as Project;
  const run = vi.fn(async () => ({ status:'success', result:{ ok:true, data:{ errCode:0, output: { value:'result' } } } }));
  const runtime = { run, resolveParams: async () => ({ params:{ label:{value:'B'} } }) } as unknown as Runtime;
  const controller = new Controller(project,runtime,{}, {save:async()=>{},changed(){},log(){}});
  const client = new EntryWorkflows(controller,project,runtime);
  const call = { entryId:'analysis', action:'call', entrypointId:'report', requestId:'req', params:{ count:2, enabled:false, filter:{ tag:'A' } } };
  await expect(client.invoke(call,'board')).resolves.toEqual({value:'result'});
  expect(run).toHaveBeenCalledWith(expect.objectContaining({ args:['--count','2','--enabled','false','--filter','{"tag":"A"}','--label','B'], entryCall: { entryId:'board' } }), expect.any(Function));
  expect(controller.runs).toHaveLength(0);
  for (const params of [{ count:'x' }, { count:1, policy:'auto' }, { extra:'unknown' }, { count:1, enabled:'oops' }]) {
    await expect(client.invoke({...call, params},'board')).rejects.toThrow();
  }
  const draft = controller.draft('report'); draft.values = { count:'42' };
  const started = await client.invoke({...call,action:'start'},'board') as { id:string };
  await controller.idle();
  expect(draft.values).toEqual({count:'42'}); expect(controller.workspace.selectedId).toBeUndefined();
  expect(await client.invoke({entryId:'analysis',action:'snapshot',runId:started.id},'board')).toMatchObject({status:'success'});
  expect(run).toHaveBeenCalledTimes(2);
});

it('starts once, keeps all output pages after stop and restores the start receipt', async () => {
  let calls=0, finish: (()=>void)|undefined, saved: any;
  const project={id:'fixture',entryId:'capture',name:'Capture',fields:[],entrypoints:[{id:'listen',title:'Listen',fields:[]}]} as unknown as Project;
  const runtime={run:async (_request:any,emit:any)=>{calls++;for(let i=0;i<201;i++)emit({type:'node_chunk',chunk:{type:'output_item_start',item:{id:String(i),content:'row '+i,contentType:'text'}}});await new Promise<void>(resolve=>{finish=resolve;});return {status:'aborted',nodes:[]};},cancel:()=>finish?.()} as unknown as Runtime;
  const controller=new Controller(project,runtime,{}, {save:async value=>{saved=structuredClone(value);},changed(){},log(){}});
  const api=new EntryWorkflows(controller,project,runtime),input={entryId:'capture',action:'start',entrypointId:'listen',params:{},requestId:'request-1'};
  const [a,b]=await Promise.all([api.invoke(input,'viewer'),api.invoke(input,'viewer')]) as any[];
  expect(a.id).toBe(b.id);expect(calls).toBe(1);
  await expect(api.invoke({...input,params:{different:'value'}},'viewer')).rejects.toThrow('different parameters');
  const second=await api.invoke({entryId:'capture',action:'page',runId:a.id,page:2},'viewer') as any;
  expect(second.total).toBe(201);expect(second.items).toHaveLength(100);expect(second.items[0].id).toBe('100');
  await api.invoke({entryId:'capture',action:'stop',runId:a.id},'viewer');
  expect((await api.invoke({entryId:'capture',action:'page',runId:a.id,page:3},'viewer') as any).items).toHaveLength(1);
  const restored=new EntryWorkflows(new Controller(project,runtime,saved,{save:async()=>{},changed(){},log(){}}),project,runtime);
  expect((await restored.invoke(input,'viewer') as any).id).toBe(a.id);expect(calls).toBe(1);
  await expect(restored.invoke(input,'viewer',true)).rejects.toThrow('Read-only');
  await expect(restored.invoke({entryId:'foreign',action:'list'},'viewer')).rejects.toThrow('identity');
});

it('only reads supported images owned by the selected run',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'workflow-image-'));const file=path.join(dir,'image.png');await writeFile(file,Buffer.from([1,2,3]));
  let owner='run';const project={entryId:'capture',fields:[],entrypoints:[]} as unknown as Project;
  const runtime={readFile:async()=>({reference:{conversationId:owner,mimeType:'image/png'},path:file})} as unknown as Runtime;
  const controller=new Controller(project,runtime,{runs:[{id:'run',scopeId:'run',status:'success',items:[],events:[],files:[],resolvedInputs:[],args:[],params:{}} as any]}, {save:async()=>{},changed(){},log(){}});
  const api=new EntryWorkflows(controller,project,runtime),request={entryId:'capture',action:'file',runId:'run',fileId:'wf_'+'a'.repeat(32)};
  try{expect((await api.invoke(request,'viewer') as any).base64).toBe('AQID');owner='another-run';await expect(api.invoke(request,'viewer')).rejects.toThrow('belong');}
  finally{await rm(dir,{recursive:true,force:true});}
});

it('routes readonly timeline queries through the native journal and rejects missing run identity',async()=>{
  const project={entryId:'capture',fields:[],entrypoints:[]} as unknown as Project;
  const queryLog: unknown[]=[];
  const journal={append:async()=>({total:201,revision:2}),page:async()=>({runId:'run',items:[],files:[],total:201,revision:2,page:1,pageSize:100}),details:async()=>({items:[],files:[],events:[]}),references:async()=>[],timeline:async(runId:string,query:unknown)=>{queryLog.push([runId,query]);return{runId,total:201,revision:2,bounds:null,from:1000,to:2000,frames:[],buckets:[],selection:null};}};
  const controller=new Controller(project,{} as Runtime,{runs:[{id:'run',scopeId:'run',status:'success',items:[],events:[],files:[],resolvedInputs:[],args:[],params:{},outputSummary:{total:201,revision:2}} as any]}, {journal,save:async()=>{},changed(){},log(){}});
  const api=new EntryWorkflows(controller,project,{} as Runtime);
  const value=await api.invoke({entryId:'capture',action:'timeline',runId:'run',from:1000,to:2000,at:1500,limit:12},'viewer',true) as any;
  expect(value.run.id).toBe('run');expect(value.total).toBe(201);expect(queryLog).toEqual([['run',{from:1000,to:2000,at:1500,limit:12}]]);
  await expect(api.invoke({entryId:'capture',action:'timeline',runId:'foreign'},'viewer',true)).rejects.toThrow('no longer exists');
});
