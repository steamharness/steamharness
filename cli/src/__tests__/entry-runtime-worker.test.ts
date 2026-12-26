import { testDataDirectory } from './test-data-directory';
import { it, expect } from 'vitest';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createWebRuntime } from '../web/runtime';
import { runtimeStorageService } from './runtime-storage-service';
import { resolveHarnessRoot } from './harness-source';
import { writeProjectFixture } from '../../scripts/test-project-fixture.mjs';
import type { AggregateEntryCall } from '../web/entry-conversations';

it('routes real worker entry IPC with host-derived provenance and cancellation', async () => {
  const directory=await mkdtemp(path.join(os.tmpdir(),'entry-runtime-worker-'));
  const connection=await runtimeStorageService().start();
  const id=randomUUID();const calls:AggregateEntryCall[]=[];
  let signal:AbortSignal|undefined,waiting:Promise<unknown>|undefined;
  const runtime=createWebRuntime(directory,path.join(testDataDirectory(directory)),()=>connection,{
    entryId:'api',
    actor:()=>({userId:'trusted-user',isSystemAdmin:false}),
    entryRuntime:async call=>{
      calls.push(call);signal=call.abortSignal;
      const {type,sessionId,requestId,text}=call.input;
      if(text==='slow')await delay(16_000,undefined,{signal:call.abortSignal});
      if(text==='wait')return new Promise((resolve,reject)=>call.abortSignal!.addEventListener('abort',()=>reject(new Error('cancelled')),{once:true}));
      return {state:{entryId:'bot',conversationId:sessionId,title:'Target',params:{},messages:[],queue:[]},
        replies:type==='send'?[{type:'sent',requestId}]:[]};
    },
  });
  try{
    await mkdir(path.join(directory,'node_modules'));
    await symlink(await resolveHarnessRoot(),path.join(directory,'node_modules/steamharness'),process.platform==='win32'?'junction':'dir');
    await writeProjectFixture(path.join(directory,'package.json'),JSON.stringify({name:'entry-runtime-worker',type:'module',id,version:'1.0.0',defaultEntry:'api',entries:[
      {entryId:'api',name:'API',type:'workflow',root:'.',entry:'api.ts'},
      {entryId:'bot',name:'Bot',type:'bot',root:'.',entry:'bot.ts'},
    ]}));
    await writeFile(path.join(directory,'api.ts'),`
      const ipcProject=steamharness.defineProject({name:'ipc',async run(input,context){
        const chat=await context.entries.bot('bot').open({conversationId:'target'});
        try {
          const receipt=await chat.send(input.requestId,{requestId:input.requestId});
          return {errCode:0,errMessage:'',requestId:receipt.requestId,caller:context.entries.caller};
        } finally {chat.dispose();}
      }});
      export const executor=steamharness.defineExecutor({projectType:'workflow',defaultEntrypoint:'main',entrypoints:[steamharness.defineEntrypoint({id:'main',title:'Main',workflow:ipcProject,params:[{name:'request',flag:'--request',type:'string'}],createInput({args}){return {errCode:0,errMessage:'',requestId:args[1]};}})]});
    `);
    await writeFile(path.join(directory,'bot.ts'),`export const executor=steamharness.defineBot({ engine: "agent" });`);
    const inspected=await runtime.inspect([directory]);expect(inspected.errors).toEqual([]);
    const project={...inspected.projects.find(project=>project.entryId==='api')!,uri:''};
    const entryCall={entryId:'parent',conversationId:'source',runId:'parent-run'};
    const request={project,conversationId:'api-conversation',runId:'api-run',args:['--request','send'],entryCall,entryChain:['parent']};
    const blocked=await runtime.run(request,()=>{});
    expect(blocked.status).toBe('failed');expect(calls).toHaveLength(0);
    const admitted={...request,allowEntryCalls:true as const};
    const report=await runtime.run(admitted,()=>{});
    expect(report.status).toBe('success');
    expect(calls[1]).toMatchObject({projectId:id,sourceEntryId:'api',sourceConversationId:'api-conversation',sourceRunId:'api-run',actor:{userId:'trusted-user'},entryChain:['parent'],action:'bot',entryId:'bot',input:{type:'send',text:'send'}});
    expect(JSON.stringify(report)).toContain('parent-run');
    const slow=await runtime.run({...admitted,conversationId:'slow-conversation',runId:'slow-run',args:['--request','slow']},()=>{});
    expect(slow.status).toBe('success');
    expect(calls.filter(call=>call.input.text==='slow')).toHaveLength(1);
    waiting=runtime.run({...admitted,conversationId:'cancel-conversation',runId:'cancel-run',args:['--request','wait']},()=>{});
    // The new worker can take more than a second to start during the full suite.
    await expect.poll(()=>calls.at(-1)?.input.text,{timeout:10_000}).toBe('wait');
    runtime.cancel('cancel-run');await waiting;waiting=undefined;
    expect(signal?.aborted).toBe(true);
  }finally{
    runtime.dispose();await waiting?.catch(()=>undefined);await connection.close();
    const key=createHash('sha256').update(`application:${id}`).digest('hex');
    await rm(path.join(os.homedir(),'.steamharness/configurations',`${key}.json`),{force:true});
    await rm(path.join(os.homedir(),'.steamharness/configurations',`${key}.json.lock.sqlite`),{force:true});
    await rm(directory,{recursive:true,force:true});
  }
},60000);
