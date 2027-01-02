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
  import ${JSON.stringify(icons)};
  import { DecorationsService } from './src/vs/workbench/services/decorations/browser/decorationsService.ts';
  import { getEditorOpenTarget } from './src/vs/workbench/services/editor/common/editorOpenTarget.ts';
  import { registerStudioFolderGit, registerStudioSourceControl } from './src/vs/workbench/browser/studioSourceControl.ts';
  import { StudioLaunchpadView } from './src/vs/workbench/browser/studioLaunchpadView.ts';
  import { studioProjectCardIcon } from './src/vs/workbench/common/studioProjectIcons.ts';
  import { projectAvatarDataUrl } from '@steamharness/project-card-metadata/avatar';
  import orbitManifest from '../../examples/orbit-dispatch/steamharness.json';
  import assistantManifest from '../../build-in/build-in-developer-assistant/steamharness.json';
  import controlManifest from '../../build-in/build-in-developer-assistant/studio-control/steamharness.json';
  import { Emitter, Event } from './src/vs/base/common/event.ts';
  import { URI } from './src/vs/base/common/uri.ts';
  import { extUri } from './src/vs/base/common/resources.ts';
  import { FolderOperations } from './src/vs/workbench/browser/studioFolderOperations.ts';
  import { IContextKeyService } from './src/vs/platform/contextkey/common/contextkey.ts';
  import { IKeybindingService } from './src/vs/platform/keybinding/common/keybinding.ts';
  import { IMenuService, MenuId } from './src/vs/platform/actions/common/actions.ts';
  import { InMemoryStorageService, StorageScope, StorageTarget } from './src/vs/platform/storage/common/storage.ts';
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
    {id:first,title:'Review the proposal',createdAt:Date.now()-45000,updatedAt:Date.now()-5000,activeSince:Date.now()-5000,durationMs:10000,messageCount:2,status:'running',executingUri:release.uri,workdir:'/Documents/Selected folder'},
    {id:crypto.randomUUID(),title:'Compare the proposal with the previous version',createdAt:Date.now()-19*3600000-67000,endedAt:Date.now()-19*3600000,updatedAt:Date.now()-19*3600000,durationMs:67000,messageCount:4}]},
    {key:'instance',uris:[folder.uri],projectId:source.projectId,entryId:'main',sessions:[{id:third,title:'Update documents',status:'waiting',updatedAt:1}]},
    {key:'assistant',uris:[assistant.uri],projectId:assistant.projectId,entryId:'main',sessions:[]}];
  const storage=new InMemoryStorageService();
  window.savedToolsFilesWidth=()=>storage.getNumber('studio.launchpad.toolsFilesWidth',StorageScope.PROFILE);
  window.typeIcon=studioProjectCardIcon;
  const requests=window.requests=[];
  const workflows=window.workflows=[],workflowRequests=window.workflowRequests=[],workflowPages=window.workflowPages=new Map();
  const boardPages=window.boardPages=new Map(),boardRequests=window.boardRequests=[];
  const commands={async executeCommand(id,owner,targets,ids){
    if(id==='studio.internalListRemoteLibraryProjects')return window.remoteLibrary;
    if(id==='studio.internalRemoteWorkbenchTasks'){
      window.remoteReads.push([owner,targets]);
      if(owner==='kanban')return {sessions:[]};
      if(window.holdRemote)await new Promise(resolve=>window.resumeRemote=resolve);
      return structuredClone(window.remoteHistory);
    }
    if (id==='git.openChange') {
      const diff={original:{resource:owner.with({scheme:'git'})},modified:{resource:owner}};
      getEditorOpenTarget(diff)?.open(diff);return;
    }
    if (id==='studio.createToolInstance') {
      window.createdTools.push({kind:owner,...targets});
      const viewType='studio.tool.'+owner;
      const input={viewType,webview:{providedViewType:viewType}};
      const group=targets.viewColumn ? groupsService.getGroups()[targets.viewColumn-1] : getEditorOpenTarget(input,undefined);
      group.open(input);
      return;
    }
    if(id==='studio.internalResolveFolderBotUsage')return window.botSourceTarget;
    if (id==='studio.internalArchiveBotChats' || id==='studio.internalArchiveProjectRuns') {
      const group=(id==='studio.internalArchiveProjectRuns'?workflows:groups).find(g=>g.key===targets);
      if(!group) throw Error('Invalid history key');
      window.archived=group.sessions.filter(chat=>ids.includes(chat.id));
      group.sessions=group.sessions.filter(chat=>!ids.includes(chat.id));
      return window.archived.map(item=>item.id);
    }
    if(id==='studio.internalListKanbanBoards'){
      boardRequests.push(targets);
      if(window.pauseNextBoards){
        window.pauseNextBoards=false;
        await new Promise(resolve=>{window.resumeBoards=resolve;});
      }
      if(window.failBoardList) throw Error('Board catalogue unavailable');
      const blocked=targets.filter(item=>window.blockedBoards?.includes(item.entryId));
      return {groups:targets.filter(item=>!blocked.includes(item)).map(({uri,projectId,entryId='main'})=>({key:uri+'#'+entryId,uris:[uri],projectId,entryId,sessions:[],kanbanRunning:window.editorBoard===uri+'#'+entryId})),blocked};
    }
    if(id==='studio.internalListBotChats'||id==='studio.internalListProjectRuns'){
    if (window.replacing && id==='studio.internalListBotChats') {
      window.protectedChats=ids;
      return {groups:[],blocked:targets};
    }
    if (window.holdCatalogue) await new Promise(resolve => window.releaseCatalogue=resolve);
    const workflow=id==='studio.internalListProjectRuns';
    (workflow?workflowRequests:requests).push(targets);
    if(window.failList===id) throw Error('List unavailable');
    const joined=structuredClone(workflow?workflows:groups).filter(group=>{
      group.uris=group.uris.filter(uri=>targets.some(target=>uri===target.uri&&(!target.entryId||target.entryId===group.entryId)));
      group.sessions=group.sessions.filter(chat=>!chat.executingUri||group.uris.includes(chat.executingUri));
      if (workflow) group.sessions.sort((a,b)=>b.pinnedAt-a.pinnedAt || b.updatedAt-a.updatedAt);
      return group.uris.length;
    });
    if (!workflow && window.delayPilotList) {
      window.delayPilotList=false;
      await new Promise(resolve=>{window.resumePilotList=resolve;});
    }
    return {groups:joined,blocked:[]};
  }}};
  const contextMenu={showContextMenu(menu){window.chatMenu=menu.getActions().filter(item=>item.label);}};
  window.runChatAction=action=>window.chatMenu.find(item=>item.id==='studio.botChat.'+action).run();
  const pages = window.pages = new Map();
  const settingsTabs = window.settingsTabs = [];
  const parts=window.previewParts=[], disposable={dispose(){}};
  const groupsService={getGroups:()=>[{},...parts.map(part=>part.activeGroup)],createEmbeddedEditorPart(host,key,label,options){
    const changed=new Emitter();
    const group={editors:[],get isEmpty(){return !this.editors.length;},onDidActiveEditorChange:changed.event,onDidCloseEditor:changed.event,
      open(input){this.editors.push({...input,isDirty:()=>false});changed.fire();},close(){this.editors=[];changed.fire();}};
    const part={host,options,activeGroup:group,whenReady:Promise.resolve(),enforceSingleGroup:()=>disposable,enforcePartOptions:()=>disposable,
      layouts:0,layout(w,h){this.layouts++;this.size=[w,h];},setVisible(visible){this.visible=visible;},dispose(){changed.dispose();parts.splice(parts.indexOf(part),1);}};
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
  window.storePhase=(uri,phase)=>CommandsRegistry.getCommand('studio.internalStoreProjectUpgradeChanged').handler({},uri,phase?{phase,version:'1.1.0'}:null);
  window.closePage=request=>CommandsRegistry.getCommand('studio.internalBotChatFailed').handler({},request,'closed');
  window.failProjectRunPage=uri=>CommandsRegistry.getCommand('studio.internalProjectRunFailed').handler({},workflowPages.get(uri).request,'failed');
  window.refreshChats=()=>view.refreshLibraryActivity();
  window.linkWorktree=workdir=>{
    const chat=groups.find(group=>group.key==='instance').sessions.find(chat=>chat.id===third);
    Object.assign(chat,{workdir,gitWorktree:true,worktreeName:'Project (01234567-89a)'});
    window.refreshChats();
  };
  services.set(IContextKeyService,{createScoped:()=>({
    createKey:()=>({set(){}}),bufferChangeEvents:fn=>fn(),createOverlay:entries=>new Map(entries),dispose(){}
  })});
  services.set(IKeybindingService,{resolveUserBinding:()=>[],lookupKeybinding:()=>undefined});
  services.set(IMenuService,{getMenuActions:(id,keys,{args})=>{
    if (id!==MenuId.ExplorerContext) throw Error('Unexpected context menu');
    return [['test',[{id:'test.folder',label:'Folder extension',enabled:true,run:()=>{
      window.folderActionTarget=[args[0].path,args[1].map(uri=>uri.path),keys.get('explorerResourceIsFolder')];
    }}]]];
  }});
  const clipboard={
    async writeResources(uris){window.copiedFiles=uris.map(uri=>uri.path);},
    async writeText(text){window.copiedText=text;}
  };
  window.folderReads=[];
  const folderFiles={
    hasCapability:()=>false,hasProvider:()=>true,
    async activateProvider(){}, async realpath(uri){return uri.path.endsWith('/escape') ? URI.file('/unrelated') : uri;},
    getProvider:()=>({async readdir(uri){
      window.folderReads.push(uri.toString());
      if (window.pauseFolder && uri.path.endsWith('/Notes')) await new Promise(resolve => {window.resumeFolder = resolve;});
      return uri.path.endsWith('/Notes') ? [['readme.md',1],['escape',65]] : [['Notes',2],['plans.txt',1],['.hidden',1]];
    }}),
    createWatcher:()=>({onDidChange:Event.None,dispose(){}}),onDidFilesChange:Event.None,
    async stat(){return {mtime:1700000000000,size:512};}
  };
  const fileMarks=new DecorationsService({extUri},{});
  fileMarks.registerDecorationsProvider({label:'Git',onDidChange:Event.None,provideDecorations:uri=>
    uri.path==='/docs/plans.txt'?{letter:'M',tooltip:'Modified',color:'gitDecoration.modifiedResourceForeground'}:undefined});
  const instantiation={
    invokeFunction:fn=>fn({get:id=>services.get(id)}),
    createInstance:(Browser,...args)=>Browser===FolderOperations
      ? new Browser(...args,folderFiles,clipboard,{},{},{},{},{},{canUndo:()=>false,canRedo:()=>false},{extUri})
      : new Browser(...args,folderFiles,services.get(IEditorService),storage,
        {onDidFileIconThemeChange:Event.None,getFileIconTheme:()=>({})},{getModel:()=>undefined},{guessLanguageIdByFilepathOrFirstLine:()=>''},
        contextMenu,clipboard,commands,{},{getUriLabel:uri=>uri.path},{error:e=>events.push(['folderError',e.message])},instantiation,
        fileMarks,{getValue:()=>true,onDidChangeConfiguration:Event.None})
  };
  registerStudioFolderGit(folder=>{
    const changed=new Emitter();
    const git={onDidChange:changed.event,refresh(){},dispose:()=>changed.dispose(),
      setVisible(visible){
        if(!visible || folder.path!=='/docs')return;
        git.status={branch:'main',changed:1};changed.fire();
      },
      hasChange:uri=>uri.path==='/docs/plans.txt',openChange:uri=>commands.executeCommand('git.openChange',uri),
      createPane(parent){
        const pane=document.createElement('div');pane.textContent=folder.path;pane.className='native-folder-scm';parent.append(pane);
        return {setVisible(v,mode){pane.hidden=!v;pane.dataset.active=mode;},dispose:()=>pane.remove()};
      }
    };
    return git;
  });
  const folderOpens=window.folderOpens=[];
  registerStudioSourceControl((parent, target)=>{
    const panel=document.createElement('div');panel.className='native-scm';panel.textContent=target.folder.fsPath;parent.append(panel);
    return {setVisible(visible,mode){panel.hidden=!visible;panel.dataset.active=mode;},dispose:()=>panel.remove()};
  });
  const botChats={storage,instantiation,localUri:p=>p.uri.replace('vscode-remote://host','file://'), workspace:(p,entry,id)=>events.push(['workspace',p.uri,entry,id]),
    openFolder:path=>folderOpens.push(path),
    keys:{createScoped(){return {dispose(){}};}},webviews:{createWebviewElement({providedViewType}){
      const emitter=new Emitter(); let id, uri, selectionRequestId;
      if(providedViewType==='studio.launchpadSettings'){
        const input=document.createElement('input');input.className='test-settings-search';
        return {setContextKeyService(){},onFatalError:Event.None,onDidDispose:Event.None,onMessage:emitter.event,
          mountTo(surface){surface.append(input);},ready(){emitter.fire({message:{type:'ready'}});},
          dispose(){emitter.dispose();input.remove();}};
      }
      if(providedViewType==='studio.launchpadGitReview'){
        const preview=document.createElement('div');preview.className='git-test-content';
        return {setContextKeyService(){},onFatalError:Event.None,onDidDispose:Event.None,onMessage:emitter.event,
          mountTo(surface){surface.append(preview);queueMicrotask(()=>emitter.fire({message:{type:'git-ready'}}));},
          postMessage(msg){
            if(msg.type==='git-display'){
              preview.textContent='';
              const requestId=crypto.randomUUID();
              emitter.fire({message:{type:msg.messageId?'bot-git-review':'bot-git-workspace',requestId,messageId:msg.messageId}});
              window.gitDisplay=msg;
            } else preview.textContent=msg.type;
          },dispose(){emitter.dispose();preview.remove()}};
      }
      if(providedViewType==='studio.launchpadKanban'){
        return {setContextKeyService(){},onFatalError:Event.None,onDidDispose:Event.None,onMessage:emitter.event,
          mountTo(surface){const input=JSON.parse(this.state);uri=input.uri+'#'+input.entryId;events.push(['boardMount',uri,input.conversationId]);
            boardPages.set(uri,{request:input.request,surface,chrome:[],phase:phase=>emitter.fire({message:{type:'workflow-kanban',phase}})});surface.dataset.board=uri;
            queueMicrotask(()=>emitter.fire({message:{type:'workflow-frame-ready'}}));},
          postMessage(msg){if(msg?.windowChrome){boardPages.get(uri)?.chrome.push(msg.windowChrome);return;}
            if(msg.stopKanban){boardPages.get(uri).phase('open');return;}
            if(msg.entryNavigation){emitter.fire({message:{...msg.entryNavigation,type:'workflow-entry-ready',version:1}});return;}
            throw Error('Unexpected history request to a board');},
          dispose(){emitter.dispose();boardPages.delete(uri);}};
      }
      if(providedViewType==='studio.launchpadProjectRuns'){
        const report=flushed=>emitter.fire({message:{type:'workflow-workbench',id,flushed,busy:uri===window.busyProjectRuns}});
        return {setContextKeyService(){},onFatalError:Event.None,onDidDispose:Event.None,onMessage:emitter.event,
          mountTo(surface){const input=JSON.parse(this.state);uri=input.uri;events.push(['workflowMount',uri,input.entryId,input.conversationId]);
            workflowPages.set(uri,{request:input.request,surface,chrome:[],ready:report,select:run=>{id=run.id;report();}});if(uri!==window.delayProjectRuns)queueMicrotask(()=>report());},
          postMessage(msg){if(msg?.windowChrome){workflowPages.get(uri)?.chrome.push(msg.windowChrome);return;}
            const r=msg.workflowRun;events.push(['run',r.action,r.id,r.pinned]);if(r.action==='open')id=r.id;
            if(r.action==='new')id=undefined;
            if(r.action==='pin')workflows.flatMap(g=>g.sessions).find(run=>run.id===r.id).pinnedAt=r.pinned?Date.now():0;
            queueMicrotask(()=>report(r.requestId));},
          dispose(){emitter.dispose();workflowPages.delete(uri);}};
      }
      return {setContextKeyService(){}, onFatalError:Event.None,onDidDispose:Event.None,onMessage:emitter.event,
        mountTo(surface){ const input=JSON.parse(this.state);events.push(['mount',input.uri,!!input.create,input.conversationId]);id=input.conversationId||crypto.randomUUID();
          if(input.explicitConversation===false && window.occupiedChats?.has(id)) id=crypto.randomUUID();
          uri=input.uri;surface.dataset.uri=uri;
          const ready=()=>emitter.fire({message:{type:'workflow-bot-chat',id,busy:uri===window.busyBot}});
          const git=(git,conversationId=id)=>emitter.fire({message:{type:'workflow-bot-git',id:conversationId,git}});
          const turn=(messageId,index,conversationId=id)=>emitter.fire({message:{type:'workflow-git-open',id:conversationId,messageId,index}});
          pages.set(uri,{ready, git, turn, request:input.request,surface,chrome:[],explicitConversation:input.explicitConversation,avoidOccupied:0,get id(){return id;}});
          if(uri!==window.delayPage)queueMicrotask(()=>{emitter.fire({message:{type:'workflow-frame-ready'}});ready();}); },
        postMessage(msg){if(msg?.windowChrome){pages.get(uri)?.chrome.push(msg.windowChrome);return;}
          if(msg.entryNavigation){
            const confirm=()=>emitter.fire({message:{...msg.entryNavigation,type:'workflow-entry-ready',version:1}});
            if(window.delayPilotReady)window.confirmPilot=confirm;
            else confirm();
            return;
          }
          const b=msg.botChat;
          if(b.action==='git-visible'||b.action==='git-hidden')return;
          if(b.action==='git-preview'){window.gitPreviewRequest=b.id;return;}
          if(b.action==='git-tool-ready'){window.dockId=b.id;return;}
          if(b.action==='git-read'){
            const reply={type:'workflow-git-reply',id,requestId:b.requestId,result:{type:b.messageId?'bot-git-review-result':'bot-git-workspace-result'}};
            if(b.messageId)window.previousGitReply=()=>emitter.fire({message:reply});
            queueMicrotask(()=>emitter.fire({message:reply})); return;
          }
          if(b.action==='avoid-occupied'){
            const entry=pages.get(uri);if(entry)entry.avoidOccupied++;
            if(window.occupiedChats?.has(id)){id=crypto.randomUUID();queueMicrotask(()=>emitter.fire({message:{type:'workflow-bot-chat',id,busy:uri===window.busyBot}}));}
            return;
          }
          events.push([b.action,b.id,b.pinned]);if(b.action==='open')id=b.id;
          if((b.action==='open'||b.action==='new') && (selectionRequestId||uri===window.holdSelections))selectionRequestId=b.requestId;
          if(b.action==='open' && uri===window.holdSelections){
            const selected=id;
            window.finishSelections.push(()=>emitter.fire({message:{type:'workflow-bot-chat',id:selected,selectionRequestId:b.requestId,unsaved:true}}));return;
          }
          if(b.action==='flush' && uri===window.unsaved){
            const saved=id;
            window.finishSave=()=>emitter.fire({message:{type:'workflow-bot-chat',id:saved,flushed:b.requestId,selectionRequestId}});return;
          }
          if(b.action==='pin')groups.flatMap(g=>g.sessions).find(chat=>chat.id===b.id).pinnedAt=b.pinned?Date.now():0;
          if(b.action==='new')id=crypto.randomUUID();queueMicrotask(()=>emitter.fire({message:{type:'workflow-bot-chat',id,flushed:b.action==='flush'?b.requestId:undefined,selectionRequestId,busy:uri===window.busyBot}}));},
        dispose(){emitter.dispose();pages.delete(uri);events.push(['dispose',uri]);}};}},views:{async resolve(viewType,page,token){
          if(viewType==='studio.launchpadGitReview')return;
          const input=JSON.parse(page.webview.state);
          if(viewType==='studio.launchpadSettings'){
            if(!input.workbenchTool)throw Error('Expected a Tools settings tab');
            const tab={token,visible:true,ready:()=>page.webview.ready()};settingsTabs.push(tab);
            page.onDidChangeVisibility(visible=>tab.visible=visible);
            if(window.failSettings){window.failSettings=false;throw Error('Settings unavailable');}
            if(!window.holdSettings)tab.ready();
            return;
          }
          const entry=viewType==='studio.launchpadKanban'?boardPages.get(input.uri+'#'+input.entryId):(viewType==='studio.launchpadProjectRuns'?workflowPages:pages).get(input.uri);entry.token=token;entry.visible=true;
          page.onDidChangeVisibility(visible=>entry.visible=visible);
        }}};
  const quickInput={createQuickPick(){
    const accept=new Emitter(), hide=new Emitter(), change=new Emitter();
    return {items:[],selectedItems:[],onDidChangeValue:change.event,onDidAccept:accept.event,onDidHide:hide.event,
      type(value){this.value=value;change.fire(value);},
      show(){window.botPick=this;}, hide(){hide.fire();}, dispose(){window.botPick=undefined;accept.dispose();hide.dispose();change.dispose();},
      choose(item){this.selectedItems=[item];accept.fire();}};
  }};
  const newView=()=>new StudioLaunchpadView(document.documentElement.lang,{botChats, contextMenu, hoverService:{setupDelayedHover:()=>({dispose(){}})}}, quickInput, commands, {warn:msg=>events.push(['warn',msg])});
  let view=newView();
  window.orderFixture=()=>{
    const plain={kind:'folder',uri:'file:///notes',name:'Notes',path:'/notes',artwork:{}};
    const mixed={...source,entries:[...source.entries,{entryId:'board',type:'kanban',name:'Board'}]};
    const instance={...folder,parentUri:plain.uri,path:plain.path,entries:undefined,botSource:{name:'Research',entryName:'Research bot'},
      avatarUrl:projectAvatarDataUrl(assistantManifest.projectCard,'bot')};
    window.botSourceTarget={projectDirectory:'/source',projectId:source.projectId,entryId:'main'};
    groups[0].sessions=[{id:first,title:'Pinned chat',pinnedAt:6,updatedAt:11},{id:third,title:'Notes chat',pinnedAt:0,updatedAt:90}];
    groups[1].sessions=[{id:second,title:'Instance chat',pinnedAt:9,updatedAt:1},{id:crypto.randomUUID(),title:'Active chat',updatedAt:105}];
    workflows.push({key:'project',projectId:source.projectId,uris:[source.uri],entryId:'build',
      sessions:[{id:first,title:'Pinned run',pinnedAt:4,updatedAt:12},{id:third,title:'Recent run',pinnedAt:0,updatedAt:40}]});
    for(const owner of ['sort','other']){
      const save=(name,keys,pins)=>{const key='studio.launchpad.'+name+'.joined:'+JSON.stringify(owner);
        storage.store(key,keys,StorageScope.PROFILE,StorageTarget.MACHINE);
        if(pins)storage.store(key+'.pins',pins,StorageScope.PROFILE,StorageTarget.MACHINE);};
      const botKeys=[source,release,instance].map(p=>JSON.stringify([p.uri,p.projectId,p===instance?'':'main']));
      save('botChats',botKeys,{[botKeys[1]]:50});
      save('workflows',[JSON.stringify([source.uri,source.projectId,'build'])]);
      const board=JSON.stringify([source.uri,source.projectId,'board']);
      save('kanban',[board],{[board]:10});
      save('folders',[JSON.stringify([plain.uri,'',''])]);
    }
    const profile=owner=>({...state,account:{workspaceOwner:owner},recent:[mixed,plain,release,instance],builtinProjects:[],workbenchScope:'rows-'+owner});
    window.orderAccount=owner=>view.update(profile(owner));
    window.longOrder=()=>{
      const projects=Array.from({length:30},(_,i)=>({...plain,uri:'file:///scroll'+i,path:'/scroll'+i,name:'Scroll '+i}));
      view.update({...profile('sort'),recent:projects});
      view.addProjects(projects.map(item=>item.uri),false);
    };
    window.restartOrder=()=>{
      view.dispose();view.element.remove();view=newView();document.body.append(view.element);
      view.update({...profile('sort'),account:undefined,libraryPreview:true});
    };
    window.refreshOrder=()=>{groups[0].sessions[0].updatedAt++;view.refreshLibraryActivity();};
    window.orderAccount('sort');
  };
  window.instanceFixture=()=>{
    const owner='folder-instances';
    const directory={kind:'folder',uri:'file:///notes',name:'研发笔记',path:'/notes',artwork:{}};
    const parent={...source,uri:'vscode-remote://host/tools',name:'工具箱',path:'/tools',
      avatarUrl:projectAvatarDataUrl({icon:'boxes',iconBackgroundColor:'#115e59'})};
    const managed=(id,name,dir,card)=>({uri:'file:///'+id+'.code-workspace',kind:'workspace',name,managed:true,
      parentUri:dir.uri,path:dir.path,projectType:'bot',avatarUrl:card && projectAvatarDataUrl(card,'bot')});
    const instances=[
      managed('writer','文档整理',directory,{icon:'file-text',iconBackgroundColor:'#1d4ed8'}),
      managed('helper','校对助手',directory),
      managed('tools','代码审查',parent,{icon:'git-branch',iconBackgroundColor:'#6d28d9'}),
      managed('copy','校对助手',directory),
      managed('local','工具箱 · 代码修复',parent),
    ];
    instances[0].botSource={name:'写作工具',entryName:'文档助手',entryAvatarUrl:instances[0].avatarUrl};
    instances[0].avatarUrl=projectAvatarDataUrl({icon:'database',iconBackgroundColor:'#0e7490'});
    instances[2].botSource={name:'研发助手',entryName:'评审 Bot',entryAvatarUrl:instances[2].avatarUrl};
    instances[2].avatarUrl=projectAvatarDataUrl(assistantManifest.projectCard,'bot');
    instances[3].botSource={name:'写作工具',entryName:'校对'.repeat(100)};
    instances[3].avatarUrl=instances[0].avatarUrl;
    instances[4].botSource={name:parent.name,entryName:'代码修复',sameDirectory:true,entryAvatarUrl:projectAvatarDataUrl(assistantManifest.entries[0].projectCard,'bot')};
    instances[4].avatarUrl=parent.avatarUrl;
    for(const item of instances)groups.push({key:item.uri,uris:[item.uri],projectId:source.projectId,entryId:'main',sessions:[]});
    view.update({...state,platform:true,account:{workspaceOwner:owner},workbenchScope:owner,recent:[directory,...instances,parent],builtinProjects:[]});
    window.addInstance=uri=>CommandsRegistry.getCommand('studio.internalAddToWorkbench').handler({},owner,uri,true);
    window.instanceRows=()=>storage.getObject('studio.launchpad.workbench.preview.v2',StorageScope.PROFILE)?.rows;
    window.restartInstances=()=>{
      view.dispose();view.element.remove();
      view=newView();document.body.append(view.element);
      view.update({...state,libraryPreview:true,workbenchScope:owner,recent:[],builtinProjects:[]});
    };
    return {directory,parent,instances};
  };
  window.orbitFixture=()=>{
    const local=item=>item.projectInfo?.localizedNames?.['zh-CN'] ?? item.name;
    const project=(uri,manifest,builtin=false)=>({
      uri,name:local(manifest),kind:'folder',path:uri.slice(7),builtin,projectId:manifest.id,
      projectType:manifest.entries[0].type,avatarUrl:projectAvatarDataUrl(manifest.projectCard),
      entries:manifest.entries.map(entry=>{
        const item=entry.root==='studio-control'?controlManifest:entry;
        return {entryId:entry.entryId,name:local(item),type:item.type,avatarUrl:projectAvatarDataUrl(item.projectCard,item.type)};
      }),
    });
    const orbit=project('file:///orbit',orbitManifest), helper=project('file:///helper',assistantManifest,true);
    window.createdTools=[];
    CommandsRegistry.registerCommand('studio.createToolInstance',()=>{});
    window.openTrace=key=>CommandsRegistry.getCommand('studio.internalOpenLaunchpadTrace').handler({get:id=>services.get(id)},key);
    for(const p of [orbit,helper])for(const {type,entryId} of p.entries){
      if(type==='kanban')continue;
      const sessions=entryId==='pilot'?[{id:first,title:'调整 C-12 靠泊计划',updatedAt:12},{id:second,title:'航程复核',updatedAt:13,pinnedAt:10}]:[];
      (type==='bot'?groups:workflows).push({key:p.uri+'#'+entryId,uris:[p.uri],projectId:p.projectId,entryId,sessions});
    }
    window.openOrbit=all=>{
      const owner=all?'crew':'console';
      for(const [name,kind] of [['botChats','bot'],['workflows','workflow'],['kanban','kanban']]){
        const entries=orbit.entries.filter(e=>e.type===kind && (all || e.entryId==='main'));
        storage.store('studio.launchpad.'+name+'.joined:'+JSON.stringify(owner),
          entries.map(e=>JSON.stringify([orbit.uri,orbit.projectId,e.entryId])),StorageScope.PROFILE,StorageTarget.MACHINE);
      }
      view.update({...state,account:{workspaceOwner:owner},workbenchScope:owner,recent:[orbit],builtinProjects:[helper]});
    };
    window.followEntry=(entryId,conversationId=first)=>CommandsRegistry.getCommand('studio.internalKanbanPreview').handler({},boardPages.get(orbit.uri+'#main').request,
      {kind:'workbench',target:{requestId:crypto.randomUUID(),projectId:orbit.projectId,entryId,conversationId:entryId==='pilot'?conversationId:undefined}});
    window.refreshPilot=()=>{
      window.delayPilotList=true;
      CommandsRegistry.getCommand('studio.internalRefreshArchivedChats').handler({});
    };
    window.followNewPilot=()=>{
      const id=crypto.randomUUID();
      groups.find(group=>group.key===orbit.uri+'#pilot').sessions.push({id,title:'AZR · 16 t',updatedAt:20});
      const result=followEntry('pilot',id);
      resumePilotList();
      return result;
    };
    window.orbitCache=()=>storage.getObject('studio.launchpad.workbench.preview.v2',StorageScope.PROFILE);
    window.restartOrbit=owner=>{
      view.dispose();view.element.remove();
      view=newView();document.body.append(view.element);
      view.update({...state,libraryPreview:true,workbenchScope:owner,recent:[],builtinProjects:[]});
    };
    window.openOrbit(false);
    return [orbit,helper];
  };
  window.assistantToolsFixture=()=>{
    const owner='assistant-tools';
    const files={kind:'folder',uri:'file:///files',path:'/files',name:'files',artwork:{}};
    window.createdTools=[];
    window.openAssistantTrace=()=>commands.executeCommand('studio.createToolInstance','trace',{projectUri:'studio-assistant-tool:proof#entry=main'});
    CommandsRegistry.registerCommand('studio.createToolInstance',()=>{});
    for(const group of groups) group.sessions=[];
    const save=(name,value)=>storage.store('studio.launchpad.'+name+':'+JSON.stringify(owner),value,StorageScope.PROFILE,StorageTarget.MACHINE);
    save('folders.joined',[JSON.stringify([files.uri,'',''])]);
    save('botChats.joined',[source,folder].map(p=>JSON.stringify([p.uri,p.projectId,'main'])));
    save('selection',{kind:'folder',uri:files.uri,entryId:'',projectId:''});
    view.update({...state,platform:true,workbenchScope:owner,account:{workspaceOwner:owner},recent:[files,source,folder],builtinProjects:[assistant]});
    view.select('workbench');
  };
  window.folderReloadFixture=()=>{
    window.folderReads=[];
    const owner='folder-restore', scope='folder-snapshot';
    const make=name=>({kind:'folder',uri:'file:///'+name,path:'/'+name,name,artwork:{}});
    const files=make('files'), other=make('word');
    const board={...make('board'),projectType:'kanban',projectId:crypto.randomUUID(),builtin:true};
    const save=(name,value)=>storage.store('studio.launchpad.'+name+':'+JSON.stringify(owner),value,StorageScope.PROFILE,StorageTarget.MACHINE);
    const bots=[source,folder].map(p=>JSON.stringify([p.uri,p.projectId,'main']));
    save('folders.joined',[other,files].map(p=>JSON.stringify([p.uri,'',''])));
    save('botChats.joined',bots);
    storage.store('studio.launchpad.botChats.joined:'+JSON.stringify(owner)+'.pins',{[bots[1]]:12},StorageScope.PROFILE,StorageTarget.MACHINE);
    save('selection',{kind:'folder',uri:files.uri,entryId:'',projectId:''});
    const live={...state,workbenchScope:scope,account:{workspaceOwner:owner},recent:[other,source,files,folder],builtinProjects:[board]};
    view.update(live);
    const key='studio.launchpad.workbench.preview.v2';
    window.snapshot=()=>storage.getObject(key,StorageScope.PROFILE);
    window.beginRestart=legacy=>{
      view.dispose();view.element.remove();
      if(legacy){
        const data=snapshot();
        data.rows.sort((a,b)=>Number(b.selected)-Number(a.selected));
        for(const row of data.rows){delete row.selected;delete row.id;delete row.managed;}
        storage.store(key,data,StorageScope.PROFILE,StorageTarget.MACHINE);
      }
      window.holdCatalogue=true;window.pauseNextBoards=true;
      window.releaseCatalogue=window.resumeBoards=undefined;
      view=newView();document.body.append(view.element);
      view.update({...live,account:undefined,libraryPreview:true});
    };
    window.finishRestart=pending=>view.update({...live,workbenchPending:pending});
  };
  window.startWarm=()=>{
    const owner='warm';
    groups[0].sessions[2].status='failed';
    folder.avatarUrl='data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#147d70" rx="6"/><path d="M9 16h14M16 9v14" stroke="white" stroke-width="3"/></svg>');
    folder.entries=[{...folder.entries[0],avatarUrl:folder.avatarUrl}];
    window.warmIcon=folder.avatarUrl;
    storage.store('studio.launchpad.botChats.joined:'+JSON.stringify(owner),[source,release,folder].map(p=>JSON.stringify([p.uri,p.projectId,'main'])),StorageScope.PROFILE,StorageTarget.MACHINE);
    const live={...state,account:{workspaceOwner:owner},workbenchScope:'warm-scope'};
    view.update(live);
    window.cache=()=>storage.get('studio.launchpad.workbench.preview.v2',StorageScope.PROFILE);
    window.restart=()=>{
      view.dispose(); view.element.remove();
      view=newView();document.body.append(view.element);
      view.update({...live,account:undefined,libraryPreview:true,recent:[],builtinProjects:[]});
    };
    window.live=()=>view.update(live);
    window.switchScope=()=>view.update({...live,account:undefined,workbenchScope:'another-scope',libraryLoading:true});
  };
  window.pinFromBot=(id,pinned)=>{groups.flatMap(g=>g.sessions).find(chat=>chat.id===id).pinnedAt=pinned?Date.now():0;view.refreshLibraryActivity();};
  window.reviewerStatus=status=>{groups[1].sessions[0].status=status;view.refreshLibraryActivity();};
  window.runningId=first;
  document.body.append(view.element);
  view.update(document.documentElement.lang==='en'?{...state,recent:[],builtinProjects:[]}:state);
  window.loadLibrary=()=>view.update(state);
  window.changeOwner=()=>view.update({...state,account:{workspaceOwner:'next'}});
  window.resetOwner=()=>{for(const g of groups)g.sessions=[];view.update(state);};
  window.libraryDetail=(uri=folder.uri)=>view.select('library',uri);
  window.remoteFixture=()=>{
    const owner='workbench-owner', projectId=crypto.randomUUID(), uri='https://projects.example.test/remote-projects/'+projectId;
    const remote={uri,projectId,name:'Remote Bot',path:uri,remote:true,kind:'folder',projectType:'bot',
      entries:[{type:'bot',name:'Remote Bot',entryId:'agent',primary:true}]};
    const boardId=crypto.randomUUID(), boardUri='https://projects.example.test/remote-projects/'+boardId;
    const board={...remote,uri:boardUri,path:boardUri,projectId:boardId,name:'Remote board',projectType:'kanban',
      entries:[{type:'kanban',name:'Remote board',entryId:'board',primary:true}]};
    window.remoteLibrary={owner,projects:[remote,board]};
    window.remoteHistory={sessions:[{id:first,title:'Remote calculation with a long title that must fit on one line',status:'running',updatedAt:230,pinnedAt:0},
      {id:second,title:'Remote input',status:'waiting',updatedAt:220,pinnedAt:0}]};
    window.remoteReads=[];
    window.holdRemote=true;
    window.remoteUpdate=()=>view.update({...state,account:{workspaceOwner:owner,signedIn:true},platform:true,builtinProjects:[assistant]});
    window.remoteUpdate();
    window.remoteOpen=()=>libraryDetail(uri);
    return {uri,projectId,owner,first,second,boardUri};
  };
  window.kanbanFixture=()=>{
    window.editorBoardActivity=key=>{window.editorBoard=key;view.refreshLibraryActivity();};
    const builtin={...assistant,uri:'file:///builtin-board',projectType:'kanban',name:'Builtin board',entries:[{type:'kanban',entryId:'main',name:'Dashboard'}]};
    const mixed={...source,entries:[...source.entries,...['overview','tasks'].map(entryId=>({type:'kanban',entryId,name:entryId})),{type:'kanban',entryId:'offline',name:'Disabled',available:false}]};
    const board={...builtin,builtin:false,uri:'file:///board',name:'Standalone',entries:undefined,projectId:crypto.randomUUID()};
    const catalogue={...state,recent:[mixed,board,folder,...['missing','remote','previewOnly','managed'].map(flag=>({...board,uri:board.uri+flag,[flag]:true}))],builtinProjects:[assistant,builtin]};
    window.boardOwner=owner=>view.update({...catalogue,account:{workspaceOwner:owner}});
    window.boardOwner('boards');
    view.select('workbench');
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
    view.select('workbench');
  };
  window.multiProject=()=>{
    const multi={...source,uri:'file:///multi',name:'Team',projectId:crypto.randomUUID(),entries:['alpha','beta'].map(entryId=>({type:'bot',entryId,name:'Agent'}))};
    for(const {entryId} of multi.entries)groups.push({key:entryId,uris:[multi.uri],projectId:multi.projectId,entryId,sessions:[]});
    view.update({...state,recent:[multi]});libraryDetail(multi.uri);
  };
  window.joinCopies=uris=>{for(const uri of uris){libraryDetail(uri);document.querySelector('[data-key^="workbench:'+uri+':bot:"]').click();}};
  window.extraChats=enabled=>{
    groups[0].sessions=groups[0].sessions.slice(0,3);
    if(enabled)for(let i=0;i<15;i++)groups[0].sessions.push({id:crypto.randomUUID(),title:'Older '+i,updatedAt:Date.now()-(i+1)*86400000});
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
  window.mixedFixture=()=>{
    window.folderReads=[];
    const project={...source,entries:[...source.entries,{type:'kanban',entryId:'tasks',name:'Tasks'}]};
    const plain={kind:'folder',uri:'file:///docs',name:'Documents',path:'/docs',artwork:{}};
    const remote={...plain,name:'Web files',path:'/web',uri:'vscode-remote://host/web'};
    const owner='mixed';
    for(const [name,id] of [['botChats','main'],['workflows','build'],['kanban','tasks']]){
      storage.store('studio.launchpad.'+name+'.joined:'+JSON.stringify(owner),
        [JSON.stringify([source.uri,source.projectId,id])],StorageScope.PROFILE,StorageTarget.MACHINE);
    }
    groups[0].sessions=[{id:first,title:'Live conversation',workdir:'/docs',messageCount:2,updatedAt:Date.now()+1000,status:'running',executingUri:source.uri,pinnedAt:100}];
    workflows[0].key=groups[0].key;
    view.update({...state,account:{workspaceOwner:owner},recent:[project,plain,remote],builtinProjects:[]});
    view.select('workbench');
  };
  window.slowFixture=()=>{
    const folders=Array.from({length:7},(_,i)=>({kind:'folder',uri:'file:///files'+i,name:'Folder '+i,path:'/files'+i,artwork:{}}));
    const board={...assistant,uri:'file:///delayed',projectType:'kanban',name:'Delayed board',entries:undefined};
    window.pauseNextBoards=true;
    view.update({...state,account:{workspaceOwner:'slow'},recent:folders,builtinProjects:[board]});
    view.select('workbench');
  };
  window.signInFixture=web=>{
    const folder=name=>({name,path:'/'+name,kind:'folder',uri:(web?'vscode-remote://host/':'file:///')+name,artwork:{}});
    const first=folder('One'), second=folder('Two'), earlier=folder('Earlier');
    const account=(owner,recent,flags={})=>view.update({...state,platform:true,builtinProjects:[],recent,workbenchScope:owner,
      account:{workspaceOwner:owner,scopeKey:owner==='local'?undefined:owner,hasAccount:owner!=='local',signedIn:owner!=='local'},...flags});
    const command=(id,...args)=>CommandsRegistry.getCommand(id).handler({},...args);
    window.currentGuestFolder=()=>command('studio.internalGetSignInFolder');
    window.signInSettings=visible=>view.setVisible(!visible);
    window.beginSignIn=owner=>account(owner,[],{libraryLoading:true,workbenchScope:undefined});
    window.resumeFolder=(owner,uri)=>command('studio.internalResumeSignInFolder',owner,uri);
    window.showFolders=owner=>account(owner,[first,second,earlier]);
    window.addAutomaticFolder=()=>command('studio.internalAddToWorkbench','local','file:///Earlier',true);
    window.joinedFolders=owner=>storage.getObject('studio.launchpad.folders.joined:'+JSON.stringify(owner),StorageScope.PROFILE,[]).map(key=>JSON.parse(key)[0]);
    window.showFolders('local');
    view.addProjects(['file:///One','file:///Two'],true,'folderImport');
  };
  window.importFixture=()=>{
    groups[0].sessions=[];
    const project={...source,name:'Downloaded',entries:[...source.entries].reverse(),artwork:{}};
    const add=(owner,uri,reveal=false)=>CommandsRegistry.getCommand('studio.internalAddToWorkbench').handler({},owner,uri,reveal);
    const update=(owner,rows)=>view.update({...state,recent:rows,builtinProjects:[],account:{workspaceOwner:owner}});
    update('install',[]);
    window.refreshImports=()=>update('install',[project]);
    const incoming={kind:'folder',uri:'file:///Incoming',name:'Incoming',path:'/Incoming',artwork:{}};
    window.startImport=()=>add('install',incoming.uri,true);
    window.finishImport=()=>update('install',[project,incoming]);
    window.queueLate=()=>{
      const late={kind:'folder',uri:'file:///other',name:'Other',path:'/other',artwork:{}};
      add('install',late.uri);
      update('other',[late]);
    };
    const rejected=add('previous',project.uri);
    const accepted=add('install',project.uri,true);
    update('install',[{uri:project.uri,kind:'folder',name:'Uninspected',path:project.path}]);
    return [rejected,accepted];
  };
  window.stopChat=()=>{view.dispose();storage.dispose();};
` }, tsconfig: `${kernel}src/tsconfig.json`, bundle: true, write: false, platform: 'browser', format: 'iife', outdir: 'unused', loader: { '.ttf': 'dataurl', '.woff2': 'dataurl' } });
async function setRecents(page, open) {
  const toggle=page.locator('.lp-chat-tree .lp-index-recent .lp-section-toggle');
  await toggle.waitFor();
  if (await toggle.getAttribute('aria-expanded') !== String(open)) await toggle.click();
}

async function checkOuterToolsResize(page, tools, body, lang) {
  const guide = page.locator('.lp-tools-resize-preview');
  const frames = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const layouts = () => page.evaluate(() => previewParts[0].layouts);
  const guideX = () => guide.evaluate(layer =>
    layer.getBoundingClientRect().right + new DOMMatrix(getComputedStyle(layer, '::before').transform).m41);
  await frames();
  const initial = await tools.boundingBox(), chat = await body.boundingBox(), before = await layouts();
  assert.ok(initial.width > 300 && initial.x >= chat.x + chat.width);
  const start = async () => {
    await page.mouse.move(initial.x - 2, initial.y + 40);
    await page.mouse.down();
  };
  await start();
  for (const delta of [36, 122, 80]) {
    await page.mouse.move(initial.x - 2 - delta, initial.y + 40, { steps: 5 });
    await frames();
    assert.ok(Math.abs(await guideX() - (initial.x - delta)) < 2, 'The guide follows the pointer');
    assert.deepEqual(await body.boundingBox(), chat);
    assert.deepEqual(await tools.boundingBox(), initial);
    assert.equal(await layouts(), before, 'Dragging must not repeatedly lay out the embedded editor');
  }
  await page.mouse.up();
  await frames();
  assert.equal(await guide.count(), 0);
  assert.ok(Math.abs((await tools.boundingBox()).width - initial.width - 80) <= 1);
  assert.equal(await layouts(), before + 1);
  assert.equal(await page.evaluate(() => original.surface.dataset.draft), 'pending draft');
  await page.locator('.lp-chat-tools:visible > .monaco-sash').dblclick();
  await frames();
  assert.deepEqual(await tools.boundingBox(), initial);
  const reset = await layouts();
  await start();
  await page.mouse.move(chat.x + 10, initial.y + 40);
  await frames();
  assert.ok(Math.abs(await guideX() - (chat.x + 360)) < 2, 'The preview respects the minimum conversation width');
  await page.mouse.move(initial.x + initial.width - 20, initial.y + 40);
  await frames();
  assert.ok(Math.abs(await guideX() - (initial.x + initial.width - 320)) < 2, 'The preview respects the minimum Tools width');
  await page.keyboard.press('Escape');
  assert.equal(await guide.count(), 0);
  await page.mouse.up();
  await start();
  await page.mouse.move(initial.x - 60, initial.y + 40);
  await guide.waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await page.mouse.move(initial.x - 100, initial.y + 40);
  await page.mouse.up();
  await frames();
  assert.equal(await guide.count(), 0);
  assert.deepEqual(await tools.boundingBox(), initial);
  assert.equal(await layouts(), reset);
  console.log(lang, 'Outer Tools divider previews without reflow, applies one layout, resets and cancels');
  return chat;
}

async function checkToolsSettings(page, tools, lang) {
  assert.equal(inventory.launchpadWorkbench.settingsTab, true);
  const settings = tools.locator('.lp-tools-tab[data-tool=settings]');
  const search = tools.locator('.test-settings-search');
  const open = async () => {
    await tools.locator('.lp-tools-add').click();
    await page.evaluate(() => chatMenu.find(item => item.id === 'studio.launchpadTools.open.settings').run());
  };
  const chat = page.locator('#lp-page-workbench .lp-chat-body');
  const bounds = await chat.boundingBox();
  await page.evaluate(() => { window.holdSettings = true; });
  await open();
  await tools.locator('.lp-tools-settings .studio-loading').waitFor();
  assert.equal(await settings.getByRole('tab').getAttribute('aria-selected'), 'true');
  assert.equal(await settings.getByRole('tab').getAttribute('aria-label'), lang === 'zh-cn' ? '设置' : 'Settings');
  await open();
  assert.equal(await page.evaluate(() => settingsTabs.length), 1);
  assert.equal(await page.evaluate(() => chatMenu.find(a => a.id === 'studio.launchpadTools.open.settings').checked), true);
  await page.evaluate(() => { window.holdSettings = false; settingsTabs[0].ready(); });
  await search.fill('font');
  await tools.locator('[data-tool=editor] .lp-tools-tab-select').click();
  assert.equal(await search.isVisible(), false);
  assert.equal(await page.evaluate(() => settingsTabs[0].visible), false);
  await settings.getByRole('tab').click();
  assert.equal(await search.inputValue(), 'font');
  assert.equal(await page.evaluate(() => settingsTabs[0].visible), true);
  assert.deepEqual(await chat.boundingBox(), bounds);
  assert.equal(await page.locator('.studio-launchpad-settings').count(), 0);
  assert.equal(await page.evaluate(() => original.surface.dataset.draft), 'pending draft');
  await settings.locator('.lp-tools-tab-close').click();
  assert.equal(await page.evaluate(() => settingsTabs[0].token.isCancellationRequested), true);
  assert.equal(await search.count(), 0);
  await tools.locator('.lp-tools-tab.active[data-tool=editor]').waitFor();
  await page.evaluate(() => { window.holdSettings = true; });
  await open();
  await tools.locator('.lp-tools-settings .studio-loading').waitFor();
  await settings.locator('.lp-tools-tab-close').click();
  await page.evaluate(() => { settingsTabs[1].ready(); window.holdSettings = false; });
  assert.equal(await page.evaluate(() => settingsTabs[1].token.isCancellationRequested), true);
  assert.equal(await settings.count(), 0);
  assert.equal(await tools.locator('.lp-tools-settings').count(), 0);
  console.log(lang, 'Settings opened in one retained Tools tab and left the Bot draft and editor intact');
}

async function checkToolsFilesResize(page, tools, lang) {
  assert.equal(inventory.launchpadWorkbench.resizableFileList, true);
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 1880, height: viewport.height });
  const toggle = tools.locator('.lp-tools-files');
  const list = tools.locator('.lp-tools-files-pane');
  const editor = tools.locator('.lp-tools-editor-slot');
  const handle = tools.getByRole('separator', { name: lang === 'zh-cn' ? '调整文件列表宽度' : 'Resize file list' });
  const width = async node => Math.round((await node.boundingBox()).width);
  const drag = async dx => {
    const { x, y, height } = await list.boundingBox();
    await page.mouse.move(x, y + height / 2);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + height / 2, { steps: 6 });
    await page.mouse.up();
  };
  await toggle.click();
  await handle.waitFor();
  await list.locator('.sf-label').first().waitFor();
  const before = await width(list), outer = await tools.boundingBox();
  const reads = await page.evaluate(() => folderReads.length);
  await drag(-85);
  const expanded = await width(list);
  assert.ok(expanded > 280 && Math.abs(expanded - before - 85) <= 1, JSON.stringify({ before, expanded }));
  assert.deepEqual(await tools.boundingBox(), outer);
  await page.waitForFunction(() => previewParts[0].size[0] === previewParts[0].host.parentElement.clientWidth);
  assert.equal(await page.evaluate(() => savedToolsFilesWidth()), expanded);
  assert.equal(await page.evaluate(() => folderReads.length), reads);
  await handle.press('ArrowRight');
  assert.equal(await width(list), expanded - 12);
  await handle.press('ArrowLeft');
  assert.equal(await width(list), expanded);
  await page.setViewportSize(viewport);
  assert.ok((await width(list)) < expanded && (await width(editor)) >= 190);
  await handle.click();
  assert.equal(await page.evaluate(() => savedToolsFilesWidth()), expanded, 'a click in a narrow window must not overwrite the preferred width');
  await page.setViewportSize({ width: 1880, height: viewport.height });
  assert.equal(await width(list), expanded);
  await toggle.click();
  assert.equal(await handle.count(), 0);
  await toggle.click();
  assert.equal(await width(list), expanded);
  await drag(300);
  assert.equal(await width(list), 160);
  await drag(-600);
  assert.equal(await width(editor), 240);
  await handle.dblclick();
  assert.equal(await width(list), before);
  assert.equal(await page.evaluate(() => savedToolsFilesWidth()), undefined);
  await toggle.click();
  await page.setViewportSize(viewport);
  console.log(lang, 'Tools file list drag, independent width, keyboard, narrow layout, persistence and reset passed');
}

async function checkHistorySelection(rail, selected, other) {
  await selected.waitFor();
  await other.waitFor();
  assert.equal(await selected.getAttribute('aria-current'),'true');
  assert.equal(await other.getAttribute('aria-current'),'false');
  assert.equal(await rail.locator('.lp-chat-link[aria-current=true], .lp-index-row[aria-current=page]').count(),1);
}

async function checkRecentRow(row, title) {
  await row.waitFor();
  assert.deepEqual(await row.evaluate(link => ({
    icon: link.firstElementChild?.matches('img,.codicon'),
    children: link.childElementCount,
    title: link.textContent,
    wrap: getComputedStyle(link.querySelector('.lp-chat-text > span')).whiteSpace,
  })), {icon:true, children:2, title, wrap:'nowrap'});
}

async function checkProjectToggle(page, project, activeChat) {
  const button = await project.elementHandle();
  const runningChat = await activeChat.elementHandle();
  const name = project.locator('.lp-project-name');
  await name.hover({position:{x:10,y:8}});
  assert.equal(await button.evaluate(row=>getComputedStyle(row.closest('.lp-sidebar-scroll')).scrollbarGutter),'stable',
    'project actions must stay aligned when expanding adds a scrollbar');
  for (let clickCount=1; clickCount<=3; clickCount++) {
    await page.mouse.down({clickCount});
    assert.equal(await page.evaluate(()=>getSelection().isCollapsed),true,'rapid toggles must not flash a text selection while the mouse is down');
    await page.mouse.up({clickCount});
    assert.equal(await project.getAttribute('aria-expanded'),String(clickCount%2===1));
    assert.equal(await button.evaluate(row=>row===document.activeElement),true,'the same project button keeps focus');
    assert.equal(await runningChat.evaluate(row=>row.isConnected),true,'toggling a project keeps the other running conversation mounted');
  }
  const {x,y} = await name.boundingBox();
  await page.mouse.down();
  await page.mouse.move(x+40,y+8,{steps:4});
  await page.mouse.up();
  assert.ok(await page.evaluate(()=>getSelection().toString().trim()),'the project name is still selectable by dragging');
  assert.equal(await project.getAttribute('aria-expanded'),'true','selecting text does not toggle the project');
  await page.keyboard.press('Enter');
  assert.equal(await project.getAttribute('aria-expanded'),'false');
  await page.keyboard.press('Space');
  assert.equal(await project.getAttribute('aria-expanded'),'true');
}

async function checkProjectAlignment(page) {
  const tree = page.locator('.lp-chat-tree');
  const positions = await tree.evaluate(tree => {
    const left = tree.getBoundingClientRect().left;
    return ['pinned-chats', 'pinned', 'projects', 'recent'].map(section => {
      const list = tree.querySelector('.lp-index-' + section + ' > .lp-index-list');
      const rows = list.querySelectorAll(':scope > .lp-index-line > .lp-index-row, :scope > .lp-chat-row > .lp-chat-link');
      return [...rows].map(row => row.firstElementChild.getBoundingClientRect().left - left);
    });
  });
  assert.ok(positions.every(group => group.length > 0), 'all four sections contain top-level rows');
  assert.ok(positions.flat().every(left => left === 6), 'project and history icons must share the same left edge: ' + JSON.stringify(positions));
  assert.equal(await tree.locator(':is(.lp-index-pinned,.lp-index-projects) .lp-purpose').count(),0,'live and cached project rows omit type labels');
}

async function checkSidebarScroll(page) {
  const sidebar = page.locator('.lp-sidebar');
  const rail = page.locator('.lp-chat-rail');
  const actions = rail.locator('.lp-chat-actions');
  const scroll = rail.locator('.lp-sidebar-scroll');
  const navigation = scroll.locator('.lp-tabs');
  const projects = scroll.locator('.lp-index-projects');
  await scroll.evaluate(node => { node.scrollTop = 0; });
  const [sidebarBox, scrollBox, toolbar, task, importButton, nav, list] = await Promise.all([
    sidebar.boundingBox(), scroll.boundingBox(),
    actions.boundingBox(), actions.locator('.lp-workbench-new').boundingBox(), actions.locator('.lp-chat-add').boundingBox(),
    navigation.boundingBox(), projects.boundingBox(),
  ]);
  const borderEnd = await sidebar.evaluate(node => parseFloat(getComputedStyle(node).borderInlineEndWidth) || 0);
  assert.ok(Math.abs((sidebarBox.x + sidebarBox.width - borderEnd) - (scrollBox.x + scrollBox.width)) <= 1,
    `sidebar scroll area should sit flush against the sidebar resize border: sidebar=${JSON.stringify(sidebarBox)} scroll=${JSON.stringify(scrollBox)}`);
  assert.ok(Math.abs(nav.x - toolbar.x) <= 1,
    `sidebar scroll content should align with the fixed toolbar on the left: nav=${JSON.stringify(nav)} toolbar=${JSON.stringify(toolbar)}`);
  assert.ok((scrollBox.x + scrollBox.width) - (nav.x + nav.width) <= 14,
    `sidebar list items should not reserve redundant right gutter outside the scrollbar: scroll=${JSON.stringify(scrollBox)} nav=${JSON.stringify(nav)}`);
  assert.ok(task.x < importButton.x && Math.abs(importButton.x + importButton.width - toolbar.x - toolbar.width) < 1);
  await scroll.hover({position:{x:12,y:18}});
  await page.mouse.wheel(0,240);
  await page.waitForFunction(() => document.querySelector('.lp-sidebar-scroll').scrollTop > 0);
  assert.deepEqual(await actions.boundingBox(),toolbar,'the New task and Import toolbar stays fixed');
  const [scrolledNav, scrolledList] = await Promise.all([navigation.boundingBox(),projects.boundingBox()]);
  assert.ok(scrolledList.y < list.y && Math.abs(list.y - scrolledList.y - (nav.y - scrolledNav.y)) < 1,
    'navigation and project rows scroll together below the fixed toolbar');
  await scroll.evaluate(node => { node.scrollTop = 0; });
}

async function checkHomeOrderMotion(page, home) {
  const boxes = () => home.evaluateAll(rows => rows.map(row => {
    const { x, y } = row.getBoundingClientRect();
    return { x, y };
  }));
  const initial = await boxes();
  const source = initial.at(-1), target = initial[2];
  const move = async (box, dx, dy) => {
    await page.mouse.move(box.x + 24 + dx, box.y + 28 + dy, { steps: 4 });
    await page.waitForFunction(({x,y}) => {
      const row = document.querySelector('.lp-workbench-projects .lp-order-source')?.getBoundingClientRect();
      return row && Math.abs(row.x - x) < 1 && Math.abs(row.y - y) < 1;
    }, { x: box.x + dx, y: box.y + dy });
  };
  const start = async () => {
    await page.mouse.move(source.x + 24, source.y + 28);
    await page.mouse.down();
  };
  const settled = () => page.waitForFunction(() => !document.querySelector('.lp-order-slot,.lp-order-source,.lp-order-slide'));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await start();
  const half = (source.y - initial[4].y) / 2;
  await move(source, 5, -half - 6);
  await move(source, 5, -half + 1);
  assert.deepEqual((await boxes())[4], source, 'crossing the midpoint opens a slot without jitter at the boundary');
  await move(target, 16, -8);
  assert.equal(await home.nth(2).evaluate(row => getComputedStyle(row).transitionDuration), '0s');
  assert.deepEqual((await boxes()).slice(2,5), initial.slice(3), 'reduced motion still previews the insertion immediately');
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await settled();
  assert.deepEqual(await boxes(), initial);

  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.locator('.lp-titlebar .lp-current-page').click();
  await home.first().waitFor();
  const motion = await page.evaluateHandle(() => {
    const seen = new Set();
    const list = document.querySelector('.lp-workbench-projects');
    const record = event => {
      if (event.propertyName === 'translate') { seen.add(event.target.classList.contains('lp-order-landing') ? 'drop' : 'shift'); }
    };
    list.addEventListener('transitionrun', record);
    return () => { list.removeEventListener('transitionrun', record); return [...seen]; };
  });
  await start();
  await move(source, 10, -1);
  await move(target, 22, -9);
  await move(initial[4], 12, 4);
  await move(target, 18, -7);
  await home.evaluateAll(rows => Promise.all(rows.flatMap(row => row.getAnimations().map(animation => animation.finished))));
  assert.deepEqual((await boxes()).slice(0,5), [...initial.slice(0,2), ...initial.slice(3)], 'only intervening projects make room before release');
  await page.mouse.up();
  await settled();
  assert.deepEqual(await motion.evaluate(read => read()), ['shift', 'drop']);
  await motion.dispose();
  assert.deepEqual(await boxes(), initial, 'the list settles back on its grid');
  assert.equal(await home.nth(2).locator('.lp-workbench-project-name').innerText(), 'Notes');
}

async function checkWorkbenchOrder(page) {
  assert.deepEqual(inventory.launchpadWorkbench.manualOrder,['projects','pinned','pinned-chats']);
  assert.equal(inventory.launchpadWorkbench.interactiveHover,true);
  await page.setViewportSize({width:1280,height:1000});
  await page.addStyleTag({content:'body{--vscode-foreground:#ddd;--vscode-descriptionForeground:#aaa;--vscode-editor-background:#121314;--vscode-editorWidget-background:#222;--vscode-sideBar-background:#171819;--vscode-textLink-foreground:#69ade5}'});
  await page.evaluate(()=>orderFixture());
  const tree=page.locator('.lp-chat-tree');
  const projects=tree.locator('.lp-index-projects .lp-index-row');
  const pinned=tree.locator('.lp-index-pinned .lp-index-row');
  const records=tree.locator('.lp-index-pinned-chats .lp-chat-link');
  const recent=tree.locator('.lp-index-recent .lp-chat-link');
  const home=page.locator('.lp-workbench-home .lp-workbench-project');
  const names=rows=>rows.locator('.lp-project-name').allTextContents();
  const titles=rows=>rows.locator('.lp-chat-text > span').allTextContents();
  const regular=['Research','Build','Notes','Reviewer'];
  const reordered=['Reviewer','Research','Build','Notes'];
  const recordTitles=['Instance chat','Pinned chat','Pinned run'];
  const orderedRecords=['Pinned run','Instance chat','Pinned chat'];
  const marker=page.locator('[data-order-drop]');
  const drag=async(from,to,mode)=>{
    const a=await from.boundingBox(), b=await to.boundingBox();
    const offset=mode==='label'?70:14;
    await page.mouse.move(a.x+offset,a.y+a.height/2);
    await page.mouse.down();
    await page.mouse.move(b.x+offset,b.y+b.height/2,{steps:10});
    if(mode==='cancel'){
      await marker.waitFor();
      const previous=await from.elementHandle();
      await page.evaluate(()=>refreshOrder());
      await page.waitForFunction(row=>!row.isConnected,previous);
      await marker.waitFor();
      assert.ok(Math.abs((await from.boundingBox()).y-b.y-(b.height-a.height)/2)<1,'refresh keeps the grabbed project under the pointer');
      assert.ok(await active.evaluate(row=>!!row.closest('.lp-order-source')),'expanded history travels with its project');
      await page.keyboard.press('Escape');
    }
    else if(mode==='outside') await marker.waitFor({state:'detached'});
    else {
      await marker.waitFor();
      if(mode==='label' && process.env.STUDIO_ORDER_SCREENSHOT) await tree.screenshot({path:process.env.STUDIO_ORDER_SCREENSHOT});
    }
    await page.mouse.up();
    await marker.waitFor({state:'detached'});
    await page.waitForFunction(()=>!document.querySelector('.lp-order-source,.lp-order-slot,.lp-order-slide'));
  };
  const active=tree.locator('.lp-chat-history [aria-current=true]').filter({hasText:'Active chat'});
  await active.waitFor();
  assert.deepEqual(await names(projects),regular);
  assert.deepEqual(await names(pinned),['Research','Board']);
  assert.deepEqual(await titles(records),recordTitles);
  const recents=await titles(recent);
  const before=await page.evaluate(()=>actions.slice());
  await drag(projects.last(),projects.first(),'cancel');
  await drag(pinned.first(),records.first(),'outside');
  assert.deepEqual(await names(projects),regular);
  assert.deepEqual(await names(pinned),['Research','Board']);
  await drag(projects.last(),projects.first());
  assert.deepEqual(await names(projects),reordered);
  await active.waitFor();
  await drag(pinned.first(),pinned.last());
  assert.deepEqual(await names(pinned),['Board','Research']);
  await drag(records.last(),records.first(),'label');
  assert.deepEqual(await titles(records),orderedRecords);
  assert.deepEqual(await titles(recent),recents);
  assert.equal(await recent.first().getAttribute('data-order-section'),null);
  await records.first().press('Alt+ArrowDown');
  assert.equal(await records.nth(1).evaluate(row=>row===document.activeElement),true);
  await records.nth(1).press('Alt+ArrowUp');
  await page.evaluate(()=>refreshOrder());
  await active.waitFor();
  assert.deepEqual(await titles(records),orderedRecords);
  assert.deepEqual(await page.evaluate(()=>actions),before,'moving rows never navigates, pins or creates a new conversation');
  await page.evaluate(()=>restartOrder());
  await projects.first().waitFor();
  assert.deepEqual(await names(projects),reordered);
  assert.deepEqual(await names(pinned),['Board','Research']);
  assert.deepEqual(await titles(records),orderedRecords);
  await page.evaluate(()=>orderAccount('other'));
  await projects.locator('..').locator('[data-kind=workflow]').waitFor();
  assert.deepEqual(await names(projects),regular);
  assert.deepEqual(await titles(records),recordTitles);
  await page.evaluate(()=>orderAccount('sort'));
  await active.waitFor();
  assert.deepEqual(await names(projects),reordered);
  assert.deepEqual(await titles(records),orderedRecords);
  await page.locator('#lp-tab-workbench').click();
  await home.first().waitFor();
  assert.deepEqual(await home.locator('.lp-workbench-project-name > .lp-ellipsis').allTextContents(),
    ['Research · Board','Research','Reviewer','Research','Research · Build','Notes']);
  await checkHomeOrderMotion(page,home);
  assert.deepEqual(await names(projects),['Notes','Reviewer','Research','Build']);
  const tip=page.locator('.lp-workbench-tip:popover-open');
  const instance=projects.filter({hasText:'Reviewer'});
  await instance.press('Alt+Enter');
  await tip.waitFor();
  await page.keyboard.press('Escape');
  assert.ok(await instance.evaluate(row=>row===document.activeElement));
  await instance.hover();
  await tip.locator('[data-identity=source]').waitFor();
  const previous=await instance.elementHandle();
  await page.evaluate(()=>refreshOrder());
  await page.waitForFunction(row=>!row.isConnected,previous);
  assert.ok(await tip.isVisible(),'background history refresh must not dismiss an interactive hover');
  // Traverse the neighbouring entry slowly on the way to the lower half of the card.
  const a=await instance.boundingBox(), b=await tip.boundingBox();
  for(let i=1;i<=12;i++){
    await page.mouse.move(a.x+a.width/2+(b.x+32-a.x-a.width/2)*i/12,a.y+14+(b.y+b.height-54-a.y-14)*i/12);
    await page.waitForTimeout(55);
  }
  await tip.locator('[data-identity=source]').waitFor();
  if(process.env.STUDIO_CLICK_TIP_SCREENSHOT) await page.screenshot({path:process.env.STUDIO_CLICK_TIP_SCREENSHOT});
  await tip.locator('[data-identity=source]').click();
  await page.locator('.lp-project-details [data-key="workbench:file:///source:bot:main"]').waitFor();
  await page.locator('.lp-titlebar .lp-back-home').click();
  await instance.hover();
  await tip.locator('[data-identity=entry]').click();
  await page.locator('.lp-chat-surface[data-uri="file:///source"]:not([inert])').waitFor();
  await instance.hover();
  await tip.locator('[data-identity=folder]').click();
  await page.locator('.studio-folder:not([inert]) .sf-crumbs').getByText('Notes').waitFor();
  await instance.hover();
  await tip.locator('button').filter({hasText:'2 条对话'}).click();
  await instance.locator('..').locator('.lp-chat-history').getByText('Active chat').waitFor();
  await page.locator('#lp-tab-workbench').click();
  await instance.hover();
  await tip.getByText('/notes',{exact:true}).click();
  assert.deepEqual(await page.evaluate(()=>folderOpens),['/notes']);
  await instance.hover();
  await page.evaluate(()=>{window.botSourceTarget.projectDirectory='/missing';});
  await tip.locator('[data-identity=source]').click();
  await page.waitForFunction(()=>actions.at(-1)[0]==='warn');
  assert.ok(await home.first().isVisible(),'unavailable sources never select a different copy');
  await page.evaluate(()=>longOrder());
  await page.setViewportSize({width:1280,height:560});
  const first=tree.locator('[data-uri="file:///scroll0"]');
  await first.waitFor();
  const scroll=page.locator('.lp-sidebar-scroll');
  await scroll.evaluate(el=>{el.scrollTop=0;});
  const start=await first.boundingBox(), bounds=await scroll.boundingBox();
  await page.mouse.move(start.x+14,start.y+12);await page.mouse.down();
  await page.mouse.move(start.x+14,bounds.y+bounds.height-8,{steps:8});
  await page.waitForFunction(()=>document.querySelector('.lp-sidebar-scroll').scrollTop>150);
  assert.ok(Math.abs((await first.boundingBox()).y-(bounds.y+bounds.height-20))<1,'auto-scroll preserves the pointer offset');
  await page.keyboard.press('Escape');await page.mouse.up();
  assert.equal(await projects.first().getAttribute('data-uri'),'file:///scroll0');
  assert.equal(await marker.count(),0);
  console.log('Workbench manual order, pinned history, scoped restore and interactive hover passed');
}

const browser = await chromium.launch({ headless: true, executablePath: process.env.STUDIO_START_TEST_BROWSER_PATH });
try {
  for (const lang of ['remote-zh', 'remote-en', 'sign-in-zh', 'sign-in', 'assistant-zh', 'order-zh', 'instances-zh', 'orbit-zh', 'update-zh', 'update', 'zh-cn', 'en', 'warm', 'warm-zh', 'folder-reload']) {
    const warm = lang.startsWith('warm'), zh = lang.endsWith('-zh');
    const page = await browser.newPage({ viewport: { width: 1280, height: 780 }, deviceScaleFactor: lang==='orbit-zh'||lang==='instances-zh'?2:1 });
    page.setDefaultTimeout(4000);
    const errors = [];
    page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
    await page.route('http://localhost/**', route => route.fulfill({ contentType: 'text/html', body: `<!DOCTYPE html><html lang="${zh ? 'zh-cn' : lang}"><body class="monaco-workbench studio-launchpad-window ${lang === 'en' ? 'floating-panels' : ''}"></body></html>` }));
    await page.goto('http://localhost/');
    await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith('.css')).text });
    await page.addStyleTag({ content: `body{--vscode-gitDecoration-modifiedResourceForeground:#d6ab70;--vscode-foreground:#303030;--vscode-descriptionForeground:#6c7075;--vscode-editor-background:white;--vscode-sideBar-background:#f7f8fb;--vscode-textLink-foreground:#006bca;--vscode-charts-green:#1a914c;--vscode-editorWarning-foreground:#946000;--vscode-errorForeground:#b42318}` });
    // Exercise foreground-only navigation on memory-constrained devices.
    await page.evaluate(memory => Object.defineProperty(navigator, 'deviceMemory', {value:memory, configurable:true}),warm?8:2);
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith('.js')).text });
    if (lang.startsWith('sign-in')) {
      const browse=page.locator('.lp-dialog[open]').getByRole('button',{name:zh?'直接浏览':'Browse folder'});
      const current=name=>page.locator('.lp-chat-surface:not([inert]) .sf-crumbs').getByText(name,{exact:true});
      const row=name=>page.locator('.lp-chat-tree .lp-index-projects .lp-index-row').filter({hasText:name});
      await page.evaluate(web=>signInFixture(web),!zh);
      await browse.click();
      await current('One').waitFor();
      await page.evaluate(()=>addAutomaticFolder());
      await browse.click();
      await current('Earlier').waitFor();
      assert.equal(await page.evaluate(()=>currentGuestFolder()),undefined,'an internal add is not a manual import');
      await row('Two').click();
      await browse.click();
      await current('Two').waitFor();
      await page.locator('#lp-tab-library').click();
      assert.equal(await page.evaluate(()=>currentGuestFolder()),undefined,'a background folder is not an active selection');
      await row('Two').click();
      await current('Two').waitFor();
      const uri=await page.evaluate(()=>{signInSettings(true);return currentGuestFolder();});
      assert.equal(uri,'file:///Two','settings may cover the selected folder');
      await page.evaluate(uri=>{
        beginSignIn('A');
        resumeFolder('B','file:///One');
        resumeFolder('A',uri);
        showFolders('A');
      },uri);
      assert.deepEqual(await page.evaluate(()=>joinedFolders('A')),['file:///Two'],'membership survives closing Studio from settings');
      await page.evaluate(()=>signInSettings(false));
      await current('Two').waitFor();
      assert.deepEqual(await page.evaluate(()=>joinedFolders('A')),['file:///Two']);
      assert.equal(await browse.count(),0,'sign-in must not repeat the folder Bot prompt');
      await page.evaluate(()=>showFolders('local'));
      await current('Two').waitFor();
      assert.equal(await page.evaluate(()=>currentGuestFolder()),undefined,'restoring a guest selection after logout must not re-arm it');
      await page.evaluate(()=>{beginSignIn('B');resumeFolder('B','file:///Two');showFolders('C');});
      await row('Two').waitFor({state:'detached'});
      assert.deepEqual(await page.evaluate(()=>[joinedFolders('B'),joinedFolders('C')]),[[],[]]);
      assert.deepEqual(errors,[]);
      console.log('Only the active, manually imported guest folder follows sign-in ('+(zh?'desktop':'web')+')');
      await page.evaluate(()=>stopChat());await page.close();continue;
    }
    if (lang==='assistant-zh') {
      assert.deepEqual(inventory.workbenchAssistant, {besideAssistant:true,automaticFolder:['folder','source','folderBot'],resumeLastConversation:true});
      await page.evaluate(()=>assistantToolsFixture());
      const toggle=page.locator('.lp-chat-tools-toggle:visible');
      for (const [key,directory] of [['files','/files'],['source','/source'],['review.code-workspace','/Documents/Project'],['assistant',undefined]]) {
        const row=page.locator('.lp-index-row[data-uri="file:///'+key+'"]');
        if (key!=='files') await row.click();
        await page.locator('.lp-index-row[data-selected=true][data-uri="file:///'+key+'"]').waitFor();
        await toggle.click();
        const tools=page.locator('.lp-chat-tools:visible');
        assert.equal(await tools.locator('.lp-tools-card[data-tool=login]').count(),0);
        await tools.locator('.lp-tools-add').click();
        assert.equal(await page.evaluate(()=>chatMenu.some(a=>a.id==='studio.launchpadTools.open.login')),false);
        if(key==='files'){
          await page.evaluate(()=>{window.failSettings=true;});
          await tools.locator('.lp-tools-card[data-tool=settings]').click();
          await tools.getByRole('button',{name:'重试',exact:true}).click();
          await tools.locator('.test-settings-search').waitFor();
          await tools.locator('.lp-tools-tab[data-tool=settings] .lp-tools-tab-close').click();
          await toggle.click();
        }
        await tools.locator('.lp-tools-card[data-tool=assistant]').click();
        await tools.locator('.lp-tools-tab.active[data-tool=assistant]').waitFor();
        const request=await page.evaluate(()=>createdTools.at(-1));
        assert.equal(request.kind,'assistant');
        assert.equal(request.workbench,true);
        assert.equal(request.folderPath,directory);
        assert.ok(request.viewColumn>1);
        const [kind, uri, , entry] = JSON.parse(request.assistantEntry);
        assert.equal(kind,key==='files'?'folder':'bot');
        assert.equal(uri,key==='assistant'?null:'file:///'+key);
        assert.equal(entry,key==='files'?null:'main');
        await page.evaluate(()=>openAssistantTrace());
        await tools.locator('.lp-tools-tab.active[data-tool=trace]').waitFor();
        assert.deepEqual(await page.evaluate(()=>createdTools.at(-1)),{kind:'trace',projectUri:'studio-assistant-tool:proof#entry=main'});
        await tools.locator('.lp-tools-tab[data-tool=assistant] .lp-tools-tab-select').click();
        await tools.locator('.lp-tools-tab.active[data-tool=assistant]').waitFor();
        await tools.locator('.lp-tools-close').click();
      }
      assert.equal(await page.evaluate(()=>createdTools.length),8);
      assert.deepEqual(errors,[]);
      console.log('Workbench assistant opens from folders, sources, folder Bots and the built-in assistant');
      await page.evaluate(()=>stopChat());await page.close();continue;
    }
    if (lang.startsWith('remote-')) {
      if (zh) {
        await page.setViewportSize({width:920,height:650});
        await page.addStyleTag({ content: 'body{--vscode-foreground:#ddd;--vscode-descriptionForeground:#aaa;--vscode-editor-background:#181818;--vscode-sideBar-background:#222;--vscode-textLink-foreground:#69ade5}' });
      }
      const target=await page.evaluate(()=>remoteFixture());
      await page.waitForFunction(()=>document.querySelector('.lp-index-row[data-uri="file:///assistant"]'));
      await page.evaluate(()=>remoteOpen());
      await page.locator('[data-key="workbench:'+target.uri+'"]').click();
      await page.waitForFunction(()=>window.resumeRemote);
      assert.equal(await page.evaluate(()=>requests.flat().some(item=>item.uri.startsWith('https:'))),false);
      assert.equal(await page.evaluate(()=>remoteReads.length),1);
      await page.evaluate(()=>{window.holdRemote=false;resumeRemote();});
      const rail=page.locator('.lp-chat-tree'), row=rail.locator('.lp-index-row[data-uri="'+target.uri+'"]');
      const mark=row.locator('.lp-workbench-remote');
      await mark.waitFor();
      assert.equal(await mark.getAttribute('title'),zh?'远程执行':'Remote execution');
      assert.equal(await row.locator('.lp-index-dot-running,.lp-index-dot-waiting').count(),2);
      const history=rail.locator('.lp-chat-history .lp-chat-link').filter({hasText:'Remote'});
      await history.first().waitFor();
      assert.equal(await history.count(),2);
      await setRecents(page,true);
      const recent=rail.locator('.lp-index-recent .lp-chat-link').filter({hasText:'Remote'});
      const pair=recent.locator(':scope > img.lp-chat-project-mark + .codicon-remote + .lp-chat-text');
      assert.equal(await pair.count(),2);
      assert.equal(await recent.first().locator('img').getAttribute('src'),await row.locator('img').getAttribute('src'));
      const geometry=await recent.first().evaluate(item=>{
        const [avatar,remote,title]=[...item.children].map(node=>node.getBoundingClientRect());
        const text=item.querySelector('.lp-chat-text > span');
        return {ordered:avatar.right<remote.left&&remote.right<title.left,aligned:Math.abs(avatar.y+avatar.height/2-remote.y-remote.height/2)<1,
          trimmed:text.scrollWidth>text.clientWidth&&getComputedStyle(text).textOverflow==='ellipsis',single:item.querySelectorAll('small').length===0};
      });
      assert.deepEqual(geometry,{ordered:true,aligned:true,trimmed:true,single:true});
      if(process.env.STUDIO_REMOTE_RECENT_DIR)await rail.locator('.lp-index-recent').screenshot({path:process.env.STUDIO_REMOTE_RECENT_DIR+'/'+lang+'.png'});
      await recent.first().click();
      await checkHistorySelection(rail,recent.first(),history.first());
      await history.nth(1).click();
      await page.waitForFunction(({uri,second})=>pages.get(uri)?.id===second,target);
      await page.locator('.lp-current-project .lp-workbench-remote').waitFor();
      assert.equal(await page.locator('.lp-chat-tools-toggle').isVisible(),false);
      await page.locator('#lp-tab-workbench').click();
      const card=page.locator('.lp-workbench-project').filter({hasText:'Remote Bot'});
      await card.locator('.lp-workbench-remote').waitFor();
      await card.click();
      const labels=()=>history.locator('.lp-chat-text').allTextContents();
      const beforeLoss=await labels();
      const selectionBeforeLoss=await history.evaluateAll(rows=>rows.findIndex(row=>row.getAttribute('aria-current')==='true'));
      await page.evaluate(()=>{window.remoteHistory={unavailable:true,retryable:true,offline:true,sessions:[]};});
      await page.waitForTimeout(2100);
      await page.evaluate(()=>refreshChats());
      await row.getByText(zh?'离线':'Offline').waitFor();
      assert.equal(await row.locator('.lp-index-dot-running,.lp-index-dot-waiting').count(),0);
      assert.deepEqual(await labels(),beforeLoss);
      assert.deepEqual(await history.allTextContents(),beforeLoss,'stale history must not assert live waiting or running states');
      assert.equal(await history.evaluateAll(rows=>rows.findIndex(row=>row.getAttribute('aria-current')==='true')),selectionBeforeLoss);
      assert.equal(await pair.count(),2,'a disconnect keeps both the project avatar and the remote icon');
      assert.match(await history.first().getAttribute('aria-description'),zh?/上次同步/:/last synced/);
      await row.click();
      await history.first().waitFor({state:'hidden'});
      await row.click();
      await history.first().waitFor();
      const retry=rail.locator('.lp-chat-history button').filter({hasText:zh?'重试':'Retry'});
      await page.evaluate(()=>{window.remoteHistory.offline=false;});
      await retry.click();
      await row.getByText(zh?'重连中':'Reconnecting').waitFor();
      assert.equal(await history.count(),2);
      await page.evaluate(()=>{window.remoteHistory={sessions:[{id:runningId,title:'Back online',status:'success',updatedAt:240,pinnedAt:0}]};});
      await retry.click();
      await row.locator('.codicon-remote').waitFor();
      await rail.locator('.lp-chat-history .lp-chat-link').filter({hasText:'Back online'}).waitFor();
      assert.equal(await history.count(),0);
      await page.evaluate(()=>{window.remoteHistory={unavailable:true,retryable:false,sessions:[]};});
      await page.waitForTimeout(2100);
      await page.evaluate(()=>refreshChats());
      await row.getByText(zh?'不可用':'Unavailable').waitFor();
      assert.equal(await rail.getByText('Back online').count(),0);
      assert.equal(await page.evaluate(uri=>pages.has(uri),target.uri),false);
      await page.evaluate(uri=>libraryDetail(uri),target.boardUri);
      await page.locator('[data-key="workbench:'+target.boardUri+'"]').click();
      const boardRow=rail.locator('.lp-index-row[data-uri="'+target.boardUri+'"]');
      await boardRow.locator('.lp-index-dot-open').waitFor();
      await page.evaluate(uri=>boardPages.get(uri+'#board').phase('running'),target.boardUri);
      await boardRow.locator('.lp-index-dot-running').waitFor();
      await page.locator('#lp-tab-library').click();
      await page.evaluate(()=>refreshChats());
      await page.locator('[data-key="index:'+target.boardUri+'"] .lp-index-dot-running').waitFor({state:'attached'});
      await boardRow.click({button:'right'});
      await page.evaluate(()=>chatMenu.find(item=>item.id==='studio.kanban.stop').run());
      await page.evaluate(()=>refreshChats());
      await page.locator('[data-key="index:'+target.boardUri+'"] .lp-index-dot-open').waitFor({state:'attached'});
      await page.evaluate(()=>changeOwner());
      await row.waitFor({state:'detached'});
      assert.equal(await page.evaluate(uri=>boardPages.has(uri+'#board'),target.boardUri),false);
      assert.equal(await page.evaluate(uri=>pages.has(uri),target.uri),false);
      assert.deepEqual(errors,[]);
      console.log('Remote Workbench passed',lang);
      await page.evaluate(()=>stopChat());await page.close();continue;
    }
    if(lang==='order-zh'){
      await checkWorkbenchOrder(page);
      assert.deepEqual(errors,[]);
      await page.evaluate(()=>stopChat());await page.close();continue;
    }
    if (lang==='instances-zh') {
      assert.deepEqual(inventory.launchpadWorkbench.identityTrail,{row:'endpoints',hover:'all',deduplicateWorkingSource:true});
      const {directory,parent,instances}=await page.evaluate(()=>instanceFixture());
      const rail=page.locator('.lp-chat-tree'), rows=rail.locator('.lp-index-projects > .lp-index-list > .lp-index-line > .lp-index-row');
      const add=async item=>{
        assert.equal(await page.evaluate(uri=>addInstance(uri),item.uri),true);
        await rail.locator('[data-uri="'+item.uri+'"]').waitFor();
      };
      const marks=()=>rows.evaluateAll(rows=>rows.map(row=>[...row.querySelectorAll(':scope > img,:scope > .codicon-folder')].map(icon=>icon.src??'folder')));
      const bot=await page.evaluate(()=>typeIcon('bot'));
      const expected=[['folder',instances[0].botSource.entryAvatarUrl],['folder',bot],[parent.avatarUrl,instances[2].botSource.entryAvatarUrl]];
      await add(instances[0]);
      await page.locator('#lp-tab-workbench').click();
      await page.locator('.lp-workbench-project').filter({hasText:instances[0].name}).click();
      await add(instances[1]);
      await add(instances[2]);
      assert.deepEqual(await marks(),expected,'opening instances never adds their working directory or its project entries');
      await add(directory);
      await page.locator('.lp-dialog[open]').getByRole('button',{name:'直接浏览'}).click();
      assert.deepEqual(await marks(),[['folder'],...expected]);
      assert.equal(await rail.locator('.lp-index-branch,.lp-chat-none').count(),0);
      if(process.env.STUDIO_INSTANCE_SCREENSHOT) await rail.locator('.lp-index-projects').screenshot({path:process.env.STUDIO_INSTANCE_SCREENSHOT});
      const tip=page.locator('.lp-workbench-tip:popover-open');
      const identityRows=tip.locator('[data-identity]');
      const hover=async row=>{
        if(await tip.isVisible()) await page.keyboard.press('Escape');
        await row.hover();
        await tip.waitFor();
        return identityRows.evaluateAll(lines=>lines.map(line=>[line.dataset.identity,line.children[1].textContent,
          line.querySelector('small').textContent,line.querySelector('img')?.src??'folder']));
      };
      const target=rows.filter({hasText:'代码审查'});
      const trail=[['folder',parent.name,'工作目录',parent.avatarUrl],['source','研发助手','来源项目',instances[2].avatarUrl],
        ['entry','评审 Bot','Bot 入口',instances[2].botSource.entryAvatarUrl]];
      assert.deepEqual(await hover(target),trail);
      assert.match(await target.getAttribute('aria-description'),/研发助手.*评审 Bot/);
      assert.equal(await tip.getByText('/tools',{exact:true}).count(),1);
      if(process.env.STUDIO_ORIGIN_SCREENSHOT) {
        const listBox=await rail.boundingBox(), tipBox=await tip.boundingBox();
        await page.screenshot({path:process.env.STUDIO_ORIGIN_SCREENSHOT,clip:{x:0,y:listBox.y-12,
          width:tipBox.x+tipBox.width+22,height:tipBox.y+tipBox.height-listBox.y+34}});
      }
      await tip.locator('.lp-index-pin').click();
      const pinned=rail.locator('.lp-index-pinned .lp-index-row');
      await pinned.waitFor();
      assert.deepEqual(await pinned.locator(':scope > img').evaluateAll(nodes=>nodes.map(image=>image.src)),expected[2]);
      assert.deepEqual(await hover(pinned),trail);
      await tip.locator('.lp-index-pin').click();
      await target.waitFor();
      assert.deepEqual((await hover(rows.first())).map(item=>item[0]),['folder']);
      assert.deepEqual((await hover(rows.nth(1))).map(item=>item[0]),['folder','source','entry']);
      assert.deepEqual((await hover(rows.nth(2))).map(item=>item[0]),['folder','instance']);
      await page.keyboard.press('Escape');
      await tip.waitFor({state:'hidden'});
      await add(instances[3]);
      const twins=rows.filter({hasText:instances[1].name});
      assert.deepEqual((await twins.locator('.lp-variant-location').allTextContents()).sort(),['研发笔记 · 1','研发笔记 · 2']);
      await add(instances[4]);
      assert.deepEqual((await hover(rows.last())).map(item=>item[0]),['workingProject','entry']);
      await page.keyboard.press('Escape');
      await page.setViewportSize({width:360,height:400});
      await page.locator('.lp-window-controls .lp-tool').click();
      await twins.last().scrollIntoViewIfNeeded();
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      const longTrail=await hover(twins.last());
      assert.equal(longTrail.at(-1)[3],bot,'an unconfigured Bot entry does not inherit the source icon');
      assert.ok(await tip.evaluate(node=>node.scrollWidth<=node.clientWidth && node.scrollHeight>node.clientHeight));
      await tip.evaluate(node=>{node.scrollTop=node.scrollHeight;});
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      assert.ok(await tip.evaluate(node=>node.scrollTop>0),'scrolling the origin panel must keep it open');
      await page.setViewportSize({width:1280,height:780});
      await page.waitForFunction(()=>instanceRows()?.length===6);
      assert.equal(await page.evaluate(()=>instanceRows().some(row=>row.botSource||row.identities)),false);
      await page.evaluate(()=>restartInstances());
      await rows.first().waitFor();
      assert.deepEqual(await marks(),[['folder'],...expected,['folder',bot],[parent.avatarUrl,instances[4].botSource.entryAvatarUrl]],
        'startup preserves both endpoint icons without inherited Bot artwork');
      assert.deepEqual(errors,[]);
      console.log('Independent folders and instances: flat rows, custom icons, duplicate names and cached restart passed');
      await page.evaluate(()=>stopChat());await page.close();continue;
    }
    if (lang==='orbit-zh') {
      const [orbit,helper]=await page.evaluate(()=>orbitFixture());
      const rail=page.locator('.lp-chat-tree');
      const rows=rail.locator('.lp-index-projects > .lp-index-list > .lp-index-line > .lp-index-row');
      const checkEntries=async expected=>{
        await rows.last().waitFor();
        const actual=await rows.evaluateAll(async rows=>Promise.all(rows.map(async r=>{
          const icons=[...r.querySelectorAll(':scope > img')];
          await Promise.all(icons.map(img=>img.decode()));
          return [r.querySelector('.lp-project-name').textContent,...icons.map(img=>img.src)];
        })));
        assert.deepEqual(actual,expected.flatMap(p=>p.entries.map(e=>[e.name,p.avatarUrl,e.avatarUrl])));
        assert.equal(await rail.locator('.lp-index-branch,.lp-entry-return,.lp-entry-available,[data-temporary]').count(),0);
      };
      const members=[{...orbit,entries:orbit.entries.slice(0,1)},helper];
      const main=page.locator('.lp-chat-surface:not([inert])[data-board="file:///orbit#main"]');
      await main.waitFor();
      await checkEntries(members);
      const key='file:///orbit#entry=main';
      assert.equal(await page.evaluate(()=>openTrace('file:///orbit#entry=pilot')),false);
      assert.equal(await page.evaluate(key=>openTrace(key),key),true);
      const traceDock=page.locator('.lp-tools-tab.active[data-tool=trace]');
      await traceDock.waitFor();
      assert.deepEqual(await page.evaluate(()=>createdTools),[{kind:'trace',projectUri:key,viewColumn:2}]);
      await page.locator('.lp-tools-close:visible').click();
      assert.equal(await page.evaluate(key=>openTrace(key),key),true);
      await traceDock.waitFor();
      assert.equal(await page.evaluate(()=>createdTools.length),1);
      await page.locator('.lp-tools-close:visible').click();
      await rows.first().hover();
      const tip=page.locator('.lp-workbench-tip:popover-open');
      await tip.waitFor();
      assert.deepEqual(await tip.locator('[data-identity]').evaluateAll(items=>items.map(item=>[item.dataset.identity,item.querySelector('img').src])),
        [['project',orbit.avatarUrl],['entry',orbit.entries[0].avatarUrl]]);
      await page.keyboard.press('Escape');
      for(const id of ['atlas','pilot']){
        assert.equal(await page.evaluate(id=>followEntry(id),id),1);
        await checkEntries(members);
        assert.equal(await rail.locator('.lp-chat-link').count(),0,'preview history stays out of pinned and recent rows');
        await page.locator('.lp-titlebar .lp-entry-return').click();
        await main.waitFor();
      }
      // A catalogue read started before the new pilot turn must not reject its link.
      await page.evaluate(()=>refreshPilot());
      await page.waitForFunction(()=>!!window.resumePilotList);
      assert.equal(await page.evaluate(()=>followNewPilot()),1);
      await page.locator('.lp-titlebar .lp-entry-return').click();
      await main.waitFor();
      // Leaving during the catalogue lookup must not resurrect the abandoned target.
      await page.evaluate(()=>{
        window.delayPilotList=true;
        window.resumePilotList=undefined;
        followEntry('pilot').then(result=>{window.catalogueResult=result;});
      });
      await page.waitForFunction(()=>!!window.resumePilotList);
      await page.locator('.lp-titlebar .lp-entry-return').click();
      await main.waitFor();
      assert.equal(await page.evaluate(()=>{resumePilotList();return window.catalogueResult;}),'cancelled');
      // A missing conversation in a fresh list is still a failure, not a cancellation.
      assert.equal(await page.evaluate(()=>followEntry('pilot',crypto.randomUUID())),undefined);
      await page.locator('.lp-titlebar .lp-entry-return').click();
      await main.waitFor();
      // Back before the destination paints is a cancellation, not a failure 20 seconds later.
      await page.evaluate(()=>{
        window.delayPilotReady=true;
        followEntry('pilot').then(result=>{window.pilotResult=result;});
      });
      await page.waitForFunction(()=>!!window.confirmPilot);
      await page.locator('.lp-titlebar .lp-entry-return').click();
      await main.waitFor();
      await page.waitForFunction(()=>window.pilotResult==='cancelled');
      await page.evaluate(()=>{window.delayPilotReady=false;confirmPilot();});
      await checkEntries(members);
      await page.waitForFunction(()=>orbitCache()?.rows.some(r=>r.selected && r.uri==='file:///orbit'));
      assert.deepEqual(await page.evaluate(()=>orbitCache().rows.filter(r=>r.uri==='file:///orbit').map(r=>r.entryId)),['main']);
      await page.evaluate(()=>restartOrbit('console'));
      await checkEntries(members);
      await page.evaluate(()=>openOrbit(true));
      await rail.locator('[data-entry=pilot]').waitFor();
      await checkEntries([orbit,helper]);
      await rail.locator('[data-entry=pilot]').click();
      await rail.locator('[data-uri="file:///orbit"][data-entry=main]').click();
      await main.waitFor();
      if(process.env.STUDIO_ENTRY_SCREENSHOT) {
        await page.mouse.move(600,300);
        await rail.locator('.lp-index-projects').screenshot({path:process.env.STUDIO_ENTRY_SCREENSHOT});
      }
      await page.waitForFunction(()=>orbitCache()?.scope==='crew' && orbitCache().rows.length===8);
      await rail.locator('[data-entry=atlas]').click({button:'right'});
      await page.evaluate(()=>{window.pauseNextBoards=true;void chatMenu.find(item=>item.id==='studio.kanban.removeKanban').run();});
      await page.locator('.lp-dialog[open]').getByRole('button',{name:'移除',exact:true}).click();
      await page.waitForFunction(()=>!!window.resumeBoards);
      await page.evaluate(()=>restartOrbit('crew'));
      await checkEntries([{...orbit,entries:orbit.entries.filter(e=>e.entryId!=='atlas')},helper]);
      await page.evaluate(()=>resumeBoards());
      assert.deepEqual(errors,[]);
      console.log('Orbit and assistant: flat entry icons, preview navigation, return and membership isolation passed');
      await page.evaluate(()=>stopChat());await page.close();continue;
    }
    if (lang.startsWith('update')) {
      await page.addStyleTag({content:'body{--vscode-progressBar-background:#11867e;--vscode-editor-foreground:#222}'});
      const uri = 'file:///release';
      const transition = page.locator('.lp-workbench-transition');
      const current = page.locator('.lp-chat-surface:not([inert])');
      const status = transition.locator('.lp-transition-status');
      const phase = value => page.evaluate(([uri,value])=>storePhase(uri,value),[uri,value]);
      await page.evaluate(()=>startWarm());
      await page.locator('.lp-index-recent .lp-chat-link').filter({hasText:'Review the proposal'}).click();
      await page.waitForFunction(uri=>pages.get(uri)?.visible,uri);
      const old = await page.evaluate(uri=>pages.get(uri).request,uri);
      for (const step of ['downloading','ready','confirming',null]) {
        await phase(step);
        assert.equal(await current.getAttribute('data-uri'),uri);
        assert.equal(await transition.isVisible(),false);
      }
      await phase('installing');
      await phase(null);
      await page.waitForFunction(uri=>pages.get(uri)?.visible,uri);
      assert.equal(await page.evaluate(uri=>pages.get(uri).request,uri),old,'a stopped preflight keeps the original runtime');
      await phase('installing');
      assert.equal(await current.count(),0,'hide the retiring page before the host closes it');
      await page.evaluate(request=>closePage(request),old);
      assert.equal(await page.locator('.lp-chat-placeholder button').count(),0,'expected retirement is not an open failure');
      assert.equal(await status.textContent(),zh?'正在安装更新 v1.1.0…':'Installing update v1.1.0…');
      assert.ok(await transition.locator('.lp-transition-mark img').isVisible());
      assert.ok(await transition.locator('.lp-transition-track').isVisible());
      if (zh && process.env.STUDIO_UPDATE_SCREENSHOT) await page.screenshot({path:process.env.STUDIO_UPDATE_SCREENSHOT});
      await page.evaluate(uri=>{window.delayPage=uri;window.replacing=true;refreshChats();},uri);
      await page.waitForFunction(()=>window.protectedChats?.includes(runningId));
      assert.ok(await transition.isVisible(),'a catalogue gap must not select a different project');
      assert.equal(await page.evaluate(uri=>pages.has(uri),uri),false,'must not mount while the installation is locked');
      await page.evaluate(fail=>{window.replacing=false;if (fail) window.failList='studio.internalListBotChats';},!zh);
      await phase(null);
      if (!zh) {
        const retry = page.locator('.lp-chat-placeholder button');
        await retry.waitFor();
        await page.evaluate(()=>{window.failList=undefined;});
        await retry.click();
      }
      await page.waitForFunction(uri=>pages.has(uri),uri);
      assert.equal(await page.evaluate(()=>actions.findLast(a=>a[0]==='mount')[3]===runningId),true,'restore the same conversation');
      assert.equal(await status.textContent(),zh?'正在打开对话…':'Opening conversation…');
      await page.evaluate(request=>closePage(request),old);
      assert.ok(await transition.isVisible(),'a stale close cannot dismiss the new frame');
      await page.evaluate(uri=>pages.get(uri).ready(),uri);
      await transition.waitFor({state:'hidden'});
      assert.equal(await current.getAttribute('data-uri'),uri);
      assert.equal(await page.locator('.lp-index-recent .lp-chat-link[aria-current=true]').count(),1);
      await phase('installing');
      await page.evaluate(uri=>closePage(pages.get(uri).request),uri);
      await page.locator('.lp-index-recent .lp-chat-link').filter({hasText:'Update documents'}).click();
      await phase(null);
      assert.equal(await current.getAttribute('data-uri'),'file:///review.code-workspace','completion must not steal navigation');
      await page.evaluate(()=>failPage('file:///review.code-workspace'));
      await page.locator('.lp-chat-placeholder button').waitFor();
      assert.deepEqual(errors,[]);
      console.log('Store install transition, catalogue gap, resume and navigation passed:',lang);
      await page.evaluate(()=>stopChat());await page.close();continue;
    }
    if (lang==='folder-reload') {
      await page.evaluate(()=>folderReloadFixture());
      await page.waitForFunction(()=>snapshot()?.rows.some(p=>p.selected && p.name==='files'));
      const settle=()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
      const selected=page.locator('.lp-index-projects .lp-index-row[aria-current=page]').filter({hasText:'files'});
      await selected.waitFor();
      await page.locator('.lp-index-projects [data-kind=kanban]').waitFor();
      assert.equal(await page.locator('.lp-index-projects .lp-purpose').count(),0,'folders and boards omit type labels too');
      const baseline=(await selected.boundingBox()).y;
      for(const legacy of [false,true]){
        await page.evaluate(legacy=>beginRestart(legacy),legacy);
        await page.locator('.lp-transition-name').getByText('files',{exact:true}).waitFor();
        await page.evaluate(()=>{
          window.positions=new Set();
          const sample=()=>{
            const sections=[...document.querySelectorAll('.lp-chat-tree .lp-section-toggle')].map(node=>node.textContent);
            const rows=[...document.querySelectorAll('.lp-index-projects .lp-index-row')].map(row=>[row.querySelector('.lp-project-name')?.textContent,row.getBoundingClientRect().y]);
            window.positions.add(JSON.stringify({sections,rows,top:document.querySelector('.lp-index-recent')?.getBoundingClientRect().top}));
            window.sampleId=requestAnimationFrame(sample);
          };
          sample();
        });
        await page.evaluate(()=>finishRestart(true));
        await page.waitForFunction(()=>!!window.releaseCatalogue && !!window.resumeBoards);
        await page.locator('.studio-folder .sf-crumbs').getByText('files').waitFor();
        await settle();
        assert.equal((await selected.boundingBox()).y,baseline);
        await page.evaluate(()=>{window.holdCatalogue=false;releaseCatalogue();});
        await settle();
        await page.evaluate(()=>resumeBoards());
        await settle();
        await page.locator('.lp-preview-row').first().waitFor();
        await page.evaluate(()=>finishRestart(false));
        await page.locator('.lp-preview-row').first().waitFor({state:'detached'});
        await settle();
        const positions=await page.evaluate(()=>{cancelAnimationFrame(sampleId);return [...window.positions];});
        assert.equal(positions.length,1,'sidebar moved during staged restore: '+positions.join(' → '));
        assert.equal((await selected.boundingBox()).y,baseline);
        console.log('Stable folder reload',legacy?'legacy':'current',positions[0]);
      }
      // A queued click on a cold Bot cannot replace a newer, already usable folder choice.
      await page.evaluate(()=>beginRestart(false));
      await page.evaluate(()=>finishRestart(true));
      await page.waitForFunction(()=>!!window.releaseCatalogue && !!window.resumeBoards);
      const crumbs=page.locator('.studio-folder:not([inert]) .sf-crumbs');
      await crumbs.getByText('files').waitFor();
      await page.locator('.lp-index-recent .lp-preview-row').first().click();
      assert.ok(await crumbs.getByText('files').isHidden());
      await page.locator('.lp-workbench-transition').getByText('Research', {exact:true}).waitFor();
      await page.locator('.lp-index-projects .lp-preview-row').filter({hasText:'word'}).click();
      await page.locator('.lp-chat-surface:not([inert]) .sf-crumbs').getByText('word').waitFor();
      await page.evaluate(()=>{window.holdCatalogue=false;releaseCatalogue();resumeBoards();finishRestart(false);});
      await page.locator('.lp-preview-row').first().waitFor({state:'detached'});
      await settle();
      assert.ok(await page.locator('.lp-chat-surface:not([inert]) .sf-crumbs').getByText('word').isVisible());
      assert.deepEqual(errors,[]);
      await page.evaluate(()=>stopChat());await page.close();continue;
    }
    if (warm) {
      if (zh) {
        await page.addStyleTag({ content: 'body{--vscode-foreground:#ddd;--vscode-descriptionForeground:#aaa;--vscode-editor-background:#181818;--vscode-sideBar-background:#222;--vscode-textLink-foreground:#69ade5}' });
      }
      await page.evaluate(()=>startWarm());
      await page.waitForFunction(()=>pages.has('file:///release') && !!cache());
      await page.waitForFunction(()=>pages.size===3);
      assert.equal(await page.locator('.lp-chat-surface[inert]').count(),2);
      assert.equal(await page.evaluate(()=>[...pages.values()].filter(p=>p.visible).length),1);
      const mounts=()=>page.evaluate(()=>actions.filter(a=>a[0]==='mount').length);
      // Another standby page may finish warming while the pointer is over the menu.
      const reviewFrame=()=>page.evaluate(()=>pages.get('file:///review.code-workspace')?.request);
      const original=await reviewFrame();
      assert.ok(original);
      await page.locator('.lp-index-recent .lp-chat-link').filter({hasText:'Update documents'}).click();
      await page.locator('.lp-index-recent .lp-chat-link[aria-current=true]').filter({hasText:'Update documents'}).waitFor();
      assert.equal(await page.locator('.lp-chat-tree .lp-chat-link[aria-current=true]').count(),1);
      assert.equal(await reviewFrame(),original,'a warm entry reuses its webview');
      assert.ok(await page.locator('.lp-chat-placeholder').isHidden());
      const toPin=page.locator('.lp-index-projects [data-uri="file:///review.code-workspace"]');
      await toPin.hover();
      const pin=toPin.locator('..').locator(':scope > .lp-row-tools .codicon-ellipsis').locator('..');
      const rowBounds=await toPin.boundingBox(),pinBounds=await pin.boundingBox();
      assert.ok(pinBounds.y>=rowBounds.y && pinBounds.y+pinBounds.height<=rowBounds.y+rowBounds.height);
      await pin.click(); await page.evaluate(()=>chatMenu.find(a=>a.id==='studio.workbench.togglePin').run());
      await page.locator('.lp-index-pinned .lp-index-row').waitFor();
      assert.equal(await page.locator('.lp-index-pinned .lp-chat-history').count(),0);
      assert.equal(await reviewFrame(),original,'moving a project keeps the current webview');
      await checkProjectAlignment(page);
      if (process.env.STUDIO_PROJECT_PIN_SCREENSHOT) await page.locator('.lp-sidebar').screenshot({path:process.env.STUDIO_PROJECT_PIN_SCREENSHOT});
      // Exercise restore from each origin while the catalogue is still loading.
      if (zh) {
        await page.locator('.lp-index-pinned .lp-index-row').click();
        await page.locator('.lp-index-pinned .lp-chat-link').filter({hasText:'Update documents'}).click();
      }
      const count=await mounts();
      await page.evaluate(()=>{window.holdCatalogue=true;restart();});
      assert.equal(await page.evaluate(()=>pages.size),0);
      const cached=page.locator('.lp-preview-row').filter({hasText:'Review the proposal'});
      await cached.waitFor();
      assert.equal(await page.locator('.lp-chat-tree .lp-chat-link[aria-current=true]').count(),1);
      assert.equal(await page.locator('.lp-chat-tree [aria-current=page]').count(),0);
      const previewRail=page.locator('.lp-chat-tree');
      assert.equal(await previewRail.locator('time,.sh-history-result[data-status=waiting],.sh-history-result[data-status=running]').count(),0);
      const failedTitle='Compare the proposal with the previous version';
      const previewFailed=previewRail.locator('.lp-index-recent .lp-chat-link').filter({hasText:failedTitle});
      await checkRecentRow(previewFailed, failedTitle);
      assert.ok((await previewFailed.getAttribute('title')).endsWith(zh?' · 失败':' · Failed'));
      const previewRecent=previewRail.locator('.lp-index-recent .lp-chat-link').filter({hasText:'Update documents'});
      const previewProject=previewRail.locator('.lp-index-pinned .lp-chat-link').filter({hasText:'Update documents'});
      if (zh) {
        await checkHistorySelection(previewRail,previewProject,previewRecent);
        await previewRecent.click();
        await checkHistorySelection(previewRail,previewRecent,previewProject);
        await previewProject.click();
        await checkHistorySelection(previewRail,previewProject,previewRecent);
      } else {
        assert.equal(await previewRecent.getAttribute('aria-current'),'true');
        assert.equal(await previewProject.count(),0);
      }
      assert.equal(await page.locator('.lp-index-pinned .lp-preview-row').filter({hasText:'Reviewer'}).count(),1);
      const previewAvatar=page.locator('.lp-index-pinned .lp-preview-row > .codicon-folder + img');
      assert.equal(await previewAvatar.getAttribute('src'),await page.evaluate(()=>warmIcon));
      await previewAvatar.evaluate(el=>el.decode());
      await checkProjectAlignment(page);
      await cached.locator('img').evaluate(el=>el.decode());
      assert.deepEqual(await page.locator('.lp-preview-caption').allTextContents(), zh ? ['已固定记录','已固定项目','工作台项目','最近'] : ['Pinned history','Pinned projects','Workbench projects','Recents']);
      const transition = page.locator('.lp-workbench-transition');
      await transition.getByText(zh ? '正在打开对话…' : 'Opening conversation…').waitFor();
      assert.equal(await transition.locator('.lp-transition-mark img').getAttribute('src'),await page.evaluate(()=>warmIcon));
      assert.equal(await page.locator('.lp-chat-placeholder .lp-chat-choices').count(),0);
      assert.equal(await page.locator('.lp-chat-placeholder').getByText('Recent projects').count(),0);
      assert.equal(await page.locator('.lp-library-card').count(),0,'defer hidden shelves');
      await transition.evaluate(el=>{window.firstTransition=el;});
      await previewAvatar.evaluate(el=>{window.firstAvatar=el;});
      if (process.env.STUDIO_WARM_TEST_SCREENSHOT) {
        const path = zh ? process.env.STUDIO_WARM_TEST_SCREENSHOT.replace(/\.png$/, '-zh-dark.png') : process.env.STUDIO_WARM_TEST_SCREENSHOT;
        await page.screenshot({path});
      }
      if (zh) {
        await page.setViewportSize({width:360,height:520});
        await page.emulateMedia({reducedMotion:'reduce'});
        await page.locator('.lp-sidebar').waitFor({state:'hidden'});
        const toggle = page.locator('.lp-window-controls .lp-tool');
        await toggle.click();
        await page.locator('.lp-sidebar').waitFor();
        assert.equal(await page.locator('.lp-panels[inert]').evaluate(el => getComputedStyle(el).isolation), 'isolate', 'the loading layer stays behind the drawer');
        await checkProjectAlignment(page);
        await checkSidebarScroll(page);
        if (process.env.STUDIO_WARM_TEST_SCREENSHOT) await page.locator('.lp-sidebar').screenshot({path:process.env.STUDIO_WARM_TEST_SCREENSHOT.replace(/\.png$/, '-compact.png')});
        await toggle.click();
        assert.ok(await transition.evaluate(el=>el.scrollWidth<=el.clientWidth && el.getBoundingClientRect().right<=innerWidth));
        assert.equal(await transition.locator('.lp-transition-track').evaluate(el=>getComputedStyle(el,'::before').animationName),'none');
        await page.setViewportSize({width:1280,height:780});
        await page.locator('.lp-sidebar').waitFor();
      }
      await cached.click();
      await transition.locator('.lp-transition-name').filter({hasText:'Research'}).waitFor();
      await page.evaluate(()=>live());
      await page.waitForFunction(()=>!!window.releaseCatalogue);
      assert.equal(await mounts(),count,'a snapshot never starts a runtime by itself');
      await cached.waitFor();
      assert.ok(await transition.evaluate(el=>el===window.firstTransition));
      assert.ok(await previewAvatar.evaluate(el=>el===window.firstAvatar),'keep loaded icons when validating the same account');
      await page.evaluate(()=>{window.holdCatalogue=false;window.delayPage='file:///source';releaseCatalogue();});
      await page.waitForFunction(()=>pages.get('file:///release')?.visible);
      await transition.waitFor({state:'hidden'});
      await page.locator('.lp-index-pinned [data-uri="file:///review.code-workspace"]').waitFor();
      assert.equal(await toPin.count(),0);
      await page.waitForFunction(()=>pages.has('file:///source'));
      assert.ok(await page.locator('.lp-chat-surface[data-uri="file:///source"]').evaluate(el=>el.inert));
      const before=await mounts();
      const sourceRow = page.locator('.lp-index-projects [data-uri="file:///source"]');
      await setRecents(page,false);
      await sourceRow.click();
      await sourceRow.locator('..').locator('.lp-chat-link').filter({hasText:'Compare the proposal'}).click();
      assert.equal(await mounts(),before);
      await transition.getByText('Research',{exact:true}).waitFor();
      assert.ok(await page.locator('.lp-chat-surface[data-uri="file:///release"]').isHidden());
      await page.evaluate(()=>pages.get('file:///source').ready());
      await transition.waitFor({state:'hidden'});
      const sourceHistory=sourceRow.locator('..').locator('.lp-chat-history');
      const oneChat=sourceHistory.locator('.lp-chat-row').filter({hasText:'Compare the proposal'});
      await oneChat.hover();
      await oneChat.locator('.codicon-archive').click();
      await oneChat.waitFor({state:'detached'});
      assert.equal(await page.evaluate(()=>window.archived.length),1);
      await sourceRow.hover();
      await sourceRow.locator('..').locator(':scope > .lp-row-tools .codicon-new-session').click();
      await page.waitForFunction(()=>actions.some(a=>a[0]==='new'));
      const created = () => page.evaluate(()=>actions.filter(a=>a[0]==='new').length);
      const beforeNew = await created();
      await page.locator('.lp-workbench-new').click();
      const home = page.locator('.lp-workbench-home');
      await home.getByRole('heading',{name:lang==='warm-zh'?'新建任务':'New task'}).waitFor();
      assert.equal(await created(),beforeNew,'entering the project picker does not create a conversation');
      const sourceChoice = home.locator('.lp-workbench-project[data-project*="file:///source"]');
      await sourceChoice.click({button:'right'});
      assert.ok(await page.evaluate(()=>chatMenu.some(a=>a.id==='studio.workbench.archive')));
      assert.equal(await created(),beforeNew,'right-clicking a Bot in New task does not create a conversation');
      await sourceChoice.click();
      await page.waitForFunction(count=>actions.filter(a=>a[0]==='new').length>count,beforeNew);
      assert.equal(await created(),beforeNew+1);
      assert.equal(await mounts(),before,'reopening a warm Bot for a new task reuses its frame');
      assert.equal(await page.evaluate(()=>actions.some(a=>a[0]==='delete')),false);
      await page.evaluate(()=>switchScope());
      assert.equal(await page.locator('.lp-preview-row').count(),0);
      assert.equal(await page.evaluate(()=>pages.size),0);
      assert.deepEqual(errors,[]);
      await page.evaluate(()=>stopChat());await page.close();
      console.log('Scoped restart preview, queued intent, bounded standby, warm hit, in-flight handoff and scope invalidation passed');
      continue;
    }
    assert.deepEqual(await page.locator('.lp-tabs [data-tab]').evaluateAll(nodes => nodes.map(n => n.dataset.tab)), ['store', 'library', 'downloads', 'community']);
    assert.deepEqual(inventory.launchpadWorkbench.types, ['bot', 'workflow', 'kanban', 'folder']);
    const botPanel=page.locator('#lp-page-workbench');
    const library = page.locator('#lp-page-library');
    const workbenchAction = (uri, type, entryId = '') => library.locator(`.lp-detail-entries li [data-key="workbench:${uri}:${type}:${entryId}"]`);
    const joinBot = lang === 'zh-cn' ? '加入工作台' : 'Add to Workbench';
    const openBot = lang === 'zh-cn' ? '打开对话' : 'Open chat';
    const checkNavigation = async () => {
      assert.equal(await page.locator('#lp-tab-home').textContent(), 'SteamHarness Studio');
      assert.equal(await page.locator('#lp-tab-workbench').textContent(), lang === 'zh-cn' ? '新任务' : 'New task');
      assert.equal(await page.locator('.lp-navigation, .lp-statusbar').count(), 0);
      assert.equal(await page.locator('.lp-sidebar .lp-chat-rail').count(), 1);
    };
    assert.ok(await botPanel.isVisible(), 'workbench opens by default');
    const railLayout = () => page.locator('.lp-sidebar .lp-chat-rail').evaluate(rail => {
      const style = getComputedStyle(rail);
      const bounds = node => { const {x,y,width,height} = node.getBoundingClientRect(); return [x,y,width,height]; };
      return { rail:bounds(rail), heading:bounds(rail.querySelector('.lp-chat-actions')), border:style.borderInlineEnd, background:style.backgroundColor };
    });
    await page.locator('#lp-tab-library').click();
    await checkNavigation();
    const libraryLayout = await railLayout();
    await page.locator('#lp-tab-workbench').click();
    const empty = botPanel.locator('.lp-chat-placeholder .lp-chat-choices');
    const home = botPanel.locator('.lp-workbench-home');
    await home.waitFor();
    assert.ok(inventory.launchpadWorkbench.workbenchHome && inventory.launchpadWorkbench.newTaskProjectPicker && inventory.launchpadWorkbench.workbenchImport);
    assert.equal(await page.locator('.lp-chat-actions > button').count(),2);
    assert.equal(await page.locator('#lp-tab-workbench .codicon-new-session').count(),1);
    await home.getByRole('heading',{name:lang==='zh-cn'?'新建任务':'New task',exact:true}).waitFor();
    await page.locator('.lp-titlebar .lp-current-page').click();
    await home.getByRole('heading',{name:lang==='zh-cn'?'工作台':'Workbench',exact:true}).waitFor();
    if (lang === 'en') {
      await home.getByText('No projects in your workbench yet.').waitFor();
      assert.equal(await page.evaluate(() => actions.length), 0);
      await page.evaluate(() => loadLibrary());
    }
    const rail = page.locator('.lp-chat-rail'), list = rail.locator('.lp-index-projects');
    const history = rail.locator('.lp-index-row[data-selected=true] ~ .lp-chat-history'), pins = rail.locator('.lp-index-pinned-chats');
    const pinRows = pins.locator('.lp-chat-row');
    const menuLabels = () => page.evaluate(() => window.chatMenu.map(item => item.label));
    const variant = uri => list.locator('.lp-index-row[data-uri="file:///' + uri + '"]');
    const current = () => rail.locator('.lp-index-line > .lp-index-row[data-selected=true]');
    const query = page.locator('.lp-command-center');
    assert.equal(await rail.locator('input,.lp-quick-filter').count(),0);
    assert.equal(await query.count(),1);
    const find = async value => {
      await query.click();
      return page.evaluate(value=>{
        botPick.type(value);
        return botPick.items.filter(i=>i.type!=='separator' && (i.alwaysShow || [i.label,i.description].some(v=>v?.includes(value)))).map(i=>i.label);
      },value);
    };
    const dismiss = () => page.evaluate(()=>botPick.hide());
    assert.equal(inventory.launchpadWorkbench.manualMembership,true);
    assert.ok(inventory.launchpadWorkbench.inlinePicker && inventory.launchpadWorkbench.includeBuiltinsByDefault);
    await page.evaluate(() => refreshChats());
    const builtin = list.locator('.lp-index-row[data-uri="file:///assistant"]');
    const pinnedProjects = rail.locator('.lp-index-pinned');
    const pinProject = async row => {
      await row.hover();
      await row.locator('..').locator(':scope > .lp-row-tools .codicon-ellipsis').click();
      await page.evaluate(()=>chatMenu.find(a=>a.id==='studio.workbench.togglePin').run());
    };
    const selectRecord = async (row, title) => {
      if (await row.getAttribute('aria-expanded')==='false') await row.click();
      const records = row.locator('..').locator('.lp-chat-history .lp-chat-link');
      if (await records.count()) await (title ? records.filter({hasText:title}) : records.first()).click();
      else await row.click();
    };
    const pinLabel = lang === 'zh-cn' ? '固定项目' : 'Pin project';
    const unpinLabel = lang === 'zh-cn' ? '取消固定项目' : 'Unpin project';
    await builtin.waitFor();
    assert.equal(await rail.locator('.lp-index-row,.lp-chat-link').count(),1);
    assert.deepEqual(await page.evaluate(() => [actions.length, requests.at(-1).map(t=>t.uri)]),[0,['file:///assistant']], 'only built-ins default to joined');
    assert.equal(await home.locator('.lp-workbench-project').count(),1);
    assert.ok(inventory.launchpadWorkbench.workbenchHomeContextMenu);
    const assistantChoice = home.locator('.lp-workbench-project');
    await assistantChoice.click({button:'right'});
    const homeMenu = await menuLabels();
    assert.equal(homeMenu[0],pinLabel);
    await builtin.click({button:'right'});
    assert.deepEqual(await menuLabels(),homeMenu,'home and sidebar offer the same project actions');
    if (lang==='zh-cn' && process.env.STUDIO_BOT_PICKER_SCREENSHOT) await page.screenshot({path:process.env.STUDIO_BOT_PICKER_SCREENSHOT});
    assert.equal(await list.getAttribute('aria-label'), lang === 'zh-cn' ? '工作台项目' : 'Workbench projects');
    assert.equal(await rail.locator('.lp-index-builtin').count(), 0);
    await pinProject(builtin);
    assert.equal(await builtin.count(),0);
    await pinnedProjects.locator('.lp-index-row').click({button:'right'});
    assert.equal((await menuLabels())[0], unpinLabel);
    await assistantChoice.press('Shift+F10');
    assert.equal((await menuLabels())[0], unpinLabel);
    const removeBtn = lang === 'zh-cn' ? '移除' : 'Remove';
    const closeRemoveBtn = lang === 'zh-cn' ? '关闭并移除' : 'Close and remove';
    const cancelBtn = lang === 'zh-cn' ? '取消' : 'Cancel';
    const clickDialog = async label => {
      const dialog = page.locator('.lp-dialog[open]');
      const action = dialog.getByRole('button', { name: label, exact: true });
      await action.waitFor();
      await action.click();
    };
    await page.evaluate(() => { void runChatAction('removeBot'); });
    await clickDialog(cancelBtn);
    assert.equal(await assistantChoice.count(), 1, 'cancelling remove confirmation keeps the project');
    await assistantChoice.press('Shift+F10');
    await page.evaluate(() => { void runChatAction('removeBot'); });
    await clickDialog(removeBtn);
    await assistantChoice.waitFor({state:'detached'});
    await builtin.waitFor({state:'detached'});
    assert.equal(await page.locator('.lp-dialog[open]').count(), 0);
    await page.evaluate(() => { changeOwner(); loadLibrary(); refreshChats(); });
    assert.equal(await builtin.count(),0, 'removing a built-in survives account restoration');
    assert.equal(await home.locator('.lp-workbench-project').count(),0);
    await home.locator('.lp-outline').click();
    await page.evaluate(()=>botPick.choose(botPick.items.find(item=>item.label==='Research' && item.description.includes('/release'))));
    await page.locator('#lp-page-workbench:not([hidden])').waitFor();
    await variant('release').waitFor();
    assert.deepEqual(await page.evaluate(() => requests.at(-1).map(({uri,entryId})=>[uri,entryId])),[['file:///release','main']]);
    assert.equal(await rail.locator('.lp-index-pinned,.lp-index-builtin,[data-uri="file:///source"]').count(),0,'other editions, removed built-ins and library pins stay out');
    assert.deepEqual(await list.locator('.lp-index-row').evaluateAll(rows=>rows.map(r=>[r.dataset.uri,r.dataset.entry])),[['file:///release','main']]);
    assert.equal(await list.locator('.lp-index-branch,.lp-entry-available,.lp-entry-temporary').count(),0);
    assert.deepEqual(inventory.launchpadWorkbench.entryRows,{joinedOnly:true,layout:'flat',icons:['project','entry']});
    assert.equal(inventory.embeddedEntryCards.temporaryEntries,false);
    assert.ok(inventory.launchpadWorkbench.commandCenterPicker);
    const addBot = rail.locator('.lp-chat-actions .lp-chat-add');
    const addFromLibrary = async () => {
      await addBot.click();
      await page.locator('.lp-dialog .lp-import-library').click();
    };
    assert.equal(await addBot.textContent(),'');
    assert.equal(await addBot.getAttribute('title'),lang==='zh-cn'?'导入到工作台':'Import to Workbench');
    assert.equal(await addBot.locator('.codicon-folder-opened').count(),1);
    await addFromLibrary();
    assert.equal(await page.locator('dialog[open]').count(),0);
    assert.equal(await addBot.getAttribute('aria-expanded'),'true');
    assert.deepEqual(await page.evaluate(()=>botPick.items.map(item=>item.label)),['Research','Research · Build','Research · Build','Reviewer','Assistant']);
    await page.evaluate(()=>botPick.hide());
    assert.equal(await addBot.getAttribute('aria-expanded'),'false');
    assert.equal(await page.evaluate(() => actions.length),1,'cancelling the picker does not reload the live chat');
    await page.evaluate(() => extraChats(true));
    await history.getByText('Older 2',{exact:true}).waitFor();
    await checkSidebarScroll(page);
    const recentSection = rail.locator('.lp-index-recent');
    assert.equal(await recentSection.locator('.lp-chat-link').count(),inventory.launchpadWorkbench.recentHistory);
    assert.equal(await recentSection.getByText('Older 8',{exact:true}).count(),0);
    const firstFive=await history.locator('.lp-chat-text').allTextContents();
    assert.equal(firstFive.length,inventory.launchpadWorkbench.visibleConversations);
    assert.equal(inventory.launchpadWorkbench.historyPageSize,5);
    await recentSection.locator('.sh-history-more').click();
    assert.equal(await recentSection.locator('.lp-chat-link').count(),inventory.launchpadWorkbench.recentHistory + inventory.launchpadWorkbench.historyPageSize);
    assert.deepEqual(await history.locator('.lp-chat-text').allTextContents(),firstFive);
    await recentSection.locator('.sh-history-more').click();
    assert.equal(await recentSection.locator('.lp-chat-link').count(),17);
    await recentSection.locator('.sh-history-less').click();
    assert.equal(await recentSection.locator('.lp-chat-link').count(),10);
    assert.deepEqual(await history.locator('.lp-chat-text').allTextContents(),firstFive);
    const expand = history.locator('.sh-history-more');
    const collapse = history.locator('.sh-history-less');
    await expand.waitFor();
    assert.equal(await collapse.count(),0);
    assert.equal(await history.locator('.lp-chat-row').count(),inventory.launchpadWorkbench.visibleConversations);
    assert.equal(await expand.textContent(),lang==='zh-cn'?'查看更多':'Show more');
    assert.equal(await expand.locator('.codicon').count(),0);
    assert.ok(Math.abs((await expand.boundingBox()).x - (await history.locator('.lp-chat-link').first().boundingBox()).x)<2);
    await expand.press('Enter');
    assert.equal(await expand.evaluate(el=>el===document.activeElement),true);
    assert.equal(await history.locator('.lp-chat-row').count(),10,'pinned records do not consume a history slot');
    assert.equal(await recentSection.locator('.lp-chat-link').filter({hasText:'Older 7'}).count(),1);
    assert.equal(await history.getByText('Older 7',{exact:true}).count(),1);
    assert.equal(await collapse.textContent(),lang==='zh-cn'?'收起':'Show less');
    assert.ok((await expand.boundingBox()).x+(await expand.boundingBox()).width <= (await collapse.boundingBox()).x);
    if (lang==='zh-cn' && process.env.STUDIO_PAGING_SCREENSHOT) {
      const viewport=page.viewportSize();
      await page.mouse.move(700,300);
      await rail.screenshot({path:process.env.STUDIO_PAGING_SCREENSHOT});
      await page.setViewportSize({width:375,height:740});
      await rail.waitFor({state:'hidden'});
      await page.locator('.lp-window-controls .lp-tool').click();
      await collapse.scrollIntoViewIfNeeded();
      await page.screenshot({path:process.env.STUDIO_PAGING_SCREENSHOT.replace(/\.png$/, '-compact.png')});
      await page.setViewportSize(viewport);
      await rail.waitFor();
    }
    await collapse.press('Enter');
    assert.equal(await expand.evaluate(el=>el===document.activeElement),true);
    assert.deepEqual(await history.locator('.lp-chat-text').allTextContents(),firstFive);
    for (const count of [10,15,17]) {
      await expand.click();
      assert.equal(await history.locator('.lp-chat-row').count(),count);
    }
    assert.equal(await expand.count(),0);
    assert.equal(await recentSection.locator('.lp-chat-link').count(),10);
    await collapse.click();
    assert.deepEqual(await history.locator('.lp-chat-text').allTextContents(),firstFive);
    await setRecents(page,false);
    assert.deepEqual(await find('Older 7'),['Older 7'],'search covers conversations beyond Show more');
    assert.equal(await history.locator('.lp-chat-row').count(),5);
    await page.evaluate(()=>botPick.choose(botPick.items.find(item=>item.label==='Older 7')));
    await history.locator('[aria-current=true]').filter({hasText:'Older 7'}).waitFor();
    assert.equal(await history.locator('.lp-chat-row').count(),10,'search reveals only the page containing the match');
    await history.getByText('Review the proposal',{exact:true}).click();
    await collapse.click();
    await page.evaluate(() => extraChats(false));
    await expand.waitFor({state:'detached'});
    const beforeJoin=await page.evaluate(()=>actions.length);
    await page.evaluate(() => joinCopies(['file:///source','file:///assistant','file:///review.code-workspace','file:///release']));
    await variant('release').waitFor();
    await variant('source').waitFor();
    assert.equal(await list.locator('.lp-index-branch').count(),0);
    assert.deepEqual(await list.locator('.lp-variant-location').allTextContents(),['source','release']);
    assert.equal(await page.locator('.lp-chat-head, .lp-chat-body select').count(), 0);
    assert.equal(await page.locator('.lp-chat-body textarea, .lp-chat-composer, .lp-chat-choose, .lp-chat-new').count(), 0);
    await history.locator('.lp-chat-link[aria-current=true]').filter({hasText:'Review the proposal'}).waitFor();
    await checkNavigation();
    assert.deepEqual(await railLayout(), libraryLayout);
    assert.equal(await current().getAttribute('data-uri'), 'file:///release', 'the most recently updated chat is opened in its running copy, ahead of an older pinned item');
    assert.deepEqual(await page.evaluate(() => actions[0].slice(0,3)), ['mount','file:///release',false]);
    assert.ok(await builtin.isVisible(), 'a built-in returns unpinned after removal and rejoining');
    assert.equal(await pinnedProjects.count(), 0, 'a pin in Library does not pin a workbench entry');
    await pinProject(variant('review.code-workspace'));
    assert.equal(await variant('review.code-workspace').count(),0);
    assert.equal(await pinnedProjects.locator('.lp-index-row').count(),1);
    assert.ok((await find('Reviewer')).includes('Reviewer'));
    assert.ok(await pinnedProjects.isVisible());
    await dismiss();
    assert.equal(await variant('release').locator('.lp-project-name').textContent(), 'Research');
    const comparison = history.locator('.lp-chat-row').filter({hasText:'Compare the proposal'});
    const link = comparison.locator('.lp-chat-link'), more = comparison.locator('.lp-row-tools > button').first();
    await query.hover();
    assert.equal(await rail.locator('.lp-chat-row time,.sh-history-result[data-status=success]').count(),0);
    const runningIcon = '.sh-history-result[data-status=running] > .codicon-loading';
    const activeChat = history.locator('.lp-chat-link[aria-current=true]');
    await activeChat.locator(runningIcon).waitFor();
    assert.ok((await activeChat.getAttribute('aria-label')).includes(lang==='zh-cn'?'正在运行':'Running'));
    assert.equal(await activeChat.textContent(),'Review the proposal');
    assert.equal(await activeChat.locator(runningIcon).evaluate(el=>getComputedStyle(el).animationName),'sh-history-spin');
    await page.emulateMedia({reducedMotion:'reduce'});
    assert.equal(await activeChat.locator(runningIcon).evaluate(el=>getComputedStyle(el).animationName),'none');
    await page.emulateMedia({reducedMotion:'no-preference'});
    const reviewerProject = pinnedProjects.locator('[data-uri="file:///review.code-workspace"]');
    await page.evaluate(()=>reviewerStatus('running'));
    await reviewerProject.locator('.lp-index-dot-running').waitFor();
    await checkProjectToggle(page, reviewerProject, activeChat);
    await query.focus();
    await query.hover();
    await pinnedProjects.locator(runningIcon).waitFor();
    if (lang==='zh-cn' && process.env.STUDIO_HISTORY_RUNNING_SCREENSHOT) await rail.screenshot({path:process.env.STUDIO_HISTORY_RUNNING_SCREENSHOT});
    await page.evaluate(()=>reviewerStatus('success'));
    await pinnedProjects.locator(runningIcon).waitFor({state:'detached'});
    assert.equal(await reviewerProject.locator('.lp-index-dot-running').count(),0);
    await page.evaluate(()=>reviewerStatus('waiting'));
    await reviewerProject.locator('.lp-index-dot-waiting').waitFor();
    await reviewerProject.click();
    await query.hover();
    assert.equal(await comparison.locator('.lp-row-tools').evaluate(el=>getComputedStyle(el).opacity),'0');
    await link.hover();
    assert.equal(await comparison.locator('.lp-row-tools').evaluate(el=>getComputedStyle(el).opacity),'1');
    assert.equal(await comparison.locator('.lp-row-tools > button').count(),2);
    const tip = page.locator('.lp-workbench-tip:popover-open');
    await tip.getByText('Research',{exact:true}).waitFor();
    assert.equal(await tip.locator('time').count(),0);
    assert.deepEqual(await tip.locator('.lp-tip-meta dt').allTextContents(),
      lang==='zh-cn' ? ['开始时间','结束时间','运行时长','消息数'] : ['Started','Ended','Duration','Messages']);
    assert.equal(await tip.locator('.lp-tip-meta dd').nth(2).textContent(), lang==='zh-cn' ? '1分 7秒' : '1m 7s');
    assert.equal(await tip.locator('.lp-tip-meta dd').nth(3).textContent(), lang==='zh-cn' ? '4 条' : '4');
    if(lang==='zh-cn' && process.env.STUDIO_CHAT_TIP_SCREENSHOT) await page.screenshot({path:process.env.STUDIO_CHAT_TIP_SCREENSHOT});
    assert.equal(await variant('release').getAttribute('aria-current'),null);
    assert.ok(await variant('release').getAttribute('aria-expanded'));
    await variant('source').click();
    assert.equal(await list.locator('.lp-chat-history').count(),2);
    await variant('source').click();
    assert.equal(await list.locator('.lp-chat-history').count(),1);
    await variant('release').hover();
    await page.locator('.lp-workbench-tip:popover-open [data-identity=entry]').waitFor();
    assert.deepEqual(await tip.locator('[data-identity] small').allTextContents(),lang==='zh-cn'?['项目','Bot 入口']:['Project','Bot entry']);
    if(lang==='zh-cn' && process.env.STUDIO_PROJECT_TIP_SCREENSHOT) await page.screenshot({path:process.env.STUDIO_PROJECT_TIP_SCREENSHOT});
    await page.keyboard.press('Escape');
    const expected = lang === 'zh-cn' ? ['重命名','置顶','导出对话','存档对话'] : ['Rename','Pin to top','Export conversation','Archive conversation'];
    await link.focus(); await page.keyboard.press('Tab');
    assert.equal(await more.evaluate(el => document.activeElement === el), true);
    await query.focus();
    const readOnlyLink = pinRows.filter({hasText:'IM discussion'}).locator('.lp-chat-link');
    assert.equal(await rail.locator('.lp-chat-history').getByText('IM discussion',{exact:true}).count(),0);
    await readOnlyLink.hover();
    assert.equal(await readOnlyLink.locator('time,.sh-history-result').count(),0);
    const beforeMenu = await page.evaluate(()=>actions.slice());
    assert.deepEqual(beforeMenu.slice(beforeJoin).map(([action])=>action), ['flush'], 'the previous project saves once before waiting for a new entry');
    await readOnlyLink.click({button:'right'});
    assert.deepEqual(await menuLabels(), [expected[2]]);
    assert.equal(await pinRows.count(), 1, 'copies with one history share a single pinned shortcut');
    assert.equal(await pins.getAttribute('aria-label'), lang === 'zh-cn' ? '已固定记录' : 'Pinned history');
    assert.equal(await rail.locator('.lp-index-pinned-chats + .lp-index-pinned').count(), 1);
    await link.click({button:'right'});
    assert.deepEqual(await menuLabels(), expected);
    assert.deepEqual(await page.evaluate(() => actions), beforeMenu, 'showing the menu does not navigate');
    await page.evaluate(() => runChatAction('pin'));
    const shortcut = pinRows.filter({hasText:'Compare the proposal'});
    await shortcut.waitFor();
    assert.equal(await pinRows.count(), 2);
    assert.equal(await pinRows.first().locator('small').textContent(), 'Research');
    assert.equal(await link.count(),0);
    assert.equal(await rail.locator('.lp-chat-link').filter({hasText:'Compare the proposal'}).count(),1);
    assert.equal(await history.locator('[aria-current=true]').textContent(), 'Review the proposal');
    assert.equal(await page.evaluate(() => actions.at(-1)[2]), true);
    if (process.env.STUDIO_PIN_TEST_SCREENSHOT && lang === 'zh-cn') { await rail.screenshot({path:process.env.STUDIO_PIN_TEST_SCREENSHOT}); }
    await shortcut.locator('.lp-chat-link').press('Shift+F10');
    assert.equal((await menuLabels())[1], lang === 'zh-cn' ? '取消置顶' : 'Unpin');
    await page.evaluate(() => runChatAction('pin'));
    await shortcut.waitFor({state:'detached'});
    assert.equal(await link.locator('.codicon-pinned').count(), 0);
    assert.equal(await page.evaluate(() => actions.at(-1)[2]), false);
    assert.deepEqual(await find('Update documents'),['Update documents']);
    await dismiss();
    assert.deepEqual(await find('Review the proposal'),['Review the proposal'],'shared conversation appears only once');
    await dismiss();
    await variant('release').click();
    await query.hover();
    await variant('release').locator('.lp-index-dot-running').waitFor();
    await variant('release').click();
    assert.deepEqual(await list.locator('.lp-index-list > .lp-index-line > .lp-index-row').evaluateAll(rows => rows.map(r => r.dataset.uri)), ['file:///source','file:///release','file:///assistant']);
    assert.equal(await variant('release').locator('.lp-index-dot-running').count(), 1);
    assert.equal(await variant('source').locator('.lp-index-dot-running').count(), 0);
    assert.equal(await page.evaluate(() => actions.filter(a=>a[0]==='mount').length), 1, 'expanding history does not start another Bot');
    await page.evaluate(() => { window.original = pages.get('file:///release'); original.surface.dataset.draft='pending draft'; });
    assert.equal(await page.evaluate(() => previewChat('not-a-page')), undefined);
    assert.equal(await page.locator('.lp-chat-editors').count(), 0, 'no editor surface until a foreground preview request');
    assert.equal(await page.locator('.lp-titlebar .lp-chat-tools-toggle').count(), 0, 'top titlebar must not render tools toggle');
    const toolsToggle = botPanel.locator('.lp-chat-body > .lp-chat-tools-dock .lp-chat-tools-toggle');
    await toolsToggle.waitFor();
    assert.equal(await toolsToggle.getAttribute('aria-expanded'), 'false');
    const closedToggleBox = await toolsToggle.boundingBox();
    assert.deepEqual(await page.evaluate(() => original.chrome.at(-1)), { active: true, height: 52, left: 0, right: 36, toolsOnly: true });
    await toolsToggle.click();
    await toolsToggle.waitFor({ state: 'hidden' });
    const toolsPane = botPanel.locator('.lp-chat-tools:visible');
    const toolsClose = toolsPane.locator('.lp-tools-close');
    await toolsClose.waitFor();
    assert.equal(await toolsClose.getAttribute('aria-expanded'), 'true');
    const openCloseBox = await toolsClose.boundingBox();
    assert.ok(Math.abs(openCloseBox.x - closedToggleBox.x) <= 2 && Math.abs(openCloseBox.y - closedToggleBox.y) <= 2,
      JSON.stringify({ closedToggleBox, openCloseBox }));
    assert.deepEqual(await page.evaluate(() => original.chrome.at(-1)), { active: false, height: 52, left: 0, right: 0, toolsOnly: true });
    await toolsPane.locator('.lp-tools-home:visible').waitFor();
    assert.equal(await toolsPane.locator('.lp-tools-home h2').textContent(), lang === 'zh-cn' ? '打开工具' : 'Open Tools');
    assert.deepEqual(await toolsPane.locator('.lp-tools-card').evaluateAll(cards => cards.map(c => c.dataset.tool)), ['editor', 'settings', 'browser']);
    if (lang === 'zh-cn' && process.env.STUDIO_TOOLS_HOME_SCREENSHOT) await page.screenshot({ path: process.env.STUDIO_TOOLS_HOME_SCREENSHOT });
    // Opening the Editor tool card opens the Editor tab with its embedded folder browser at full width.
    await toolsPane.locator('.lp-tools-card[data-tool=editor]').click();
    await toolsPane.locator('.lp-tools-tab.active[data-tool=editor]').waitFor();
    const filesToggle = toolsPane.locator('.lp-tools-files');
    await filesToggle.waitFor();
    assert.equal(await filesToggle.getAttribute('aria-pressed'), 'true');
    await toolsPane.locator('.lp-tools-files-pane.lp-tools-files-full .sf-label').first().waitFor();
    assert.equal(await toolsPane.locator('.lp-tools-files-resize').isVisible(), false);
    if (lang === 'zh-cn' && process.env.STUDIO_TOOLS_EDITOR_SCREENSHOT) await page.screenshot({ path: process.env.STUDIO_TOOLS_EDITOR_SCREENSHOT });
    await filesToggle.click();
    assert.equal(await filesToggle.getAttribute('aria-pressed'), 'false');
    assert.equal(await toolsPane.locator('.lp-tools-files-pane').isVisible(), false);
    await toolsPane.locator('.lp-tools-empty:visible').waitFor();
    // Closing the empty Editor tab hides the tools pane and restores the Steam-style toggle button.
    await toolsPane.locator('.lp-tools-tab[data-tool=editor] .lp-tools-tab-close').click();
    await toolsPane.waitFor({ state: 'hidden' });
    await toolsToggle.waitFor();
    assert.equal(await toolsToggle.getAttribute('aria-expanded'), 'false');
    assert.deepEqual(await page.evaluate(() => original.chrome.at(-1)), { active: true, height: 52, left: 0, right: 36, toolsOnly: true });

    assert.equal(await page.evaluate(() => previewChat(original.request)), 2);
    const tools = page.locator('.lp-chat-editors:visible');
    await tools.waitFor();
    assert.deepEqual(await tools.evaluate(el => [
      el.parentElement?.classList.contains('lp-tools-editor-slot') ?? false,
      getComputedStyle(el).position,
    ]), [true, 'absolute'], 'Embedded tool editors mount inline inside the editor slot without fixed anchor overlays');
    assert.equal(await toolsToggle.isVisible(), false);
    assert.equal(await toolsClose.getAttribute('aria-expanded'), 'true');
    assert.equal(await tools.getAttribute('aria-label'), lang === 'zh-cn' ? '对话预览' : 'Chat preview');
    assert.deepEqual(await page.evaluate(() => [previewParts[0].options.persist,previewParts[0].activeGroup.editors[0].options.selection]),
      [false,{startLineNumber:12,startColumn:3}]);
    const body = botPanel.locator('.lp-chat-body');
    const chatRect = await checkOuterToolsResize(page, tools, body, lang);
    assert.deepEqual(await railLayout(),libraryLayout);
    await checkToolsFilesResize(page, toolsPane, lang);
    await checkToolsSettings(page, toolsPane, lang);
    await page.evaluate(() => integratedPreview(original.request));
    assert.deepEqual(await toolsPane.locator('.lp-tools-tab').evaluateAll(tabs => tabs.map(t => t.dataset.tool)), ['editor', 'browser']);
    assert.equal(await toolsPane.locator('.lp-tools-tab.active').getAttribute('data-tool'), 'browser');
    assert.equal(await page.evaluate(() => previewParts[1].activeGroup.editors[0].options.viewState.url),'https://example.com/');
    // Switching category tabs switches the visible embedded editor part, and collapsing retains open tabs.
    await toolsPane.locator('.lp-tools-tab[data-tool=editor] .lp-tools-tab-select').click();
    assert.equal(await tools.getAttribute('data-tool'), 'editor');
    await toolsPane.locator('.lp-tools-add').click();
    assert.ok(await page.evaluate(() => chatMenu.some(a => a.id === 'studio.launchpadTools.open.editor' && a.checked === true)));
    await toolsPane.locator('.lp-tools-close').click();
    await toolsPane.waitFor({ state: 'hidden' });
    await toolsToggle.waitFor();
    assert.equal(await toolsToggle.getAttribute('aria-expanded'), 'false');
    await toolsToggle.click();
    await tools.waitFor();
    assert.equal(await toolsToggle.isVisible(), false);
    assert.equal(await tools.getAttribute('data-tool'), 'editor');
    await selectRecord(variant('source'),'Compare the proposal');
    await pins.getByText('IM discussion',{exact:true}).click();
    assert.equal(await tools.count(),0);
    await toolsToggle.waitFor();
    assert.equal(await toolsToggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await page.evaluate(() => previewChat(original.request)),undefined,'parked pages cannot target the current Bot');
    assert.equal(await page.evaluate(() => previewChat(pages.get('file:///source').request,'browser')),4);
    await tools.waitFor();
    assert.deepEqual(await page.evaluate(() => simpleBrowser),['simpleBrowser.show','https://example.com/',{forceNew:true,viewColumn:4}]);
    await page.evaluate(() => previewParts[2].activeGroup.close());
    await tools.waitFor({state:'hidden'});
    assert.equal(await page.locator('.lp-chat-editors').count(), 2, 'closing a tool tab disposes its embedded editor part');
    assert.equal((await body.boundingBox()).width,1280-chatRect.x);
    assert.deepEqual(await page.evaluate(() => [original.token.isCancellationRequested, original.visible, original.surface.isConnected, original.surface.inert]),
      [false, false, true, true], 'switching away hides the live page without detaching its webview or cancelling the host');
    await page.evaluate(() => { original.surface.dataset.chunk='next'; original.ready(); });
    assert.equal(await current().getAttribute('data-uri'), 'file:///source');
    assert.equal(await history.locator('.lp-chat-link').count(), 2);
    assert.deepEqual(await page.evaluate(() => actions.findLast(a=>a[0]==='mount').slice(0,3)), ['mount','file:///source',false]);
    assert.equal(await pins.locator('.lp-chat-link[aria-current=true] .lp-chat-text > span').textContent(), 'IM discussion');
    assert.equal(await rail.locator('.lp-chat-link[aria-current=true]').count(),1);
    assert.equal(await botPanel.locator('.lp-chat-placeholder').isVisible(), false);
    assert.ok(inventory.conversationNavigation.independentDrafts && inventory.conversationNavigation.selectionReceipts);
    const firstSwitch = await page.evaluate(() => {
      window.unsaved = window.holdSelections = 'file:///source';
      window.finishSelections = [];
      return actions.length;
    });
    await link.click();
    await page.waitForFunction(() => finishSelections.length === 1);
    const inactive = page.locator('.lp-chat-surface[data-uri="file:///source"]');
    assert.equal(await inactive.evaluate(el => el.inert), true, 'stale content is not interactive during selection');
    await pins.getByText('IM discussion',{exact:true}).click();
    await page.waitForFunction(() => finishSelections.length === 2);
    await page.evaluate(() => { finishSelections[1](); finishSelections[0](); });
    assert.equal(await inactive.evaluate(el => el.inert), false);
    assert.deepEqual(await page.evaluate(start => actions.slice(start).map(a => a[0]), firstSwitch), ['open','open']);
    await pins.locator('.lp-chat-link[aria-current=true]').filter({hasText:'IM discussion'}).waitFor();
    await page.locator('#lp-tab-library').click();
    await page.locator('#lp-tab-workbench').click();
    await selectRecord(variant('source'), 'Compare the proposal');
    await page.waitForFunction(() => finishSelections.length === 3);
    await page.evaluate(() => {
      finishSelections[2](); finishSelections[1]();
      window.unsaved = window.holdSelections = undefined;
    });
    await history.locator('[aria-current=true]').filter({hasText:'Compare the proposal'}).waitFor();
    assert.equal(await inactive.evaluate(el => el.inert), false);
    assert.ok(!await page.evaluate(start => actions.slice(start).some(a => a[0] === 'warn' || a[0] === 'dispose'), firstSwitch));
    await pins.getByText('IM discussion',{exact:true}).click();
    await link.click();
    await history.locator('[aria-current=true]').filter({hasText:'Compare the proposal'}).waitFor();
    await pins.getByText('IM discussion',{exact:true}).click();
    assert.equal(await page.evaluate(() => actions.filter(a => a[0] === 'mount').length), 2, 'reselecting the Bot keeps the native page');
    await selectRecord(variant('release'),'Review the proposal');
    await tools.waitFor();
    assert.equal(await toolsToggle.isVisible(), false);
    assert.equal(await toolsClose.getAttribute('aria-expanded'), 'true');
    assert.deepEqual(await page.evaluate(() => [previewParts[0].activeGroup.editors.length, previewParts[1].activeGroup.editors.length]), [1, 1]);
    assert.deepEqual(await page.evaluate(() => [pages.get('file:///release')===original,original.visible,original.surface.dataset.draft,original.surface.dataset.chunk]),
      [true,true,'pending draft','next']);
    assert.equal(await page.locator('.lp-chat-surface:not([inert])').count(), 1);
    assert.equal(await current().getAttribute('data-uri'), 'file:///release');
    assert.equal(await rail.locator('.lp-chat-history').count(), 2, 'switching records keeps both projects expanded');
    assert.equal(await history.locator('.lp-chat-link[aria-current=true]').textContent(), 'Review the proposal');
    assert.equal(await page.locator('.lp-chat-body textarea, .lp-chat-composer, .lp-chat-choose').count(), 0);
    assert.equal(await rail.locator('.lp-chat-new').count(), 0);
    await selectRecord(variant('source'),'Compare the proposal');
    assert.equal(await link.getAttribute('aria-current'), 'true', 'returning to a Bot restores its last selected conversation');
    await selectRecord(variant('source'),'Review the proposal');
    assert.equal(await current().getAttribute('data-uri'),'file:///release','the active session still uses its executing runtime');
    assert.equal(await variant('source').locator('..').locator('.lp-chat-link[aria-current=true]').count(),1);
    assert.equal(await rail.locator('.lp-chat-link[aria-current=true]').count(),1);
    await page.evaluate(() => pinFromBot(runningId, true));
    await pins.getByText('Review the proposal', {exact:true}).click();
    await pins.locator(runningIcon).waitFor();
    assert.equal(await rail.locator('.lp-chat-link').filter({hasText:'Review the proposal'}).count(),1);
    assert.equal(await rail.locator('.lp-chat-link[aria-current=true]').count(),1);
    assert.equal(await current().getAttribute('data-uri'), 'file:///release');
    await page.evaluate(() => pinFromBot(runningId, false));
    await pins.getByText('Review the proposal', {exact:true}).waitFor({state:'detached'});
    await page.locator('.lp-titlebar .lp-chat-workspace').click();
    assert.deepEqual(await page.evaluate(() => actions.at(-1)), ['workspace', 'file:///release', 'main', undefined]);
    assert.equal(await page.evaluate(() => pages.get('file:///release').explicitConversation), false, 'implicit project opens avoid occupied conversations');
    assert.equal(await page.evaluate(() => pages.get('file:///source').explicitConversation), true, 'direct conversation clicks preserve the clicked conversation');
    const path = page.locator('.lp-location');
    assert.ok(inventory.launchpadWorkbench.titlebarDetailNavigation);
    const back = path.locator('.lp-back-home');
    const selectedBeforeDetails = await rail.locator('.lp-chat-link[aria-current=true]').innerText();
    await page.locator('.lp-current-project').click();
    await page.evaluate(()=>chatMenu.find(a=>a.id==='studio.workbench.details').run());
    await library.locator('.lp-project-details').waitFor();
    assert.equal(await path.locator('.lp-current-page').textContent(),lang==='zh-cn'?'工作台':'Workbench');
    assert.equal(await path.locator('.lp-path-current').textContent(),lang==='zh-cn'?'项目详情':'Project details');
    assert.equal(await back.getAttribute('aria-label'),lang==='zh-cn'?'返回工作台':'Back to Workbench');
    assert.equal(await library.locator('.lp-library-title:visible,.lp-back-library,.lp-group-back').count(),0);
    assert.equal(await page.locator('#lp-tab-library').getAttribute('aria-current'),null);
    for (const width of [1280,375]) {
      await page.setViewportSize({width,height:780});
      await back.waitFor();
      assert.equal(await path.locator('.codicon-arrow-left:visible').count(),1);
      assert.ok(await path.evaluate(node=>node.scrollWidth<=node.clientWidth));
      if (process.env.STUDIO_DETAIL_NAV_SCREENSHOT) {
        await page.mouse.move(10,400);
        await page.screenshot({path:process.env.STUDIO_DETAIL_NAV_SCREENSHOT.replace('.png','-'+lang+'-'+width+'.png')});
      }
    }
    await back.click();
    await page.setViewportSize({width:1280,height:780});
    await botPanel.waitFor();
    await page.locator('.lp-current-project').waitFor();
    assert.equal(await rail.locator('.lp-chat-link[aria-current=true]').innerText(),selectedBeforeDetails);
    assert.equal(await current().getAttribute('data-uri'),'file:///release');
    await page.locator('#lp-tab-library').click();
    assert.equal(await tools.count(),0);
    await page.setViewportSize({width: 900, height: 680});
    const compactLayout = await railLayout();
    await page.locator('.lp-titlebar .lp-back-home').click();
    await page.locator('.lp-titlebar .lp-current-project').filter({hasText:'Research'}).waitFor();
    assert.deepEqual(await railLayout(), compactLayout);
    const compactChat = await body.boundingBox();
    assert.ok((await tools.boundingBox()).y >= compactChat.y + compactChat.height - 1);
    await page.setViewportSize({width: 1280, height: 780});
    assert.equal(await page.evaluate(() => actions.filter(a => a[0] === 'mount').length), 2, 'each copy mounts only once across Bot and tab switches');
    assert.equal(await page.evaluate(() => actions.filter(a=>a[0]==='dispose').length), 0);
    assert.deepEqual(await find('IM discussion'),['IM discussion']);
    await dismiss();
    await selectRecord(rail.locator('.lp-index-pinned .lp-index-row'),'Update documents');
    assert.equal(await history.locator('.lp-chat-link').count(), 1);
    assert.equal(await current().getAttribute('data-uri'), 'file:///review.code-workspace');
    await pinnedProjects.locator('.lp-index-row').press('Shift+F10');
    assert.equal((await menuLabels())[0],unpinLabel);
    await page.evaluate(() => chatMenu.find(a=>a.id==='studio.workbench.togglePin').run());
    assert.equal(await pinnedProjects.count(),0);
    assert.ok(await variant('review.code-workspace').isVisible());
    assert.equal(await history.locator('.lp-chat-link').count(),1);
    await page.evaluate(() => libraryDetail());
    const reviewer = workbenchAction('file:///review.code-workspace', 'bot', 'main');
    assert.equal(await reviewer.textContent(), openBot);
    await reviewer.click();
    await page.locator('#lp-page-workbench:not([hidden])').waitFor();
    await history.locator('.lp-chat-link[aria-current=true]').filter({hasText:'Update documents'}).waitFor();
    await page.addStyleTag({ content: `body{--vscode-foreground:#e2e2e2;--vscode-descriptionForeground:#b0b0b0;--vscode-sideBar-background:#222;--vscode-editor-background:#191919;--vscode-editorWarning-foreground:#e6b45e;--vscode-errorForeground:#ff8680}` });
    assert.equal(await history.locator('.lp-chat-link[aria-current=true]').count(), 1);
    await page.evaluate(() => addCopy());
    await page.evaluate(() => refreshChats());
    assert.equal(await variant('team/other').count(),0);
    await addFromLibrary();
    await page.evaluate(()=>botPick.choose(botPick.items.find(item=>item.description.includes('/team/other'))));
    await page.locator('#lp-page-workbench:not([hidden])').waitFor();
    await variant('team/other').waitFor();
    assert.equal(await variant('team/other').locator('.lp-variant-location').textContent(), 'other');
    await variant('team/other').click();
    assert.equal(await history.locator('.lp-chat-link').count(), 0);
    assert.deepEqual(await page.evaluate(() => actions.at(-1).slice(0,3)), ['mount','file:///team/other',false], 'a fresh Bot supplies its own initial conversation');
    assert.equal(await botPanel.locator('.lp-chat-placeholder').isVisible(), false);
    await selectRecord(variant('review.code-workspace'),'Update documents');
    await variant('team/other').click({button:'right'});
    assert.deepEqual(await menuLabels(), lang==='zh-cn' ? [pinLabel,'项目详情','复制路径','存档对话','从工作台移除'] : [pinLabel,'Project details','Copy path','Archive chats','Remove from Workbench']);
    await page.evaluate(()=>{window.busyBot='file:///team/other'; void runChatAction('removeBot');});
    await clickDialog(removeBtn);
    await clickDialog(cancelBtn);
    assert.equal(await page.evaluate(()=>pages.has('file:///team/other') && actions.at(-1)[0]!=='warn'),true,'cancelling the running-task confirmation keeps the open frame without warning');
    await variant('team/other').click({button:'right'});
    await page.evaluate(() => { void runChatAction('removeBot'); });
    await clickDialog(removeBtn);
    await clickDialog(closeRemoveBtn);
    await variant('team/other').waitFor({state:'detached'});
    assert.equal(await page.evaluate(()=>pages.has('file:///team/other')),false,'confirming the second dialog closes and removes the running Bot');
    // Re-add and open without running tasks (even while still connecting): a single confirmation removes it directly.
    await page.evaluate(()=>{window.busyBot=undefined;window.delayPage='file:///team/other';});
    await addFromLibrary();
    await page.evaluate(()=>botPick.choose(botPick.items.find(item=>item.description.includes('/team/other'))));
    await page.locator('#lp-page-workbench:not([hidden])').waitFor();
    await variant('team/other').waitFor();
    await variant('team/other').click();
    await page.waitForFunction(()=>pages.has('file:///team/other'));
    await variant('team/other').click({button:'right'});
    await page.evaluate(() => { void runChatAction('removeBot'); });
    await clickDialog(removeBtn);
    await variant('team/other').waitFor({state:'detached'});
    assert.equal(await page.locator('.lp-dialog[open]').count(), 0, 'open but idle project removes after a single confirmation');
    assert.equal(await page.evaluate(()=>pages.has('file:///team/other')),false);
    await page.evaluate(()=>{window.delayPage=undefined;});
    await selectRecord(variant('review.code-workspace'),'Update documents');
    await page.setViewportSize({width: 520, height: 680});
    const sidebarToggle = page.locator('.lp-titlebar .codicon-layout-sidebar-left').locator('..');
    await sidebarToggle.click();
    await selectRecord(variant('review.code-workspace'),'Update documents');
    await checkNavigation();
    await body.waitFor();
    assert.ok(await rail.isHidden());
    await sidebarToggle.click();
    await selectRecord(variant('release'),'Review the proposal');
    await page.setViewportSize({width: 1280, height: 780});
    await history.locator('.lp-chat-link[aria-current=true]').filter({hasText:'Review the proposal'}).waitFor();
    assert.equal(await body.isVisible(), true);
    await page.evaluate(() => { failPage('file:///source'); addBots(); window.delayPage='file:///bot0'; });
    assert.equal(await botPanel.locator('.lp-chat-placeholder').isVisible(), false, 'a background failure cannot replace the active page');
    await variant('bot0').click();
    const switching = botPanel.locator('.lp-workbench-transition');
    await switching.getByText('Bot 0 · Research',{exact:true}).waitFor();
    assert.equal(await switching.locator('.lp-transition-status').textContent(),lang==='zh-cn'?'正在打开对话…':'Opening conversation…');
    assert.ok(await botPanel.locator('.lp-chat-surface[data-uri="file:///release"]').isHidden());
    await page.evaluate(()=>original.ready());
    assert.ok(await switching.isVisible(), 'a late message from the previous project cannot hide the transition');
    if (lang==='zh-cn' && process.env.STUDIO_SWITCH_SCREENSHOT) {
      await page.screenshot({path:process.env.STUDIO_SWITCH_SCREENSHOT});
      await page.setViewportSize({width:375,height:600});
      await rail.waitFor({state:'hidden'});
      await page.screenshot({path:process.env.STUDIO_SWITCH_SCREENSHOT.replace(/\.png$/, '-compact.png')});
      await page.setViewportSize({width:1280,height:780});
      await rail.waitFor();
    }
    await selectRecord(variant('release'),'Review the proposal');
    assert.equal(await botPanel.locator('.lp-chat-placeholder').isVisible(), false);
    await variant('bot0').click();
    await switching.getByText('Bot 0 · Research',{exact:true}).waitFor();
    await page.evaluate(() => { pages.get('file:///bot0').ready(); window.unsaved='file:///bot0'; window.delayPage='file:///bot1'; });
    await switching.waitFor({state:'hidden'});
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
    await selectRecord(variant('release'),'Review the proposal');
    assert.equal(await page.evaluate(() => pages.get('file:///release')===original), true);
    const recentUpdate=rail.locator('.lp-index-recent .lp-chat-link').filter({hasText:'Update documents'});
    assert.equal(await recentUpdate.locator('.lp-workbench-remote').count(),0);
    assert.ok(await recentUpdate.isHidden());
    const reviewerRow=variant('review.code-workspace');
    if (await reviewerRow.getAttribute('aria-expanded')==='false') await reviewerRow.click();
    const projectUpdate=reviewerRow.locator('..').locator('.lp-chat-link').filter({hasText:'Update documents'});
    await setRecents(page,true);
    await recentUpdate.waitFor();
    assert.ok(inventory.conversationWorkingFolders.historyButton && inventory.conversationWorkingFolders.recentProjectIcon
      && inventory.conversationWorkingFolders.workbenchTitlebar && inventory.conversationWorkingFolders.transcriptNotice);
    const folderLabel = lang==='zh-cn' ? '打开工作文件夹' : 'Open working folder';
    assert.ok(inventory.conversationGit.workbenchTitlebar && inventory.conversationGit.nativeConfirmation);
    const gitTitle = page.locator('.lp-location > .lp-chat-git');
    const topFolder = page.locator('.lp-location > .lp-chat-working-folder');
    const projectTitle = page.locator('.lp-location > .lp-current-project');
    const checkTitleLayout = async () => {
      const [title, git, folder, actions] = await Promise.all([projectTitle, gitTitle, topFolder, page.locator('.lp-window-actions')].map(item => item.boundingBox()));
      assert.ok(title.width > 0 && git.width > 0 && folder.width > 0);
      for (const [left, right] of [[title, git], [git, folder]]) {
        const gap = right.x - (left.x + left.width);
        assert.ok(gap >= -0.5 && gap <= 8, 'Git and the working folder must follow the project title on the left');
        assert.ok(Math.abs(left.y + left.height / 2 - right.y - right.height / 2) < 1);
      }
      assert.ok(folder.x + folder.width <= actions.x + 0.5, 'Location controls must not overlap the right-side actions');
    };
    assert.ok(await gitTitle.isHidden());
    await page.evaluate(() => original.git({branch:'dev', changed:0, ahead:0, behind:0}));
    await gitTitle.waitFor();
    assert.ok(await gitTitle.locator('.lp-git-count').isHidden());
    assert.ok(await gitTitle.locator('.lp-git-sync').isHidden());
    await page.evaluate(() => original.git({branch:'dev', changed:2, ahead:3, behind:1}));
    await gitTitle.waitFor();
    assert.equal(await gitTitle.locator('.lp-git-branch').textContent(), 'dev');
    assert.equal(await gitTitle.locator('.lp-git-count').textContent(), '2');
    assert.equal(await gitTitle.locator('.lp-git-sync').textContent(), '1↓ 3↑');
    await checkTitleLayout();
    assert.equal(await page.locator('.lp-window-actions > .lp-open-folder-bot').count(), 1);
    assert.ok(await topFolder.locator('.lp-chat-working-folder-name').isVisible());
    await gitTitle.locator('.studio-git-preview').click();
    assert.equal(await page.evaluate(() => window.gitPreviewRequest === original.id), true);
    if (lang === 'zh-cn' && process.env.STUDIO_GIT_SCREENSHOT) await page.screenshot({ path: process.env.STUDIO_GIT_SCREENSHOT });
    await page.evaluate(() => original.git({branch:'feature/' + 'long-branch-'.repeat(12), changed:219, ahead:12, behind:1}));
    const gitViewport = page.viewportSize();
    for (const width of [1024, 841, 640, 375, 320]) {
      await page.setViewportSize({ ...gitViewport, width });
      await checkTitleLayout();
    }
    assert.ok(await gitTitle.locator('.codicon-git-branch').isHidden());
    assert.ok(await gitTitle.locator('.codicon-sync').isHidden());
    assert.ok(await gitTitle.locator('.lp-git-count').isVisible());
    assert.ok(await topFolder.locator('.lp-chat-working-folder-name').isHidden());
    assert.ok(await topFolder.locator('.codicon-folder').isVisible());
    await page.setViewportSize(gitViewport);
    await page.evaluate(() => original.git({branch:'dev', changed:2, ahead:3, behind:1, repository:'a'.repeat(64)}));
    assert.ok(await page.evaluate(() => window.dockId === original.id));
    await gitTitle.locator('.studio-git-preview').click();
    const dock = page.locator('.lp-git-tool:visible');
    await dock.getByText('bot-git-workspace-result').waitFor();
    assert.equal(await page.locator('.lp-tools-tab.active[data-tool=git]').count(),1);
    assert.equal(await dock.locator('[data-mode=turn]').isVisible(),false);
    assert.ok(await page.evaluate(()=>original.surface.getBoundingClientRect().width>250));
    await page.evaluate(()=>original.turn('answer',2));
    await dock.getByText('bot-git-review-result').waitFor();
    assert.equal(await page.evaluate(()=>window.gitDisplay.index),2);
    await dock.locator('[data-mode=scm]').click();
    assert.equal(await dock.locator('.native-scm').textContent(),'/Documents/Selected folder');
    await dock.locator('[data-mode=graph]').click();
    assert.equal(await dock.locator('.native-scm').getAttribute('data-active'),'graph');
    assert.equal(await dock.locator('.git-test-content').isVisible(),false);
    assert.equal(await dock.locator('[data-mode=graph]').getAttribute('aria-label'),lang==='zh-cn'?'提交图':'Git Graph');
    await gitTitle.locator('.studio-git-preview').click();
    await dock.getByText('bot-git-workspace-result').waitFor();
    await page.evaluate(()=>{previousGitReply(); original.turn('stale',1,crypto.randomUUID());});
    assert.equal(await dock.locator('.git-test-content').textContent(),'bot-git-workspace-result');
    assert.equal(await dock.locator('.native-scm').isVisible(),false);
    await page.evaluate(() => original.git({branch:'old',changed:88,ahead:0,behind:0},crypto.randomUUID()));
    assert.equal(await dock.count(),0);
    assert.ok(await gitTitle.isHidden(), 'a previous chat must not supply the active Git actions');
    await page.evaluate(() => original.git({branch:'invalid',changed:-1,ahead:0,behind:0}));
    assert.ok(await gitTitle.isHidden());
    await page.evaluate(() => original.git(undefined));
    const groupedFolder=projectUpdate.locator('..').getByRole('button',{name:`${folderLabel} · /Documents/Project`});
    const recentFolder=recentUpdate.locator('..').getByRole('button',{name:`${folderLabel} · /Documents/Project`});
    assert.equal(await topFolder.getAttribute('aria-label'),`${folderLabel} · /Documents/Selected folder`);
    assert.ok(await topFolder.locator('.codicon-folder').isVisible());
    assert.equal(await topFolder.locator('.lp-chat-working-folder-name').textContent(),'Selected folder');
    for (const target of [recentUpdate, groupedFolder]) {
      await target.scrollIntoViewIfNeeded();
      await page.mouse.move(700, 160);
      await target.hover({position:{x:10,y:10}});
      await page.locator('.lp-workbench-tip:popover-open').getByText('/Documents/Project',{exact:true}).waitFor();
      await page.keyboard.press('Escape');
    }
    const [markBox, folderBox, recentTextBox]=await Promise.all([
      recentUpdate.locator('.lp-chat-project-mark').boundingBox(), recentFolder.boundingBox(), recentUpdate.locator('.lp-chat-text').boundingBox(),
    ]);
    assert.ok(markBox.x + markBox.width <= folderBox.x && folderBox.x + folderBox.width <= recentTextBox.x);
    const [groupedFolderBox, groupedTextBox]=await Promise.all([groupedFolder.boundingBox(),projectUpdate.locator('.lp-chat-text').boundingBox()]);
    assert.ok(groupedFolderBox.x + groupedFolderBox.width <= groupedTextBox.x);
    await groupedFolder.press('Enter');
    await toolsPane.locator('.lp-tools-files-pane .sf-crumbs').getByText('Project', { exact: true }).waitFor();
    await recentFolder.click();
    await toolsPane.locator('.lp-tools-files-pane .sf-crumbs').getByText('Project', { exact: true }).waitFor();
    await topFolder.click();
    await toolsPane.locator('.lp-tools-files-pane .sf-crumbs').getByText('Selected folder', { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => folderOpens), [], 'opening folders from Workbench opens them in the right tools pane');
    assert.notEqual(await recentUpdate.getAttribute('aria-current'),'true','opening a folder does not select its conversation');
    await page.locator('#lp-tab-library').click();
    await recentFolder.click();
    assert.deepEqual(await page.evaluate(() => folderOpens), ['/Documents/Project'], 'outside the Workbench page, sidebar folder buttons fall back to the host opener');
    await recentUpdate.click();
    await checkHistorySelection(rail,recentUpdate,projectUpdate);
    assert.equal(await topFolder.getAttribute('aria-label'),`${folderLabel} · /Documents/Project`);
    assert.equal(await topFolder.locator('.lp-chat-working-folder-name').textContent(),'Project');
    await projectUpdate.click();
    await checkHistorySelection(rail,projectUpdate,recentUpdate);
    await recentUpdate.click();
    await checkHistorySelection(rail,recentUpdate,projectUpdate);
    assert.ok(await botPanel.isVisible());
    assert.equal(await recentUpdate.locator('.sh-history-worktree').count(),0);
    await topFolder.click();
    const activeFiles=botPanel.locator('.lp-tools-files-pane:visible');
    await activeFiles.locator('.sf-crumbs').getByText('Project',{exact:true}).waitFor();
    const checkout='/local/git-worktrees/project/01234567-89a';
    await page.evaluate(path=>linkWorktree(path),checkout);
    const treeName='Project (01234567-89a)';
    await topFolder.locator('.lp-worktree-base').waitFor();
    const linkedLabel=topFolder.locator('.lp-chat-working-folder-name');
    assert.equal(await linkedLabel.textContent(),treeName);
    assert.ok(await linkedLabel.evaluate(label=>label.scrollWidth<=label.clientWidth+1),'The worktree id must fit in the title');
    assert.equal(await topFolder.getAttribute('aria-label'),folderLabel+' · '+checkout);
    for(const link of [recentUpdate,projectUpdate]){
      const marker=link.locator('.sh-history-worktree');
      await marker.waitFor();
      assert.equal(await marker.getAttribute('aria-label'),lang==='zh-cn'?'Git 工作树':'Git worktree');
      assert.equal(await link.locator('..').locator('.lp-folder-link').getAttribute('aria-label'),folderLabel+' · '+checkout);
      const [textBox,iconBox]=await Promise.all([link.locator('.lp-chat-text').boundingBox(),marker.boundingBox()]);
      assert.ok(iconBox.x>=textBox.x+textBox.width-0.5 && iconBox.width>0);
    }
    await activeFiles.locator('.sf-crumbs').getByText(treeName,{exact:true}).waitFor();
    await topFolder.click();
    await activeFiles.locator('.sf-item').filter({hasText:'plans.txt'}).dblclick();
    assert.equal(await page.evaluate(()=>previewParts.findLast(p=>p.visible)?.activeGroup.editors.at(-1)?.resource.path),checkout+'/plans.txt');
    if (lang==='zh-cn' && process.env.STUDIO_WORKTREE_PREVIEW) {
      await page.mouse.move(600,150);
      await page.screenshot({path:process.env.STUDIO_WORKTREE_PREVIEW});
    }
    await recentUpdate.click({button:'right'});
    await page.evaluate(() => changeOwner());
    assert.equal(await page.locator('.lp-chat-editors').count(),0);
    assert.equal(await page.evaluate(() => previewChat(original.request)),undefined);
    await empty.waitFor();
    await builtin.waitFor();
    assert.equal(await rail.locator('.lp-index-projects .lp-index-row').count(),1,'only the default built-in belongs to the new account');
    assert.deepEqual(await page.evaluate(() => [pages.size,original.token.isCancellationRequested]),[0,true]);
    await page.evaluate(() => loadLibrary());
    await recentUpdate.waitFor();
    assert.equal(await recentUpdate.getAttribute('aria-current'),'true');
    assert.equal(await current().getAttribute('data-uri'), 'file:///review.code-workspace');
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
    assert.equal(await botPanel.locator('.lp-chat-placeholder h2').textContent(),lang==='zh-cn'?'选择项目':'Choose a project');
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
    await page.evaluate(() => chatMenu.find(item => item.id === 'studio.library.workbench').run());
    assert.deepEqual(await page.evaluate(() => botPick.items.map(({ id, description }) => [id, description])), [['alpha', joinBot], ['beta', openBot]]);
    await page.evaluate(()=>changeOwner());
    assert.equal(await page.evaluate(()=>!!window.botPick),false,'changing account closes the Bot picker');
    await page.evaluate(()=>workflowFixture());
    const workflows=page.locator('#lp-page-workbench'), workflowRail=page.locator('.lp-chat-rail');
    const runList=workflowRail.locator('.lp-index-row[data-selected=true] ~ .lp-chat-history'), workflowAdd=workflowRail.locator('.lp-chat-add');
    await workflowRail.getByText('Builtin workflow',{exact:true}).waitFor();
    assert.equal(await workflowRail.locator('[data-kind="bot"]').count() > 0, true, 'Bot and Workflow share the project list');
    assert.equal(await workflowAdd.getAttribute('title'),lang==='zh-cn'?'导入到工作台':'Import to Workbench');
    await addFromLibrary();
    assert.deepEqual(await page.evaluate(()=>botPick.items.filter(item=>JSON.parse(item.id)[0]==='workflow').map(item=>item.label)),['Research · Build','Research · Build','Publish reports']);
    await page.evaluate(()=>{window.delayProjectRuns='file:///source';botPick.choose(botPick.items.find(item=>item.label==='Research · Build'));});
    const recentRun=workflowRail.locator('.lp-index-recent .lp-chat-link').filter({hasText:'Build 0'});
    await checkRecentRow(recentRun, 'Build 0');
    await checkHistorySelection(workflowRail,runList.locator('.lp-chat-link').filter({hasText:'Build 0'}),recentRun);
    assert.ok((await recentRun.getAttribute('aria-description')).endsWith(lang==='zh-cn'?' · 正在运行':' · Running'));
    await setRecents(page,false);
    await runList.locator('[aria-current=true]').filter({hasText:'Build 0'}).waitFor();
    assert.equal(await runList.locator('.lp-chat-row').count(),inventory.launchpadWorkbench.visibleRuns);
    await runList.getByText('Build 1',{exact:true}).click({button:'right'});
    await page.evaluate(()=>chatMenu.find(a=>a.id==='studio.workflowRun.pin').run());
    await page.locator('#lp-tab-library').click();
    await page.evaluate(()=>workflowPages.get('file:///source').ready());
    assert.equal(await page.evaluate(()=>actions.some(a=>a[0]==='run'&&a[1]==='pin')),false,'a delayed menu action cannot run after leaving its workbench');
    await page.evaluate(()=>failProjectRunPage('file:///source'));
    await page.locator('#lp-tab-workbench').click();
    await selectRecord(workflowRail.locator('[data-uri="file:///source"][data-kind=workflow]'),'Build 0');
    const runningRow=runList.locator('.lp-chat-row').filter({hasText:'Build 0'});
    assert.ok(inventory.launchpadWorkbench.workflowNewRun && inventory.launchpadWorkbench.exclusivePinnedHistory && inventory.launchpadWorkbench.singleHistorySelection);
    assert.deepEqual(await runList.locator('.lp-chat-text').allTextContents(),['Build 0','Build 1','Build 2','Build 3','Build 4']);
    assert.equal(await workflowRail.locator('.lp-index-recent .lp-chat-link:visible').count(),0);
    assert.equal(await workflowRail.locator('.lp-chat-row time,.lp-chat-link > .codicon[title]').count(),0);
    assert.deepEqual(await runList.locator('.lp-chat-link').evaluateAll(links=>links.map(link=>link.querySelector('.sh-history-result')?.textContent ?? '')),
      lang==='zh-cn'?['','','已停止','已超时','已中断']:['','','Stopped','Timed out','Interrupted']);
    assert.equal(await workflowRail.locator('.lp-index-pinned-chats .sh-history-result[data-status=waiting]').textContent(),lang==='zh-cn'?'待处理':'Waiting for input');
    const timeoutRow=runList.locator('.lp-chat-row').filter({hasText:'Build 3'});
    const result=timeoutRow.locator('.sh-history-result');
    assert.ok(await result.evaluate(el=>el.parentElement.getBoundingClientRect().right-el.getBoundingClientRect().right<=10));
    await timeoutRow.hover();
    assert.ok(await result.evaluate(el=>el.getBoundingClientRect().right<=el.closest('.lp-chat-row').querySelector('.lp-row-tools').getBoundingClientRect().left));
    await runningRow.hover();
    assert.ok(await runningRow.locator(runningIcon).evaluate(el=>el.getBoundingClientRect().right<=el.closest('.lp-chat-row').querySelector('.lp-row-tools').getBoundingClientRect().left));
    assert.ok(await runningRow.locator('.lp-row-tools button:has(.codicon-archive)').isDisabled());
    await runningRow.click({button:'right'});
    assert.equal(await page.evaluate(()=>chatMenu.find(a=>a.id==='studio.workflowRun.archive').enabled),false);
    assert.equal(await page.evaluate(()=>chatMenu.some(a=>a.id==='studio.workflowRun.delete')),false);
    await page.evaluate(()=>chatMenu.find(a=>a.id==='studio.workflowRun.archive').run());
    assert.ok(await runningRow.isVisible());
    await query.hover();
    await query.focus();
    const completedRow=runList.locator('.lp-chat-row').filter({hasText:'Build 1'});
    for (const status of ['failed','background','success']) {
      await page.evaluate(status=>{workflows[0].sessions[1].status=status;refreshChats();},status);
      if (status==='success') await completedRow.locator('.sh-history-result').waitFor({state:'detached'});
      else if (status==='background') await completedRow.locator('.sh-history-result[data-status=background] .codicon-server-process').waitFor();
      else await completedRow.locator('.sh-history-result[data-status=failed]').waitFor();
    }
    assert.deepEqual(await page.evaluate(()=>workflowRequests.at(-1).map(t=>[t.uri,t.entryId])),[['file:///source','build'],['file:///builtin-flow',undefined]]);
    assert.equal(await workflowRail.locator('.lp-index-pinned-chats .lp-chat-row').count(),1);
    await workflowRail.getByText('Builtin workflow',{exact:true}).click();
    await page.evaluate(()=>workflowPages.get('file:///source').ready());
    await selectRecord(workflowRail.locator('[data-uri="file:///source"][data-kind=workflow]'),'Build 0');
    await runList.locator('[aria-current=true]').filter({hasText:'Build 0'}).waitFor();
    assert.equal(await page.evaluate(()=>actions.some(a=>a[0]==='run'&&a[1]==='open'&&a[2]===workflows[0].sessions[0].id)),true,'a late first render retains the requested run after switching away');
    await page.evaluate(()=>{window.failList='studio.internalListProjectRuns';refreshChats();});
    const retryRuns=workflowRail.getByRole('button',{name:lang==='zh-cn'?'重新加载运行记录':'Retry loading runs'});
    await retryRuns.waitFor();
    await page.evaluate(()=>{window.failList=undefined;});
    await retryRuns.click();
    await retryRuns.waitFor({state:'hidden'});
    const sixth = workflowRail.locator('.lp-index-recent .lp-chat-link').filter({hasText:'Build 5'});
    await setRecents(page,true);
    await sixth.click();
    await workflowRail.locator('.lp-index-recent .lp-chat-link[aria-current=true]').filter({hasText:'Build 5'}).waitFor();
    assert.equal(await runList.locator('.lp-chat-row').count(),inventory.launchpadWorkbench.visibleRuns);
    await runList.locator('.sh-history-more').click();
    const projectSixth=runList.locator('.lp-chat-link').filter({hasText:'Build 5'});
    await checkHistorySelection(workflowRail,sixth,projectSixth);
    await checkRecentRow(sixth, 'Build 5');
    await query.hover();
    await sixth.scrollIntoViewIfNeeded();
    await sixth.hover({position:{x:12,y:12}});
    await page.locator('.lp-workbench-tip:popover-open').getByText(lang==='zh-cn'?'失败':'Failed').waitFor();
    assert.equal(await projectSixth.locator('.sh-history-result').textContent(),lang==='zh-cn'?'失败':'Failed');
    await projectSixth.click();
    await checkHistorySelection(workflowRail,projectSixth,sixth);
    await sixth.click();
    await checkHistorySelection(workflowRail,sixth,projectSixth);
    await runList.locator('.sh-history-less').click();
    assert.equal(await runList.locator('.lp-chat-row').count(),5);
    assert.equal(await sixth.getAttribute('aria-current'),'true');
    await setRecents(page,false);
    assert.deepEqual(await find('Build 5'),['Build 5']);
    await page.evaluate(()=>botPick.choose(botPick.items.find(i=>i.label==='Build 5')));
    await runList.locator('[aria-current=true]').filter({hasText:'Build 5'}).waitFor();
    await runList.getByText('Build 5',{exact:true}).click({button:'right'});
    assert.equal(await page.evaluate(()=>chatMenu.find(a=>a.id==='studio.workflowRun.archive').enabled),true);
    assert.deepEqual(await menuLabels(),lang==='zh-cn'?['重命名','置顶','导出运行记录','存档运行记录']:['Rename','Pin to top','Export run','Archive run']);
    await page.evaluate(()=>chatMenu.find(item=>item.id==='studio.workflowRun.pin').run());
    await workflowRail.locator('.lp-index-pinned-chats').getByText('Build 5',{exact:true}).waitFor();
    assert.equal(await runList.getByText('Build 5',{exact:true}).count(),0);
    const pinnedRun=pinRows.filter({hasText:'Build 5'});
    assert.equal(await pinnedRun.locator('.lp-chat-link').getAttribute('aria-current'),'true');
    assert.equal(await pinnedRun.locator('.sh-history-result').textContent(),lang==='zh-cn'?'失败':'Failed');
    assert.equal(await workflowRail.locator('.lp-chat-link[aria-current=true]').count(),1);
    await pinnedRun.hover();
    await pinnedRun.locator('.lp-row-tools .codicon-pinned').click();
    await workflowRail.locator('.lp-index-pinned-chats').getByText('Build 5',{exact:true}).waitFor({state:'detached'});
    const restoredRun=runList.locator('.lp-chat-row').filter({hasText:'Build 5'});
    await restoredRun.hover();
    await restoredRun.locator('.lp-row-tools .codicon-pin').click();
    await pinnedRun.waitFor();
    assert.equal(await workflowRail.locator('.lp-chat-link').filter({hasText:'Build 5'}).count(),1);
    const sourceFlow=workflowRail.locator('[data-uri="file:///source"][data-kind=workflow]');
    const newRun = lang==='zh-cn' ? '新建运行' : 'New run';
    const newRunCount = () => page.evaluate(()=>actions.filter(([type,action])=>type==='run'&&action==='new').length);
    const newRunButton = sourceFlow.locator('..').getByRole('button',{name:newRun,exact:true});
    await pinProject(sourceFlow);
    await pinnedProjects.locator('[data-kind=workflow]').waitFor();
    await sourceFlow.hover();
    assert.equal(await newRunButton.locator('.codicon-new-session').count(),1);
    if (lang==='zh-cn' && process.env.STUDIO_NEW_RUN_SCREENSHOT) {
      await page.screenshot({path:process.env.STUDIO_NEW_RUN_SCREENSHOT});
      const viewport = page.viewportSize();
      await page.setViewportSize({width:375,height:650});
      await workflowRail.waitFor({state:'hidden'});
      await page.locator('.lp-window-controls .lp-tool').click();
      await sourceFlow.hover();
      const bounds = await newRunButton.boundingBox();
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 375);
      await page.screenshot({path:process.env.STUDIO_NEW_RUN_SCREENSHOT.replace(/\.png$/, '-compact.png')});
      await page.setViewportSize(viewport);
      await sourceFlow.hover();
    }
    await newRunButton.click();
    await runList.locator('[aria-current=true]').waitFor({state:'detached'});
    assert.equal(await newRunCount(),1);
    await selectRecord(sourceFlow,'Build 0');
    await page.locator('.lp-workbench-new').click();
    const task = home.locator('.lp-workbench-project').filter({hasText:'Research · Build'});
    assert.equal(await task.locator('.codicon-new-session').count(),1);
    assert.match(await task.getAttribute('aria-label'),new RegExp(newRun));
    await task.click();
    await runList.locator('[aria-current=true]').waitFor({state:'detached'});
    assert.equal(await newRunCount(),2);
    await selectRecord(sourceFlow,'Build 0');
    await query.click();
    await page.evaluate(()=>botPick.choose(botPick.items.find(item=>item.id==='new-run')));
    await runList.locator('[aria-current=true]').waitFor({state:'detached'});
    assert.equal(await newRunCount(),3);
    await pinProject(sourceFlow);
    await pinnedRun.locator('.lp-chat-link').click();
    assert.equal(await workflowRail.locator('.lp-chat-link[aria-current=true]').count(),1);
    await page.locator('.lp-titlebar .lp-chat-workspace').click();
    assert.deepEqual(await page.evaluate(()=>actions.at(-1)),['workspace','file:///source','build',undefined]);
    await page.evaluate(()=>previewChat(workflowPages.get('file:///source').request,'file','studio.internalProjectRunPreview'));
    await tools.waitFor();
    assert.equal(await tools.getAttribute('aria-label'),lang==='zh-cn'?'Workflow 预览':'Workflow preview');
    const botCopy = workflowRail.locator('.lp-index-projects [data-uri="file:///source"][data-kind=bot]');
    await botCopy.waitFor();
    await botCopy.click();
    await tools.waitFor({state:'hidden'});
    assert.equal(await history.getByText('Build 5').count(),0);
    await selectRecord(workflowRail.locator('[data-uri="file:///source"][data-kind=workflow]'),'Build 0');
    await tools.waitFor();
    assert.equal(await page.evaluate(()=>actions.filter(a=>a[0]==='workflowMount'&&a[1]==='file:///source').length),2,'only an explicit failure caused a remount');
    await page.evaluate(()=>{
      storePhase('file:///source','installing');
      failProjectRunPage('file:///source');
    });
    await botPanel.locator('.lp-workbench-transition .lp-transition-status').filter({hasText:'1.1.0'}).waitFor();
    await page.evaluate(()=>storePhase('file:///source',null));
    await page.waitForFunction(()=>workflowPages.has('file:///source'));
    await page.evaluate(()=>workflowPages.get('file:///source').ready());
    await runList.locator('[aria-current=true]').filter({hasText:'Build 0'}).waitFor();
    assert.equal(await page.evaluate(()=>actions.findLast(a=>a[0]==='run'&&a[1]==='open')[2]===workflows[0].sessions[0].id),true);
    const ended=runList.locator('.lp-chat-row').filter({hasText:'Build 1'});
    await ended.hover();
    if(lang==='zh-cn' && process.env.STUDIO_RUN_ARCHIVE_SCREENSHOT) await workflowRail.screenshot({path:process.env.STUDIO_RUN_ARCHIVE_SCREENSHOT});
    await ended.locator('.codicon-archive').click();
    await ended.waitFor({state:'detached'});
    assert.deepEqual(await page.evaluate(()=>archived.map(r=>r.title)),['Build 1']);
    await runList.getByText('Build 2',{exact:true}).click();
    await runList.locator('[aria-current=true]').filter({hasText:'Build 2'}).waitFor();
    await runList.getByText('Build 2',{exact:true}).click({button:'right'});
    await page.evaluate(()=>chatMenu.find(a=>a.id==='studio.workflowRun.archive').run());
    await runList.getByText('Build 2',{exact:true}).waitFor({state:'detached'});
    await pinnedRun.locator('.lp-chat-link[aria-current=true]').waitFor();
    await sourceFlow.click({button:'right'});
    await page.evaluate(()=>{void chatMenu.find(a=>a.id==='studio.workbench.archive').run();});
    await page.locator('.lp-dialog[open] .lp-primary').click();
    await runList.getByText('Build 3',{exact:true}).waitFor({state:'detached'});
    assert.deepEqual(await page.evaluate(()=>workflows[0].sessions.map(r=>r.title)),['Build 0','Build 5','Build 6']);
    assert.deepEqual(await find('Build 1'),[]);
    await dismiss();
    assert.equal(await page.evaluate(()=>actions.some(a=>a[0]==='run'&&a[1]==='delete')),false);
    await page.evaluate(()=>libraryDetail('file:///flow'));
    assert.equal(await workbenchAction('file:///flow', 'bot').count(), 0);
    const flow = workbenchAction('file:///flow', 'workflow');
    assert.equal(await flow.textContent(), lang === 'zh-cn' ? '加入工作台' : 'Add to Workbench');
    await flow.click();
    await runList.getByText(lang==='zh-cn'?'暂无运行记录':'No runs yet').waitFor();
    await workflows.locator('.lp-chat-placeholder').waitFor({state:'hidden'});
    await workflowRail.locator('[data-uri="file:///flow"]').click({button:'right'});
    await page.evaluate(()=>{window.busyProjectRuns='file:///flow'; void chatMenu.find(item=>item.id==='studio.projectRuns.remove').run();});
    await clickDialog(removeBtn);
    await clickDialog(cancelBtn);
    assert.equal(await page.evaluate(()=>workflowPages.has('file:///flow') && actions.at(-1)[0]!=='warn'),true,'a run started during flush triggers the second confirmation and keeps the frame when cancelled');
    await setRecents(page,true);
    const workflowScroll=workflowRail.locator('.lp-sidebar-scroll');
    await workflowScroll.evaluate(scroll=>{scroll.scrollTop=0;});
    await page.evaluate(()=>{
      window.busyProjectRuns=undefined;
      const run={id:crypto.randomUUID(),title:'Hello',updatedAt:Date.now(),pinnedAt:0,status:'success'};
      workflows.find(g=>g.key==='file:///flow').sessions=[run];
      workflowPages.get('file:///flow').select(run);
    });
    const newest = workflowRail.locator('.lp-index-recent .lp-chat-link').first();
    await newest.getByText('Hello',{exact:true}).waitFor();
    const projectRun=runList.locator('.lp-chat-link').filter({hasText:'Hello'});
    await checkHistorySelection(rail,projectRun,newest);
    assert.equal(await newest.locator('time,.sh-history-result,.sh-history-result[data-status=success]').count(),0);
    assert.equal(await projectRun.locator('time,.sh-history-result,.sh-history-result[data-status=success]').count(),0);
    assert.ok(await projectRun.evaluate(row=>{
      const bounds=row.getBoundingClientRect(), rail=row.closest('.lp-sidebar-scroll').getBoundingClientRect();
      return bounds.top>=rail.top-1 && bounds.bottom<=rail.bottom+1;
    }),'the new run is visible in the project without manually scrolling');
    if (lang==='zh-cn' && process.env.STUDIO_RECENT_RUN_SCREENSHOT) {
      await page.mouse.move(700,300);
      await newest.scrollIntoViewIfNeeded();
      await workflowRail.screenshot({path:process.env.STUDIO_RECENT_RUN_SCREENSHOT});
    }
    await newest.click();
    await checkHistorySelection(rail,newest,projectRun);
    if (lang==='zh-cn' && process.env.STUDIO_RECENT_RUN_SCREENSHOT) {
      await page.mouse.move(700,300);
      await workflowRail.screenshot({path:process.env.STUDIO_RECENT_RUN_SCREENSHOT.replace(/\.png$/, '-recent.png')});
    }
    await projectRun.click();
    await checkHistorySelection(rail,projectRun,newest);
    await workflowScroll.evaluate(scroll=>{scroll.scrollTop=0;});
    await page.evaluate(()=>{
      workflows.find(g=>g.key==='file:///flow').sessions[0].title='Last run';
      refreshChats();
    });
    await newest.getByText('Last run',{exact:true}).waitFor();
    assert.equal(await workflowScroll.evaluate(scroll=>scroll.scrollTop),0,'refreshing the same run preserves manual scrolling');
    await setRecents(page,false);
    await runList.getByText('Last run',{exact:true}).click();
    await runList.locator('[aria-current=true]').filter({hasText:'Last run'}).waitFor();
    await runList.locator('.lp-chat-row').filter({hasText:'Last run'}).hover();
    await runList.locator('.codicon-archive').click();
    await page.waitForFunction(()=>!workflowPages.has('file:///flow'));
    assert.deepEqual(await find('Last run'),[]);
    await dismiss();
    await page.evaluate(()=>{
      workflows.find(g=>g.key==='file:///flow').sessions=archived;
      refreshChats();
    });
    await setRecents(page,true);
    await workflowRail.locator('.lp-index-recent .lp-chat-link').filter({hasText:'Last run'}).waitFor();
    assert.deepEqual(await find('Last run'),['Last run']);
    await page.evaluate(()=>botPick.choose(botPick.items.find(i=>i.label==='Last run')));
    await checkHistorySelection(workflowRail,runList.locator('.lp-chat-link').filter({hasText:'Last run'}),
      workflowRail.locator('.lp-index-recent .lp-chat-link').filter({hasText:'Last run'}));
    await page.evaluate(()=>changeOwner());
    assert.equal(await page.evaluate(()=>workflowPages.size),0);
    assert.ok(inventory.launchpadWorkbench.manualMembership && inventory.launchpadWorkbench.commandCenterPicker && inventory.launchpadWorkbench.includeBuiltinsByDefault);
    await page.evaluate(()=>kanbanFixture());
    const boards=page.locator('#lp-page-workbench'), boardRail=page.locator('.lp-chat-rail');
    const activeBoard=boards.locator('.lp-chat-surface:not([inert])');
    await boards.locator('[data-board="file:///builtin-board#main"]').waitFor();
    await boards.locator('.lp-chat-placeholder').waitFor({state:'hidden'});
    assert.equal(await boardRail.locator('.lp-index-row[data-kind=kanban]').count(),1);
    assert.equal(await boardRail.locator('[data-kind=kanban] .lp-project-name').textContent(),'Builtin board');
    assert.deepEqual(await find('Dashboard'),['Builtin board'],'the original entry name stays searchable');
    await dismiss();
    assert.equal(await boards.locator('.lp-chat-history,.sh-history-more').count(),0);
    await addFromLibrary();
    assert.deepEqual(await page.evaluate(()=>botPick.items.filter(item=>JSON.parse(item.id)[0]==='kanban').map(item=>item.label)),['Research · overview','Research · tasks','Standalone']);
    await page.evaluate(()=>{window.pauseNextBoards=true;window.failBoardList=true;botPick.choose(botPick.items.find(item=>item.label==='Research · tasks'));});
    await switching.getByText('Research · tasks',{exact:true}).waitFor();
    assert.equal(await activeBoard.count(),0);
    await page.evaluate(()=>resumeBoards());
    const retryBoards=boardRail.getByRole('button',{name:lang==='zh-cn'?'重新加载看板':'Retry loading boards'});
    await retryBoards.waitFor();
    assert.ok(await switching.isHidden());
    assert.ok(await botPanel.locator('.lp-chat-placeholder').getByRole('button',{name:lang==='zh-cn'?'重试':'Retry'}).isVisible());
    // A background activity refresh also reads the board list. Keep it failing
    // until the retry click reaches the page, or the button can disappear early.
    await page.evaluate(()=>window.addEventListener('click',()=>{window.failBoardList=false;},{capture:true,once:true}));
    await retryBoards.click();
    await boards.locator('[data-board="file:///source#tasks"]').waitFor();
    await retryBoards.waitFor({state:'hidden'});
    await page.locator('.lp-titlebar .lp-chat-workspace').click();
    assert.deepEqual(await page.evaluate(()=>actions.at(-1)),['workspace','file:///source','tasks',undefined]);
    await page.evaluate(()=>libraryDetail('file:///source'));
    const entries = library.locator('.lp-detail-entries');
    assert.deepEqual(await entries.locator('li').evaluateAll(rows => rows.map(row => [row.dataset.entryId,
      [...row.querySelectorAll('button[data-key^="workbench:"]')].map(button => button.dataset.key.split(':').slice(-2).join(':'))])),
    [['main', ['bot:main']], ['build', ['workflow:build']], ['overview', ['kanban:overview']], ['tasks', ['kanban:tasks']], ['offline', []]]);
    const overview = workbenchAction('file:///source', 'kanban', 'overview');
    const tasks = workbenchAction('file:///source', 'kanban', 'tasks');
    assert.equal(await overview.textContent(), lang === 'zh-cn' ? '加入工作台' : 'Add to Workbench');
    assert.equal(await tasks.textContent(), lang === 'zh-cn' ? '打开看板' : 'Open board');
    await entries.locator('[data-key="openWorkbench:overview"]').click();
    await boards.locator('[data-board="file:///source#overview"]').waitFor();
    await page.locator('.lp-current-project').filter({hasText:'Research · overview'}).waitFor();
    assert.equal(await boardRail.locator('[data-entry=overview],.lp-entry-available,.lp-entry-temporary').count(),0);
    assert.deepEqual(await find('overview'),[],'an unjoined preview is not a workbench search result');
    await dismiss();
    await page.evaluate(()=>libraryDetail('file:///source'));
    assert.equal(await overview.textContent(),lang==='zh-cn'?'加入工作台':'Add to Workbench','preview navigation must not join');
    await overview.click();
    await boardRail.locator('[data-entry=overview]').waitFor();
    assert.equal(await page.evaluate(() => !!window.botPick), false);
    await boards.locator('[data-board="file:///source#overview"]').waitFor();
    assert.deepEqual(await page.evaluate(() => boardRequests.at(-1).filter(t => t.uri === 'file:///source').map(t => t.entryId).sort()), ['overview', 'tasks']);
    const boardColumn = await page.evaluate(()=>previewChat(boardPages.get('file:///source#overview').request,'project','studio.internalKanbanPreview'));
    assert.ok(boardColumn > 0,'a target must open the active Kanban project tool part even when it was hidden');
    await page.evaluate(()=>{window.blockedBoards=['overview','tasks'];});
    await page.locator('#lp-tab-library').click();
    await page.locator('#lp-tab-workbench').click();
    const locked=boardRail.locator('.lp-chat-blocked');
    await locked.first().waitFor();
    assert.deepEqual(await locked.allTextContents(),['Research · overview','Research · tasks']);
    assert.equal(await locked.locator(':scope > img').count(),4);
    assert.deepEqual(await find('tasks'),['Research · tasks']);
    await dismiss();
    await page.evaluate(()=>{window.blockedBoards=[];});
    await page.locator('#lp-tab-library').click();
    await page.locator('#lp-tab-workbench').click();
    await boardRail.locator('[data-entry=overview]').click();
    await boards.locator('[data-board="file:///source#overview"]').waitFor();
    assert.deepEqual(await find('tasks'),['Research · tasks']);
    await page.evaluate(()=>botPick.choose(botPick.items.find(i=>i.label==='Research · tasks')));
    await page.locator('#lp-tab-library').click();
    await page.locator('#lp-tab-workbench').click();
    assert.ok(await home.isVisible());
    assert.equal(await activeBoard.count(),0);
    await home.locator('.lp-workbench-project').filter({hasText:'Research · tasks'}).click();
    assert.equal(await activeBoard.getAttribute('data-board'),'file:///source#tasks');
    assert.equal(await page.evaluate(()=>actions.filter(a=>a[0]==='boardMount').length),5,'only the two boards that lost access were remounted');
    const boardIndex = entry => boardRail.locator('.lp-index-row[data-kind=kanban][data-entry='+entry+']');
    await boardIndex('tasks').locator('.lp-index-dot-open').waitFor();
    await page.evaluate(()=>boardPages.get('file:///source#tasks').phase('starting'));
    assert.equal(await boardIndex('tasks').locator('.lp-index-dot-running').count(),0);
    await page.evaluate(()=>boardPages.get('file:///source#tasks').phase('running'));
    await boardIndex('tasks').locator('.lp-index-dot-running').waitFor();
    await boardIndex('overview').click();
    await activeBoard.hover();
    await boardIndex('overview').locator('.lp-index-dot-open').waitFor();
    await boardIndex('tasks').click({button:'right'});
    assert.equal(await page.evaluate(()=>chatMenu.find(item=>item.id==='studio.kanban.stop')?.label),lang==='zh-cn'?'停止看板':'Stop Kanban');
    await page.evaluate(()=>chatMenu.find(item=>item.id==='studio.kanban.stop').run());
    await activeBoard.hover();
    await boardIndex('tasks').locator('.lp-index-dot-open').waitFor();
    assert.equal(await activeBoard.getAttribute('data-board'),'file:///source#overview');
    await page.evaluate(()=>editorBoardActivity('file:///source#tasks'));
    await boardIndex('tasks').locator('.lp-index-dot-running').waitFor();
    assert.equal(await boardIndex('overview').locator('.lp-index-dot-running').count(),0);
    await page.evaluate(()=>editorBoardActivity(undefined));
    await boardIndex('tasks').locator('.lp-index-dot-open').waitFor();
    await boardIndex('tasks').click({button:'right'});
    await page.evaluate(()=>chatMenu.find(item=>item.id==='studio.kanban.close').run());
    assert.equal(await page.evaluate(()=>boardPages.has('file:///source#tasks')),false);
    assert.equal(await boardIndex('tasks').locator('.lp-index-dot-open').count(),0);
    await boardIndex('tasks').click();
    await boards.locator('[data-board="file:///source#tasks"]').waitFor();
    await boardIndex('tasks').click({button:'right'});
    await page.evaluate(()=>chatMenu.find(item=>item.id==='studio.kanban.close').run());
    await home.waitFor();
    assert.equal(await page.evaluate(()=>boardPages.has('file:///source#tasks')),false);
    await boardIndex('tasks').click();
    await boards.locator('[data-board="file:///source#tasks"]').waitFor();
    await boardRail.locator('[data-entry=tasks]').click({button:'right'});
    await page.evaluate(()=>{ void chatMenu.find(item=>item.id==='studio.kanban.removeKanban').run(); });
    await clickDialog(removeBtn);
    await boardRail.locator('[data-entry=tasks]').waitFor({state:'detached'});
    assert.equal(await page.locator('.lp-dialog[open]').count(), 0);
    await boards.locator('[data-board="file:///source#overview"]').waitFor();
    assert.equal(await page.evaluate(()=>boardPages.has('file:///source#tasks')),false);
    for (const width of [820,520,519,481,480,360,320]) {
      await page.setViewportSize({width,height:720});
      await checkNavigation();
      const toggle = page.locator('.lp-titlebar .codicon-layout-sidebar-left').locator('..');
      await boardRail.waitFor({state:'hidden'});
      const surfaceBox = await activeBoard.boundingBox();
      assert.ok(surfaceBox.width >= width - 1 && surfaceBox.height > 350);
      await toggle.click();
      assert.ok(await boardRail.isVisible());
      assert.equal(await page.locator('.lp-tabs').evaluate(tabs=>tabs.scrollWidth-tabs.clientWidth),0);
      assert.equal(await boardRail.evaluate(rail=>rail.scrollWidth-rail.clientWidth),0);
      await page.keyboard.press('Escape');
      await boardRail.waitFor({state:'hidden'});
    }
    await page.setViewportSize({width:1280,height:780});
    await page.evaluate(()=>{window.resumeBoards=undefined;window.pauseNextBoards=true;libraryDetail('file:///source');});
    await page.locator('#lp-tab-workbench').click();
    await page.waitForFunction(()=>!!window.resumeBoards);
    await page.evaluate(()=>boardOwner('other'));
    await home.locator('.lp-workbench-project').filter({hasText:'Builtin board'}).click();
    await boards.locator('[data-board="file:///builtin-board#main"]').waitFor({timeout:2000});
    await page.evaluate(()=>resumeBoards());
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert.deepEqual(await page.evaluate(()=>[...boardPages.keys()]),['file:///builtin-board#main'],'a retired catalogue cannot delay or overwrite the new account');
    await page.evaluate(()=>changeOwner());
    assert.equal(await page.evaluate(()=>boardPages.size),0);
    await page.setViewportSize({width:1280,height:820});
    await page.evaluate(()=>{
      Object.defineProperty(navigator,'deviceMemory',{value:8,configurable:true});
      window.delayProjectRuns=undefined;
      mixedFixture();
    });
    const entryRow = kind => list.locator('.lp-index-row[data-kind="'+kind+'"][data-uri="file:///source"]');
    assert.ok(inventory.launchpadWorkbench.workbenchBreadcrumbs);
    const titleButton=page.locator('.lp-titlebar button.lp-current-project');
    await pins.getByText('Live conversation').waitFor();
    await titleButton.click();
    assert.ok((await menuLabels()).includes(lang==='zh-cn'?'存档对话':'Archive chats'));
    assert.equal(await history.count(),0,'a project with only pinned records has no duplicate history');
    assert.deepEqual(await list.locator('.lp-index-row').evaluateAll(rows=>rows.map(r=>r.dataset.kind)),['bot','workflow','kanban']);
    assert.deepEqual(await list.locator('.lp-index-row').evaluateAll(rows=>rows.map(row=>
      [...row.querySelectorAll(':scope > img')].map(img=>img.src))),await page.evaluate(()=>
      ['bot','workflow','kanban'].map(kind=>[typeIcon('bot'),typeIcon(kind)])));
    await page.evaluate(()=>{ window.firstPage=pages.get('file:///source'); window.delayProjectRuns=undefined; });
    await page.waitForFunction(()=>workflowPages.has('file:///source'));
    await page.evaluate(()=>Object.defineProperty(navigator,'deviceMemory',{value:2,configurable:true}));
    const parkedPin = workflowRail.locator('.lp-index-pinned-chats .lp-chat-row').filter({hasText:'Build 5'});
    await parkedPin.hover();
    await parkedPin.locator('.lp-row-tools .codicon-pinned').click();
    await parkedPin.waitFor({state:'detached'});
    assert.equal(await current().getAttribute('data-kind'),'bot','pinning from a standby page keeps the active Bot');
    await setRecents(page,false);
    await pinProject(entryRow('workflow'));
    assert.deepEqual(await list.locator('.lp-index-row').evaluateAll(rows=>rows.map(r=>r.dataset.kind)),['bot','kanban']);
    assert.equal(await pinnedProjects.locator('.lp-index-row').getAttribute('data-kind'), 'workflow');
    assert.equal(await pinnedProjects.locator('.lp-index-row > img').count(),2);
    assert.equal(await rail.locator('.lp-index-row[data-uri="file:///source"]').count(), 3);
    await page.locator('#lp-tab-workbench').click();
    const pinnedHome = home.locator('.lp-workbench-project').first();
    assert.equal(await home.locator('.lp-workbench-project').count(),3);
    assert.match(await pinnedHome.textContent(),/Research · Build/);
    await pinnedHome.locator('.codicon-pinned').waitFor();
    await pinnedHome.click({button:'right'});
    assert.ok((await menuLabels()).includes(lang==='zh-cn'?'存档运行记录':'Archive runs'));
    await home.locator('.lp-workbench-project[data-project*="kanban"]').click({button:'right'});
    assert.equal(await page.evaluate(()=>chatMenu.some(a=>a.id==='studio.workbench.archive')),false);
    await home.locator('.lp-workbench-project[data-project*="bot"]').click({button:'right'});
    assert.ok((await menuLabels()).includes(lang==='zh-cn'?'存档对话':'Archive chats'));
    await page.evaluate(()=>chatMenu.find(a=>a.id==='studio.workbench.togglePin').run());
    assert.deepEqual(await pinnedProjects.locator('.lp-index-row').evaluateAll(rows=>rows.map(row=>row.dataset.kind).sort()),['bot','workflow']);
    await home.locator('.lp-workbench-project[data-project*="bot"]').press('Shift+F10');
    await page.evaluate(()=>chatMenu.find(a=>a.id==='studio.workbench.togglePin').run());
    assert.equal(await pinnedProjects.locator('.lp-index-row').getAttribute('data-kind'),'workflow');
    await pinnedHome.click();
    await pinnedProjects.locator('.lp-chat-history').getByText('Build 0').waitFor();
    await titleButton.click();
    assert.equal((await menuLabels())[0],unpinLabel);
    assert.ok((await menuLabels()).includes(lang==='zh-cn'?'存档运行记录':'Archive runs'));
    await pinProject(pinnedProjects.locator('.lp-index-row'));
    await history.getByText('Build 0').waitFor();
    await titleButton.click();
    await page.evaluate(()=>{window.previousPin=chatMenu.find(a=>a.id==='studio.workbench.togglePin');});
    await entryRow('kanban').click();
    await boards.locator('[data-board="file:///source#tasks"]:not([inert])').waitFor();
    await page.evaluate(()=>previousPin.run());
    assert.equal(await pinnedProjects.count(),0,'a stale title menu cannot change the previous project');
    await titleButton.click();
    assert.equal(await page.evaluate(()=>chatMenu.some(a=>a.id==='studio.workbench.archive')),false);
    assert.equal(await page.evaluate(()=>chatMenu.some(a=>a.id==='studio.kanban.removeKanban')),true);
    assert.equal(await history.count(),0);
    await addFromLibrary();
    assert.deepEqual(await page.evaluate(()=>botPick.items.map(i=>i.label)), ['Documents','Web files']);
    const beforeFolder = await page.evaluate(()=>[requests.length,workflowRequests.length,boardRequests.length]);
    await page.evaluate(()=>botPick.choose(botPick.items[0]));
    const folderView=botPanel.locator('.lp-chat-surface:not([inert]) .studio-folder');
    await folderView.getByText('Notes', {exact:true}).waitFor();
    await pinProject(variant('docs'));
    assert.equal(await variant('docs').count(), 0);
    assert.equal(await pinnedProjects.locator('.lp-index-row').getAttribute('data-kind'), 'folder');
    if (lang==='zh-cn' && process.env.STUDIO_WORKBENCH_PIN_SCREENSHOT) {
      await page.setViewportSize({ width:1280, height:1060 });
      await pins.getByText('Live conversation').click();
      await page.mouse.move(600,120);
      await page.locator('.lp-sidebar').screenshot({path:process.env.STUDIO_WORKBENCH_PIN_SCREENSHOT});
      await pinnedProjects.locator('.lp-index-row').click();
      await page.setViewportSize({ width:1280, height:820 });
    }
    await pinProject(pinnedProjects.locator('.lp-index-row'));
    await variant('docs').waitFor();
    // A delayed activity refresh may re-read the current Bot and Workflow while the folder is visible.
    const folderRequests=await page.evaluate(before=>[requests,workflowRequests,boardRequests].flatMap((calls,i)=>
      calls.slice(before[i]).flat().filter(target=>target.uri==='file:///docs')),beforeFolder);
    assert.deepEqual(folderRequests,[],'folders are not sent to a project runtime');
    assert.equal(await folderView.locator('header').count(),0);
    assert.deepEqual(await folderView.locator('.sf-label').allTextContents(),['Notes','.hidden','plans.txt']);
    assert.ok(inventory.launchpadWorkbench.folderFileOperations && inventory.launchpadWorkbench.folderExplorerMenu);
    const folderAction = id=>page.evaluate(id=>chatMenu.find(action=>action.id===id).run(),id);
    const plans=folderView.locator('.sf-item').filter({hasText:'plans.txt'});
    // A catalogue refresh can replace the selected frame between the text
    // lookup and the decoration paint. Check the currently mounted row.
    await page.waitForFunction(()=>[...document.querySelectorAll('.lp-chat-surface:not([inert]) .sf-item')].some(row=>{
      const badge=row.querySelector('.sf-decoration');
      return row.querySelector('.sf-label')?.textContent==='plans.txt' && badge && getComputedStyle(badge,'::after').content==='"M"';
    }));
    await gitTitle.waitFor();
    assert.equal(await gitTitle.locator('.lp-git-branch').textContent(),'main');
    assert.equal(await gitTitle.locator('.lp-git-count').textContent(),'1');
    assert.ok(await gitTitle.locator('.lp-git-sync').isHidden());
    assert.match(await gitTitle.getAttribute('aria-label'),lang==='zh-cn'?/打开源代码管理/:/Open Source Control/);
    await gitTitle.locator('.studio-git-preview').click();
    await toolsPane.locator('.native-folder-scm').waitFor();
    assert.equal(await toolsPane.locator('.native-folder-scm').textContent(),'/docs');
    await toolsPane.locator('[data-mode=graph]').click();
    assert.equal(await toolsPane.locator('.native-folder-scm').getAttribute('data-active'),'graph');
    await toolsPane.locator('[data-mode=scm]').click();
    assert.equal(await toolsPane.locator('.native-folder-scm').getAttribute('data-active'),'scm');
    await toolsPane.locator('.lp-tools-tab[data-tool=git] .lp-tools-tab-close').click();
    await toolsPane.waitFor({state:'hidden'});
    await plans.click({button:'right'});
    assert.equal(await page.evaluate(()=>chatMenu.find(a=>a.id==='studio.folder.openGitChanges').label),lang==='zh-cn'?'查看更改':'Open Changes');
    await folderAction('studio.folder.openGitChanges');
    await toolsPane.locator('.lp-tools-tab.active[data-tool=editor]').waitFor();
    assert.deepEqual(await page.evaluate(()=>{
      const diff=previewParts.at(-1).activeGroup.editors[0];
      return [diff.original.resource.scheme,diff.modified.resource.path];
    }),['git','/docs/plans.txt']);
    await toolsPane.locator('.lp-tools-tab[data-tool=editor] .lp-tools-tab-close').click();
    await toolsPane.waitFor({state:'hidden'});
    await plans.click({button:'right'});
    await folderAction('studio.folder.copy');
    assert.deepEqual(await page.evaluate(()=>copiedFiles),['/docs/plans.txt']);
    await plans.click({button:'right'});
    await folderAction('studio.folder.copyPath');
    assert.equal(await page.evaluate(()=>copiedText),'/docs/plans.txt');
    await plans.click({button:'right'});
    await folderAction('test.folder');
    assert.deepEqual(await page.evaluate(()=>folderActionTarget),['/docs/plans.txt',['/docs/plans.txt'],false]);
    if (lang==='zh-cn' && process.env.STUDIO_WORKBENCH_SCREENSHOT) await page.screenshot({path:process.env.STUDIO_WORKBENCH_SCREENSHOT});
    await folderView.locator('.sf-grid').click();
    await page.evaluate(()=>{window.pauseFolder=true;});
    await folderView.getByText('Notes',{exact:true}).dblclick();
    const reading = folderView.locator('.studio-loading');
    await reading.getByText('Notes',{exact:true}).waitFor();
    assert.ok(await folderView.getByText('plans.txt',{exact:true}).isHidden());
    assert.equal(await folderView.locator('.sf-viewport').getAttribute('aria-busy'),'true');
    await page.waitForFunction(()=>!!window.resumeFolder);
    await page.evaluate(()=>{window.pauseFolder=false;window.resumeFolder();});
    await reading.waitFor({state:'hidden'});
    assert.equal(await folderView.locator('.sf-viewport').getAttribute('aria-busy'),'false');
    await folderView.getByText('escape',{exact:true}).click({button:'right'});
    await folderAction('studio.folder.copy');
    assert.deepEqual(await page.evaluate(()=>copiedFiles),['/docs/plans.txt'],'a link outside the chosen folder cannot replace the file clipboard');
    assert.equal(await page.evaluate(()=>actions.at(-1)[0]),'folderError');
    await page.evaluate(()=>actions.pop());
    await folderView.getByText('escape',{exact:true}).dblclick();
    await page.waitForFunction(()=>actions.at(-1)[0]==='folderError');
    assert.equal(await tools.count(),0,'a link outside the chosen folder cannot open a preview');
    await folderView.locator('.sf-item').filter({hasText:'readme.md'}).dblclick();
    await tools.waitFor();
    assert.equal(await page.evaluate(()=>previewParts.at(-1).activeGroup.editors[0].resource.path),'/docs/Notes/readme.md');
    await pins.getByText('Live conversation').click();
    await pins.locator('.lp-chat-link[aria-current=true]').filter({hasText:'Live conversation'}).waitFor();
    await tools.waitFor({state:'hidden'});
    assert.ok(await page.evaluate(()=>pages.get('file:///source')===firstPage && firstPage.visible),'switching across types preserves the running Bot');
    // A pre-Git project CLI still has a saved workspace in the host's chat list.
    await gitTitle.waitFor();
    assert.equal(await gitTitle.locator('.lp-git-branch').textContent(),'main');
    assert.equal(await topFolder.locator('.lp-chat-working-folder-name').textContent(),'docs');
    await checkTitleLayout();
    if(lang==='zh-cn' && process.env.STUDIO_CHAT_FOLDER_GIT_SCREENSHOT) await page.screenshot({path:process.env.STUDIO_CHAT_FOLDER_GIT_SCREENSHOT});
    await gitTitle.locator('.studio-git-preview').click();
    await toolsPane.locator('.native-folder-scm').waitFor();
    assert.equal(await toolsPane.locator('.native-folder-scm').textContent(),'/docs');
    await toolsPane.locator('.lp-tools-tab[data-tool=git] .lp-tools-tab-close').click();
    await toolsPane.waitFor({state:'hidden'});
    await variant('docs').click();
    await tools.waitFor();
    assert.equal(await folderView.locator('.sf-grid').getAttribute('aria-pressed'),'true');
    await folderView.locator('.sf-crumbs').getByText('Notes').waitFor();
    await page.evaluate(()=>libraryDetail('vscode-remote://host/web'));
    const addFolder=workbenchAction('vscode-remote://host/web','folder');
    assert.equal(await addFolder.textContent(),joinBot);
    await addFolder.click();
    await folderView.locator('.sf-crumbs').getByText('Web files').waitFor();
    assert.ok(await gitTitle.isHidden(),'a different folder must not retain the Git state');
    await folderView.locator('.sf-item').filter({hasText:'plans.txt'}).dblclick();
    await tools.waitFor();
    assert.equal(await page.evaluate(()=>previewParts.at(-1).activeGroup.editors[0].resource.toString()),'vscode-remote://host/web/plans.txt');
    await variant('web').click({button:'right'});
    await page.evaluate(()=>{ void chatMenu.find(a=>a.id==='studio.folder.removeFolder').run(); });
    await clickDialog(removeBtn);
    await variant('web').waitFor({state:'detached'});
    assert.equal(await page.locator('.lp-dialog[open]').count(), 0);
    await page.evaluate(()=>changeOwner());
    assert.equal(await page.locator('.studio-folder,.lp-chat-editors').count(),0,'switching accounts clears folders and preview editors');
    await page.evaluate(()=>slowFixture());
    await page.waitForFunction(()=>!!window.pauseNextBoards===false);
    assert.equal(await empty.locator('input').count(),0);
    await empty.locator('.lp-index-row').filter({hasText:'Folder 3'}).click();
    await folderView.locator('.sf-crumbs').getByText('Folder 3').waitFor();
    await page.evaluate(()=>resumeBoards());
    await rail.getByText('Delayed board').waitFor();
    assert.equal(await folderView.locator('.sf-crumbs').textContent(),'Folder 3','late boards must not replace an explicit folder selection');
    assert.ok(inventory.launchpadWorkbench.autoJoinOnImport && inventory.launchpadWorkbench.libraryWorkbenchActions && inventory.launchpadWorkbench.folderBotChat);
    assert.ok(inventory.launchpadWorkbench.folderBotFirstOpenPrompt);
    assert.deepEqual(inventory.launchpadWorkbench.folderBotRows,{independentMembership:true,layout:'flat',icons:['folder','bot']});
    assert.ok(inventory.launchpadWorkbench.projectSwitchTransition);
    assert.deepEqual(await page.evaluate(()=>importFixture()),[false,true]);
    assert.equal(await rail.getByText('Uninspected',{exact:true}).count(),0);
    await switching.getByText(lang==='zh-cn'?'正在打开项目…':'Opening project…').waitFor();
    await page.evaluate(()=>{window.holdCatalogue=true;window.delayPage='file:///source';refreshImports();});
    await switching.getByText('Downloaded · Research',{exact:true}).waitFor();
    await page.waitForFunction(()=>!!window.releaseCatalogue);
    await page.evaluate(()=>{window.holdCatalogue=false;releaseCatalogue();});
    await page.waitForFunction(()=>requests.at(-1)?.some(p=>p.uri==='file:///source' && p.entryId==='main'));
    await page.waitForFunction(()=>pages.has('file:///source'));
    assert.ok(await switching.isVisible());
    await page.evaluate(()=>pages.get('file:///source').ready());
    await switching.waitFor({state:'hidden'});
    await page.evaluate(()=>startImport());
    await switching.getByText('Incoming',{exact:true}).waitFor();
    assert.ok(await botPanel.locator('.lp-chat-surface[data-uri="file:///source"]').isHidden());
    await variant('source').click();
    await switching.waitFor({state:'hidden'});
    await page.evaluate(()=>finishImport());
    await variant('Incoming').waitFor();
    assert.equal(await current().getAttribute('data-uri'),'file:///source','a late import cannot replace a newer selection');
    await page.evaluate(()=>refreshImports());
    await variant('Incoming').waitFor({state:'detached'});
    await page.locator('#lp-tab-library').click();
    const shelf=library.locator('.lp-recent .lp-library-card');
    await shelf.getByText('Downloaded',{exact:true}).click();
    await library.locator('.lp-detail-actions [data-key^="removeWorkbench:"]').click();
    await clickDialog(removeBtn);
    await library.locator('.lp-detail-actions [data-key^="removeWorkbench:"]').waitFor({state:'detached'});
    await page.evaluate(()=>refreshImports());
    await page.locator('#lp-tab-library').click();
    assert.equal(await shelf.count(),0);
    await page.evaluate(()=>libraryDetail('file:///waiting-for-import'));
    await library.locator('.studio-loading').getByText(lang==='zh-cn'?'正在打开项目…':'Opening project…').waitFor();
    assert.ok(await shelf.isHidden());
    await page.locator('.lp-titlebar .lp-back-home').click();
    assert.ok(await library.locator('.studio-loading').isHidden());
    await page.evaluate(()=>queueLate());
    await page.locator('#lp-tab-workbench').click();
    await rail.locator('.lp-index-row').waitFor({state:'detached'});
    assert.equal(await rail.getByText('Other',{exact:true}).count(),0);
    assert.deepEqual(errors, []);
    await page.evaluate(() => stopChat()); await page.close();
  }
} finally { await browser.close(); }
