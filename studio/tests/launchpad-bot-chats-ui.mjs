import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';
import inventory from '../config/capabilities.json' with { type: 'json' };

const kernel = fileURLToPath(new URL('../upstream/vscode/', import.meta.url));
const icons = fileURLToPath(new URL('../node_modules/@vscode/codicons/dist/codicon.css', import.meta.url));
const bundle = await build({ stdin: { resolveDir: kernel, contents: `
  import './src/vs/workbench/browser/media/studioLaunchpad.css';
  import './src/vs/workbench/browser/media/floatingPanels.css';
  import '${icons}';
  import { StudioLaunchpadView } from './src/vs/workbench/browser/studioLaunchpadView.ts';
  import { Emitter, Event } from './src/vs/base/common/event.ts';
  import { URI } from './src/vs/base/common/uri.ts';
  import { InMemoryStorageService } from './src/vs/platform/storage/common/storage.ts';
  import { CommandsRegistry, ICommandService } from './src/vs/platform/commands/common/commands.ts';
  import { IEditorGroupsService } from './src/vs/workbench/services/editor/common/editorGroupsService.ts';
  import { IEditorService } from './src/vs/workbench/services/editor/common/editorService.ts';
  const events=window.actions=[], first=crypto.randomUUID(), second=crypto.randomUUID(), third=crypto.randomUUID();
  const source={uri:'file:///source',name:'Research',path:'/source',projectType:'bot',projectId:crypto.randomUUID(),kind:'folder',distribution:'source',version:'1.0.0',lastOpened:10};
  source.entries=[{entryId:'main',name:'Research',type:'bot',primary:true},{entryId:'build',name:'Build',type:'workflow'}];
  const release={...source,uri:'file:///release',path:'/release',distribution:'release',lastOpened:1};
  const folder={...source,uri:'file:///review.code-workspace',name:'Reviewer',path:'/Documents/Project',kind:'workspace',managed:true,distribution:undefined,pinnedAt:100};
  const assistant={...source,uri:'file:///assistant',name:'Assistant',projectId:crypto.randomUUID(),builtin:true,entries:undefined};
  const state={recent:[source,release,folder],builtinProjects:[assistant],windows:[],platform:false,notices:[],notificationUnread:false,canCreate:false};
  const groups=[{key:'project',uris:[source.uri,release.uri],projectId:source.projectId,entryId:'main',sessions:[
    {id:second,title:'IM discussion',im:true,pinnedAt:Date.now(),updatedAt:Date.now()-120000},
    {id:first,title:'Review the proposal',updatedAt:Date.now(),status:'running',executingUri:release.uri},
    {id:crypto.randomUUID(),title:'Compare the proposal with the previous version',updatedAt:Date.now()-19*3600000}]},
    {key:'instance',uris:[folder.uri],projectId:source.projectId,entryId:'main',sessions:[{id:third,title:'Update documents',status:'waiting',updatedAt:1}]},
    {key:'assistant',uris:[assistant.uri],projectId:assistant.projectId,entryId:'main',sessions:[]}];
  const storage=new InMemoryStorageService();
  const requests=window.requests=[];
  const workflows=window.workflows=[],workflowRequests=window.workflowRequests=[],workflowPages=window.workflowPages=new Map();
  const boardPages=window.boardPages=new Map(),boardRequests=window.boardRequests=[];
  const commands={async executeCommand(id,owner,targets){
    if(id==='studio.internalListKanbanBoards'){
      boardRequests.push(targets);
      if(window.pauseNextBoards){
        window.pauseNextBoards=false;
        await new Promise(resolve=>{window.resumeBoards=resolve;});
      }
      if(window.failBoardList) throw Error('Board catalogue unavailable');
      const blocked=targets.filter(item=>window.blockedBoards?.includes(item.entryId));
      return {groups:targets.filter(item=>!blocked.includes(item)).map(({uri,projectId,entryId='main'})=>({key:uri+'#'+entryId,uris:[uri],projectId,entryId,sessions:[]})),blocked};
    }
    if(id==='studio.internalListBotChats'||id==='studio.internalListWorkflowRuns'){
    const workflow=id==='studio.internalListWorkflowRuns';
    (workflow?workflowRequests:requests).push(targets);
    if(window.failList===id) throw Error('List unavailable');
    const joined=structuredClone(workflow?workflows:groups).filter(group=>{
      group.uris=group.uris.filter(uri=>targets.some(target=>uri===target.uri&&(!target.entryId||target.entryId===group.entryId)));
      group.sessions=group.sessions.filter(chat=>!chat.executingUri||group.uris.includes(chat.executingUri));
      return group.uris.length;
    });
    return {groups:joined,blocked:[]};
  }}};
  const contextMenu={showContextMenu(menu){window.chatMenu=menu.getActions().filter(item=>item.label);}};
  window.runChatAction=action=>window.chatMenu.find(item=>item.id==='studio.botChat.'+action).run();
  const pages = window.pages = new Map();
  const parts=window.previewParts=[], disposable={dispose(){}};
  const groupsService={getGroups:()=>[{},...parts.map(part=>part.activeGroup)],createEmbeddedEditorPart(host,key,label,options){
    const changed=new Emitter();
    const group={editors:[],get isEmpty(){return !this.editors.length;},onDidActiveEditorChange:changed.event,onDidCloseEditor:changed.event,
      open(input){this.editors.push({...input,isDirty:()=>false});changed.fire();},close(){this.editors=[];changed.fire();}};
    const part={host,options,activeGroup:group,whenReady:Promise.resolve(),enforceSingleGroup:()=>disposable,enforcePartOptions:()=>disposable,
      layout(w,h){this.size=[w,h];},setVisible(visible){this.visible=visible;},dispose(){changed.dispose();parts.splice(parts.indexOf(part),1);}};
    parts.push(part);return part;
  }};
  const services=new Map([[IEditorGroupsService,groupsService],[IEditorService,{async openEditor(input,group){group.open(input);return {group};}}],
    [ICommandService,{async executeCommand(id,url,options){window.simpleBrowser=[id,url,options];groupsService.getGroups()[options.viewColumn-1].open({url});}}]]);
  window.previewChat=(request,kind='file',command='studio.internalBotChatPreview')=>CommandsRegistry.getCommand(command).handler({get:id=>services.get(id)},request,
    kind==='file'?{kind,uri:URI.file('/bot/demo.ts'),line:12,column:3}:{kind,url:'https://example.com/'});
  window.integratedPreview=async request=>{
    const registration=CommandsRegistry.registerCommand('workbench.action.browser.open',()=>{});
    try{return await previewChat(request,'browser');}finally{registration.dispose();}
  };
  window.failPage=uri=>CommandsRegistry.getCommand('studio.internalBotChatFailed').handler({},pages.get(uri).request,'failed');
  window.failWorkflowPage=uri=>CommandsRegistry.getCommand('studio.internalWorkflowFailed').handler({},workflowPages.get(uri).request,'failed');
  window.refreshChats=()=>view.refreshLibraryActivity();
  const botChats={storage,localUri:p=>p.uri, workspace:(p,entry,id)=>events.push(['workspace',p.uri,entry,id]),
    keys:{createScoped(){return {dispose(){}};}},webviews:{createWebviewElement({providedViewType}){
      const emitter=new Emitter(); let id, uri;
      if(providedViewType==='studio.launchpadKanban'){
        return {setContextKeyService(){},onFatalError:Event.None,onDidDispose:Event.None,onMessage:emitter.event,
          mountTo(surface){const input=JSON.parse(this.state);uri=input.uri+'#'+input.entryId;events.push(['boardMount',uri,input.conversationId]);
            boardPages.set(uri,{request:input.request,surface});surface.dataset.board=uri;
            queueMicrotask(()=>emitter.fire({message:{type:'workflow-frame-ready'}}));},
          postMessage(){throw Error('Unexpected history request to a board');},
          dispose(){emitter.dispose();boardPages.delete(uri);}};
      }
      if(providedViewType==='studio.launchpadWorkflow'){
        const report=flushed=>emitter.fire({message:{type:'workflow-workbench',id,flushed,busy:uri===window.busyWorkflow}});
        return {setContextKeyService(){},onFatalError:Event.None,onDidDispose:Event.None,onMessage:emitter.event,
          mountTo(surface){const input=JSON.parse(this.state);uri=input.uri;events.push(['workflowMount',uri,input.entryId,input.conversationId]);
            workflowPages.set(uri,{request:input.request,surface,ready:report});if(uri!==window.delayWorkflow)queueMicrotask(()=>report());},
          postMessage({workflowRun:r}){events.push(['run',r.action,r.id,r.pinned]);if(r.action==='open')id=r.id;
            if(r.action==='pin')workflows.flatMap(g=>g.sessions).find(run=>run.id===r.id).pinnedAt=r.pinned?Date.now():0;
            queueMicrotask(()=>report(r.requestId));},
          dispose(){emitter.dispose();workflowPages.delete(uri);}};
      }
      return {setContextKeyService(){}, onFatalError:Event.None,onDidDispose:Event.None,onMessage:emitter.event,
        mountTo(surface){ const input=JSON.parse(this.state);events.push(['mount',input.uri,!!input.create,input.conversationId]);id=input.conversationId||crypto.randomUUID();
          uri=input.uri;surface.dataset.uri=uri;
          const ready=()=>emitter.fire({message:{type:'workflow-bot-chat',id,busy:uri===window.busyBot}});
          pages.set(uri,{ready, request:input.request,surface});
          if(uri!==window.delayPage)queueMicrotask(ready); },
        postMessage({botChat:b}){events.push([b.action,b.id,b.pinned]);if(b.action==='open')id=b.id;
          if(b.action==='flush' && uri===window.unsaved){
            window.finishSave=()=>emitter.fire({message:{type:'workflow-bot-chat',id,flushed:b.requestId}});return;
          }
          if(b.action==='pin')groups.flatMap(g=>g.sessions).find(chat=>chat.id===b.id).pinnedAt=b.pinned?Date.now():0;
          if(b.action==='new')id=crypto.randomUUID();queueMicrotask(()=>emitter.fire({message:{type:'workflow-bot-chat',id,flushed:b.requestId,busy:uri===window.busyBot}}));},
        dispose(){emitter.dispose();pages.delete(uri);events.push(['dispose',uri]);}};}},views:{async resolve(viewType,page,token){
          const input=JSON.parse(page.webview.state);
          const entry=viewType==='studio.launchpadKanban'?boardPages.get(input.uri+'#'+input.entryId):(viewType==='studio.launchpadWorkflow'?workflowPages:pages).get(input.uri);entry.token=token;entry.visible=true;
          page.onDidChangeVisibility(visible=>entry.visible=visible);
        }}};
  const quickInput={createQuickPick(){
    const accept=new Emitter(), hide=new Emitter();
    return {items:[],selectedItems:[],onDidChangeValue:Event.None,onDidAccept:accept.event,onDidHide:hide.event,
      show(){window.botPick=this;}, hide(){hide.fire();}, dispose(){window.botPick=undefined;accept.dispose();hide.dispose();},
      choose(item){this.selectedItems=[item];accept.fire();}};
  }};
  const view=new StudioLaunchpadView(document.documentElement.lang,{botChats, contextMenu, hoverService:{setupDelayedHover:()=>({dispose(){}})}}, quickInput, commands, {warn:msg=>events.push(['warn',msg])});
  window.pinFromBot=(id,pinned)=>{groups.flatMap(g=>g.sessions).find(chat=>chat.id===id).pinnedAt=pinned?Date.now():0;view.refreshLibraryActivity();};
  window.runningId=first;
  document.body.append(view.element);
  view.update(document.documentElement.lang==='en'?{...state,recent:[],builtinProjects:[]}:state);
  window.loadLibrary=()=>view.update(state);
  window.changeOwner=()=>view.update({...state,account:{workspaceOwner:'next'}});
  window.resetOwner=()=>{for(const g of groups)g.sessions=[];view.update(state);};
  window.libraryDetail=(uri=folder.uri)=>view.select('library',uri);
  window.kanbanFixture=()=>{
    const builtin={...assistant,uri:'file:///builtin-board',projectType:'kanban',name:'Builtin board',entries:[{type:'kanban',entryId:'main',name:'Dashboard'}]};
    const mixed={...source,entries:[...source.entries,...['overview','tasks'].map(entryId=>({type:'kanban',entryId,name:entryId})),{type:'kanban',entryId:'offline',name:'Disabled',available:false}]};
    const board={...builtin,builtin:false,uri:'file:///board',name:'Standalone',entries:undefined,projectId:crypto.randomUUID()};
    const catalogue={...state,recent:[mixed,board,folder,...['missing','remote','previewOnly','managed'].map(flag=>({...board,uri:board.uri+flag,[flag]:true}))],builtinProjects:[assistant,builtin]};
    window.boardOwner=owner=>view.update({...catalogue,account:{workspaceOwner:owner}});
    view.update(catalogue);
    view.select('kanban');
  };
  window.workflowFixture=()=>{
    const flow={...source,uri:'file:///flow',projectId:crypto.randomUUID(),name:'Publish reports',projectType:'workflow',entries:undefined};
    const builtin={...flow,uri:'file:///builtin-flow',projectId:crypto.randomUUID(),name:'Builtin workflow',builtin:true};
    const runs=['running','success','aborted','timed_out','interrupted','failed','waiting'].map((status,i)=>({
      id:crypto.randomUUID(),title:'Build '+i,status,updatedAt:Date.now()-i*60000,pinnedAt:0}));
    runs[0].executingUri=source.uri;runs[6].pinnedAt=42;
    workflows.push({key:'build',uris:[source.uri,release.uri],projectId:source.projectId,entryId:'build',sessions:runs},
      ...[flow,builtin].map(p=>({key:p.uri,uris:[p.uri],projectId:p.projectId,entryId:'main',sessions:[]})));
    view.update({...state,recent:[source,release,folder,flow,...['missing','remote','previewOnly'].map(flag=>({...flow,uri:flow.uri+flag,[flag]:true})),
      {...flow,uri:'file:///disabled',entries:[{type:'workflow',entryId:'locked',name:'Disabled',available:false}]}],builtinProjects:[assistant,builtin]});
    view.select('workflows');
  };
  window.multiProject=()=>{
    const multi={...source,uri:'file:///multi',name:'Team',projectId:crypto.randomUUID(),entries:['alpha','beta'].map(entryId=>({type:'bot',entryId,name:'Agent'}))};
    for(const {entryId} of multi.entries)groups.push({key:entryId,uris:[multi.uri],projectId:multi.projectId,entryId,sessions:[]});
    view.update({...state,recent:[multi]});libraryDetail(multi.uri);
  };
  window.joinCopies=uris=>{for(const uri of uris){libraryDetail(uri);document.querySelector('[data-key^="workbench:'+uri+':bot:"]').click();}};
  window.extraChats=enabled=>{
    groups[0].sessions=groups[0].sessions.slice(0,3);
    if(enabled)for(let i=0;i<8;i++)groups[0].sessions.push({id:crypto.randomUUID(),title:'Older '+i,updatedAt:10-i});
    view.refreshLibraryActivity();
  };
  window.addCopy=()=>{const other={...source,uri:'file:///team/other',path:'/team/other',projectId:crypto.randomUUID()};
    groups.push({key:'other',uris:[other.uri],projectId:other.projectId,entryId:'main',sessions:[]});view.update({...state,recent:[...state.recent,other]});};
  window.addBots=()=>{
    const bots=Array.from({length:6},(_,i)=>({...source,name:'Bot '+i,uri:'file:///bot'+i,path:'/bot'+i,projectId:crypto.randomUUID()}));
    for(const bot of bots)groups.push({key:bot.uri,uris:[bot.uri],projectId:bot.projectId,entryId:'main',sessions:[]});
    view.update({...state,recent:[...state.recent,...bots]});
    joinCopies([...bots.map(bot=>bot.uri),release.uri]);
  };
  window.removeBot=uri=>{groups.splice(groups.findIndex(g=>g.key===uri),1);view.refreshLibraryActivity();};
  window.stopChat=()=>{view.dispose();storage.dispose();};
` }, tsconfig: `${kernel}src/tsconfig.json`, bundle: true, write: false, platform: 'browser', format: 'iife', outdir: 'unused', loader: { '.ttf': 'dataurl', '.woff2': 'dataurl' } });
const browser = await chromium.launch({ headless: true, executablePath: process.env.STUDIO_START_TEST_BROWSER_PATH });
try {
  for (const lang of ['zh-cn', 'en']) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 780 } });
    page.setDefaultTimeout(4000);
    const errors = [];
    page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
    await page.route('http://localhost/**', route => route.fulfill({ contentType: 'text/html', body: `<!DOCTYPE html><html lang="${lang}"><body class="monaco-workbench studio-launchpad-window ${lang === 'en' ? 'floating-panels' : ''}"></body></html>` }));
    await page.goto('http://localhost/');
    await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith('.css')).text });
    await page.addStyleTag({ content: `body{--vscode-foreground:#303030;--vscode-descriptionForeground:#6c7075;--vscode-editor-background:white;--vscode-sideBar-background:#f7f8fb;--vscode-textLink-foreground:#006bca;--vscode-charts-green:#1a914c;--vscode-editorWarning-foreground:#bc7317}` });
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith('.js')).text });
    assert.equal(await page.locator('[role=tab]').last().getAttribute('data-tab'), 'kanban');
    assert.equal(await page.locator('#lp-tab-workflows + #lp-tab-kanban').textContent(),lang==='zh-cn'?'Kanban 工作台':'Kanban Workbench');
    assert.equal(await page.locator('#lp-tab-chats + #lp-tab-workflows').textContent(),lang==='zh-cn'?'Workflow 工作台':'Workflow Workbench');
    const botPanel=page.locator('#lp-page-chats');
    const library = page.locator('#lp-page-library');
    const workbenchAction = (uri, type, entryId = '') => library.locator(`.lp-detail-entries li [data-key="workbench:${uri}:${type}:${entryId}"]`);
    const joinBot = lang === 'zh-cn' ? '加入 Bot 工作台' : 'Add to Bot Workbench';
    const openBot = lang === 'zh-cn' ? '打开对话' : 'Open chat';
    const checkNavigation = async () => {
      const inset = await page.locator('.lp-navigation').evaluate(nav =>
        nav.getBoundingClientRect().right - parseFloat(getComputedStyle(nav).paddingRight) - nav.querySelector('#lp-tab-kanban').getBoundingClientRect().right);
      assert.equal(await page.locator('#lp-tab-chats').textContent(), lang === 'zh-cn' ? 'Bot 工作台' : 'Bot Workbench');
      assert.ok(Math.abs(inset) < 1, 'Kanban Workbench is flush with the right edge of the navigation content');
      assert.equal(await page.locator('.lp-navigation button:not([role=tab]), .lp-chat-divider, .lp-chats [role=separator]').count(), 0);
    };
    const railLayout = panel => page.locator(`#lp-page-${panel} > aside`).evaluate(rail => {
      const style = getComputedStyle(rail);
      const bounds = node => { const {x,y,width,height} = node.getBoundingClientRect(); return [x,y,width,height]; };
      return { rail:bounds(rail), field:bounds(rail.querySelector('.lp-search-field')), border:style.borderInlineEnd, background:style.backgroundColor };
    });
    await page.locator('#lp-tab-library').click();
    await checkNavigation();
    const libraryLayout = await railLayout('library');
    await page.locator('#lp-tab-chats').click();
    const empty = botPanel.locator('.lp-chat-placeholder .lp-chat-choices');
    await empty.waitFor();
    if (lang === 'en') {
      await empty.getByText('No available Bots').waitFor();
      assert.equal(await page.evaluate(() => actions.length), 0);
      await page.evaluate(() => loadLibrary());
    }
    const rail = botPanel.locator('.lp-chat-rail'), list = rail.locator('.lp-index-projects');
    const history = rail.locator('.lp-chat-history'), pins = rail.locator('.lp-index-pinned-chats');
    const pinRows = pins.locator('.lp-chat-row');
    const menuLabels = () => page.evaluate(() => window.chatMenu.map(item => item.label));
    const variant = uri => list.locator('.lp-index-row[data-uri="file:///' + uri + '"]');
    const current = () => rail.locator('.lp-index-line:has(> .lp-chat-history) > .lp-index-row');
    const query = rail.locator('input');
    assert.equal(inventory.launchpadBotChats.manualMembership,true);
    assert.ok(inventory.launchpadBotChats.inlinePicker && inventory.launchpadBotChats.includeBuiltinsByDefault);
    await page.evaluate(() => refreshChats());
    const builtin = rail.locator('.lp-index-builtin .lp-index-row');
    await builtin.waitFor();
    assert.equal(await rail.locator('.lp-index-row,.lp-chat-link').count(),1);
    assert.deepEqual(await page.evaluate(() => [actions.length, requests.at(-1).map(t=>t.uri)]),[0,['file:///assistant']], 'only built-ins default to joined');
    assert.equal(await empty.locator('.lp-chat-join').count(),3);
    if (lang==='zh-cn' && process.env.STUDIO_BOT_PICKER_SCREENSHOT) await page.screenshot({path:process.env.STUDIO_BOT_PICKER_SCREENSHOT});
    await builtin.click({button:'right'});
    await page.evaluate(() => runChatAction('removeBot'));
    await builtin.waitFor({state:'detached'});
    await page.evaluate(() => { changeOwner(); loadLibrary(); refreshChats(); });
    await empty.locator('.lp-index-row').filter({hasText:'Assistant'}).locator('.lp-chat-join').waitFor();
    assert.equal(await builtin.count(),0, 'removing a built-in survives account restoration');
    await empty.locator('.lp-index-row').filter({hasText:/发行包|Release package/}).click();
    await page.locator('#lp-tab-chats[aria-selected=true]').waitFor();
    await variant('release').waitFor();
    assert.deepEqual(await page.evaluate(() => requests.at(-1).map(({uri,entryId})=>[uri,entryId])),[['file:///release','main']]);
    assert.equal(await rail.locator('.lp-index-pinned,.lp-index-builtin,.lp-variants-toggle').count(),0,'other editions, removed built-ins and library pins stay out');
    assert.ok(inventory.launchpadBotChats.commandCenterPicker);
    const addBot = rail.locator('.lp-chat-actions .lp-chat-add');
    assert.equal(await addBot.textContent(),'');
    assert.equal(await addBot.getAttribute('title'),lang==='zh-cn'?'添加 Bot':'Add Bot');
    assert.equal(await addBot.locator('.codicon-add').count(),1);
    await addBot.click();
    assert.equal(await page.locator('dialog[open]').count(),0);
    assert.equal(await addBot.getAttribute('aria-expanded'),'true');
    assert.deepEqual(await page.evaluate(()=>botPick.items.map(item=>item.label)),['Research','Reviewer','Assistant']);
    await page.evaluate(()=>botPick.hide());
    assert.equal(await addBot.getAttribute('aria-expanded'),'false');
    assert.equal(await page.evaluate(() => actions.length),1,'cancelling the picker does not reload the live chat');
    await page.evaluate(() => extraChats(true));
    const expand = history.locator('.lp-chat-more');
    await expand.waitFor();
    assert.equal(await history.locator('.lp-chat-row').count(),inventory.launchpadBotChats.visibleConversations);
    assert.equal(await expand.textContent(),lang==='zh-cn'?'查看更多':'Show more');
    await expand.click();
    assert.equal(await history.locator('.lp-chat-row').count(),11);
    assert.equal(await expand.getAttribute('aria-expanded'),'true');
    await expand.click();
    assert.equal(await history.locator('.lp-chat-row').count(),5);
    await query.fill('Older 7');
    assert.equal(await history.locator('.lp-chat-row').count(),1,'search covers all conversations');
    await query.fill('');
    await page.evaluate(() => extraChats(false));
    await expand.waitFor({state:'detached'});
    await page.evaluate(() => joinCopies(['file:///source','file:///assistant','file:///review.code-workspace','file:///release']));
    await list.locator('.lp-variants-toggle').waitFor();
    assert.equal(await page.locator('.lp-chat-head, .lp-chat-body select').count(), 0);
    assert.equal(await page.locator('.lp-chat-body textarea, .lp-chat-composer, .lp-chat-choose, .lp-chat-new').count(), 0);
    await rail.locator('.lp-chat-link[aria-current=true]').filter({hasText:'Review the proposal'}).waitFor();
    await checkNavigation();
    assert.deepEqual(await railLayout('chats'), libraryLayout);
    assert.equal(await current().getAttribute('data-uri'), 'file:///release', 'the most recently updated chat is opened in its running copy, ahead of an older pinned item');
    assert.deepEqual(await page.evaluate(() => actions[0].slice(0,3)), ['mount','file:///release',false]);
    assert.equal(await rail.locator('.lp-index-builtin .lp-section-toggle').getAttribute('aria-expanded'), 'true');
    assert.equal(await list.locator('.lp-variants-toggle .lp-project-name').textContent(), 'Research');
    const timed = history.locator('.lp-chat-row').filter({hasText:'Compare the proposal'});
    const link = timed.locator('.lp-chat-link'), more = timed.locator('.lp-tool');
    const appearance = () => timed.evaluate(row => {
      const time = row.querySelector('time'), action = row.querySelector('.lp-tool');
      return [getComputedStyle(time).opacity, getComputedStyle(action).opacity, getComputedStyle(action).pointerEvents];
    });
    await query.hover();
    const titleBounds = await timed.locator('.lp-chat-text').boundingBox();
    const rowBounds = await timed.boundingBox(), timeBounds = await timed.locator('time').boundingBox();
    assert.ok(rowBounds.x + rowBounds.width - timeBounds.x - timeBounds.width <= 8, 'time ends at the row padding');
    assert.deepEqual(await appearance(), ['1', '0', 'none']);
    await link.hover();
    assert.deepEqual(await appearance(), ['0', '1', 'auto']);
    assert.deepEqual(await timed.locator('.lp-chat-text').boundingBox(), titleBounds);
    const actionBounds = await more.boundingBox();
    assert.ok(actionBounds.x < timeBounds.x + timeBounds.width && actionBounds.x >= titleBounds.x + titleBounds.width);
    await more.click();
    const expected = lang === 'zh-cn' ? ['重命名','置顶','导出对话','删除对话'] : ['Rename','Pin to top','Export conversation','Delete conversation'];
    assert.deepEqual(await menuLabels(), expected);
    await query.hover();
    await link.focus(); await page.keyboard.press('Tab');
    assert.equal(await more.evaluate(el => document.activeElement === el), true);
    assert.deepEqual(await appearance(), ['0', '1', 'auto']);
    await query.focus();
    assert.deepEqual(await appearance(), ['1', '0', 'none']);
    const readOnlyTime = history.locator('.lp-chat-row').filter({hasText:'IM discussion'}).locator('time');
    await readOnlyTime.hover();
    assert.equal(await readOnlyTime.evaluate(el => getComputedStyle(el).opacity), '1');
    await readOnlyTime.click({button:'right'});
    assert.deepEqual(await menuLabels(), [expected[2]]);
    assert.equal(await pinRows.count(), 1, 'copies with one history share a single pinned shortcut');
    assert.equal(await pins.getAttribute('aria-label'), lang === 'zh-cn' ? '已固定对话' : 'Pinned conversations');
    assert.equal(await rail.locator('.lp-index-pinned-chats + .lp-index-pinned').count(), 1);
    await link.click({button:'right'});
    assert.deepEqual(await menuLabels(), expected);
    assert.equal(await page.evaluate(() => actions.length), 1, 'showing the menu does not navigate');
    await page.evaluate(() => runChatAction('pin'));
    const shortcut = pinRows.filter({hasText:'Compare the proposal'});
    await shortcut.waitFor();
    assert.equal(await pinRows.count(), 2);
    assert.equal(await pinRows.first().locator('small').textContent(), 'Research');
    assert.equal(await link.locator('.codicon-pinned').count(), 1);
    assert.equal(await history.locator('[aria-current=true]').textContent(), 'Review the proposal');
    assert.equal(await page.evaluate(() => actions.at(-1)[2]), true);
    if (process.env.STUDIO_PIN_TEST_SCREENSHOT && lang === 'zh-cn') { await rail.screenshot({path:process.env.STUDIO_PIN_TEST_SCREENSHOT}); }
    await shortcut.locator('.lp-chat-link').press('Shift+F10');
    assert.equal((await menuLabels())[1], lang === 'zh-cn' ? '取消置顶' : 'Unpin');
    await page.evaluate(() => runChatAction('pin'));
    await shortcut.waitFor({state:'detached'});
    assert.equal(await link.locator('.codicon-pinned').count(), 0);
    assert.equal(await page.evaluate(() => actions.at(-1)[2]), false);
    await query.fill('Update documents');
    assert.equal(await rail.locator('.lp-chat-link').count(), 0, 'search must not reveal another Bot’s history');
    await query.fill('');
    await list.locator('.lp-variants-toggle').click();
    await list.locator('.lp-variants-toggle').click();
    assert.deepEqual(await list.locator('.lp-index-children .lp-index-row').evaluateAll(rows => rows.map(r => r.dataset.uri)), ['file:///source','file:///release']);
    assert.equal(await variant('release').locator('.lp-index-dot-running').count(), 1);
    assert.equal(await variant('source').locator('.lp-index-dot-running').count(), 0);
    assert.equal(await page.evaluate(() => actions.filter(a=>a[0]==='mount').length), 1, 'expanding a group does not start another Bot');
    await page.evaluate(() => { window.original = pages.get('file:///release'); original.surface.dataset.draft='pending draft'; });
    assert.equal(await page.evaluate(() => previewChat('not-a-page')), undefined);
    assert.equal(await page.locator('.lp-chat-editors').count(), 0, 'no editor surface until a foreground preview request');
    assert.equal(await page.evaluate(() => previewChat(original.request)), 2);
    const tools = page.locator('.lp-chat-editors:visible');
    await tools.waitFor();
    assert.equal(await tools.getAttribute('aria-label'), lang === 'zh-cn' ? '对话预览' : 'Chat preview');
    assert.deepEqual(await page.evaluate(() => [previewParts[0].options.persist,previewParts[0].activeGroup.editors[0].options.selection]),
      [false,{startLineNumber:12,startColumn:3}]);
    const initial = await tools.boundingBox();
    const body = botPanel.locator('.lp-chat-body');
    const chatRect = await body.boundingBox();
    assert.ok(initial.width > 300 && initial.x >= chatRect.x + chatRect.width);
    await page.mouse.move(initial.x-2,initial.y+40); await page.mouse.down();
    await page.mouse.move(initial.x-82,initial.y+40,{steps:5}); await page.mouse.up();
    assert.ok((await tools.boundingBox()).width > initial.width+70);
    assert.deepEqual(await railLayout('chats'),libraryLayout);
    await page.locator('.lp-chat-tools:visible > .monaco-sash').dblclick();
    assert.equal((await tools.boundingBox()).width,initial.width);
    await page.evaluate(() => integratedPreview(original.request));
    assert.equal(await page.evaluate(() => previewParts[0].activeGroup.editors[1].options.viewState.url),'https://example.com/');
    await variant('source').click();
    assert.equal(await tools.count(),0);
    assert.equal(await page.evaluate(() => previewChat(original.request)),undefined,'parked pages cannot target the current Bot');
    assert.equal(await page.evaluate(() => previewChat(pages.get('file:///source').request,'browser')),3);
    await tools.waitFor();
    assert.deepEqual(await page.evaluate(() => simpleBrowser),['simpleBrowser.show','https://example.com/',{forceNew:true,viewColumn:3}]);
    await page.evaluate(() => previewParts[1].activeGroup.close());
    await tools.waitFor({state:'hidden'});
    assert.equal((await body.boundingBox()).width,1280-chatRect.x);
    assert.deepEqual(await page.evaluate(() => [original.token.isCancellationRequested, original.visible, original.surface.isConnected, original.surface.inert]),
      [false, false, true, true], 'switching away hides the live page without detaching its webview or cancelling the host');
    await page.evaluate(() => { original.surface.dataset.chunk='next'; original.ready(); });
    assert.equal(await current().getAttribute('data-uri'), 'file:///source');
    assert.equal(await history.locator('.lp-chat-link').count(), 3);
    assert.deepEqual(await page.evaluate(() => actions.at(-1).slice(0,3)), ['mount','file:///source',false]);
    assert.equal(await history.locator('.lp-chat-link[aria-current=true]').getAttribute('title'), 'IM discussion');
    assert.equal(await botPanel.locator('.lp-chat-placeholder').isVisible(), false);
    await link.click();
    await history.locator('[aria-current=true]').filter({hasText:'Compare the proposal'}).waitFor();
    await variant('source').click();
    assert.equal(await page.evaluate(() => actions.filter(a => a[0] === 'mount').length), 2, 'reselecting the Bot keeps the native page');
    await variant('release').click();
    await tools.waitFor();
    assert.equal(await page.evaluate(() => previewParts[0].activeGroup.editors.length),2);
    assert.deepEqual(await page.evaluate(() => [pages.get('file:///release')===original,original.visible,original.surface.dataset.draft,original.surface.dataset.chunk]),
      [true,true,'pending draft','next']);
    assert.equal(await page.locator('.lp-chat-surface:not([inert])').count(), 1);
    assert.equal(await current().getAttribute('data-uri'), 'file:///release');
    assert.equal(await rail.locator('.lp-chat-history').count(), 1);
    assert.equal(await rail.locator('.lp-chat-link[aria-current=true]').textContent(), 'Review the proposal');
    assert.equal(await page.locator('.lp-chat-body textarea, .lp-chat-composer, .lp-chat-choose').count(), 0);
    assert.equal(await rail.locator('.lp-chat-new').count(), 0);
    await variant('source').click();
    assert.equal(await link.getAttribute('aria-current'), 'true', 'returning to a Bot restores its last selected conversation');
    await page.evaluate(() => pinFromBot(runningId, true));
    await pins.getByText('Review the proposal', {exact:true}).click();
    assert.equal(await current().getAttribute('data-uri'), 'file:///release');
    await page.evaluate(() => pinFromBot(runningId, false));
    await pins.getByText('Review the proposal', {exact:true}).waitFor({state:'detached'});
    await botPanel.locator('.lp-chat-workspace').click();
    assert.equal(await page.evaluate(() => actions.at(-1)[1]), 'file:///release');
    await page.locator('#lp-tab-library').click();
    assert.equal(await tools.count(),0);
    await page.setViewportSize({width: 900, height: 680});
    const compactLayout = await railLayout('library');
    await page.locator('#lp-tab-chats').click();
    assert.deepEqual(await railLayout('chats'), compactLayout);
    const compactChat = await body.boundingBox();
    assert.ok((await tools.boundingBox()).y >= compactChat.y + compactChat.height - 1);
    await page.setViewportSize({width: 1280, height: 780});
    assert.equal(await page.evaluate(() => actions.filter(a => a[0] === 'mount').length), 2, 'each copy mounts only once across Bot and tab switches');
    assert.equal(await page.evaluate(() => actions.filter(a=>a[0]==='dispose').length), 0);
    await query.fill('IM discussion');
    assert.equal(await history.locator('.lp-chat-link').count(), 1);
    assert.equal(await page.locator('.lp-chat-history .lp-chat-link + button').count(), 0);
    await query.fill('');
    await rail.locator('.lp-index-pinned .lp-index-row').click();
    assert.equal(await history.locator('.lp-chat-link').count(), 1);
    assert.equal(await current().getAttribute('data-uri'), 'file:///review.code-workspace');
    await page.evaluate(() => libraryDetail());
    const reviewer = workbenchAction('file:///review.code-workspace', 'bot', 'main');
    assert.equal(await reviewer.textContent(), openBot);
    await reviewer.click();
    await page.locator('#lp-tab-chats[aria-selected=true]').waitFor();
    await rail.locator('.lp-chat-link[aria-current=true]').filter({hasText:'Update documents'}).waitFor();
    await page.addStyleTag({ content: `body{--vscode-foreground:#e2e2e2;--vscode-descriptionForeground:#b0b0b0;--vscode-sideBar-background:#222;--vscode-editor-background:#191919}` });
    assert.equal(await rail.locator('.lp-chat-link[aria-current=true]').count(), 1);
    await page.evaluate(() => addCopy());
    await page.evaluate(() => refreshChats());
    assert.equal(await variant('team/other').count(),0);
    await addBot.click();
    await page.evaluate(()=>botPick.choose(botPick.items.find(item=>item.description.includes('/team/other'))));
    await page.locator('#lp-tab-chats[aria-selected=true]').waitFor();
    await variant('team/other').waitFor();
    assert.equal(await variant('team/other').locator('.lp-variant-location').textContent(), 'other');
    await variant('team/other').click();
    assert.equal(await history.locator('.lp-chat-link').count(), 0);
    assert.deepEqual(await page.evaluate(() => actions.at(-1).slice(0,3)), ['mount','file:///team/other',false], 'a fresh Bot supplies its own initial conversation');
    assert.equal(await botPanel.locator('.lp-chat-placeholder').isVisible(), false);
    await variant('review.code-workspace').click();
    await variant('team/other').click({button:'right'});
    assert.deepEqual(await menuLabels(), [lang==='zh-cn'?'从 Bot 工作台移除':'Remove from Bot Workbench']);
    await page.evaluate(()=>{window.busyBot='file:///team/other';return runChatAction('removeBot');});
    assert.equal(await page.evaluate(()=>pages.has('file:///team/other') && actions.at(-1)[0]==='warn'),true,'Bot started running during flush; do not dispose its frame');
    await page.evaluate(()=>{window.busyBot=undefined;pages.get('file:///team/other').ready();});
    await variant('team/other').click({button:'right'});
    await page.evaluate(() => runChatAction('removeBot'));
    await variant('team/other').waitFor({state:'detached'});
    await page.setViewportSize({width: 520, height: 680});
    await variant('review.code-workspace').click();
    await checkNavigation();
    await rail.locator('.lp-chat-link[aria-current=true]').waitFor();
    await body.waitFor();
    await variant('release').click();
    await rail.locator('.lp-chat-link[aria-current=true]').filter({hasText:'Review the proposal'}).waitFor();
    assert.equal(await body.isVisible(), true);
    await page.evaluate(() => { failPage('file:///source'); addBots(); window.delayPage='file:///bot0'; });
    assert.equal(await botPanel.locator('.lp-chat-placeholder').isVisible(), false, 'a background failure cannot replace the active page');
    await variant('bot0').click();
    await botPanel.locator('.lp-chat-placeholder').waitFor();
    await variant('release').click();
    assert.equal(await botPanel.locator('.lp-chat-placeholder').isVisible(), false);
    await variant('bot0').click();
    await page.evaluate(() => { pages.get('file:///bot0').ready(); window.unsaved='file:///bot0'; window.delayPage='file:///bot1'; });
    assert.equal(await page.evaluate(() => actions.filter(a=>a[0]==='mount'&&a[1]==='file:///bot0').length), 1, 're-enter reuses an in-flight load');
    for (let i=1;i<=5;i++) await variant('bot'+i).click();
    await page.evaluate(() => refreshChats());
    await page.waitForFunction(() => !pages.has('file:///bot1'));
    assert.deepEqual(await page.evaluate(() => [...pages.keys()].sort()),
      ['file:///bot0','file:///bot2','file:///bot3','file:///bot4','file:///bot5','file:///release','file:///review.code-workspace'],
      'old idle and stalled loading pages retire; running, waiting, unflushed and foreground pages stay alive');
    await page.evaluate(() => finishSave());
    await page.waitForFunction(() => !pages.has('file:///bot0'));
    await page.evaluate(() => removeBot('file:///bot2'));
    await page.waitForFunction(() => !pages.has('file:///bot2'));
    await variant('release').click();
    assert.equal(await page.evaluate(() => pages.get('file:///release')===original), true);
    await link.click({button:'right'});
    await page.evaluate(() => changeOwner());
    assert.equal(await page.locator('.lp-chat-editors').count(),0);
    assert.equal(await page.evaluate(() => previewChat(original.request)),undefined);
    await empty.waitFor();
    await builtin.waitFor();
    assert.equal(await rail.locator('.lp-index-projects .lp-index-row').count(),0);
    assert.deepEqual(await page.evaluate(() => [pages.size,original.token.isCancellationRequested]),[0,true]);
    await page.evaluate(() => loadLibrary());
    await history.locator('.lp-chat-link[aria-current=true]').filter({hasText:'Review the proposal'}).waitFor();
    assert.deepEqual(await page.evaluate(() => [pages.size,original.token.isCancellationRequested,original.surface.isConnected]),[1,true,false]);
    const beforeStaleAction = await page.evaluate(() => actions.length);
    await page.evaluate(() => runChatAction('pin'));
    assert.equal(await page.evaluate(() => actions.length), beforeStaleAction, 'the previous account’s menu cannot affect the next account');
    await page.evaluate(() => { changeOwner(); resetOwner(); });
    await page.setViewportSize({width: 1280, height:780});
    await empty.waitFor();
    assert.equal(await page.evaluate(() => actions.at(-1)[0]), 'dispose');
    assert.equal(await rail.locator('.lp-chat-link').count(),0);
    assert.equal(await page.locator('.lp-chat-body textarea, .lp-chat-composer, .lp-chat-new').count(),0);
    assert.equal(await botPanel.locator('.lp-chat-placeholder h2').textContent(),lang==='zh-cn'?'选择 Bot':'Choose a Bot');
    if (process.env.STUDIO_CHAT_TEST_SCREENSHOT && lang === 'zh-cn') { await page.screenshot({path:process.env.STUDIO_CHAT_TEST_SCREENSHOT}); }
    await empty.locator('.lp-index-row').filter({hasText:'Reviewer'}).click();
    assert.deepEqual(await page.evaluate(() => actions.at(-1).slice(0,3)), ['mount','file:///review.code-workspace',false]);
    assert.equal(await page.evaluate(() => actions.some(a=>a[0]==='new'||a[0]==='draft'||a[0]==='mount'&&a[2])),false);
    await page.evaluate(() => multiProject());
    const alpha = workbenchAction('file:///multi', 'bot', 'alpha');
    const beta = workbenchAction('file:///multi', 'bot', 'beta');
    assert.equal(await alpha.textContent(), joinBot);
    assert.equal(await beta.textContent(), joinBot);
    await beta.press('Enter');
    assert.equal(await page.evaluate(() => !!window.botPick), false, 'an entry button opens that entry directly');
    await variant('multi').waitFor();
    assert.equal(await variant('multi').getAttribute('data-entry'),'beta');
    assert.deepEqual(await page.evaluate(() => requests.at(-1).filter(t=>t.uri==='file:///multi').map(t=>t.entryId)),['beta']);
    await page.evaluate(() => libraryDetail('file:///multi'));
    assert.equal(await beta.textContent(), openBot);
    assert.equal(await alpha.textContent(), joinBot);
    await library.locator('.lp-detail-actions').getByRole('button', { name: lang === 'zh-cn' ? '项目操作' : 'Project actions', exact: true }).click();
    await page.evaluate(() => chatMenu.find(item => item.id === 'studio.library.chat').run());
    assert.deepEqual(await page.evaluate(() => botPick.items.map(({ id, description }) => [id, description])), [['alpha', joinBot], ['beta', openBot]]);
    await page.evaluate(()=>changeOwner());
    assert.equal(await page.evaluate(()=>!!window.botPick),false,'changing account closes the Bot picker');
    await page.evaluate(()=>workflowFixture());
    const workflows=page.locator('#lp-page-workflows'), workflowRail=workflows.locator('.lp-chat-rail');
    const runList=workflowRail.locator('.lp-chat-history'), workflowAdd=workflowRail.locator('.lp-chat-add');
    await workflowRail.getByText('Builtin workflow',{exact:true}).waitFor();
    assert.equal(await workflows.locator('.lp-chat-join').count(),3,'only the workflow entries and the ordinary workflow project are candidates');
    assert.equal(await workflowAdd.getAttribute('title'),lang==='zh-cn'?'添加 Workflow':'Add Workflow');
    await workflowAdd.click();
    assert.deepEqual(await page.evaluate(()=>botPick.items.map(item=>item.label)),['Research · Build','Research · Build','Publish reports']);
    await page.evaluate(()=>{window.delayWorkflow='file:///source';botPick.choose(botPick.items[0]);});
    await runList.locator('[aria-current=true]').filter({hasText:'Build 0'}).waitFor();
    assert.equal(await runList.locator('.lp-chat-row').count(),inventory.launchpadWorkflows.visibleRuns);
    await runList.getByText('Build 1',{exact:true}).click({button:'right'});
    await page.evaluate(()=>chatMenu.find(a=>a.id==='studio.workflowRun.pin').run());
    await page.locator('#lp-tab-chats').click();
    await page.evaluate(()=>workflowPages.get('file:///source').ready());
    assert.equal(await page.evaluate(()=>actions.some(a=>a[0]==='run'&&a[1]==='pin')),false,'a delayed menu action cannot run after leaving its workbench');
    await page.evaluate(()=>failWorkflowPage('file:///source'));
    await page.locator('#lp-tab-workflows').click();
    await workflowRail.locator('[data-uri="file:///source"]').click();
    const runningRow=runList.locator('.lp-chat-row').filter({hasText:'Build 0'});
    assert.deepEqual(await runList.locator('.lp-chat-link > .codicon').evaluateAll(nodes=>nodes.map(n=>n.title)),
      lang==='zh-cn'?['正在运行','已完成','已停止','已超时','已中断']:['Running','Completed','Stopped','Timed out','Interrupted']);
    assert.equal(await runList.locator('.lp-chat-link > time:last-child').count(),5);
    await runningRow.hover();
    assert.equal(await runningRow.locator('time').evaluate(n=>getComputedStyle(n).opacity),'0');
    assert.equal(await runningRow.locator('.lp-chat-running').evaluate(n=>getComputedStyle(n).opacity),'1');
    await runningRow.click({button:'right'});
    assert.equal(await page.evaluate(()=>chatMenu.find(a=>a.id==='studio.workflowRun.delete').enabled),false);
    await page.evaluate(()=>chatMenu.find(a=>a.id==='studio.workflowRun.delete').run());
    await page.clock.setFixedTime(new Date(Date.now()+120000));
    await page.evaluate(()=>refreshChats());
    await runningRow.locator('time').filter({hasText:lang==='zh-cn'?'2分':'2m'}).waitFor();
    assert.deepEqual(await page.evaluate(()=>workflowRequests.at(-1).map(t=>[t.uri,t.entryId])),[['file:///source','build'],['file:///builtin-flow',undefined]]);
    assert.equal(await workflowRail.locator('.lp-index-pinned-chats .lp-chat-row').count(),1);
    await workflowRail.getByText('Builtin workflow',{exact:true}).click();
    await page.evaluate(()=>workflowPages.get('file:///source').ready());
    await workflowRail.locator('[data-uri="file:///source"]').click();
    await runList.locator('[aria-current=true]').filter({hasText:'Build 0'}).waitFor();
    assert.equal(await page.evaluate(()=>actions.some(a=>a[0]==='run'&&a[1]==='open'&&a[2]===workflows[0].sessions[0].id)),true,'a late first render retains the requested run after switching away');
    await page.evaluate(()=>{window.failList='studio.internalListWorkflowRuns';refreshChats();});
    const retryRuns=workflowRail.getByRole('button',{name:lang==='zh-cn'?'重新加载运行记录':'Retry loading runs'});
    await retryRuns.waitFor();
    await page.evaluate(()=>{window.failList=undefined;});
    await retryRuns.click();
    await retryRuns.waitFor({state:'hidden'});
    await runList.locator('.lp-chat-more').click();
    await runList.getByText('Build 5',{exact:true}).click();
    await runList.locator('[aria-current=true]').filter({hasText:'Build 5'}).waitFor();
    await runList.getByText('Build 5',{exact:true}).click({button:'right'});
    assert.equal(await page.evaluate(()=>chatMenu.find(a=>a.id==='studio.workflowRun.delete').enabled),true);
    assert.deepEqual(await menuLabels(),lang==='zh-cn'?['重命名','置顶','导出运行记录','删除运行记录']:['Rename','Pin to top','Export run','Delete run']);
    await page.evaluate(()=>chatMenu.find(item=>item.id==='studio.workflowRun.pin').run());
    await workflowRail.locator('.lp-index-pinned-chats').getByText('Build 5',{exact:true}).waitFor();
    await workflowRail.locator('.lp-chat-workspace').click();
    assert.deepEqual(await page.evaluate(()=>actions.at(-1)),['workspace','file:///source','build',undefined]);
    await page.evaluate(()=>previewChat(workflowPages.get('file:///source').request,'file','studio.internalWorkflowPreview'));
    await tools.waitFor();
    assert.equal(await tools.getAttribute('aria-label'),lang==='zh-cn'?'Workflow 预览':'Workflow preview');
    await page.locator('#lp-tab-chats').click();
    await tools.waitFor({state:'hidden'});
    assert.equal(await rail.getByText('Build 5').count(),0);
    await page.locator('#lp-tab-workflows').click();
    await tools.waitFor();
    assert.equal(await page.evaluate(()=>actions.filter(a=>a[0]==='workflowMount'&&a[1]==='file:///source').length),2,'only an explicit failure caused a remount');
    await page.evaluate(()=>libraryDetail('file:///flow'));
    assert.equal(await workbenchAction('file:///flow', 'bot').count(), 0);
    const flow = workbenchAction('file:///flow', 'workflow');
    assert.equal(await flow.textContent(), lang === 'zh-cn' ? '加入 Workflow 工作台' : 'Add to Workflow Workbench');
    await flow.click();
    await runList.getByText(lang==='zh-cn'?'暂无运行记录':'No runs yet').waitFor();
    await workflows.locator('.lp-chat-placeholder').waitFor({state:'hidden'});
    await workflowRail.locator('[data-uri="file:///flow"]').click({button:'right'});
    await page.evaluate(()=>{window.busyWorkflow='file:///flow';return chatMenu.find(item=>item.id==='studio.workflow.removeWorkflow').run();});
    assert.equal(await page.evaluate(()=>workflowPages.has('file:///flow') && actions.at(-1)[0]==='warn'),true,'a run started during flush prevents removal before the catalogue refresh');
    await page.evaluate(()=>changeOwner());
    assert.equal(await page.evaluate(()=>workflowPages.size),0);
    assert.ok(inventory.launchpadKanban.manualMembership && inventory.launchpadKanban.commandCenterPicker && inventory.launchpadKanban.includeBuiltinsByDefault);
    await page.evaluate(()=>kanbanFixture());
    const boards=page.locator('#lp-page-kanban'), boardRail=boards.locator('.lp-chat-rail');
    const activeBoard=boards.locator('.lp-chat-surface:not([inert])');
    await boards.locator('[data-board="file:///builtin-board#main"]').waitFor();
    await boards.locator('.lp-chat-placeholder').waitFor({state:'hidden'});
    assert.equal(await boardRail.locator('.lp-index-row').count(),1);
    assert.equal(await boardRail.locator('.lp-project-name').textContent(),'Builtin board');
    await boardRail.locator('input').fill('Dashboard');
    assert.equal(await boardRail.locator('.lp-index-row').count(),1,'the original entry name stays searchable');
    await boardRail.locator('input').fill('');
    assert.equal(await boards.locator('.lp-chat-history,.lp-quick-filter,.lp-chat-more,.lp-chat-link').count(),0);
    await boardRail.locator('.lp-chat-add').click();
    assert.deepEqual(await page.evaluate(()=>botPick.items.map(item=>item.label)),['Research · overview','Research · tasks','Standalone']);
    await page.evaluate(()=>{window.failBoardList=true;botPick.choose(botPick.items[1]);});
    const retryBoards=boardRail.getByRole('button',{name:lang==='zh-cn'?'重新加载看板':'Retry loading boards'});
    await retryBoards.waitFor();
    assert.equal(await activeBoard.getAttribute('data-board'),'file:///builtin-board#main');
    await page.evaluate(()=>{window.failBoardList=false;});
    await retryBoards.click();
    await boards.locator('[data-board="file:///source#tasks"]').waitFor();
    await retryBoards.waitFor({state:'hidden'});
    await boardRail.locator('.lp-chat-workspace').click();
    assert.deepEqual(await page.evaluate(()=>actions.at(-1)),['workspace','file:///source','tasks',undefined]);
    await page.evaluate(()=>libraryDetail('file:///source'));
    const entries = library.locator('.lp-detail-entries');
    assert.deepEqual(await entries.locator('li').evaluateAll(rows => rows.map(row => [row.dataset.entryId,
      [...row.querySelectorAll('button[data-key^="workbench:"]')].map(button => button.dataset.key.split(':').slice(-2).join(':'))])),
    [['main', ['bot:main']], ['build', ['workflow:build']], ['overview', ['kanban:overview']], ['tasks', ['kanban:tasks']], ['offline', []]]);
    const overview = workbenchAction('file:///source', 'kanban', 'overview');
    const tasks = workbenchAction('file:///source', 'kanban', 'tasks');
    assert.equal(await overview.textContent(), lang === 'zh-cn' ? '加入 Kanban 工作台' : 'Add to Kanban Workbench');
    assert.equal(await tasks.textContent(), lang === 'zh-cn' ? '打开看板' : 'Open board');
    await overview.click();
    assert.equal(await page.evaluate(() => !!window.botPick), false);
    await boards.locator('[data-board="file:///source#overview"]').waitFor();
    assert.deepEqual(await page.evaluate(() => boardRequests.at(-1).filter(t => t.uri === 'file:///source').map(t => t.entryId).sort()), ['overview', 'tasks']);
    await page.evaluate(()=>{window.blockedBoards=['overview','tasks'];});
    await page.locator('#lp-tab-workflows').click();
    await page.locator('#lp-tab-kanban').click();
    const locked=boardRail.locator('.lp-chat-blocked');
    await locked.first().waitFor();
    assert.deepEqual(await locked.allTextContents(),['Research · overview','Research · tasks']);
    await boardRail.locator('input').fill('tasks');
    assert.deepEqual(await locked.allTextContents(),['Research · tasks']);
    await boardRail.locator('input').fill('');
    await page.evaluate(()=>{window.blockedBoards=[];});
    await page.locator('#lp-tab-workflows').click();
    await page.locator('#lp-tab-kanban').click();
    await boardRail.locator('[data-entry=overview]').click();
    await boards.locator('[data-board="file:///source#overview"]').waitFor();
    await boardRail.locator('input').fill('tasks');
    assert.equal(await boardRail.locator('.lp-index-row').count(),1);
    await boardRail.locator('.lp-index-row').click();
    await boardRail.locator('input').fill('');
    await page.locator('#lp-tab-workflows').click();
    await page.locator('#lp-tab-kanban').click();
    assert.equal(await activeBoard.getAttribute('data-board'),'file:///source#tasks');
    assert.equal(await page.evaluate(()=>actions.filter(a=>a[0]==='boardMount').length),5,'only the two boards that lost access were remounted');
    await boardRail.locator('[data-entry=tasks]').click({button:'right'});
    await page.evaluate(()=>chatMenu.find(item=>item.id==='studio.kanban.removeKanban').run());
    await boardRail.locator('[data-entry=tasks]').waitFor({state:'detached'});
    await boards.locator('[data-board="file:///source#overview"]').waitFor();
    assert.equal(await page.evaluate(()=>boardPages.has('file:///source#tasks')),false);
    for (const width of [820,520,519,481,480,360,320]) {
      await page.setViewportSize({width,height:720});
      await checkNavigation();
      assert.equal(await page.locator('.lp-tabs').evaluate(tabs=>tabs.scrollWidth-tabs.clientWidth),0);
      assert.equal(await page.locator('#lp-tab-kanban').getAttribute('aria-label'),lang==='zh-cn'?'Kanban 工作台':'Kanban Workbench');
      const railBox=await boardRail.boundingBox(),surfaceBox=await activeBoard.boundingBox();
      assert.equal(await boardRail.evaluate(rail=>rail.scrollWidth-rail.clientWidth),0);
      if(width<520){
        assert.ok(surfaceBox.width>=width-1 && surfaceBox.y>=railBox.y+railBox.height-1,'compact project controls leave the full width to the board');
        assert.ok(surfaceBox.height>350);
      }else{
        assert.ok(surfaceBox.x>=railBox.x+railBox.width-1,'wide windows keep a fixed left rail');
      }
    }
    await page.evaluate(()=>{window.pauseNextBoards=true;libraryDetail('file:///source');});
    await page.locator('#lp-tab-kanban').click();
    await page.waitForFunction(()=>!!window.resumeBoards);
    await page.evaluate(()=>boardOwner('other'));
    await boards.locator('[data-board="file:///builtin-board#main"]').waitFor({timeout:2000});
    await page.evaluate(()=>resumeBoards());
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert.deepEqual(await page.evaluate(()=>[...boardPages.keys()]),['file:///builtin-board#main'],'a retired catalogue cannot delay or overwrite the new account');
    await page.evaluate(()=>changeOwner());
    assert.equal(await page.evaluate(()=>boardPages.size),0);
    assert.deepEqual(errors, []);
    await page.evaluate(() => stopChat()); await page.close();
  }
} finally { await browser.close(); }
