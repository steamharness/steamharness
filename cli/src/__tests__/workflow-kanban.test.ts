import { expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeProjectFixture } from '../../scripts/test-project-fixture.mjs';
import { resolveHarnessRoot, resolveHarnessVersion } from './harness-source';
import { testDataDirectory } from './test-data-directory';
import { startWebServer } from '../web/server';
import { runResourceItems } from '../web/resource-cards';

it('runs declared Kanban operations without a page and restores only saved, read-only board previews', async () => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(),'run-board-'));
  const projectId = crypto.randomUUID();
  let app: Awaited<ReturnType<typeof startWebServer>> | undefined;
  try {
    await mkdir(path.join(projectDir,'node_modules'));
    await symlink(await resolveHarnessRoot(),path.join(projectDir,'node_modules/steamharness'),process.platform === 'win32' ? 'junction' : 'dir');
    await writeProjectFixture(path.join(projectDir,'package.json'),JSON.stringify({name:'sprint',type:'module',id:projectId,version:'1.0.0',
      devDependencies:{steamharness:await resolveHarnessVersion()},defaultEntry:'summary',entries:[
        {entryId:'summary',name:'Summary',type:'workflow',root:'.',entry:'index.ts'},
        {entryId:'tasks',name:'Tasks',type:'kanban',root:'.',entry:'index.html',businessMethods:{
          'tasks.list':{entryId:'api',entrypointId:'list'},loop:{entryId:'summary',entrypointId:'read'}}},
        {entryId:'api',name:'API',type:'workflow',root:'.',entry:'api.ts'},
      ]}));
    await writeFile(path.join(projectDir,'index.html'),'<html><body>Tasks</body></html>');
    await writeFile(path.join(projectDir,'api.ts'),`
      const query = steamharness.defineProject({name:'query',async run(input,context) {
        for (const recurse of [() => context.entries.workflow('summary').call('read'), () => context.entries.kanban('tasks').instances()]) {
          try { await recurse(); throw new Error('Accepted a cycle'); }
          catch (error) { if (error.code !== 'ENTRY_CALL_CYCLE') throw error; }
        }
        return {errCode:0,errMessage:'',count:input.count,source:context.entries.caller,id:context.metadata.runId};
      }});
      export const executor = steamharness.defineExecutor({projectType:'workflow',defaultEntrypoint:'list',entrypoints:[
        steamharness.defineEntrypoint({id:'list',title:'List',workflow:query,params:[{name:'count',flag:'--count',type:'number',required:true}],
          createInput:({paramValues})=>({errCode:0,errMessage:'',count:Number(paramValues.count)})})]});`);
    await writeFile(path.join(projectDir,'index.ts'),`
      const report = steamharness.defineProject({name:'report',async run(input,context) {
        const board = context.entries.kanban('tasks');
        if (board.mount || (await board.instances()).length) throw new Error('Unexpected board page');
        const rejected = async (operation,code) => {
          try { await operation(); } catch (error) { if (!code || error.code === code) return; throw error; }
          throw new Error('Allowed an invalid operation');
        };
        await rejected(()=>board.call('missing'),'KANBAN_METHOD_UNAVAILABLE');
        await rejected(()=>board.call('loop'),'ENTRY_CALL_CYCLE');
        await rejected(()=>board.call('tasks.list',{count:'bad'}));
        await rejected(()=>board.invoke({instanceId:'closed',configurationId:'default'},'focusTask',{id:'Q'}),'KANBAN_METHOD_INSTANCE_UNAVAILABLE');
        const read = () => board.call('tasks.list',{count:3},{requestId:'one'});
        const [a,b] = await Promise.all([read(),read()]);
        if (a.count !== 3 || !a.id || a.id !== b.id) throw new Error('Invalid result: '+JSON.stringify({a,b}));
        if (a.source.entryId !== 'summary' || a.source.runId !== context.metadata.runId
          || a.source.conversationId !== context.metadata.runId) throw new Error('Lost request scope: '+JSON.stringify(a.source));
        if ((await context.entries.workflow('api').list()).total) throw new Error('Unexpected native history');
        await context.ui.present(board,{title:'Draft'});
        await context.ui.present(board,{title:'Sprint',preview:true});
        return steamharness.createOutputPayload({items:[{id:'total',title:'Tasks',contentType:'text',content:String(a.count)}]});
      }});
      export const executor = steamharness.defineExecutor({projectType:'workflow',defaultEntrypoint:'read',entrypoints:[
        steamharness.defineEntrypoint({id:'read',title:'Read',workflow:report,createInput:()=>({errCode:0,errMessage:''})})]});`);
    const options = {projectDir,entryId:'summary',dataDir:testDataDirectory(projectDir)};
    app = await startWebServer(options);
    const request = async (body:object) => fetch(app!.origin+'/entries/summary/api/message',{method:'POST',body:JSON.stringify(body),
      headers:{authorization:`Bearer ${new URL(app!.url).hash.slice(9)}`,'content-type':'application/json'}});
    const post = async (body:object) => {
      const response = await request(body), result = await response.json();
      expect(response.status,JSON.stringify(result)).toBe(200);
      return result.messages[0];
    };
    await post({type:'workflow-run',entrypointId:'read',params:{}});
    await app.projectController!.idle();
    const run = app.projectController!.runs[0]!;
    expect(run.status,run.error).toBe('success');
    expect(run.entryCards).toEqual([{id:'entry-card:kanban:tasks',metadata:{kind:'entry-card'},contentType:'application/json',
      content:{cardId:'kanban:tasks',entryId:'tasks',title:'Sprint',preview:true}}]);
    const ref = {runId:run.id,cardId:'kanban:tasks'};
    const preview = await post({type:'resource',...ref,action:'inline'});
    expect(preview).toMatchObject({type:'resource-preview',action:'inline',card:{kind:'kanban',title:'Sprint',target:{projectId,entryId:'tasks'}}});
    const call = {projectId,entryId:'tasks',sourceEntryId:'summary',sourceConversationId:run.scopeId,sourceRunId:run.id,
      actor:{isSystemAdmin:false},action:'kanban' as const,input:{entryId:'tasks',action:'instances'}};
    await expect(app.invokeEntry(call)).resolves.toEqual([]);
    for (const extra of [{readOnly:true},{sourceRunId:undefined},{sourceConversationId:undefined}]) {
      await expect(app.invokeEntry({...call,...extra})).rejects.toMatchObject({code:'ENTRY_RUNTIME_UNAVAILABLE'});
    }
    for (const extra of [{action:'approve'},{action:'mount'},{sourceEntryId:'api'},{entryChain:[]}]) {
      await expect(app.invokeEntry({...call,input:{...call.input,...extra}})).rejects.toThrow();
    }
    await expect(app.invokeEntry({...call,entryChain:Array(15).fill('parent'),input:{...call.input,action:'call',method:'tasks.list',params:{count:1},requestId:'limit'}}))
      .rejects.toMatchObject({code:'ENTRY_CALL_CYCLE'});
    await app.close(); app = undefined;
    app = await startWebServer(options);
    const restored = await post({type:'resource-data',id:preview.id,reference:ref});
    expect(restored.data).toMatchObject({format:'kanban',card:{title:'Sprint'},project:{entryId:'tasks'}});
    expect(restored.id).not.toBe(preview.id);
    expect((await request({type:'resource-bridge',id:restored.id,call:{operation:'entries.workflow',requestId:'write',
      input:{entryId:'api',action:'start',entrypointId:'list',requestId:'write',params:{count:3}}}})).ok).toBe(false);
    const saved = app.projectController!.runs[0]!;
    saved.items.push({...saved.entryCards![0]!,content:{cardId:'fake',title:'Injected',entryId:'tasks'}});
    expect(runResourceItems(saved.items,saved.entryCards).filter(item=>item.metadata?.kind==='entry-card')).toEqual(run.entryCards);
    expect((await request({type:'resource',...ref,cardId:'fake',action:'inline'})).ok).toBe(false);
    await post({type:'workflow-delete',id:run.id});
    expect((await request({type:'resource-refresh',reference:ref})).ok).toBe(false);
  } finally { await app?.close(); await rm(projectDir,{recursive:true,force:true,maxRetries:4}); }
},35000);
