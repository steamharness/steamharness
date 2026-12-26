import assert from 'node:assert/strict';
import {mkdir, readFile, symlink, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import {register} from 'tsx/esm/api';
import {chromium} from '../upstream/vscode/node_modules/playwright/index.mjs';
import {fixture} from './helpers/project-dependencies.mjs';

register();
const cleanup = [];
const {root,workspace,caller,first,edit,manager:dependencies} = await fixture(fn=>cleanup.push(fn));
process.env.HOME = process.env.USERPROFILE = root;
process.env.STEAMHARNESS_CLI_AUTH_DIR = path.join(root,'auth');
const {ProjectExecutionHost} = await import('../extensions/studio-workstation/src/project-execution-host.ts');
const {startProjectCli,inspectProjectCli} = await import('../extensions/studio-workstation/src/workflow-cli-process.ts');
const {ProjectProcessManager} = await import('../extensions/studio-workstation/src/workflow-process-client.ts');
const {offlineModel} = await import('../../cli/src/__tests__/offline-model.ts');
const model = await offlineModel('verified reply');
const controller = new AbortController();
const dataDir = workspace.runs;
const manager = new ProjectProcessManager(dataDir,path.resolve(import.meta.dirname,'../extensions/studio-workstation/dist/workflow-process-service.cjs'));
const clients = new Set();
const released = process.argv.includes('--release');
let browser, host;
const launcher = {
  inspect: ([directory],options) => inspectProjectCli(directory,process.execPath,options?.signal),
  async start(project,surface,signal,{background=false}={}) {
    const session = await startProjectCli({projectDir:project.folderPath,expectedProjectId:project.id,entryId:project.entryId,
      dataDir,nodePath:process.execPath,surface,theme:'light',userSettings:model.settings,signal,
      projectRoute:host.route(project,signal),managed:{manager,key:JSON.stringify([project.folderPath,background]),interactiveBoards:!background,
        entries:project.entries,release:released,sources:[project.folderPath]}});
    clients.add(session);
    return session;
  },
};
const contract = {entries:{stock:{type:'workflow',allow:['call','start','read','stop','readAllHistory','mount']},
  reviewer:{type:'bot',allow:['ask','send','read','stop','readAllHistory','mount']}, board:{type:'kanban',allow:['call','instances','invoke','mount']}}};
const minimal = {entries:{reviewer:{type:'bot',allow:['ask']}}};
const history = async (entryId,enabled) => {
  const state = await dependencies.snapshot();
  assert.equal(await dependencies.edit({action:'history',revision:state.revision,caller:state.callers[0].key,alias:'inventory',entryId,enabled},()=>true),true);
};
const version = JSON.parse(await readFile(new URL('../../core/package.json',import.meta.url),'utf8')).version;
const workflow = body => `const approval=steamharness.createUserInputNode({name:'review',title:'Review',params:[{name:'note',type:'string',required:true}]});
  const job=steamharness.defineProject({name:'checkStock',async run(input,context){${body}}});
  export const executor=steamharness.defineExecutor({projectType:'workflow',defaultEntrypoint:'lookup',entrypoints:[
    steamharness.defineEntrypoint({id:'lookup',title:'Check',workflow:job,params:[{name:'sku',flag:'--sku',type:'string',defaultValue:'A-17'}],
    createInput:({paramValues})=>({errCode:0,errMessage:'',sku:paramValues.sku})})]});`;
const bot = body=>`export const executor=steamharness.defineBot({engine:'llm',llm:{modelSource:'user-settings'},async prepareInput(input,context){${body}return input;}});`;
const checks = `const target=context.entries.project('inventory');
  const direct=await target.workflow('stock').call('lookup',{sku:'A-17'});
  const board=await target.kanban('board').call('lookup',{sku:'A-17'});
  const presented=await target.bot('reviewer').ask('present');
  await context.ui.present(presented);
  await context.ui.present(target.kanban('board'),{params:{sku:'A-17'}});
  const answer=await context.entries.project('limited').bot('reviewer').ask('review');
  if(direct.stock!==24||board.stock!==24||answer.text!=='verified reply')throw new Error('Invalid project response: '+JSON.stringify({direct,board,answer}));`;
try {
  workspace.prepare();
  for(const [item,provider] of [[caller,false],[first,true]]) {
    const dir=item.directory;
    await mkdir(path.join(dir,'node_modules/@steamharness'),{recursive:true});
    await symlink(path.resolve(import.meta.dirname,'../../core'),path.join(dir,'node_modules/steamharness'),'junction');
    await symlink(path.resolve(import.meta.dirname,'../../cli'),path.join(dir,'node_modules/@steamharness/cli'),'junction');
    await writeFile(path.join(dir,'package.json'),JSON.stringify({name:'project-host-fixture',type:'module',version:'0.1.0',devDependencies:{steamharness:version,'@steamharness/cli':version}}));
    const board = path.join(dir,'dist/steamharness/build/board');
    await mkdir(board,{recursive:true});
    await writeFile(path.join(board,'index.html'),`<html><head></head><body>Ready<script>
      window.steamHarnessKanban.methods.register({name:'selection',description:'Current selection',readOnly:true,inputSchema:{type:'object'}},()=> 'target-selection');
    </script></body></html>`);
    await item.save({defaultEntry:'stock',release:{build:[process.execPath,'-e','process.exit(0)']},entries:[{entryId:'stock',name:'Stock',root:'.',type:'workflow',entry:'index.ts'},
      {entryId:'reviewer',name:'Review',root:'.',type:'bot',entry:'bot.ts'},
      {entryId:'board',name:'Board',root:'.',type:'kanban',businessMethods:{lookup:{entryId:'stock',entrypointId:'lookup'}}}],
      ...(provider?{exports:contract,projectCard:{icon:'brain',iconBackgroundColor:'#532967'}}:{imports:{inventory:contract,limited:minimal}})});
    await writeFile(path.join(dir,'index.ts'),workflow(provider?`
      if(context.entries.caller?.projectId!=='${caller.projectId}')throw new Error('Invalid project caller');
      if(input.sku==='review')await steamharness.runNode(approval,input,context);
      if(input.sku==='slow')await new Promise(resolve=>setTimeout(resolve,6000));
      return {errCode:0,errMessage:'',stock:24};`:`${checks}
      return steamharness.createOutputPayload({items:[{id:'check',title:'Check',contentType:'text',content:'verified all targets'}]});`));
    await writeFile(path.join(dir,'bot.ts'),bot(provider?`if(context.entries.caller?.projectId!=='${caller.projectId}')throw new Error('Invalid caller');`:checks));
    if (released) {
      execFileSync(process.execPath,[path.resolve(import.meta.dirname,'../../cli/dist/index.js'),'release',dir,'--json'],{cwd:dir,stdio:['ignore','pipe','inherit']});
      item.directory = path.join(dir,'dist/steamharness/release/project');
      const move = record => record.uri === item.uri ? {...record,uri:pathToFileURL(item.directory).href} : record;
      workspace.updateHistory(old=>({recent:old.recent.map(move),imported:old.imported.map(move)}));
    }
  }
  assert.equal(await edit(first),true);
  const initial = await dependencies.snapshot();
  assert.equal(await dependencies.edit({action:'bind',alias:'limited',revision:initial.revision,caller:initial.callers[0].key,
    target:initial.providers.find(item=>item.directory===first.directory).key},()=>true),true);
  host = new ProjectExecutionHost(dependencies,launcher,async()=>true,controller.signal,manager.dispatchMountedBoard.bind(manager));
  const inspection = await launcher.inspect([caller.directory]);
  const source = inspection.projects.find(project=>project.entryId==='board');
  assert.ok(source,JSON.stringify({errors:inspection.errors,entries:inspection.projects.map(item=>item.entryId)}));
  const session = await launcher.start(source,'editor',controller.signal);
  assert.ok(session.dispatchProject);
  assert.equal(clients.size,1);
  browser=await chromium.launch({headless:true,executablePath:process.env.STEAMHARNESS_TEST_CHROMIUM});
  const page=await browser.newPage();
  page.setDefaultTimeout(25_000);
  const visit=async id=>{const url=new URL(session.ready.url);url.pathname=`/entries/${id}/`;await page.goto(url.href);};
  await visit('board');
  const api=fn=>page.frameLocator('#kanban-preview').locator('body').evaluate(fn);
  const instances=()=>api(async()=>window.steamHarnessKanban.entries.project('inventory').kanban('board').instances());
  assert.deepEqual(await instances(),[]);
  assert.equal(clients.size,1,'a page lookup must not start the provider');
  const provider=(await launcher.inspect([first.directory])).projects.find(project=>project.entryId==='board');
  const editor=await launcher.start(provider,'editor',controller.signal);
  const targetPage=await browser.newPage();
  await targetPage.goto(editor.ready.url);
  const until=async predicate=>{
    for(let i=0;i<80;i++) {const list=await instances();if(predicate(list))return list;await new Promise(resolve=>setTimeout(resolve,100));}
    throw new Error('Unexpected mounted board state');
  };
  const [mounted]=await until(list=>list.some(item=>item.methods.some(method=>method.name==='selection')));
  await api(async()=>{window.selectedBoard=(await window.steamHarnessKanban.entries.project('inventory').kanban('board').instances())[0];});
  const selection=()=>api(async()=>{
    try {return await window.steamHarnessKanban.entries.project('inventory').kanban('board').invoke(window.selectedBoard,'selection',{});}
    catch(error){return error.code;}
  });
  assert.ok(mounted.instanceId);
  assert.equal(await selection(),'target-selection');
  await targetPage.close();await editor.close();
  await until(list=>!list.length);
  assert.equal(await selection(),'KANBAN_METHOD_INSTANCE_UNAVAILABLE');
  assert.equal(clients.size,2,'an expired page must not be reopened');
  console.log('PASS page-only calls use an existing editor and reject closed instances');
  const values=await api(async()=>{
    const project=window.steamHarnessKanban.entries.project('inventory');
    window.target=project;
    const direct=await project.workflow('stock').call('lookup',{sku:'A-17'});
    const board=await project.kanban('board').call('lookup',{sku:'A-17'});
    const bot=await project.bot('reviewer').ask('hello');
    return [direct.stock,board.stock,bot.text,await project.kanban('board').instances()];
  });
  assert.deepEqual(values,[24,24,'verified reply',[]]);
  assert.deepEqual(await api(async()=>{
    const bot=window.steamHarnessKanban.entries.project('limited').bot('reviewer');
    const reply=await bot.ask('short question');
    try {await bot.list();}catch(error){return [reply.text,error.code];}
  }),['verified reply','PROJECT_CAPABILITY_DENIED']);
  assert.equal(await api(async()=>(await window.target.bot('reviewer').list()).length),1);
  assert.deepEqual(await api(async()=>{
    const bot=window.target.bot('reviewer');
    const chat=await bot.open({conversationId:(await bot.list())[0].conversationId});
    try {
      const receipt=await chat.send('named request',{requestId:'board-review-1'});
      const reply=await receipt.wait();
      const again=await chat.send('named request',{requestId:'board-review-1'});
      const reconnected=await bot.reconnect({conversationId:chat.conversationId,requestId:receipt.requestId});
      return [reply.text,again.requestId===receipt.requestId,(await reconnected.snapshot()).text];
    } finally {chat.dispose();}
  }),['verified reply',true,'verified reply']);
  console.log('PASS Kanban to all three targets with on-demand managed CLIs');
  const receipt = await api(async()=>{
    const flow=window.target.workflow('stock');
    const run=await flow.start('lookup',{sku:'review'},{requestId:'repeat'});
    const repeated=await flow.start('lookup',{sku:'review'},{requestId:'repeat'});
    const waiting=await run.wait();
    return {id:run.id,same:run.id===repeated.id,status:waiting.status,prompt:waiting.pendingInput?.requestId,count:(await flow.list()).total};
  });
  assert.equal(receipt.same,true);assert.equal(receipt.status,'waiting_for_input');assert.equal(receipt.count,1);
  await api(async()=>{
    const slot=name=>{const node=document.createElement('section');node.id=name;document.body.append(node);return node;};
    const chat=await window.target.bot('reviewer').open({conversationId:(await window.target.bot('reviewer').list())[0].conversationId});
    const flow=window.target.workflow('stock');
    window.previews=[
      await chat.mount(slot('chat'),{mode:'preview'}),
      await flow.mount(slot('run'),{mode:'preview',runId:(await flow.list()).runs[0].id}),
      await window.target.kanban('board').mount(slot('board'),{mode:'preview',params:{sku:'A-17'}}),chat];
  });
  const owner=page.frameLocator('#kanban-preview');
  await owner.frameLocator('#board iframe').getByText('Ready',{exact:true}).waitFor();
  await owner.frameLocator('#chat iframe').locator('.entry-content').filter({hasText:'verified reply'}).waitFor();
  const verifyIcon=async root=>assert.match(decodeURIComponent(await root.locator('.entry-title-icon').getAttribute('src')),/fill="#532967"/);
  await verifyIcon(owner.frameLocator('#chat iframe'));
  await owner.locator('#run iframe').scrollIntoViewIfNeeded();
  await owner.frameLocator('#run iframe').locator('.entry-badge[data-status=waiting_for_input]').waitFor();
  await verifyIcon(owner.frameLocator('#run iframe'));
  assert.equal(await owner.frameLocator('#run iframe').locator('input,textarea').count(),0);
  await api(async()=>{for (const view of window.previews) await view.dispose();});
  console.log('PASS scoped native previews, no delegated approval');
  const reviewer=await launcher.start(provider,'editor',controller.signal);
  try {
    const url=new URL(reviewer.ready.url);
    const response=await fetch(url.origin+'/entries/stock/api/message',{method:'POST',
      headers:{authorization:`Bearer ${url.hash.slice(9)}`,'content-type':'application/json'},
      body:JSON.stringify({type:'workflow-resume',id:receipt.id,requestId:receipt.prompt,values:{note:'Reviewed in the editor'}})});
    assert.equal(response.status,200,await response.text());
    assert.equal(await api(async()=>{
      const flow=window.target.workflow('stock');
      return (await (await flow.open((await flow.list()).runs[0].id)).wait()).status;
    }),'success');
  } finally {await reviewer.close();}
  assert.equal(await api(async()=>{const flow=window.target.workflow('stock');const run=await flow.start('lookup',{sku:'slow'});await run.stop();return (await run.snapshot()).status;}),'aborted');
  console.log('PASS saved start, replay, native confirmation, reconnect and stop');
  await visit('stock');
  await page.locator('#workflow-form[aria-busy=false]').waitFor();
  await page.locator('#run').click();
  await page.locator('#run-output').filter({hasText:'verified all targets'}).waitFor();
  await page.locator('.entry-body').filter({hasText:'verified reply'}).waitFor();
  await page.frameLocator('.entry-content iframe').getByText('Ready',{exact:true}).waitFor();
  await page.locator('#run-output .resource-card[data-card-id^="bot:"] .resource-target').click();
  await page.locator('.entry-pane .entry-restricted').filter({hasText:'verified reply'}).waitFor();
  await verifyIcon(page.locator('.entry-pane .entry-restricted'));
  await verifyIcon(page.locator('#run-output .resource-card[data-card-id^="bot:"]'));
  assert.equal(await page.locator('.entry-pane #message').count(),0);
  await page.locator('[data-action=close-entry]').click();
  console.log('PASS Workflow to all three targets');
  await visit('reviewer');
  await page.locator('#message').fill('verify');await page.locator('#message').press('Enter');
  await page.getByText('verified reply',{exact:true}).first().waitFor();
  await page.locator('.entry-body').filter({hasText:'verified reply'}).waitFor();
  await page.frameLocator('.entry-content iframe').getByText('Ready',{exact:true}).waitFor();
  console.log('PASS Bot to all three targets');
  await visit('board');
  await api(async()=>{
    window.before=window.steamHarnessKanban.entries.project('inventory');
    window.prior=(await window.before.workflow('stock').list()).runs[0].id;
  });
  assert.equal(await edit(),true);
  assert.equal(await api(async()=>{try{await window.steamHarnessKanban.entries.project('inventory').bot('reviewer').list();}catch(error){return error.code;}}),'PROJECT_DEPENDENCY_UNBOUND');
  assert.equal(await edit(first),true);
  assert.equal(await api(async()=>{try{await window.before.workflow('stock').open(window.prior);}catch(error){return error.code;}}),'PROJECT_BINDING_CHANGED');
  assert.deepEqual(await api(async()=>{
    const target=window.steamHarnessKanban.entries.project('inventory');
    return [(await target.workflow('stock').list()).total,(await target.bot('reviewer').list()).length];
  }),[0,0]);
  console.log('PASS live revocation, stale handles and isolated history',released?'release':'source');
  await history('stock',true);
  assert.deepEqual(await api(async()=>{
    const project=window.steamHarnessKanban.entries.project('inventory');
    const flow=project.workflow('stock');
    const {runs}=await flow.list();
    const other=await flow.open(runs[0].id);
    try{await other.stop();}catch(error){return [runs.length,error.code,(await project.bot('reviewer').list()).length];}
  }),[2,'PROJECT_HISTORY_DENIED',0]);
  await history('reviewer',true);
  assert.deepEqual(await api(async()=>{
    const bot=window.steamHarnessKanban.entries.project('inventory').bot('reviewer');
    const rows=await bot.list();
    const chat=await bot.open({conversationId:rows[0].conversationId});
    try {await chat.send('not allowed');} catch(error) {return [chat.snapshot().readOnly,chat.snapshot().draft,error.code];}
    finally {chat.dispose();}
  }),[true,'','PROJECT_HISTORY_DENIED']);
  await history('reviewer',false);
  await history('stock',false);
  assert.deepEqual(await api(async()=>{
    const target=window.steamHarnessKanban.entries.project('inventory');
    return [(await target.workflow('stock').list()).total,(await target.bot('reviewer').list()).length];
  }),[0,0]);
  console.log('PASS ask-only clients and separately authorized read-only history',released?'release':'source');
} finally {
  await browser?.close();controller.abort();
  await Promise.all([...clients].map(session=>session.close()));
  await manager.stop(AbortSignal.timeout(10000));
  await model.close();
  for(const dispose of cleanup)await dispose();
}
