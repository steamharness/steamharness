// Mount the same SCMViewPane as the workbench. No Git extension, disk writes or GUI session are needed.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';
import { settingsThemeCss } from './settings-ui-fixture.mjs';

const kernel = fileURLToPath(new URL('../upstream/vscode/', import.meta.url));
const icons = fileURLToPath(new URL('../node_modules/@vscode/codicons/dist/codicon.css', import.meta.url));
const bundle = await build({ stdin: { resolveDir: kernel, loader: 'ts', contents: `
  import ${JSON.stringify(icons)};
  import './src/vs/workbench/browser/media/studioLaunchpad.css';
  import './src/vs/workbench/browser/media/studioLaunchpadBotChats.css';
  import './src/vs/workbench/browser/parts/views/media/views.css';
  import './src/vs/workbench/contrib/scm/browser/media/scm.css';
  import './src/vs/workbench/contrib/scm/browser/studioGitSCM.ts';
  import './src/vs/workbench/contrib/scm/browser/studioGitGraphEditor.ts';
  import { Registry } from './src/vs/platform/registry/common/platform.ts';
  import { EditorExtensions } from './src/vs/workbench/common/editor.ts';
  import { ServiceCollection } from './src/vs/platform/instantiation/common/serviceCollection.ts';
  import { STEAMHARNESS_ICON_DATA_URI } from './src/vs/workbench/common/studioBranding.ts';
  import { StudioGitTitle } from './src/vs/workbench/browser/studioGitTitle.ts';
  import { IQuickInputService } from './src/vs/platform/quickinput/common/quickInput.ts';
  import { ActionWidgetService, IActionWidgetService } from './src/vs/platform/actionWidget/browser/actionWidget.ts';
  import { IEditorService } from './src/vs/workbench/services/editor/common/editorService.ts';
  import { FolderBrowser } from './src/vs/workbench/browser/studioFolderBrowser.ts';
  import { DecorationsService } from './src/vs/workbench/services/decorations/browser/decorationsService.ts';
  import { IDecorationsService } from './src/vs/workbench/services/decorations/common/decorations.ts';
  import { IConfigurationService } from './src/vs/platform/configuration/common/configuration.ts';
  import { createStudioFolderGit, createStudioSourceControl } from './src/vs/workbench/browser/studioSourceControl.ts';
  import { workbenchInstantiationService } from './src/vs/workbench/test/browser/workbenchTestServices.ts';
  import { TestConfigurationService } from './src/vs/platform/configuration/test/common/testConfigurationService.ts';
  import { IUserInteractionService, MockUserInteractionService } from './src/vs/platform/userInteraction/browser/userInteractionService.ts';
  import { IWorkspaceContextService } from './src/vs/platform/workspace/common/workspace.ts';
  import { IWorkspaceTrustManagementService } from './src/vs/platform/workspace/common/workspaceTrust.ts';
  import { IViewDescriptorService, ViewContainerLocation } from './src/vs/workbench/common/views.ts';
  import { IFileService } from './src/vs/platform/files/common/files.ts';
  import { CommandsRegistry, ICommandService } from './src/vs/platform/commands/common/commands.ts';
  import { MenuId, MenuRegistry } from './src/vs/platform/actions/common/actions.ts';
  import { Event, Emitter } from './src/vs/base/common/event.ts';
  import { DisposableStore } from './src/vs/base/common/lifecycle.ts';
  import { constObservable, observableValue } from './src/vs/base/common/observable.ts';
  import { URI } from './src/vs/base/common/uri.ts';
  import { IModelService } from './src/vs/editor/common/services/model.ts';
  import { ISCMService, ISCMViewService } from './src/vs/workbench/contrib/scm/common/scm.ts';
  import { SCMViewService } from './src/vs/workbench/contrib/scm/browser/scmViewService.ts';
  const store = new DisposableStore(), calls = window.gitCalls = [];
  const services = workbenchInstantiationService({ configurationService: () => new TestConfigurationService({
    'scm.inputFontFamily':'default','scm.inputFontSize':14,'editor.wordBasedSuggestions':'off','scm.showActionButton':true,
    'scm.defaultViewMode':'list','scm.defaultViewSortKey':'path', 'scm.inputMinLineCount': 1, 'scm.inputMaxLineCount': 6,
  }) }, store);
  services.stub(IUserInteractionService, new MockUserInteractionService());
  services.stub(IActionWidgetService,store.add(services.createInstance(ActionWidgetService)));
  const container = { id: 'workbench.view.scm' };
  services.stub(IViewDescriptorService, {
    getViewLocationById:()=>ViewContainerLocation.Sidebar, onDidChangeLocation:Event.None,
    getViewContainerByViewId:()=>container, getDefaultContainerById:()=>container,
    getViewContainerModel:()=>({title:'Source Control',onDidChangeContainerInfo:Event.None}), getViewDescriptorById:()=>({id:'workbench.scm'}),
  });
  services.stub(IWorkspaceTrustManagementService, {isWorkspaceTrusted:()=>window.trusted, onDidChangeTrust:Event.None});
  const files=services.get(IFileService);
  files.realpath=async uri=>uri; files.exists=async uri=>uri.path.endsWith('/.git') && !uri.path.startsWith('/plain/');
  const added=store.add(new Emitter()), removed=store.add(new Emitter()), resources=store.add(new Emitter());
  const commandList=(name,branch,counts='')=>[
    {id:'git.checkout',title:'$(git-branch) '+branch,tooltip:'Checkout Branch/Tag...',arguments:[{handle:name}]},
    {id:'git.sync',title:'$(sync)'+(counts?' '+counts:''),tooltip:'Synchronize Changes',arguments:[{handle:name}]},
  ];
  const createRepo=name=>{
    const rootUri=URI.file('/'+name);
    const inputBoxTextModel=store.add(services.get(IModelService).createModel('',null));
    const provider={id:name,providerId:'git',name,label:'Git',rootUri,groups:[],inputBoxTextModel,
      onDidChangeResources:resources.event, onDidChangeResourceGroups:Event.None, activeRepositoryName:constObservable(name),
      contextValue:constObservable(undefined), count:constObservable(1), commitTemplate:constObservable(''),
      actionButton:constObservable({command:{id:'git.commit',title:'Commit',arguments:[]},enabled:true}),
      statusBarCommands:observableValue('commands',commandList(name,name==='module'?'dev':'main',name==='module'?'':'2↓ 1↑')),artifactProvider:constObservable(undefined), historyProvider:observableValue('history',undefined)};
    const repository={id:name,provider,onDidFocusRepository:Event.None};
    repository.input={repository,value:'',setValue(){}, placeholder:'Message',enabled:true,visible:true,
      onDidChange:Event.None,onDidChangePlaceholder:Event.None,onDidChangeEnablement:Event.None,onDidChangeVisibility:Event.None,
      onDidChangeFocus:Event.None,onDidChangeValidateInput:Event.None,onDidChangeValidationMessage:Event.None,onDidClearValidation:Event.None,validateInput:async()=>undefined};
    const group={id:'workingTree',provider,label:'Changes',hideWhenEmpty:false,resources:[],onDidChange:Event.None,onDidChangeResources:Event.None};
    group.resources.push({resourceGroup:group,sourceUri:URI.joinPath(rootUri,name+'.ts'),decorations:{},open:async()=>calls.push('open '+name)});
    provider.groups.push(group);
    return repository;
  };
  const repositories=[createRepo('other')];
  services.stub(ISCMService,{repositories,get repositoryCount(){return repositories.length;}, onDidAddRepository:added.event,
    onDidRemoveRepository:removed.event,getRepository:id=>URI.isUri(id)
      ? repositories.filter(item=>id.path.startsWith(item.provider.rootUri.path+'/')).sort((a,b)=>b.provider.rootUri.path.length-a.provider.rootUri.path.length)[0]
      : repositories.find(item=>id===item.id)});
  const editorChange=store.add(new Emitter());
  let active;
  Object.defineProperties(services.get(IEditorService),{
    openEditor:{value:async input=>{window.openedGraphDiff=input;}},
    onDidActiveEditorChange:{value:editorChange.event},activeEditor:{get:()=>active}
  });
  window.focusFile=path=>{active={resource:URI.file(path)};editorChange.fire();};
  const quickInput=services.get(IQuickInputService);
  window.menu=()=>{
    const picker=quickInput.currentQuickInput;
    const choices=picker.items.filter(row=>row.type!=='separator');
    return {labels:choices.map(row=>row.label),paths:choices.map(row=>row.description),selected:picker.activeItems[0]?.label,placeholder:picker.placeholder};
  };
  const views=store.add(services.createInstance(SCMViewService));
  services.stub(ISCMViewService,views);
  window.pin=name=>views.pinActiveRepository(repositories.find(item=>item.id===name));
  window.pinned=()=>{const active=views.activeRepository.get();return active?.pinned?active.repository.id:undefined;};
  const commands={onWillExecuteCommand:Event.None,onDidExecuteCommand:Event.None};
  services.stub(ICommandService,commands);
  commands.executeCommand=async(id,path,hash,reveal)=>{
    if(id==='git._studioGraphDetails'){
      if(!hash||window.pauseDetails)return;
      const uri=URI.joinPath(path,'src/'+hash+'.ts');
      return {committer:'Casey',email:'casey@example.test',timestamp:1700000010000,
        files:[{uri,originalUri:uri.with({scheme:'git',query:'parent'}),modifiedUri:uri.with({scheme:'git',query:hash}),
          kind:'modified',insertions:5,deletions:2}]};
    }
    if(id==='git.viewCommit') { calls.push([id,path.path,hash,reveal?.path]); return; }
    if(id==='git.openChange') { calls.push([id,path.resourceGroup.id,path.sourceUri.path]); return; }
    calls.push([id,path?.path ?? path]);
    if(id==='git.openRepository') {
      const repository=createRepo(path.slice(1));repositories.push(repository);added.fire(repository);
    }
  };
  window.mount=async (trusted,matching,draft=false,mode='scm')=>{
    window.native?.dispose(); window.trusted=trusted;
    const folder=URI.file('/current'),bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(matching?folder.fsPath:'/unrelated'));
    const repository=Array.from(new Uint8Array(bytes),v=>v.toString(16).padStart(2,'0')).join('');
    window.native=createStudioSourceControl(document.querySelector('#source'),{
      folder:draft?undefined:folder, draftFolders:draft?[URI.file('/other'),folder]:[], repository,t:en=>en,changed:()=>calls.push('refresh')
    },services);
    window.native.setVisible(true,mode);
  };
  window.graphCalls=[];
  window.installHistory=(name,data)=>{
    const provider=repositories.find(repo=>repo.id===name).provider;
    const head={name:'main',id:'refs/heads/main',revision:'c0'};
    const feature={name:'feature/preview',id:'refs/heads/feature/preview',revision:'c3'};
    const remote={name:'origin/main',id:'refs/remotes/origin/main',revision:'c0'};
    const tag={name:'v1.0.0',id:'refs/tags/v1.0.0',revision:'c4'};
    const refs=data?.refs ?? [head,feature,remote,tag,
      ...['v1.1.0','v1.2.0','v1.3.0'].map(name=>({id:'refs/tags/'+name,name,revision:tag.revision}))];
    const rows=data?.items ?? Array.from({length:103},(_,n)=>{
      const id='c'+n, subject=['Show changes for the selected folder','Merge preview controls','Keep editor scroll position','Add document preview','Publish the first version'][n] ?? 'Update workspace notes '+n;
      return {id,subject,displayId:(n+1).toString(16).padStart(7,'0'),author:'Alex Chen',timestamp:1700000000000-n*3600000,
        message:subject+'\\n\\n<em>message as text</em>',references:refs.filter(ref=>ref.revision===id),
        parentIds:n===1?['c2','c3']:n===2?['c4']:n===102?[]:['c'+(n+1)],statistics:{files:1,insertions:5,deletions:2}};
    });
    const history={
      historyItemRef:constObservable(data?.head ?? head),historyItemRemoteRef:constObservable(remote),historyItemBaseRef:constObservable(undefined),
      historyItemRefChanges:observableValue('refs',{added:[],removed:[],modified:[],silent:false}),
      async provideHistoryItemRefs(){return refs;},
      async provideHistoryItems({skip,limit,historyItemRefs},token){
        window.graphCalls.push({name,skip,limit,historyItemRefs});
        if(window.pauseGraph) await new Promise(resolve=>{window.resumeGraph=()=>{window.graphCancelled=token.isCancellationRequested; resolve();};});
        if(window.failGraph){window.failGraph=false;throw new Error('history unavailable');}
        if(window.emptyGraph)return [];
        const filtered=historyItemRefs.length===1&&historyItemRefs[0]==='c3'?rows.slice(3):rows;
        return filtered.slice(skip,skip+limit);
      },
      async provideHistoryItemChanges(id,parent,token){
        window.changedCommit=[id,parent];
        if(window.pauseDetails) await new Promise(resolve=>{window.resumeDetails=()=>{window.detailCancelled=token.isCancellationRequested;resolve();};});
        return [{uri:URI.joinPath(provider.rootUri,'src/'+id+'.ts').with({query:'ref='+id}),modifiedUri:URI.file('/version')}];
      }
    };
    provider.historyProvider.set(history,undefined);
    window.notifyRefs=()=>history.historyItemRefChanges.set({added:[tag],removed:[],modified:[],silent:false},undefined);
  };
  window.openGraphEditor=async()=>{
    const command=CommandsRegistry.getCommand('studio.openGitGraph');
    if(!MenuRegistry.getMenuItems(MenuId.SCMTitle).some(item=>item.command?.id===command.id))throw Error('Missing Source Control title action');
    const folder={uri:URI.file('/current'),name:'current',index:0};
    const workspace={getWorkspace:()=>({folders:[folder]}),onDidChangeWorkspaceFolders:Event.None,
      getWorkspaceFolder:uri=>uri.path==='/current'?folder:undefined};
    const child=store.add(services.createChild(new ServiceCollection([IWorkspaceContextService,workspace])));
    let input;
    await command.handler({get:id=>id===IEditorService?{openEditor:opened=>{input=store.add(opened);}}:services.get(id)});
    const descriptor=Registry.as(EditorExtensions.EditorPane).getEditorPane(input);
    const pane=window.editorGraph=store.add(descriptor.instantiate(child,{}));
    pane.create(document.querySelector('#scm'));
    pane.setVisible(true);
    pane.layout({width:440,height:500});
    return input.getName();
  };
  window.showTitle=async (match=true,draft=false,changed=0)=>{
    const repo=match?'/current':'/unregistered';
    const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(repo));
    const repository=Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,'0')).join('');
    const title=window.titleBar??=store.add(new StudioGitTitle(services,(en,zh)=>window.chinese?zh:en,()=>calls.push('open review')));
    title.element.classList.add('lp-chat-git');
    document.querySelector('#location .lp-chat-working-folder').before(title.element);
    title.update({branch:'stale',changed,ahead:0,behind:0},{
      repository,folder:draft?undefined:URI.file('/current'),draftFolders:draft?[URI.file('/current')]:[],changed:()=>calls.push('chat-refresh'),
    },true);
  };
  window.showChrome=()=>{
    const header=document.querySelector('header.lp-titlebar');
    header.style.width='auto';
    const controls=header.firstElementChild;
    controls.className='lp-window-controls';
    controls.innerHTML='<button class="lp-tool"><span class="codicon codicon-layout-sidebar-left"></span></button>'+
      '<button class="lp-brand"><img><span class="lp-wordmark"><strong>SteamHarness</strong> Studio</span></button>';
    controls.querySelector('img').src=STEAMHARNESS_ICON_DATA_URI;
    const location=header.querySelector('.lp-location');
    location.insertAdjacentHTML('afterbegin','<button class="lp-current-page"><span class="codicon codicon-layout"></span><span>工作台</span></button><span class="codicon codicon-chevron-right"></span>');
    location.querySelector('.lp-current-project > span').textContent='doc-audit · steamharness 助手';
    location.querySelector('.lp-chat-working-folder-name').textContent='doc-audit';
    header.insertAdjacentHTML('beforeend','<div class="lp-window-actions">'+
      '<button class="lp-open-folder-bot"><span class="codicon codicon-steamharness-bot"></span><span>用 Bot 打开文件夹</span></button>'+
      '<button class="lp-tool lp-chat-workspace"><span class="codicon codicon-open-in-window"></span></button>'+
      '<div class="lp-utilities"><button class="lp-tool"><span class="codicon codicon-search"></span></button>'+
      '<button class="lp-tool"><span class="codicon codicon-bell"></span></button></div></div>');
  };
  window.statusCommands=(name,branch,counts)=>repositories.find(r=>r.id===name).provider.statusBarCommands.set(
    branch?commandList(name,branch,counts):[{id:'',title:'$(loading~spin) Switching'}],undefined);
  window.publishBranch=name=>{
    const provider=repositories.find(r=>r.id===name).provider;
    const checkout=commandList(name,'feature')[0];
    provider.statusBarCommands.set([checkout,{id:'git.publish',title:'$(cloud-upload)',tooltip:'Publish Branch',arguments:[{handle:name}]}],undefined);
  };
  window.change=()=>resources.fire();
  window.nested=()=>{
    const repo=createRepo('nested');
    Object.assign(repo.provider,{rootUri:URI.file('/current/apps/api'),iconPath:{id:'repo'}});
    repositories.push(repo); added.fire(repo);
  };
  window.submodules=()=>{
    for (const [name,root,icon] of [['module','/current/lib','archive'],['sibling','/current/branch','worktree'],['external','/different','archive']]) {
      const repo=createRepo(name);
      Object.assign(repo.provider,{parentId:'current',rootUri:URI.file(root),iconPath:{id:icon}});
      repositories.push(repo); added.fire(repo);
    }
  };
  window.closeRepo=(name='current')=>removed.fire(repositories.splice(repositories.findIndex(r=>r.id===name),1)[0]);
  window.folderCheck=async(name,trusted)=>{
    window.trusted=trusted;
    window.session?.dispose();
    const session=window.session=store.add(createStudioFolderGit(URI.file('/'+name),services));
    session.setVisible(true);
    await new Promise(resolve=>setTimeout(resolve,100));
    return session.status;
  };
  window.workspaceRepos=async()=>{
    const workspace=services.get(IWorkspaceContextService);
    const base=workspace.getWorkspaceFolder.bind(workspace);
    workspace.getWorkspaceFolder=uri=>uri.path==='/collection'?{uri,name:'collection',index:0}:base(uri);
    for(const name of ['web','api']){
      const repo=createRepo(name);
      Object.assign(repo.provider,{rootUri:URI.file('/collection/'+name),iconPath:{id:'repo'}});
      repositories.push(repo);added.fire(repo);
    }
    await window.folderCheck('collection',true);
    window.titleBar.update(window.session.status,window.session);
  };
  window.mountFolder=async()=>{
    window.session.dispose(); window.native.dispose(); window.trusted=true;
    const folder=URI.file('/example');
    files.getProvider=()=>({readdir:async()=>[['src',2],['example.ts',1],['new.ts',1],['README.md',1]]});
    files.createWatcher=()=>({onDidChange:Event.None,dispose(){}});
    files.stat=async()=>({mtime:1700000000000,size:512});
    files.hasCapability=()=>false;
    const marks=store.add(new Emitter()),config=services.get(IConfigurationService);
    const decorations=store.add(services.createInstance(DecorationsService));
    services.stub(IDecorationsService,decorations);
    const values=new Map([
      ['/example/example.ts',{letter:'M',color:'gitDecoration.modifiedResourceForeground',tooltip:'Modified',bubble:true}],
      ['/example/new.ts',{letter:'U',color:'gitDecoration.untrackedResourceForeground',tooltip:'Untracked',bubble:true}],
      ['/example/src/util.ts',{letter:'A',color:'gitDecoration.addedResourceForeground',tooltip:'Added',bubble:true}],
    ]);
    store.add(decorations.registerDecorationsProvider({label:'Git',onDidChange:marks.event,provideDecorations:uri=>values.get(uri.path)}));
    const labels={name:'Name',type:'Type',modified:'Date Modified',size:'Size',back:'Back',forward:'Forward',up:'Up',refresh:'Refresh',
      filter:'Filter',list:'List',grid:'Icons',folder:'Folder',file:'File',loading:'Loading',oneItem:'1 item',itemCount:'{0} items',readError:'Error'};
    const target=document.querySelector('#source');
    const browser=window.folderBrowser=store.add(services.createInstance(FolderBrowser,target,{uri:folder,name:'example'},{labels,translate:en=>en}));
    await browser.ready;
    const repo=repositories.find(r=>r.id==='example'),tree=repo.provider.groups[0];
    const staged={...tree,id:'index',label:'Staged Changes',resources:[]};
    for (const [group,name] of [[tree,'new.ts'],[staged,'example.ts'],[staged,'src/util.ts']]) {
      group.resources.push({...tree.resources[0],resourceGroup:group,sourceUri:URI.joinPath(folder,name)});
    }
    repo.provider.groups.push(staged);
    resources.fire(); marks.fire([...values.keys()].map(path=>URI.file(path)));
    window.openChange=name=>browser.git.openChange(URI.joinPath(folder,name));
    window.updateMarks=()=>{
      values.delete('/example/example.ts');
      for(const group of repo.provider.groups) group.resources=group.resources.filter(r=>!r.sourceUri.path.endsWith('/example.ts'));
      resources.fire(); marks.fire([URI.file('/example/example.ts')]);
    };
    window.changeSetting=async (setting,value)=>{
      await config.setUserConfiguration(setting,value);
      config.onDidChangeConfigurationEmitter.fire({affectsConfiguration:section=>setting.startsWith(section)});
    };
    window.showFolderSCM=()=>{
      const native=window.native=store.add(browser.git.createPane(document.querySelector('#scm'),en=>en)); native.setVisible(true);
    };
  };
  window.cleanup=()=>{window.native.dispose();store.dispose();};
` }, tsconfig: kernel + '/src/tsconfig.json', bundle: true, write: false, outdir: 'out', target: 'es2022', format:'esm',
  loader: { '.svg':'dataurl', '.ttf':'dataurl', '.png':'dataurl' } });
const browser = await chromium.launch({ channel: process.env.STEAMHARNESS_UI_BROWSER ?? 'chrome', headless: true });
try {
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 650, height: 700 }, deviceScaleFactor: process.env.STUDIO_NATIVE_BAR_PREVIEW ? 2 : 1 });
  page.setDefaultTimeout(4000);
  page.on('pageerror', error => { errors.push(error.message); console.error(error.stack); });
  page.on('console', msg => { if(msg.type()==='error') console.error(msg.text().slice(0,800)); });
  await page.route('http://localhost/**',route=>route.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html><html><body class="monaco-workbench studio-launchpad-window"><main class="studio-launchpad" id="launch" data-page="workbench"><header class="lp-titlebar"><div></div><nav class="lp-location" id="location"><button class="lp-current-project"><span>example · SteamHarness</span><span class="codicon codicon-chevron-down"></span></button><button class="lp-chat-working-folder"><span class="codicon codicon-folder"></span><span class="lp-chat-working-folder-name">example</span></button></nav></header><div id="source"></div><div id="scm"></div></main></body></html>'}));
  await page.goto('http://localhost/');
  await page.addStyleTag({content:settingsThemeCss('light')+'body{margin:0;font:13px sans-serif}#launch{display:block}#launch header.lp-titlebar{width:840px;height:38px}#source,#scm{pointer-events:auto}#source{width:860px;height:650px;background:var(--vscode-editor-background);--studio-window-chrome-left:0px;--vscode-gitDecoration-modifiedResourceForeground:#95640e;--vscode-gitDecoration-untrackedResourceForeground:#187544;--vscode-gitDecoration-addedResourceForeground:#187544}#scm{position:absolute;top:38px;left:862px;width:440px;height:650px}'+bundle.outputFiles.find(f=>f.path.endsWith('.css')).text});
  await page.addScriptTag({type:'module',content:bundle.outputFiles.find(f=>f.path.endsWith('.js')).text});
  await page.waitForFunction(()=>typeof window.mount==='function');
  for(const [trust,match] of [[false,true],[true,false]]) {
    await page.evaluate(([t,m])=>window.mount(t,m,false,'graph'),[trust,match]);
    await page.getByText('Retry').waitFor();
    assert.deepEqual(await page.evaluate(()=>window.gitCalls),[]);
  }
  await page.evaluate(()=>window.mount(true,true,true));
  await page.locator('.lp-native-scm .scm-view .scm-input').waitFor();
  await page.getByText('current.ts').first().waitFor();
  await page.getByText('Commit', {exact:true}).waitFor();
  assert.deepEqual(await page.locator('.lp-native-scm').evaluate(el => [
    el.parentElement?.id,
    getComputedStyle(el).position,
  ]), ['source', 'relative'], 'Native SCM mounts inline without a fixed anchor overlay');
  assert.ok(await page.locator('.lp-native-scm .scm-input').evaluate(input=>{
    const r=input.getBoundingClientRect();
    return input.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
  }),'The native commit editor must be visible and above the launchpad');
  await page.getByText('current.ts').first().click();
  await page.waitForFunction(()=>window.gitCalls.includes('open current'));
  assert.equal(await page.getByText('other.ts').count(),0);
  assert.deepEqual(await page.evaluate(()=>window.gitCalls[0]),['git.openRepository','/current']);
  await page.evaluate(()=>window.change());
  assert.equal(await page.evaluate(()=>window.gitCalls.at(-1)), 'refresh');
  await page.evaluate(()=>{ window.warmScmInput = document.querySelector('.lp-native-scm .scm-input'); });
  await page.evaluate(()=>window.native.setVisible(false));
  assert.equal(await page.locator('.lp-native-scm').isVisible(),false);
  await page.evaluate(()=>window.native.setVisible(true));
  await page.locator('.lp-native-scm .scm-view').waitFor();
  assert.equal(await page.evaluate(()=>document.querySelector('.lp-native-scm .scm-input') === window.warmScmInput), true,
    'Switching away from and back to Git keeps the native SCM tree and commit input warm');
  await page.evaluate(()=>window.mount(true,true));
  await page.getByText('current.ts').first().waitFor();
  assert.equal(await page.evaluate(()=>window.gitCalls.filter(row=>row[0]==='git.openRepository').length),1,'reuse an existing repository');
  await page.evaluate(()=>window.submodules());
  await page.getByText('module.ts').first().waitFor();
  assert.equal(await page.getByText('sibling.ts').count(),0);
  assert.equal(await page.getByText('external.ts').count(),0);
  if(process.env.STUDIO_GIT_NATIVE_SCREENSHOT) await page.screenshot({path:process.env.STUDIO_GIT_NATIVE_SCREENSHOT});
  await page.setViewportSize({width:1320,height:730});
  const colors=await page.addStyleTag({content:settingsThemeCss('dark')+
    ':root{--vscode-scmGraph-historyItemRefColor:#1498e5;--vscode-scmGraph-foreground1:#dc267f;--vscode-scmGraph-foreground2:#40b0a6;--vscode-scmGraph-foreground3:#ffb000;--vscode-scmGraph-foreground4:#b66dff;--vscode-scmGraph-foreground5:#39c56a}'});
  await page.evaluate(()=>{
    window.scmBeforeGraph=document.querySelector('.lp-native-scm .scm-input');
    window.installHistory('current');window.installHistory('module');
    window.native.setVisible(true,'graph');
  });
  const graph=page.locator('#source .studio-git-graph'), rows=graph.locator('.sg-row:not(.sg-working)');
  await rows.first().waitFor();
  const filter=graph.locator('.sg-branches'), repo=graph.locator('.sg-repositories');
  const popup=page.locator('.sg-filter-menu'), search=popup.getByRole('combobox');
  assert.equal(await graph.locator('select').count(),0);
  assert.equal(await repo.textContent(),'current');
  assert.equal(await filter.textContent(),'All branches');
  assert.ok(await filter.evaluate(el=>el.clientWidth<180),'short labels keep a compact toolbar on wide screens');
  await repo.click();
  await popup.getByText('module',{exact:true}).waitFor();
  assert.deepEqual(await popup.locator('.monaco-list-row.action .title').allTextContents(),['current','module']);
  await page.keyboard.press('Escape');
  await popup.waitFor({state:'hidden'});
  assert.ok(await repo.evaluate(el=>el===document.activeElement));
  assert.equal(await rows.count(),100);
  assert.deepEqual(await page.evaluate(()=>window.graphCalls[0].historyItemRefs),['c0','c3','c4']);
  assert.deepEqual(await rows.first().locator('.sg-ref-name,.sg-remote').allTextContents(),['main','origin']);
  assert.equal(await rows.nth(4).locator('.sg-ref-name').first().textContent(),'v1.0.0');
  assert.equal(await rows.first().locator('circle').count(),2);
  assert.ok(await rows.nth(1).locator('path[d*="A"]').count()>0,'merge draws a second lane');
  assert.ok(await rows.nth(4).locator('path[d*="A"]').count()>0,'the lanes meet again at the common parent');
  assert.ok(await rows.nth(2).locator('svg').evaluate(svg=>new Set([...svg.querySelectorAll('path')].map(p=>getComputedStyle(p).stroke)).size>1));
  if(process.env.STEAMHARNESS_GRAPH_PREVIEW)await graph.screenshot({path:process.env.STEAMHARNESS_GRAPH_PREVIEW});
  await graph.locator('.sg-remotes').uncheck();
  await rows.first().waitFor();
  assert.equal(await graph.locator('.sg-remote').count(),0);
  await filter.click();
  assert.equal(await popup.getByText('Remote branches',{exact:true}).count(),0);
  await page.keyboard.press('Escape');
  await graph.locator('.sg-remotes').check();
  await graph.locator('.sg-remote').first().waitFor();
  await graph.getByText('Uncommitted changes (1)').click();
  await graph.locator('.sg-file').click();
  assert.deepEqual(await page.evaluate(()=>window.gitCalls.at(-1)),['git.openChange','workingTree','/current/current.ts']);
  await page.evaluate(()=>window.pauseDetails=true);
  await rows.nth(1).click();
  assert.deepEqual(await page.evaluate(()=>window.changedCommit),['c1','c2']);
  await page.evaluate(()=>window.pauseDetails=false);
  await rows.nth(3).click();
  await page.evaluate(()=>window.resumeDetails());
  assert.ok(await page.evaluate(()=>window.detailCancelled));
  await graph.locator('[data-commit=c3] + .sg-details').waitFor();
  await graph.locator('.sg-meta').getByText('Committer',{exact:true}).waitFor();
  assert.equal(await graph.locator('.sg-file-name').textContent(),'c3.ts');
  assert.equal(await graph.locator('.sg-file .sg-add').textContent(),'+5');
  assert.equal(await graph.locator('.sg-file .sg-delete').textContent(),'−2');
  await graph.locator('summary').click();
  assert.ok(await graph.locator('.sg-file').isHidden());
  await graph.locator('summary').click();
  assert.equal(await graph.locator('.sg-details em').count(),0);
  await graph.locator('.sg-file').click();
  assert.deepEqual(await page.evaluate(()=>{const input=window.openedGraphDiff;return [input.original.resource.query,input.modified.resource.query,input.label];}),
    ['parent','c3','c3.ts (0000004^ ↔ 0000004)']);
  await graph.locator('.sg-diff').click();
  assert.deepEqual(await page.evaluate(()=>window.gitCalls.at(-1)),['git.viewCommit','/current','c3',undefined]);
  await graph.locator('.sg-parent').click();
  await graph.locator('[data-commit=c4] + .sg-details').waitFor();
  await rows.nth(3).click();
  await page.keyboard.press('Escape');
  await graph.locator('.sg-details').waitFor({state:'hidden'});
  await page.keyboard.press('ArrowUp');
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.commit),'c2');
  await graph.locator('.sg-more').click();
  await rows.nth(102).waitFor({state:'attached'});
  assert.equal(await page.evaluate(()=>window.graphCalls.at(-1).skip),100);
  await filter.press('ArrowDown');
  await search.waitFor();
  assert.equal(await filter.getAttribute('aria-expanded'),'true');
  assert.equal(await search.getAttribute('placeholder'),'Search branches and tags');
  assert.equal(await popup.locator('.monaco-list-row.action .title').nth(1).textContent(),'main');
  assert.equal(await popup.locator('.codicon-check').count(),1);
  await search.fill('preview');
  await popup.getByText('feature/preview',{exact:true}).waitFor();
  await search.press('Enter');
  await rows.first().waitFor();
  assert.equal(await filter.textContent(),'feature/preview');
  assert.equal(await graph.locator('.sg-working').count(),0);
  await page.evaluate(()=>document.querySelector('#source').style.width='250px');
  assert.ok(await filter.evaluate(el=>el.parentElement.scrollWidth<=el.parentElement.clientWidth));
  assert.equal(await filter.getAttribute('aria-label'),'Branches · feature/preview');
  await page.evaluate(()=>document.querySelector('#source').style.width='860px');
  assert.equal(await rows.first().getAttribute('data-commit'),'c3');
  assert.deepEqual(await page.evaluate(()=>window.graphCalls.at(-1).historyItemRefs),['c3']);
  await page.evaluate(()=>window.pauseGraph=true);
  await filter.click();
  await popup.getByText('v1.0.0',{exact:true}).click();
  await page.waitForFunction(()=>window.resumeGraph);
  assert.equal(await rows.count(),0,'old results are unavailable during filter changes');
  await page.evaluate(()=>window.pauseGraph=false);
  await repo.click();
  await popup.getByText('module',{exact:true}).click();
  await rows.first().waitFor();
  await page.evaluate(()=>window.resumeGraph());
  assert.equal(await repo.textContent(),'module');
  assert.equal(await filter.textContent(),'All branches');
  assert.equal(await page.evaluate(()=>window.graphCancelled),true);
  await page.evaluate(()=>{window.failGraph=true;});
  await graph.locator('.sg-refresh').click();
  await graph.getByText('Retry').click();
  await graph.locator('.sg-status').waitFor({state:'hidden'});
  assert.equal(await rows.count(),100);
  await page.evaluate(()=>{window.emptyGraph=true;window.notifyRefs();window.notifyRefs();});
  await rows.first().waitFor({state:'detached'});
  await graph.getByText('Uncommitted changes (1)').waitFor();
  assert.equal(await rows.count(),0);
  await page.evaluate(()=>{window.emptyGraph=false;window.notifyRefs();});
  await rows.first().waitFor();
  await page.evaluate(()=>{window.native.setVisible(true,'scm');});
  assert.ok(await page.evaluate(()=>window.scmBeforeGraph===document.querySelector('.lp-native-scm .scm-input')));
  assert.ok(await graph.isHidden());
  assert.equal(await page.evaluate(()=>window.openGraphEditor()),'Git Graph');
  await page.locator('#scm .sg-head').first().waitFor();
  await page.locator('#scm .sg-repositories').click();
  await popup.getByText('current',{exact:true}).waitFor();
  assert.equal(await popup.getByText('module',{exact:true}).count(),0);
  await page.evaluate(()=>{window.editorGraph.setVisible(false);window.editorGraph.dispose();});
  await popup.waitFor({state:'hidden'});
  await colors.evaluate(el=>el.remove());
  await page.setViewportSize({width:650,height:700});
  assert.equal((await page.evaluate(()=>window.folderCheck('current',true))).changed,2,
    'Count the current root and registered submodule, excluding worktrees and unrelated paths');
  // Use the same status entries and picker as VS Code. The unrelated
  // checkout, sibling worktree and out-of-root archive must never be listed.
  await page.evaluate(()=>window.showTitle(false));
  const bar=page.locator('#location .lp-chat-git');
  const picker=bar.locator('.studio-git-repository');
  const items=bar.locator('.studio-git-command .statusbar-item-label');
  await bar.locator('.studio-git-preview').waitFor();
  assert.equal(await items.count(),0);
  await page.evaluate(()=>window.showTitle(true,true));
  await picker.waitFor();
  await items.nth(1).waitFor();
  assert.equal(await picker.textContent(),'current');
  assert.ok(await bar.locator('.studio-git-preview').isHidden());
  assert.equal(await page.locator('#location').evaluate(node=>getComputedStyle(node).pointerEvents),'none');
  assert.equal(await items.first().evaluate(node=>getComputedStyle(node).pointerEvents),'auto');
  await picker.click();
  const quickPicker=page.locator('.quick-input-widget:visible');
  const query=quickPicker.locator('input[type=text]');
  await query.waitFor();
  await quickPicker.getByText('Auto',{exact:true}).waitFor();
  const menu=await page.evaluate(()=>window.menu());
  const choose = async name => {
    await quickPicker.getByText(name,{exact:true}).click();
    await quickPicker.waitFor({state:'hidden'});
  };
  if(process.env.STUDIO_NATIVE_BAR_PREVIEW) await quickPicker.screenshot({path:process.env.STUDIO_NATIVE_BAR_PREVIEW.replace(/statusbar\.png$/,'repositories.png')});
  await query.fill('module');
  await quickPicker.getByText('current',{exact:true}).waitFor({state:'hidden'});
  await quickPicker.locator('.monaco-list-row').filter({hasText:'module'}).click();
  await quickPicker.waitFor({state:'hidden'});
  await page.waitForFunction(()=>document.querySelector('.studio-git-repository')?.textContent==='module');
  assert.deepEqual(menu.labels,['Auto','current','module']);
  assert.deepEqual(menu.paths.slice(1),['/current','/current/lib']);
  assert.equal(menu.selected,'Auto');
  assert.match(menu.placeholder,/Select the active repository/);
  assert.equal(await picker.locator('.codicon-archive').count(),1);
  assert.equal((await items.nth(0).textContent()).trim(),'dev');
  assert.equal((await items.nth(1).textContent()).trim(),'');
  assert.ok(await items.nth(1).locator('.codicon-sync').isVisible());
  const preview = async (file,locator) => {
    if(!process.env.STUDIO_NATIVE_BAR_PREVIEW) return;
    await page.mouse.move(1,500);
    await page.evaluate(()=>document.activeElement?.blur());
    await locator.screenshot({path:process.env.STUDIO_NATIVE_BAR_PREVIEW.replace(/statusbar\.png$/,file),scale:'device'});
  };
  await preview('idle.png',bar);
  await items.nth(0).click();
  assert.deepEqual(await page.evaluate(()=>window.gitCalls.at(-1)),['git.checkout',{handle:'module'}]);
  await items.nth(1).press('Space');
  assert.deepEqual(await page.evaluate(()=>window.gitCalls.at(-1)),['git.sync',{handle:'module'}]);
  await page.evaluate(()=>{window.focusFile('/current/top.ts');window.statusCommands('module','master','3↓ 10↑');});
  assert.equal((await items.nth(0).textContent()).trim(),'master');
  assert.equal((await items.nth(1).textContent()).trim(),'3↓ 10↑');
  await preview('statusbar.png',bar);
  await preview('title.png',page.locator('header.lp-titlebar'));
  // Exercise the native status entries with both outer labels and the space
  // reserved for macOS / Windows controls. A long sync count must never
  // escape its group into the adjacent changed-file button.
  await page.evaluate(async()=>{
    window.showChrome();
    await window.showTitle(true,true,216);
    window.statusCommands('module','feature/search','0↓ 47↑');
  });
  const titlebar=page.locator('header.lp-titlebar');
  for (const [width,left,right,brand,bot] of [
    [1480,74,0,true,true], [1230,74,0,false,true], [1044,74,0,false,false],
    [1044,0,138,false,false], [821,0,138,false,false], [1480,74,0,true,true],
  ]) {
    await page.setViewportSize({width,height:700});
    await titlebar.evaluate((header,[left,right])=>{
      header.style.setProperty('--lp-controls-left',left+'px');
      header.style.setProperty('--lp-controls-right',right+'px');
    },[left,right]);
    assert.equal(await titlebar.locator('.lp-wordmark').isVisible(),brand);
    assert.equal(await titlebar.locator('.lp-open-folder-bot > span:last-child').isVisible(),bot);
    assert.ok(await titlebar.locator('.lp-brand img').isVisible());
    assert.ok(await titlebar.locator('.lp-open-folder-bot .codicon').isVisible());
    assert.ok(await titlebar.evaluate(header=>{
      const targets=[...header.querySelectorAll('button,a')].map(el=>el.getBoundingClientRect()).filter(rect=>rect.width);
      const right=header.getBoundingClientRect().right;
      return targets.every((rect,i)=>rect.right<=(targets[i+1]?.left??right)+0.5);
    }),'The controls must not overlap at width '+width);
    assert.equal(await items.nth(1).evaluate(node=>node.scrollWidth<=node.clientWidth+1),true);
    assert.equal(await bar.locator('.lp-git-count').textContent(),'216');
    if (width===1044 && left) {
      for (const node of [titlebar.locator('.lp-current-project > span:first-child'),picker.locator('span:last-child'),items.first(),titlebar.locator('.lp-chat-working-folder-name')]) {
        assert.ok(await node.isVisible());
        assert.ok(await node.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'Keep project, repository, branch and folder text when the outer labels collapse');
      }
      await preview('compact.png',titlebar);
    }
    if (width===1480) await preview('wide.png',titlebar);
  }
  await page.setViewportSize({width:650,height:700});
  await titlebar.evaluate(header=>{
    header.removeAttribute('style');
    header.querySelector('.lp-window-controls').replaceChildren();
    header.querySelector('.lp-window-actions').remove();
    header.querySelector('.lp-current-page').remove();
    header.querySelector('.lp-location > .codicon').remove();
  });
  await page.evaluate(()=>window.showTitle(true,true));
  await page.evaluate(()=>window.statusCommands('module','feature/'+'long-title-'.repeat(12),'3↓ 10↑'));
  for(const width of [620,480,336]) {
    await page.locator('header.lp-titlebar').evaluate((node,width)=>node.style.width=width+'px',width);
    assert.ok(await bar.evaluate(git=>{
      const controls=Array.from(git.querySelectorAll('button:not(.clean),a')).map(node=>node.getBoundingClientRect());
      const folder=git.nextElementSibling.getBoundingClientRect();
      return controls.every((rect,i)=>rect.width>=23 && rect.right<=(controls[i+1]?.left??folder.left)+0.5)
        && folder.right<=git.parentElement.getBoundingClientRect().right+0.5;
    }),'Repository, checkout, sync and folder must each keep a clickable area at '+width+'px');
  }
  await page.locator('header.lp-titlebar').evaluate(node=>node.style.width='840px');
  await page.evaluate(()=>window.statusCommands('module','master','3↓ 10↑'));
  assert.equal(await page.evaluate(()=>window.gitCalls.filter(row=>row==='chat-refresh').length),0);
  await page.evaluate(()=>window.statusCommands('module'));
  assert.equal(await items.count(),1);
  const beforeDisabled=await page.evaluate(()=>window.gitCalls.length);
  await items.first().click();
  assert.equal(await page.evaluate(()=>window.gitCalls.length),beforeDisabled);
  await page.evaluate(()=>window.publishBranch('module'));
  await items.nth(1).locator('.codicon-cloud-upload').waitFor();
  await items.nth(1).click();
  assert.deepEqual(await page.evaluate(()=>window.gitCalls.at(-1)),['git.publish',{handle:'module'}]);
  await page.evaluate(()=>window.statusCommands('module','dev'));
  await picker.click();
  await query.waitFor();
  assert.equal(await page.evaluate(()=>window.menu().selected),'module');
  await choose('Auto');
  await page.waitForFunction(()=>document.querySelector('.studio-git-repository')?.textContent==='current');
  await page.evaluate(()=>{window.pin('other');window.focusFile('/current/lib/src.ts');});
  await page.waitForFunction(()=>document.querySelector('.studio-git-repository')?.textContent==='module');
  await page.evaluate(()=>window.nested());
  await picker.click();
  await query.waitFor();
  assert.deepEqual(await page.evaluate(()=>window.menu().paths.slice(1)),['/current','/current/apps/api','/current/lib']);
  await choose('nested');
  await page.waitForFunction(()=>document.querySelector('.studio-git-repository')?.textContent==='nested');
  await items.first().click();
  assert.deepEqual(await page.evaluate(()=>window.gitCalls.at(-1)),['git.checkout',{handle:'nested'}]);
  assert.equal(await page.evaluate(()=>window.pinned()),'other','A launchpad pin must not change a different workspace selection');
  await page.evaluate(()=>{window.closeRepo('nested');window.statusCommands('current','release');});
  await page.waitForFunction(()=>document.querySelector('.studio-git-repository')?.textContent!=='nested');
  await page.waitForFunction(()=>window.gitCalls.includes('chat-refresh'));
  await picker.click();
  await query.waitFor();
  await page.evaluate(()=>window.titleBar.update());
  await choose('current');
  assert.equal(await items.count(),0);
  assert.ok(await bar.isHidden());
  await page.evaluate(()=>window.closeRepo());
  await page.getByText('Retry').waitFor();
  await page.evaluate(()=>{window.chinese=true;return window.workspaceRepos();});
  await picker.waitFor();
  assert.equal(await bar.locator('.lp-git-count').textContent(),'2');
  await picker.click();
  await query.waitFor();
  assert.deepEqual(await page.evaluate(()=>window.menu().paths.slice(1)),['/collection/web','/collection/api']);
  assert.equal(await query.getAttribute('placeholder'),'选择活动存储库，键入以筛选所有存储库');
  await choose('api');
  assert.match(await picker.getAttribute('aria-label'),/选择活动存储库/);
  assert.equal(await page.evaluate(()=>window.pinned()),'api');
  assert.equal(await picker.textContent(),'api');
  await page.evaluate(()=>window.pin('web'));
  assert.equal(await picker.textContent(),'web','The toolbar must follow the VS Code workspace pin');
  await picker.click();
  await choose('Auto');
  assert.equal(await page.evaluate(()=>window.pinned()),undefined);
  await page.evaluate(()=>window.titleBar.update());
  assert.equal(await page.evaluate(()=>window.folderCheck('plain',true)),undefined);
  assert.equal(await page.evaluate(()=>window.folderCheck('example',false)),undefined);
  assert.equal(await page.evaluate(()=>window.gitCalls.filter(c=>c[0]==='git.openRepository').length),1);
  await page.setViewportSize({width:1302,height:650});
  await page.evaluate(()=>window.mountFolder());
  const git=page.locator('.sf-git'), modified=page.locator('.sf-item').filter({hasText:'example.ts'});
  await git.waitFor();
  await page.waitForFunction(()=>window.folderBrowser.git.status?.changed===3);
  assert.deepEqual(await page.evaluate(()=>window.folderBrowser.git.status),{branch:'main',changed:3,behind:2,ahead:1});
  assert.ok((await git.getAttribute('aria-label')).includes('3 changed files'));
  const native=git.locator('.studio-git-command .statusbar-item-label');
  await native.first().waitFor();
  assert.equal(await git.locator('.studio-git-repository').count(),0);
  assert.ok((await native.nth(0).textContent()).includes('main'));
  assert.ok((await native.nth(1).textContent()).includes('2↓ 1↑'));
  await preview('single.png',git);
  await native.nth(0).press('Enter');
  assert.deepEqual(await page.evaluate(()=>window.gitCalls.at(-1)),['git.checkout',{handle:'example'}]);
  await git.locator('.studio-git-preview').click();
  assert.deepEqual(await page.evaluate(()=>window.gitCalls.at(-1)),['studio.internalOpenSteamTool','git']);
  await page.evaluate(()=>window.openChange('example.ts'));
  assert.deepEqual(await page.evaluate(()=>window.gitCalls.at(-1)),['git.openChange','workingTree','/example/example.ts']);
  await page.evaluate(()=>window.openChange('src/util.ts'));
  assert.deepEqual(await page.evaluate(()=>window.gitCalls.at(-1)),['git.openChange','index','/example/src/util.ts']);
  const badge=row=>row.locator('.sf-decoration').evaluate(e=>getComputedStyle(e,'::after').content);
  await modified.locator('.sf-decoration').waitFor();
  assert.equal(await badge(modified),'"M"');
  assert.equal(await modified.getAttribute('aria-description'),'Modified');
  assert.equal(await modified.locator('.sf-label').evaluate(e=>getComputedStyle(e).color),'rgb(149, 100, 14)');
  assert.equal(await badge(page.locator('.sf-item').filter({hasText:'new.ts'})),'"U"');
  await page.locator('.sf-item').filter({hasText:'src'}).locator('.sf-decoration').waitFor();
  assert.equal(await page.locator('.sf-item').filter({hasText:'README.md'}).locator('.sf-decoration').count(),0);
  await page.evaluate(()=>window.showFolderSCM());
  await page.locator('.lp-native-scm .scm-input').waitFor();
  await page.locator('.lp-native-scm').getByText('new.ts').first().waitFor();
  assert.equal(await page.locator('.lp-native-scm').getByText('other.ts').count(),0);
  await page.evaluate(()=>{
    window.installHistory('example',{head:{name:'detached',id:'c0',revision:'c0'},refs:[]});
    window.native.setVisible(true,'graph');
  });
  await page.locator('#scm .sg-head').waitFor();
  assert.deepEqual(await page.evaluate(()=>window.graphCalls.at(-1).historyItemRefs),['c0']);
  assert.equal(await page.locator('#scm .sg-head .sg-ref-name').textContent(),'HEAD');
  await page.evaluate(()=>{window.native.setVisible(true,'scm');});
  if(process.env.STUDIO_FOLDER_GIT_SCREENSHOT) await page.screenshot({path:process.env.STUDIO_FOLDER_GIT_SCREENSHOT});
  await page.evaluate(()=>document.querySelector('#source').style.width='375px');
  await page.locator('.sf-folderOptions').waitFor();
  assert.ok(await git.isHidden());
  await page.evaluate(()=>document.querySelector('#source').style.width='860px');
  await git.waitFor();
  await page.locator('.sf-grid').click();
  assert.equal(await badge(modified),'"M"');
  await page.evaluate(()=>window.changeSetting('explorer.decorations.badges',false));
  await page.locator('.sf-decoration').first().waitFor({state:'detached'});
  assert.equal(await modified.getAttribute('aria-description'),'Modified');
  await page.evaluate(()=>window.changeSetting('explorer.decorations.badges',true));
  await modified.locator('.sf-decoration').waitFor();
  await page.locator('.sf-refresh').click();
  await page.waitForFunction(()=>window.gitCalls.some(c=>c[0]==='git.refresh' && c[1]==='/example'));
  const row=await modified.elementHandle();
  await page.evaluate(()=>window.updateMarks());
  await modified.locator('.sf-decoration').waitFor({state:'detached'});
  assert.equal(await row.evaluate(e=>e.isConnected),true);
  assert.equal(await modified.getAttribute('aria-description'),null);
  await page.waitForFunction(()=>window.folderBrowser.git.status.changed===2);
  await page.evaluate(()=>window.changeSetting('git.enabled',false));
  await git.waitFor({state:'hidden'});
  await page.evaluate(()=>window.changeSetting('git.enabled',true));
  await git.waitFor();
  await page.evaluate(()=>{window.closeRepo('example');window.folderBrowser.git.setVisible(false);window.folderBrowser.git.setVisible(true);});
  await git.waitFor({state:'hidden'});
  await page.waitForTimeout(200);
  assert.equal(await page.evaluate(()=>window.gitCalls.filter(c=>c[0]==='git.openRepository').length),2);
  await page.evaluate(()=>window.cleanup());
  assert.deepEqual(errors,[]);
  console.log('Native SCM, repository picker, checkout and sync commands, folder decorations, scoped changes, diff routing, visibility and disposal passed');
} finally {await browser.close();}
