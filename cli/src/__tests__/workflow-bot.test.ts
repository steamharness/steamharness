import { expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeProjectFixture } from '../../scripts/test-project-fixture.mjs';
import { resolveHarnessRoot, resolveHarnessVersion } from './harness-source';
import { testDataDirectory } from './test-data-directory';
import { offlineModel } from './offline-model';
import { startWebServer } from './web-test-storage';
import { conversationResourceCards } from '../web/resource-cards';
import type { BotState } from 'steamharness';

it.each(['llm','agent'])('runs a Workflow against a native %s Bot without duplicating messages on replay',async engine => {
  const projectDir=await mkdtemp(path.join(os.tmpdir(),'workflow-bot-'));
  const projectId=crypto.randomUUID();
  let calls=0;
  const model=await offlineModel(()=>{calls++;return 'Reviewed';});
  let app:Awaited<ReturnType<typeof startWebServer>>|undefined;
  try {
    await mkdir(path.join(projectDir,'node_modules'));
    await symlink(await resolveHarnessRoot(),path.join(projectDir,'node_modules/steamharness'),process.platform==='win32'?'junction':'dir');
    await writeProjectFixture(path.join(projectDir,'package.json'),JSON.stringify({name:'review',type:'module',id:projectId,version:'1.0.0',
      devDependencies:{steamharness:await resolveHarnessVersion()},defaultEntry:'pipeline',entries:[
        {entryId:'pipeline',type:'workflow',name:'Pipeline',root:'.',entry:'pipeline.ts'},
        {entryId:'reviewer',type:'bot',name:'Reviewer',root:'.',entry:'reviewer.ts'},
      ]}));
    await writeFile(path.join(projectDir,'reviewer.ts'),`
      export const executor=steamharness.defineBot({engine:'${engine}',${engine}:{modelSource:'user-settings',${engine==='agent'?'tools:[],':''}},
        async prepareInput(input,context){
          const caller=context.entries.caller;
          if(caller?.entryId!=='pipeline'||!caller.runId||caller.runId!==caller.conversationId)throw new Error('Wrong caller');
          try{await context.entries.workflow('pipeline').call('run',{action:'cycle'});throw new Error('Cycle admitted');}
          catch(error){if(error.code!=='ENTRY_CALL_CYCLE')throw error;}
          if(input.prompt==='slow')await new Promise(resolve=>setTimeout(resolve,8000));
          return input;
        }});`);
    await writeFile(path.join(projectDir,'pipeline.ts'),`
      const confirmation=steamharness.createUserInputNode({name:'gate',title:'Confirm',params:[{name:'note',type:'string',required:true}]});
      const job=steamharness.defineProject({name:'runJob',async run(input,context){
        const bot=context.entries.bot('reviewer');
        if(context.entries.conversations||bot.mount||bot.resolveInput)throw new Error('Unexpected capabilities');
        const output=text=>steamharness.createOutputPayload({items:[{id:'reply',title:'Reply',contentType:'text',content:text}]});
        if(input.action==='review'){
          const turn=await bot.ask('independent');
          if(turn.status!=='success'||!turn.text.includes('Reviewed'))throw new Error('Review failed: '+JSON.stringify(turn));
          await context.ui.present(turn,{title:'First review'});
          await steamharness.runNode(confirmation,input,context);
          return output(turn.text);
        }
        if(input.action==='cancel'){
          await bot.ask('slow');return output('Unexpected completion');
        }
        if(input.action==='stop'){
          const task=await bot.reconnect({conversationId:input.session,requestId:input.request});
          const before=await task.snapshot();
          if(before.status!=='running')throw new Error('Expected an active request: '+before.status);
          await task.stop();const result=await task.wait();
          if(result.status!=='aborted')throw new Error('Not stopped: '+result.status);
          await context.ui.present(task,{title:'Stopped'});return output(result.status);
        }
        const chat=await bot.open({conversationId:'review-room'});
        try{
          if(input.action==='background'){
            const pending=await chat.send('slow');
            await context.ui.present(pending,{title:'Background'});return output(pending.requestId);
          }
          const states=[];const off=chat.subscribe(state=>states.push(state.running));
          const receipt=await chat.send('continue');const result=await receipt.wait();off();
          if(result.status!=='success'||!states.includes(true))throw new Error('Conversation stream failed '+JSON.stringify({states,result}));
          await context.ui.present(chat,{title:'Team review'});return output(result.text);
        }finally{chat.dispose();}
      }});
      export const executor=steamharness.defineExecutor({projectType:'workflow',defaultEntrypoint:'run',entrypoints:[
        steamharness.defineEntrypoint({id:'run',title:'Run',workflow:job,params:[
          {name:'action',flag:'--action',type:'string',required:true},{name:'session',flag:'--session',type:'string'},
          {name:'request',flag:'--request',type:'string'}],createInput:({paramValues})=>({errCode:0,errMessage:'',...paramValues})})]});`);
    const options={projectDir,entryId:'pipeline',dataDir:testDataDirectory(projectDir),host:{surface:'editor' as const,userSettings:model.settings}};
    app=await startWebServer(options);
    const post=async(body:object)=>{
      const response=await fetch(app!.origin+'/entries/pipeline/api/message',{method:'POST',headers:{authorization:`Bearer ${new URL(app!.url).hash.slice(9)}`,'content-type':'application/json'},body:JSON.stringify(body)});
      expect(response.status,await response.text()).toBe(200);
    };
    const run=async(action:string,params:Record<string,string>={})=>{
      await post({type:'workflow-run',entrypointId:'run',params:{action,...params}});
      const controller=app!.projectController!;
      if(action!=='cancel')await controller.idle();
      return controller.runs[0]!;
    };
    const card=(record:Awaited<ReturnType<typeof run>>)=>{
      const cards=conversationResourceCards(record.entryCards??[],projectId,'pipeline',record.id);
      expect(cards,record.error).toHaveLength(1);
      expect(cards[0]).toMatchObject({kind:'bot',target:{entryId:'reviewer',projectId}});
      return cards[0]!.target.conversationId!;
    };
    const query={projectId,sourceEntryId:'pipeline',sourceConversationId:'scope',sourceRunId:'run',entryId:'reviewer',actor:{isSystemAdmin:false},action:'bot' as const};
    const snapshot=async(sessionId:string)=>(await app!.invokeEntry({...query,input:{type:'snapshot',sessionId}}) as {state:BotState}).state;
    const first=await run('review');
    expect(first.status,first.error).toBe('waiting_for_input');
    const original=card(first),requests=calls;
    expect(requests).toBeGreaterThan(0);
    await post({type:'workflow-resume',id:first.id,requestId:first.pendingInput!.requestId,values:{note:'Ready'}});
    await app.projectController!.idle();
    expect(first.status,first.error).toBe('success');expect(card(first)).toBe(original);
    expect(calls).toBe(requests);expect((await snapshot(original)).messages).toHaveLength(2);
    const session=card(await run('continue'));
    expect(session).not.toBe(original);
    await app.close();app=undefined;
    app=await startWebServer(options);
    expect(card(app.projectController!.runs.at(-1)!)).toBe(original);
    expect(card(await run('continue'))).toBe(session);
    expect((await snapshot(session)).messages.filter(item=>item.role==='user')).toHaveLength(2);
    const background=await run('background');
    expect(background.status,background.error).toBe('success');expect(card(background)).toBe(session);
    const request=(await app.projectController!.outputPage(background.id)).items[0]!.content as string;
    expect((await snapshot(session)).running).toBe(true);
    expect(card(await run('stop',{session,request}))).toBe(session);
    const parent=await run('cancel');
    const active=async()=>((await app!.invokeEntry({...query,input:{type:'list'}})) as BotState[]).find(item=>item.running);
    await expect.poll(active,{timeout:6000}).toBeTruthy();
    const target=(await active())!.conversationId;
    await post({type:'workflow-stop'});
    expect(parent.status).toBe('aborted');
    await expect.poll(async()=>(await snapshot(target)).running,{timeout:5000}).toBe(false);
    expect((await snapshot(target)).messages.at(-1)?.status).toBe('aborted');
    for(const type of ['resume','tool-policy','approve','bot-credential-input']) await expect(app.invokeEntry({...query,input:{type,sessionId:session}})).rejects.toThrow();
    await expect(app.invokeEntry({...query,input:{type:'list'},readOnly:true})).rejects.toMatchObject({code:'ENTRY_RUNTIME_UNAVAILABLE'});
    await expect(app.invokeEntry({...query,input:{type:'list'},entryChain:Array(16).fill('other')})).rejects.toMatchObject({code:'ENTRY_CALL_CYCLE'});
  }finally{await app?.close();await model.close();await rm(projectDir,{recursive:true,force:true,maxRetries:5});}
},60000);
