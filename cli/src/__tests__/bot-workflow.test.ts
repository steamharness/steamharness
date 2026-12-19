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

it.each(['agent','llm'])('uses a native run journal and event-driven handles from a real %s Bot worker',async engine => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(),'bot-runs-'));
  const id = crypto.randomUUID(), model = await offlineModel('Ready');
  let app:Awaited<ReturnType<typeof startWebServer>> | undefined;
  try {
    await mkdir(path.join(projectDir,'node_modules'));
    await symlink(await resolveHarnessRoot(),path.join(projectDir,'node_modules/steamharness'),process.platform === 'win32' ? 'junction' : 'dir');
    await writeProjectFixture(path.join(projectDir,'package.json'),JSON.stringify({name:'reports',type:'module',id,version:'1.0.0',
      devDependencies:{steamharness:await resolveHarnessVersion()},defaultEntry:'chat',entries:[
        {entryId:'chat',type:'bot',name:'Chat',root:'.',entry:'index.ts'},
        {entryId:'api',type:'workflow',name:'Reports',root:'.',entry:'api.ts'},
      ]}));
    await writeFile(path.join(projectDir,'api.ts'),`
      const confirm = steamharness.createUserInputNode({name:'review',title:'Review',params:[{name:'note',type:'string',required:true}]});
      const work = steamharness.defineProject({name:'report',async run(input,context){
        if (input.review) await steamharness.runNode(confirm,input,context);
        if (input.delay) await new Promise(resolve=>setTimeout(resolve,input.delay));
        return steamharness.createOutputPayload({items:[{id:'caller',title:'Caller',contentType:'text',content:JSON.stringify(context.entries.caller)}]});
      }});
      export const executor=steamharness.defineExecutor({projectType:'workflow',defaultEntrypoint:'generate',entrypoints:[
        steamharness.defineEntrypoint({id:'generate',title:'Report',workflow:work,params:[
          {name:'delay',flag:'--delay',type:'number',defaultValue:'0'}, {name:'review',flag:'--review',type:'boolean',defaultValue:'false'}],
          createInput:({paramValues})=>({errCode:0,errMessage:'',delay:Number(paramValues.delay),review:paramValues.review==='true'})})]});`);
    await writeFile(path.join(projectDir,'index.ts'),`
      export const executor=steamharness.defineBot({engine:'${engine}',${engine}:{modelSource:'user-settings',${engine==='agent'?'tools:[],':''}},
        async prepareInput(input,context){
          const api=context.entries.workflow('api');
          if(api.mount || api.resolveInput) throw new Error('Unexpected UI access');
          if(input.prompt==='run'){
            const direct=await api.call('generate',{delay:1});
            if(!direct.items[0].content.includes('chat') || (await api.list()).total) throw new Error('Direct call created history');
            const run=await api.start('generate',{delay:250},{title:'First',requestId:'one'});
            const states=[]; const off=run.subscribe(state=>states.push(state.status));
            const result=await run.wait(); off();
            const caller=JSON.parse(result.output.items[0].content);
            if(!states.includes('running') || result.status!=='success' || caller.entryId!=='chat' || !caller.runId || caller.conversationId!==context.conversation.conversationId) throw new Error('Failed stream or caller: '+JSON.stringify({states,caller}));
            const again=await api.start('generate',{delay:250},{title:'First',requestId:'one'});
            if(again.id!==run.id) throw new Error('Duplicate task');
            await context.ui.present(run);
          } else if(input.prompt==='pause') {
            const run=await api.start('generate',{review:true},{title:'Second'});
            const state=await run.wait();
            if(state.status!=='waiting_for_input' || !state.pendingInput || state.output) throw new Error('Expected pending input');
            await context.ui.present(run);
          } else {
            const prior=await api.open((await api.list()).runs[0].id);
            if((await prior.snapshot()).status!=='waiting_for_input') throw new Error('Pending run lost');
            await prior.stop();
            const task=await api.start('generate',{delay:3000},{title:'Cancelled'});
            await task.stop();
            if((await task.wait()).status!=='aborted') throw new Error('Stop failed');
            await context.ui.present(task);
          }
          return input;
        }});`);
    const options = {projectDir,entryId:'chat',dataDir:testDataDirectory(projectDir),host:{surface:'editor' as const,userSettings:model.settings}};
    app = await startWebServer(options);
    const replies = () => app!.controller!.current.messages.filter(item=>item.role==='assistant');
    const cards = () => replies().map(reply => conversationResourceCards(reply.items ?? [],id,'chat',app!.controller!.current.id)[0]);
    const headers = {authorization:`Bearer ${new URL(app.url).hash.slice(9)}`,'content-type':'application/json'};
    for (const [index,text] of ['run','pause','stop'].entries()) {
      const response = await fetch(app.origin+'/entries/chat/api/message',{method:'POST',headers,body:JSON.stringify({type:'send',text,params:{},attachments:[]})});
      expect(response.status,await response.text()).toBe(200);
      await expect.poll(()=>replies()[index]?.error ?? replies()[index]?.status,{timeout:12000}).toBe('success');
    }
    expect(cards().map(item=>item?.title)).toEqual(['First','Second','Cancelled']);
    const refs = cards().map(item => item!.target.runId);
    expect(new Set(refs).size).toBe(3);
    const query = {projectId:id,entryId:'api',sourceEntryId:'chat',sourceRunId:'turn',sourceConversationId:'session',actor:{isSystemAdmin:false},action:'runs' as const,input:{entryId:'api',action:'list'}};
    await expect(app.invokeEntry({...query,readOnly:true})).rejects.toMatchObject({code:'ENTRY_RUNTIME_UNAVAILABLE'});
    for (const action of ['mount','resolve','resume','approve']) await expect(app.invokeEntry({...query,input:{...query.input,action}})).rejects.toThrow();
    await app.close(); app=undefined;
    app=await startWebServer(options);
    expect(cards().map(item=>item!.target.runId)).toEqual(refs);
    await expect(app.invokeEntry(query)).resolves.toMatchObject({total:3,runs:[{id:refs[2],status:'aborted'},{id:refs[1],status:'aborted'},{id:refs[0],status:'success'}]});
  } finally { await app?.close();await model.close();await rm(projectDir,{recursive:true,force:true}); }
},50000);
