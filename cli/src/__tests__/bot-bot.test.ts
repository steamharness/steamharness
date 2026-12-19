import {expect,it} from 'vitest';
import {mkdtemp,mkdir,rm,symlink,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {writeProjectFixture} from '../../scripts/test-project-fixture.mjs';
import {resolveHarnessRoot,resolveHarnessVersion} from './harness-source';
import {testDataDirectory} from './test-data-directory';
import {offlineModel} from './offline-model';
import {startWebServer} from './web-test-storage';
import {conversationResourceCards} from '../web/resource-cards';

it.each(['llm','agent'])('uses the native %s conversation with turn-scoped receipts, history and cycle checks',async engine => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(),'bot-bot-'));
  const id = crypto.randomUUID(), model = await offlineModel('Reviewed');
  let app:Awaited<ReturnType<typeof startWebServer>> | undefined;
  const settings = (type:string) => `engine:'${type}',${type}:{modelSource:'user-settings',${type==='agent'?'tools:[],':''}}`;
  try {
    await mkdir(path.join(projectDir,'node_modules'));
    await symlink(await resolveHarnessRoot(),path.join(projectDir,'node_modules/steamharness'),process.platform === 'win32' ? 'junction' : 'dir');
    await writeProjectFixture(path.join(projectDir,'package.json'),JSON.stringify({name:'team',type:'module',id,version:'1.0.0',
      devDependencies:{steamharness:await resolveHarnessVersion()},defaultEntry:'assistant',entries:[
        {entryId:'assistant',type:'bot',name:'Assistant',root:'.',entry:'index.ts'},
        {entryId:'reviewer',type:'bot',name:'Reviewer',root:'.',entry:'reviewer.ts'},
      ]}));
    await writeFile(path.join(projectDir,'reviewer.ts'),`
      export const executor=steamharness.defineBot({${settings(engine)},async prepareInput(input,context){
        const caller=context.entries.caller;
        if(caller?.entryId!=='assistant' || !caller.runId || !caller.conversationId) throw new Error('Missing caller');
        for(const id of ['reviewer','assistant']) {
          try {await context.entries.bot(id).list();throw new Error('Cycle allowed');}
          catch(error) {if(error.code!=='ENTRY_CALL_CYCLE') throw error;}
        }
        if(input.prompt==='slow') await new Promise(resolve=>setTimeout(resolve,4000));
        return input;
      }});`);
    await writeFile(path.join(projectDir,'index.ts'),`
      export const executor=steamharness.defineBot({${settings(engine==='agent'?'llm':'agent')},async prepareInput(input,context){
        const bot=context.entries.bot('reviewer');
        if(input.prompt==='first') {
          const first=await bot.ask('first');
          if(first.status!=='success'||!first.text.includes('Reviewed'))throw new Error('Ask: '+JSON.stringify(first));
          await context.ui.present(first,{title:'Independent'});
          const chat=await bot.open({conversationId:'task-001'});
          if(chat.mount||chat.resolveInput||chat.conversationId===first.conversationId)throw new Error('Bad chat');
          await chat.setDraft('keep me'); await chat.setParams({});
          const states=[];const off=chat.subscribe(state=>states.push(state.running));
          const one=await chat.send('second',{requestId:'check'});
          const same=await chat.send('second',{requestId:'check'});
          if(same.requestId!==one.requestId)throw new Error('Lost receipt');
          try{await chat.send('conflict',{requestId:'check'});throw new Error('Duplicate accepted');}
          catch(error){if(!error.message.includes('different content'))throw error;}
          const result=await one.wait();off();
          if(result.status!=='success'||!states.includes(true))throw new Error('Stream: '+JSON.stringify({result,states}));
          await chat.logs(result.messageId);await chat.trace(result.messageId);
          await chat.rename('Team');await chat.pin(true);
          if(chat.snapshot().draft!=='keep me'||!chat.snapshot().pinned)throw new Error('State lost');
          await context.ui.present(one,{title:'Team'});chat.dispose();
        }else if(input.prompt==='again'){
          const chat=await bot.open({conversationId:'task-001'});
          const first=chat.snapshot().messages.find(item=>item.role==='assistant');
          const prior=await bot.reconnect({conversationId:chat.conversationId,requestId:first.requestId});
          if((await prior.snapshot()).status!=='success')throw new Error('Not reconnected');
          const next=await chat.send('third');await prior.stop();
          const result=await next.wait();
          if(result.status!=='success')throw new Error('Follow-up: '+JSON.stringify({result,turns:chat.snapshot().messages.map(m=>[m.role,m.requestId,m.status]),queue:chat.snapshot().queue}));
          await context.ui.present(chat,{title:'Follow-up'});chat.dispose();
        }else{
          const chat=await bot.open();const task=await chat.send('slow');
          await context.ui.present(task,{title:'Background'});chat.dispose();
        }
        return input;
      }});`);
    const options={projectDir,entryId:'assistant',dataDir:testDataDirectory(projectDir),host:{surface:'editor' as const,userSettings:model.settings}};
    app=await startWebServer(options);
    const replies=()=>app!.controller!.current.messages.filter(item=>item.role==='assistant');
    const cards=()=>replies().flatMap(reply=>conversationResourceCards(reply.items??[],id,'assistant',app!.controller!.current.id));
    const query={projectId:id,entryId:'reviewer',sourceEntryId:'assistant',sourceRunId:'turn',sourceConversationId:'session',actor:{isSystemAdmin:false},action:'bot' as const};
    const snapshot=async(sessionId:string)=> (await app!.invokeEntry({...query,input:{type:'snapshot',sessionId}}) as any).state;
    const headers={authorization:`Bearer ${new URL(app.url).hash.slice(9)}`,'content-type':'application/json'};
    for (const [index,text] of ['first','again','background'].entries()) {
      const response=await fetch(app.origin+'/entries/assistant/api/message',{method:'POST',headers,body:JSON.stringify({type:'send',text,params:{},attachments:[]})});
      expect(response.status,await response.text()).toBe(200);
      await expect.poll(()=>['success','failed','aborted'].includes(replies()[index]?.status??''),{timeout:16000}).toBe(true);
      expect(replies()[index]?.status,replies()[index]?.error).toBe('success');
    }
    expect(cards().map(item=>item.title)).toEqual(['Independent','Team','Follow-up','Background']);
    const refs=cards().map(item=>item.target.conversationId!);
    expect(new Set(refs).size).toBe(3);
    expect(refs[1]).toBe(refs[2]);
    expect((await snapshot(refs[1]!)).messages.filter((item:any)=>item.role==='user')).toHaveLength(2);
    const sessionId=refs[3]!;
    expect((await snapshot(sessionId)).running).toBe(true);
    await app.invokeEntry({...query,input:{type:'stop',sessionId}});
    await expect.poll(async()=> (await snapshot(sessionId)).running).toBe(false);
    for(const type of ['tool-policy','resolveInput','resume','agent-command','approve']) await expect(app.invokeEntry({...query,input:{type,sessionId}})).rejects.toThrow();
    await expect(app.invokeEntry({...query,readOnly:true,input:{type:'list'}})).rejects.toThrow();
    await expect(app.invokeEntry({...query,entryChain:Array(16).fill('peer'),input:{type:'list'}})).rejects.toMatchObject({code:'ENTRY_CALL_CYCLE'});
    await app.close();app=undefined;
    app=await startWebServer(options);
    expect(cards().map(item=>item.target.conversationId)).toEqual(refs);
    expect(await snapshot(refs[1]!)).toMatchObject({title:'Team',draft:'keep me',pinned:true});
  } finally {await app?.close();await model.close();await rm(projectDir,{recursive:true,force:true});}
},60000);
