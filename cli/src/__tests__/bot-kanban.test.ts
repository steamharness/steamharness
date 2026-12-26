import {expect,it} from 'vitest';
import {mkdtemp,mkdir,rm,symlink,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {writeProjectFixture} from '../../scripts/test-project-fixture.mjs';
import {resolveHarnessRoot,resolveHarnessVersion} from './harness-source';
import {testDataDirectory} from './test-data-directory';
import {offlineModel} from './offline-model';
import {startWebServer} from '../web/server';
import {conversationResourceCards} from '../web/resource-cards';

it.each(['agent','llm'])('keeps %s Kanban calls on the real source and cards on their original replies', async engine => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(),'bot-board-'));
  const id = crypto.randomUUID();
  const transport = await offlineModel('Sprint ready');
  let app: Awaited<ReturnType<typeof startWebServer>> | undefined;
  try {
    await mkdir(path.join(projectDir,'node_modules'));
    await symlink(await resolveHarnessRoot(), path.join(projectDir,'node_modules/steamharness'),process.platform === 'win32' ? 'junction' : 'dir');
    await writeProjectFixture(path.join(projectDir,'package.json'),JSON.stringify({name:'sprint',id,type:'module',version:'1.0.0',devDependencies:{steamharness:await resolveHarnessVersion()},defaultEntry:'chat',entries:[
      {entryId:'chat',name:'Chat',type:'bot',root:'.',entry:'index.ts'},
      {entryId:'tasks',name:'Tasks',type:'kanban',root:'.',entry:'index.html',businessMethods:{'tasks.read':{entryId:'api',entrypointId:'read'}}},
      {entryId:'api',name:'API',type:'workflow',root:'.',entry:'api.ts'},
    ]}));
    await writeFile(path.join(projectDir,'index.html'),'<html><body>Tasks</body></html>');
    await writeFile(path.join(projectDir,'api.ts'),`
      const data = steamharness.defineProject({name:'data',async run(input,context) {
        return {errCode:0,errMessage:'',count:input.count,source:context.entries.caller};
      }});
      export const executor = steamharness.defineExecutor({projectType:'workflow',defaultEntrypoint:'read',entrypoints:[
        steamharness.defineEntrypoint({id:'read',title:'Read',workflow:data,params:[{name:'count',flag:'--count',type:'number',required:true}],
          createInput: ({paramValues}) => ({errCode:0,errMessage:'',count:Number(paramValues.count)})})]});`);
    await writeFile(path.join(projectDir,'index.ts'),`
      export const executor = steamharness.defineBot({engine:'${engine}',${engine}:{modelSource:'user-settings',${engine==='agent' ? 'tools:[],' : ''}},
        async prepareInput(input,context) {
          const board = context.entries.kanban('tasks');
          const result = await board.call('tasks.read',{count:3});
          if (result.count !== 3 || result.source.entryId !== 'chat' || !result.source.runId || result.source.conversationId !== context.conversation.conversationId) throw new Error('Missing trusted caller');
          if ((await board.instances()).length || board.mount) throw new Error('Unexpected page');
          await context.ui.present(board,{title:'Initial'});
          await context.ui.present(board,{title:'Sprint '+input.prompt});
          return input;
        }});`);
    const options = {projectDir,entryId:'chat',dataDir:testDataDirectory(projectDir),host:{surface:'editor' as const,userSettings:transport.settings}};
    app = await startWebServer(options);
    const getReplies = () => app!.controller!.current.messages.filter(item => item.role === 'assistant');
    const cards = () => getReplies().map(reply => conversationResourceCards(reply.items ?? [],id,'chat',app!.controller!.current.id).map(card => card.title));
    const headers = {authorization:`Bearer ${new URL(app.url).hash.slice(9)}`,'content-type':'application/json'};
    for (const [index,text] of ['one','two'].entries()) {
      const response = await fetch(app.origin+'/entries/chat/api/message',{method:'POST',headers,body:JSON.stringify({type:'send',text,attachments:[],params:{}})});
      expect(response.status,await response.text()).toBe(200);
      await expect.poll(() => getReplies()[index]?.error ?? getReplies()[index]?.status,{timeout:10000}).toBe('success');
    }
    expect(cards()).toEqual([['Sprint one'],['Sprint two']]);
    const call = {projectId:id,entryId:'tasks',sourceEntryId:'chat',sourceRunId:'r',sourceConversationId:'c',actor:{isSystemAdmin:false},action:'kanban' as const,
      input:{entryId:'tasks',action:'instances'}};
    await expect(app.invokeEntry({...call,readOnly:true})).rejects.toMatchObject({code:'ENTRY_RUNTIME_UNAVAILABLE'});
    await expect(app.invokeEntry({...call,sourceEntryId:'tasks'})).rejects.toMatchObject({code:'ENTRY_RUNTIME_UNAVAILABLE'});
    await expect(app.invokeEntry({...call,projectId:crypto.randomUUID()})).rejects.toThrow();
    for (const action of ['mount','ready','unmount','approve']) await expect(app.invokeEntry({...call,input:{...call.input,action}})).rejects.toThrow();
    await expect(app.invokeEntry({...call,input:{...call.input,action:'describe',method:'undeclared'}})).rejects.toMatchObject({code:'KANBAN_METHOD_UNAVAILABLE'});
    await app.close(); app = undefined;
    app = await startWebServer(options);
    expect(cards()).toEqual([['Sprint one'],['Sprint two']]);
  } finally {
    await app?.close(); await transport.close(); await rm(projectDir,{recursive:true,force:true});
  }
},35000);
