// Mount the same SCMViewPane as the workbench. No Git extension, disk writes or GUI session are needed.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';
import { settingsThemeCss } from './settings-ui-fixture.mjs';

const kernel = fileURLToPath(new URL('../upstream/vscode/', import.meta.url));
const bundle = await build({ stdin: { resolveDir: kernel, loader: 'ts', contents: `
  import './src/vs/workbench/browser/media/studioLaunchpad.css';
  import './src/vs/workbench/browser/media/studioLaunchpadBotChats.css';
  import './src/vs/workbench/browser/parts/views/media/views.css';
  import './src/vs/workbench/contrib/scm/browser/media/scm.css';
  import './src/vs/workbench/contrib/scm/browser/studioGitSCM.ts';
  import { createStudioSourceControl } from './src/vs/workbench/browser/studioSourceControl.ts';
  import { workbenchInstantiationService } from './src/vs/workbench/test/browser/workbenchTestServices.ts';
  import { TestConfigurationService } from './src/vs/platform/configuration/test/common/testConfigurationService.ts';
  import { IUserInteractionService, MockUserInteractionService } from './src/vs/platform/userInteraction/browser/userInteractionService.ts';
  import { IWorkspaceTrustManagementService } from './src/vs/platform/workspace/common/workspaceTrust.ts';
  import { IViewDescriptorService, ViewContainerLocation } from './src/vs/workbench/common/views.ts';
  import { IFileService } from './src/vs/platform/files/common/files.ts';
  import { ICommandService } from './src/vs/platform/commands/common/commands.ts';
  import { Event, Emitter } from './src/vs/base/common/event.ts';
  import { DisposableStore } from './src/vs/base/common/lifecycle.ts';
  import { constObservable } from './src/vs/base/common/observable.ts';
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
  const container = { id: 'workbench.view.scm' };
  services.stub(IViewDescriptorService, {
    getViewLocationById:()=>ViewContainerLocation.Sidebar, onDidChangeLocation:Event.None,
    getViewContainerByViewId:()=>container, getDefaultContainerById:()=>container,
    getViewContainerModel:()=>({title:'Source Control',onDidChangeContainerInfo:Event.None}), getViewDescriptorById:()=>({id:'workbench.scm'}),
  });
  services.stub(IWorkspaceTrustManagementService, {isWorkspaceTrusted:()=>window.trusted, onDidChangeTrust:Event.None});
  const files=services.get(IFileService);
  files.realpath=async uri=>uri; files.exists=async uri=>uri.path.endsWith('/.git');
  const added=store.add(new Emitter()), removed=store.add(new Emitter()), resources=store.add(new Emitter());
  const createRepo=name=>{
    const rootUri=URI.file('/'+name);
    const inputBoxTextModel=store.add(services.get(IModelService).createModel('',null));
    const provider={id:name,providerId:'git',name,label:'Git',rootUri,groups:[],inputBoxTextModel,
      onDidChangeResources:resources.event, onDidChangeResourceGroups:Event.None, activeRepositoryName:constObservable(name),
      contextValue:constObservable(undefined), count:constObservable(1), commitTemplate:constObservable(''),
      actionButton:constObservable({command:{id:'git.commit',title:'Commit',arguments:[]},enabled:true}),
      statusBarCommands:constObservable([]),artifactProvider:constObservable(undefined), historyProvider:constObservable(undefined)};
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
    onDidRemoveRepository:removed.event,getRepository:id=>repositories.find(item=>id===item.id)});
  const views=store.add(services.createInstance(SCMViewService));
  services.stub(ISCMViewService,views);
  const commands={onWillExecuteCommand:Event.None,onDidExecuteCommand:Event.None};
  services.stub(ICommandService,commands);
  commands.executeCommand=async(id,path)=>{
    calls.push([id,path]);
    if(id==='git.openRepository') {
      const repository=createRepo('current');repositories.push(repository);added.fire(repository);
    }
  };
  window.mount=async (trusted,matching,draft=false)=>{
    window.native?.dispose(); window.trusted=trusted;
    const folder=URI.file('/current'),bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(matching?folder.fsPath:'/unrelated'));
    const repository=Array.from(new Uint8Array(bytes),v=>v.toString(16).padStart(2,'0')).join('');
    window.native=createStudioSourceControl(document.querySelector('#source'),{
      folder:draft?undefined:folder, draftFolders:draft?[URI.file('/other'),folder]:[], repository,t:en=>en,changed:()=>calls.push('refresh')
    },services);
    window.native.setVisible(true);
  };
  window.change=()=>resources.fire();
  window.submodules=()=>{
    for (const [name,root,icon] of [['module','/current/lib','archive'],['sibling','/current/branch','worktree'],['external','/different','archive']]) {
      const repo=createRepo(name);
      Object.assign(repo.provider,{parentId:'current',rootUri:URI.file(root),iconPath:{id:icon}});
      repositories.push(repo); added.fire(repo);
    }
  };
  window.closeRepo=()=>removed.fire(repositories.find(r=>r.id==='current'));
  window.cleanup=()=>{window.native.dispose();store.dispose();};
` }, tsconfig: kernel + '/src/tsconfig.json', bundle: true, write: false, outdir: 'out', target: 'es2022', format:'esm',
  loader: { '.svg':'dataurl', '.ttf':'dataurl', '.png':'dataurl' } });
const browser = await chromium.launch({ channel: process.env.STEAMHARNESS_UI_BROWSER ?? 'chrome', headless: true });
try {
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 650, height: 700 } });
  page.setDefaultTimeout(4000);
  page.on('pageerror', error => { errors.push(error.message); console.error(error.stack); });
  page.on('console', msg => { if(msg.type()==='error') console.error(msg.text().slice(0,800)); });
  await page.route('http://localhost/**',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html><body class="monaco-workbench studio-launchpad-window"><main class="studio-launchpad" id="launch"><div id="source"></div></main></body></html>'}));
  await page.goto('http://localhost/');
  await page.addStyleTag({content:settingsThemeCss('light')+'body{margin:0;font:13px sans-serif}#launch{display:block;pointer-events:auto}#source{width:540px;height:650px;background:var(--vscode-editor-background)}'+bundle.outputFiles.find(f=>f.path.endsWith('.css')).text});
  await page.addScriptTag({type:'module',content:bundle.outputFiles.find(f=>f.path.endsWith('.js')).text});
  await page.waitForFunction(()=>typeof window.mount==='function');
  for(const [trust,match] of [[false,true],[true,false]]) {
    await page.evaluate(([t,m])=>window.mount(t,m),[trust,match]);
    await page.getByText('Retry').waitFor();
    assert.deepEqual(await page.evaluate(()=>window.gitCalls),[]);
  }
  await page.evaluate(()=>window.mount(true,true,true));
  await page.locator('.lp-native-scm .scm-view .scm-input').waitFor();
  await page.getByText('current.ts').first().waitFor();
  await page.getByText('Commit', {exact:true}).waitFor();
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
  await page.evaluate(()=>window.native.setVisible(false));
  assert.equal(await page.locator('.lp-native-scm').isVisible(),false);
  await page.evaluate(()=>window.native.setVisible(true));
  await page.locator('.lp-native-scm .scm-view').waitFor();
  await page.evaluate(()=>window.mount(true,true));
  await page.getByText('current.ts').first().waitFor();
  assert.equal(await page.evaluate(()=>window.gitCalls.filter(row=>row[0]==='git.openRepository').length),1,'reuse an existing repository');
  await page.evaluate(()=>window.submodules());
  await page.getByText('module.ts').first().waitFor();
  assert.equal(await page.getByText('sibling.ts').count(),0);
  assert.equal(await page.getByText('external.ts').count(),0);
  if(process.env.STUDIO_GIT_NATIVE_SCREENSHOT) await page.screenshot({path:process.env.STUDIO_GIT_NATIVE_SCREENSHOT});
  await page.evaluate(()=>window.closeRepo());
  await page.getByText('Retry').waitFor();
  await page.evaluate(()=>window.cleanup());
  assert.deepEqual(errors,[]);
  console.log('Native Git SCM view, repository isolation, visibility and disposal passed');
} finally {await browser.close();}
