import { expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeProjectFixture } from '../../scripts/test-project-fixture.mjs';
import { resolveHarnessRoot, resolveHarnessVersion } from './harness-source';
import { testDataDirectory } from './test-data-directory';
import { startWebServer } from '../web/server';
import { conversationResourceCards } from '../web/resource-cards';

it('composes three native Workflow workers across calls, persisted runs, confirmation and restart', async () => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(),'workflow-workflow-'));
  const projectId = crypto.randomUUID();
  let app: Awaited<ReturnType<typeof startWebServer>> | undefined;
  try {
    await mkdir(path.join(projectDir,'node_modules'));
    await symlink(await resolveHarnessRoot(),path.join(projectDir,'node_modules/steamharness'),process.platform === 'win32' ? 'junction' : 'dir');
    await writeProjectFixture(path.join(projectDir,'package.json'),JSON.stringify({name:'pipeline',type:'module',id:projectId,version:'1.0.0',
      devDependencies:{steamharness:await resolveHarnessVersion()},defaultEntry:'pipeline',
      entries:['pipeline','analysis','data'].map(entryId=>({entryId,name:entryId,type:'workflow',root:'.',entry:entryId+'.ts'}))}));
    const source = (name:string, body:string) => `
      const confirmation=steamharness.createUserInputNode({name:'review',title:'Review',params:[{name:'note',type:'string',required:true}]});
      const job=steamharness.defineProject({name:'${name}',async run(input,context){
        const output = value => steamharness.createOutputPayload({items:[{id:'result',title:'Result',contentType:'text',content:JSON.stringify(value)}]});
        ${body}
      }});
      export const executor=steamharness.defineExecutor({projectType:'workflow',defaultEntrypoint:'process',entrypoints:[
        steamharness.defineEntrypoint({id:'process',title:'Process',workflow:job,params:[
          {name:'action',flag:'--action',type:'string',required:true},
          {name:'count',flag:'--count',type:'number',defaultValue:'2'},
          {name:'filter',flag:'--filter',type:'string',format:'json',defaultValue:'{}'}],
          createInput:({paramValues})=>({errCode:0,errMessage:'',action:paramValues.action,count:Number(paramValues.count),filter:JSON.parse(paramValues.filter)})})]});`;
    await writeFile(path.join(projectDir,'data.ts'),source('data',`
      if(context.entries.caller.entryId!=='analysis')throw new Error('Invalid leaf caller');
      try { await context.entries.workflow('pipeline').call('process',{action:'cycle'});throw new Error('Allowed cycle'); }
      catch(error) { if(error.code!=='ENTRY_CALL_CYCLE')throw error; }
      return output({count:input.count,tag:input.filter.tag});`));
    await writeFile(path.join(projectDir,'analysis.ts'),source('analysis',`
      const caller=context.entries.caller;
      if(caller?.entryId!=='pipeline'||!caller.runId||!caller.conversationId)throw new Error('Invalid source');
      if(input.action==='hold')await steamharness.runNode(confirmation,input,context);
      if(input.action==='slow')await new Promise(resolve=>setTimeout(resolve,5000));
      const value=await context.entries.workflow('data').call('process',{action:'lookup',count:input.count,filter:input.filter});
      return output({caller,value:JSON.parse(value.items[0].content)});`));
    await writeFile(path.join(projectDir,'pipeline.ts'),source('pipeline',`
      const api=context.entries.workflow('analysis');
      if(input.action==='replay'){
        const child=await api.start('process',{action:'generate'});
        await child.wait();await context.ui.present(child);
        await steamharness.runNode(confirmation,input,context);
        return output(child.id);
      }
      if(context.entries.get||api.mount||api.resume||(await api.operations())[0].id!=='process')throw new Error('Wrong capabilities');
      if(input.action==='first'){
        const direct=await api.call('process',{action:'lookup',count:3,filter:{tag:'A'}});
        const result=JSON.parse(direct.items[0].content);
        if(result.value.count!==3||result.value.tag!=='A'||(await api.list()).total)throw new Error('Invalid direct call');
        try {await api.call('process',{action:'hold'});throw new Error('Interactive call completed');}
        catch(error) {if(!error.message.includes('workflow.start'))throw error;}
        for(const params of [{action:'test',unknown:true},{action:'test',count:'wrong'},{}]){
          try{await api.call('process',params);throw new Error('Bad input accepted');}
          catch(error){if(error.message==='Bad input accepted')throw error;}
        }
        const run=await api.start('process',{action:'generate'},{title:'Original',requestId:'stable'});
        const again=await api.start('process',{action:'generate'},{title:'Original',requestId:'stable'});
        if(again.id!==run.id)throw new Error('Duplicate child');
        const states=[];const off=run.subscribe(state=>states.push(state.status));
        const complete=await run.wait();off();
        if(complete.status!=='success'||!states.includes('running'))throw new Error('Lost update: '+JSON.stringify(complete));
        const child=JSON.parse(complete.output.items[0].content);
        if(child.caller.runId!==context.metadata.runId||child.value.count!==2)throw new Error('Wrong parent');
        await context.ui.present(run,{title:'Old title'});await context.ui.present(run,{title:'Completed'});
        return output(run.id);
      }
      if(input.action==='again'){
        const prior=await api.open((await api.list()).runs[0].id);
        if((await prior.wait()).status!=='waiting_for_input')throw new Error('Missing review');
        await context.ui.present(prior,{title:'Reconnected'});return output(prior.id);
      }
      const child=await api.start('process',{action:input.action},{title:input.action});
      if(input.action==='slow')await child.stop();
      const result=await child.wait();
      if(input.action==='hold' ? result.status!=='waiting_for_input'||!result.pendingInput||result.output : result.status!=='aborted')throw new Error('Bad status '+result.status);
      await context.ui.present(child);return output(child.id);`));
    const options = {projectDir,entryId:'pipeline',dataDir:testDataDirectory(projectDir)};
    app = await startWebServer(options);
    const post = async (entry:string,body:object) => {
      const response = await fetch(app!.origin+'/entries/'+entry+'/api/message',{method:'POST',headers:{authorization:`Bearer ${new URL(app!.url).hash.slice(9)}`,'content-type':'application/json'},body:JSON.stringify(body)});
      expect(response.status,await response.text()).toBe(200);
    };
    const run = async (action:string) => {
      await post('pipeline',{type:'workflow-run',entrypointId:'process',params:{action}});
      const controller=app!.projectController!;
      await controller.idle();
      const record=controller.runs[0]!;
      expect(record.status,record.error).toBe('success');
      const cards=conversationResourceCards(record.entryCards??[],projectId,'pipeline',record.id);
      expect(cards).toHaveLength(1);
      return cards[0]!;
    };
    const first=await run('first');
    expect(first).toMatchObject({title:'Completed',kind:'run',target:{entryId:'analysis'}});
    const pending=await run('hold');
    const query={projectId,sourceEntryId:'pipeline',sourceConversationId:'session',sourceRunId:'parent',entryId:'analysis',actor:{isSystemAdmin:false},action:'runs' as const};
    const input={entryId:'analysis',action:'snapshot',runId:pending.target.runId};
    await expect(app.invokeEntry({...query,input,readOnly:true})).rejects.toMatchObject({code:'ENTRY_RUNTIME_UNAVAILABLE'});
    await expect(app.invokeEntry({...query,input,entryChain:Array(16).fill('parent')})).rejects.toMatchObject({code:'ENTRY_CALL_CYCLE'});
    for(const extra of [{action:'resume'},{action:'approve'},{sourceEntryId:'data'},{args:['--other']},{entryChain:[]}]) await expect(app.invokeEntry({...query,input:{...input,...extra}})).rejects.toThrow();
    await app.close();app=undefined;
    app=await startWebServer(options);
    const again=await run('again');
    expect(again.target.runId).toBe(pending.target.runId);
    const read = () => app!.invokeEntry({...query,input}) as Promise<{status:string;pendingInput?:{requestId:string}}>;
    const paused=await read();
    await post('analysis',{type:'workflow-resume',id:input.runId,requestId:paused.pendingInput!.requestId,values:{note:'Reviewed'}});
    await expect.poll(async()=>(await read()).status,{timeout:10000}).toBe('success');
    const stopped=await run('slow');
    expect(stopped.target.runId).not.toBe(first.target.runId);
    expect(await app.invokeEntry({...query,input:{entryId:'analysis',action:'list'}})).toMatchObject({total:3,runs:[{status:'aborted'},{status:'success'},{status:'success'}]});
    expect(app.projectController!.runs.at(-1)?.entryCards).toHaveLength(1);
    await post('pipeline',{type:'workflow-run',entrypointId:'process',params:{action:'replay'}});
    await app.projectController!.idle();
    const parent=app.projectController!.runs[0]!;
    expect(parent.status,parent.error).toBe('waiting_for_input');
    const saved=structuredClone(parent.entryCards);
    await post('pipeline',{type:'workflow-resume',id:parent.id,requestId:parent.pendingInput!.requestId,values:{note:'Done'}});
    await app.projectController!.idle();
    expect(parent.status,parent.error).toBe('success');
    expect(parent.entryCards).toEqual(saved);
    expect(await app.invokeEntry({...query,input:{entryId:'analysis',action:'list'}})).toMatchObject({total:4});
  } finally {await app?.close();await rm(projectDir,{recursive:true,force:true,maxRetries:4});}
},45000);
