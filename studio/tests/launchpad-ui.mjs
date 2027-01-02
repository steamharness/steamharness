import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';
import { settingsFixture, settingsThemeCss } from './settings-ui-fixture.mjs';
import { checkLibraryPalette } from './launchpad-artwork-ui.mjs';
import { browseImportedFolder, checkDownloads, checkFolderBotBranches, checkFolderBotStartup, checkLaunchpadResources, checkLaunchpadSearch, checkLibraryExperience, primaryFolderBotName } from './launchpad-library-ui.mjs';
import { checkProfileAccountConnection, checkProfileRowInteractions } from './launchpad-profile-ui.mjs';
import { checkStoreExperience, storeFixture } from './launchpad-store-ui.mjs';
import { checkUsageCard, usageFixture } from './account-usage-fixture.mjs';

// Render the desktop controller, creation dialog and Settings UI with isolated host services.
const kernel = fileURLToPath(new URL('../upstream/vscode/', import.meta.url));
const bootstrap = await build({ entryPoints: [`${kernel}/src/vs/code/electron-browser/workbench/workbench.ts`],
  bundle: true, write: false, format: 'esm', target: 'es2022' });
const origin = 'http://127.0.0.1:4321';
// An optional project image can be used for visual inspection without shipping private project assets.
const coverBytes = process.env.STUDIO_TEST_PROJECT_COVER ? await readFile(process.env.STUDIO_TEST_PROJECT_COVER) : Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF6sAAAAASUVORK5CYII=', 'base64');
const coverName = process.env.STUDIO_TEST_PROJECT_COVER?.endsWith('.webp') ? 'studio-cover.webp' : 'studio-cover.png';
const workbenchPath = `${origin}/out/vs/code/electron-browser/workbench`;
const workbenchMain = `${origin}/out/vs/workbench/workbench.desktop.main.js`;
const bundle = await build({ stdin: { resolveDir: kernel, contents: `
  import { projectAvatarDataUrl } from '@steamharness/project-card-metadata/avatar';
  import { StudioLaunchpad } from './src/vs/workbench/electron-browser/studioLaunchpad.ts';
  import { StudioLibrarySnapshot } from './src/vs/workbench/electron-browser/studioLibrarySnapshot.ts';
  import { StudioProjectCreateDialog } from './src/vs/workbench/contrib/studioStart/browser/studioProjectCreateDialog.ts';
  import { setFullscreen } from './src/vs/base/browser/browser.ts';
  import { URI } from './src/vs/base/common/uri.ts';
  import { decodeBase64, VSBuffer } from './src/vs/base/common/buffer.ts';
  import { StudioNotificationInbox } from './src/vs/workbench/browser/studioNotificationInbox.ts';
  import { NotificationService } from './src/vs/workbench/services/notification/common/notificationService.ts';
  import { Severity } from './src/vs/platform/notification/common/notification.ts';
  import { InMemoryStorageService, IS_NEW_KEY, StorageScope, StorageTarget } from './src/vs/platform/storage/common/storage.ts';
  import { Emitter, Event } from './src/vs/base/common/event.ts';
  import { observableValue } from './src/vs/base/common/observable.ts';
  import { IAccessibilityService } from './src/vs/platform/accessibility/common/accessibility.ts';
  import { IActionViewItemService } from './src/vs/platform/actions/browser/actionViewItemService.ts';
  import { IMenuService, MenuId, MenuRegistry } from './src/vs/platform/actions/common/actions.ts';
  import { MenuService } from './src/vs/platform/actions/common/menuService.ts';
  import { IConfigurationService } from './src/vs/platform/configuration/common/configuration.ts';
  import { ContextKeyService } from './src/vs/platform/contextkey/browser/contextKeyService.ts';
  import { IContextKeyService } from './src/vs/platform/contextkey/common/contextkey.ts';
  import { IContextMenuService, IContextViewService } from './src/vs/platform/contextview/browser/contextView.ts';
  import { IHoverService } from './src/vs/platform/hover/browser/hover.ts';
  import { InstantiationService } from './src/vs/platform/instantiation/common/instantiationService.ts';
  import { ServiceCollection } from './src/vs/platform/instantiation/common/serviceCollection.ts';
  import { IKeybindingService } from './src/vs/platform/keybinding/common/keybinding.ts';
  import { ILayoutService } from './src/vs/platform/layout/browser/layoutService.ts';
  import { IListService, ListService } from './src/vs/platform/list/browser/listService.ts';
  import { IQuickInputService } from './src/vs/platform/quickinput/common/quickInput.ts';
  import { IStorageService } from './src/vs/platform/storage/common/storage.ts';
  import { ITelemetryService } from './src/vs/platform/telemetry/common/telemetry.ts';
  import { IThemeService } from './src/vs/platform/theme/common/themeService.ts';
  import { TestThemeService } from './src/vs/platform/theme/test/common/testThemeService.ts';
  import { QuickInputService } from './src/vs/workbench/services/quickinput/browser/quickInputService.ts';
  import { OverlayWebview } from './src/vs/workbench/contrib/webview/browser/overlayWebview.ts';
  import { WebviewViewService } from './src/vs/workbench/contrib/webviewView/browser/webviewViewService.ts';
  import { Sash, Orientation } from './src/vs/base/browser/ui/sash/sash.ts';
  import './src/vs/base/browser/ui/splitview/splitview.css';
  import './src/vs/workbench/contrib/modernUI/browser/media/sashHandles.css';
  import './src/vs/workbench/browser/actions/quickAccessActions.ts';
  import './src/vs/workbench/browser/parts/titlebar/titlebarActions.ts';
  import { CommandCenterControl } from './src/vs/workbench/browser/parts/titlebar/commandCenterControl.ts';
  import { IEditorGroupsService } from './src/vs/workbench/services/editor/common/editorGroupsService.ts';
  import { CommandsRegistry, ICommandService } from './src/vs/platform/commands/common/commands.ts';
  import { ContextMenuService } from './src/vs/platform/contextview/browser/contextMenuService.ts';
  import { ContextViewService } from './src/vs/platform/contextview/browser/contextViewService.ts';
  import { FileOperationError, FileOperationResult } from './src/vs/platform/files/common/files.ts';
  import { HoverService } from './src/vs/platform/hover/browser/hoverService.ts';
  import { hostedSidebarHtml } from '../../extensions/studio-workstation/src/project-sidebar-html.ts';
  import { applyRecentMetadata, RECENT_PROJECTS_KEY, setProjectPinned } from '../../extensions/studio-workstation/src/projects.ts';
  window.nativeProjectPath = path => URI.file(path).fsPath;
  const state = { canCreate: true, platform: window.hasAccountService, recent: [] };
  const root = document.querySelector('.monaco-workbench');
  const [outer, inner] = root.querySelectorAll('.sash-container');
  const sashes = [new Sash(outer, {getHorizontalSashTop:()=>365}, {orientation:Orientation.HORIZONTAL}),
    new Sash(inner, {getVerticalSashLeft:()=>400}, {orientation:Orientation.VERTICAL})];
  window.sashDrags = [];
  sashes.forEach(sash=>sash.onDidStart(()=>window.sashDrags.push(sash.orientation)));
  const layoutChange = new Emitter();
  const layout = { mainContainer:root, activeContainer:root, getContainer:(_window,part)=>part ? root.querySelector('.part.' + part.split('.').pop()) : root,
    mainContainerOffset:{top:36,quickPickTop:6}, activeContainerOffset:{top:36,quickPickTop:6},
    get activeContainerDimension() { return {width:root.clientWidth,height:root.clientHeight}; },
    onDidLayoutMainContainer:layoutChange.event, onDidLayoutContainer:Event.None, onDidChangeActiveContainer:Event.None,
    onDidLayoutActiveContainer: listener=>layoutChange.event(()=>listener(layout.activeContainerDimension)),
    focus:()=>root.querySelector('.studio-launchpad')?.focus() };
  const resize = () => layoutChange.fire();
  window.addEventListener('resize', resize);
  window.setWorkbenchFullscreen = fullscreen => {
    root.classList.toggle('fullscreen', fullscreen);
    setFullscreen(fullscreen, window);
  };
  window.placeWindowControls = (side, width) => {
    const controls=root.querySelector('.window-controls-container'); root.querySelector('.titlebar-'+side).append(controls);
    const windows = side==='right';
    root.classList.toggle('windows',windows);
    root.classList.toggle('mac',!windows);
    controls.style.width=width ?? (windows?'138px':'76px');
    controls.replaceChildren(...(windows ? ['minimize','restore','close'] : ['close','minimize','zoom']).map(action=>{
      const mark=document.createElement('span');
      if(windows) mark.className='codicon codicon-chrome-'+action;
      return mark;
    }));
    layoutChange.fire();
  };
  const chatAvatar = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="12" fill="#3063af"/></svg>');
  const chats = { connection:'connected', items:[{id:'group-team',group:true,time:Date.now(),name:'Team',preview:'Review',unread:2,avatarUrl:chatAvatar},{id:'solo',name:'Solo',preview:'Hi',unread:0,avatarUrl:'data:image/svg+xml;base64,'+btoa('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><path fill="#345" d="M0 0h32v32H0z"/></svg>')}] };
  Object.assign(chats.items[0], { pinned: true, starred: true });
  chats.items.push({ id: 'bot-chat', name: 'Build Bot', badge: 'Bot', avatarUrl: chatAvatar, time: Date.now(), preview: 'Ready', unread: 0 });
  chats.latestNotice = { id: 'message-id', title: 'Team', detail: 'Review the plan', conversation: 'group-team', source: 'im', read: false, time: Date.now() };
  const zh = window._VSCODE_NLS_LANGUAGE === 'zh-cn';
  const serverUrl = 'https://studio.example.test';
  let account = { status:'authenticated', statusLabel:zh?'服务器已连接':'Server Connected', hasAccount:true, name:'My account', email:'me@example.test', avatarUrl:chatAvatar, scopeKey:'a'.repeat(64), serverUrl };
  if (!window.hasAccountService) account = { localProfile: true };
  const commandEvent = new Emitter();
  const kernelCommand = (id,...args) => CommandsRegistry.getCommand('studio.internal'+id).handler(undefined,...args);
  window.projectTransfer = (progress, reveal) => kernelCommand('ProjectTransfer', progress, reveal);
  const publishAccount = () => commandEvent.fire({commandId:'studio.internalUpdateAccountMenuState', args:[account]});
  window.updateAccount = changes => { account = {...account,...changes}; publishAccount(); };
  window.signOut = () => {
    kernelCommand('CloseLaunchpadApp','account-key');
    account = {status:'signed-out',hasAccount:false,name:'',serverUrl,statusLabel:zh?'未登录':'Signed Out'};
    publishAccount();
  };
  const imPreview = { url:'http://127.0.0.1:4321/app', nonce:'fixture', microphone:false };
  window.prewarm = () => kernelCommand('PrepareLaunchpadApp','account-key',{port:4321});
  const people = [{id:'alice',name:'Alice',relation:'friend',avatarUrl:chatAvatar},{id:'build-bot',name:'Build Bot',relation:'friend',badge:'Bot',avatarUrl:chatAvatar},{id:'visitor',name:'Visitor'},
    {id:'dana',name:'Dana',relation:'incoming'},{id:'erin',name:'Erin',relation:'incoming'},{id:'sent',name:'Outgoing',relation:'outgoing'},{id:'removed',name:'Former friend',relation:'removed'}];
  const requests = [{inviteId:'first',title:'Dana',message:'Hi',avatarUrl:chatAvatar,time:Date.now()},
    {inviteId:'second',title:'Erin',message:'Hello',time:Date.now()}];
  const heads = {local:1,online:2,chat:1};
  const feed = [
    {id:'chat-team',origin:'chat',avatarUrl:chatAvatar,category:'collaboration',title:'Team',detail:'Review the plan',count:2,target:{type:'chat',id:'group-team'}},
    {id:'review',origin:'online',avatarUrl:'https://example.invalid/bad.png',category:'store',title:'Review approved',detail:'Board',target:{type:'store-project',id:'board'}},
    {id:'invite',origin:'online',category:'collaboration',title:'Erin',detail:'Hello',task:'open',target:{type:'friend',id:'second'}}
  ].map((row,i)=>({...row,version:1,level:'info',time:Date.now()-i,read:false,archived:false,owner:'a'.repeat(64)}));
  window.translateInboxExample=()=>{
    if(zh)window.updateAccount({name:'我的账号'});
    if(zh)for(const row of feed){
      if(row.title==='Local error'){row.title='生成本周工作报告';row.detail='周报汇总 · 运行失败';}
      if(row.title==='Team'){row.title='产品讨论组';row.detail='请看一下新版本的发布计划';}
      if(row.title==='Review approved'){row.title='项目代码审核通过';row.detail='工作看板 v1.2.0';}
      if(row.title==='Erin'){row.title='收到好友申请';row.detail='林晓';}
    }else for(const row of feed){
      if(row.title==='Local error'){row.title='Generate weekly report';row.detail='Weekly summary · Run failed';}
      if(row.title==='Review approved'){row.title='Project package approved';row.detail='Project board v1.2.0';}
      if(row.title==='Erin'){row.title='New friend request';row.detail='Erin';}
    }
    heads.local++;window.refreshSocial();
  };
  const activeRows=()=>feed.filter(n=>n.owner===(account.scopeKey||'local'));
  window.localNotices=()=>activeRows().filter(n=>n.origin==='local');
  window.readNotice=id=>{const row=window.localNotices().find(n=>n.id===id);if(row)row.read=true;};
  window.notify=(title,latest=false)=>{
    const time=latest?Date.now()+1000:Date.now()-600000;
    feed.unshift({id:'local-'+crypto.randomUUID(),origin:'local',owner:account.scopeKey||'local',category:'library',title,detail:'Workflow',
      avatarUrl:projectAvatarDataUrl({icon:'workflow',iconBackgroundColor:'#2563eb'}),
      time,version:heads.local,kind:'failed',level:'important',read:false,archived:false});
    heads.local++;window.refreshSocial();
  };
  const runHistory = new Map();
  window.seedProjectNotices = () => {
    window.notify('Grouped project', true);
    const row = activeRows().find(item => item.title === 'Grouped project');
    row.projectGroup = true;
    row.detail = 'Latest run · Run failed';
    runHistory.set(row.id, ['Latest run', 'Earlier run', 'Oldest run'].map((title, index) => ({
      ...row, id: row.id + '-' + index, projectGroup: undefined, title, detail: 'Run failed', time: row.time - index * 1000,
    })));
  };
  window.addOnlineNotices = rows => {
    heads.online++;
    for (const [index, row] of rows.entries()) {
      feed.push({origin:'online',owner:account.scopeKey,category:'billing',version:heads.online,
        time: Date.now() - 1000 - index,level:'important',read:false,archived:false,...row});
    }
    window.refreshSocial();
  };
  const favorites = [{id:'saved',title:'Saved message',conversation:'group-team'}];
  window.seedProfileRowCases = time => {
    favorites[0].time = time;
    favorites.push({id:'saved-content',title:'Favorite without conversation',detail:'Stored message content'});
    window.refreshSocial();
  };
  const commands = { onDidExecuteCommand:commandEvent.event, async executeCommand(id, ...args) {
    window.actions.push([id,...args]);
    if (id === 'studio.internalGetStoreProjectUpdate') return window.storeUpdates?.get(args[0].uri);
    if (id === 'studio.internalGetLibraryPreviewScope') return window.previewHint;
    if (id === 'studio.internalSetLibraryPinned') {
      const [owner, record, pinned] = args;
      if (owner !== (start.state?.workspaceOwner ?? null)) return false;
      start.state.recent = setProjectPinned(start.state.recent, record, pinned);
      startEvent.fire(); return true;
    }
    if (id === 'studio.internalEditWorkspaceHistory' && (window.testLibraryPreview || start.state?.workspaceOwner === 'local')) {
      const [owner, action, uris] = args;
      if (owner !== start.state.workspaceOwner || action !== 'import') return false;
      const recent = uris.map(raw => ({ uri:raw, kind:'folder', artwork:{}, label:URI.parse(raw).path.split('/').pop(), lastOpened:Date.now() }));
      start.state = { ...start.state, recent:[...recent, ...start.state.recent] }; startEvent.fire(); return true;
    }
    if (id === 'studio.internalResolveLibraryPreviewProject') {
      if (window.holdPreviewOpen && args[1].endsWith('/switch')) await new Promise(resolve => { window.finishPreviewOpen = resolve; });
      if (args[1].endsWith('/removed')) return null;
      return { uri:args[1], kind:'folder', path:URI.parse(args[1]).fsPath, name:'Verified folder', artwork:{} };
    }
    if (id === 'studio.internalListBuiltinProjects') {
      if (window.builtinErrors) {
        if (++window.builtinScans === 1) throw new Error('Extension host is still activating');
        if (window.builtinScans === 2) return { projects: [], pending: true };
        if (!window.hasAccountService && window.builtinScans === 3) {
          // A late session hint invalidates this request without a workspace change.
          kernelCommand('SetLibraryPreviewScope', { key: 'e'.repeat(64), owner: 'e'.repeat(64) });
          kernelCommand('SetLibraryPreviewScope', undefined);
          return { projects: [] };
        }
      }
      if (window.testHome) {
        await window.homeCatalogue;
        return { projects: [{...builtin, uri:builtin.uri+'-copy', projectId:crypto.randomUUID()}, builtin] };
      }
      return { projects: window.builtinErrors || window.testReload ? [builtin] : [] };
    }
    if (id === 'studio.internalListRemoteLibraryProjects' && window.testReload) {
      await window.remoteScan;
      return { owner: window.previewHint.owner, projects: window.remoteCards };
    }
    if (id === 'studio.internalListBotChats') {
      return { groups:args[1].map(({uri,projectId,entryId})=>({key:uri,uris:[uri],projectId:projectId || crypto.randomUUID(),entryId:entryId || 'main',sessions:window.folderChats?.[uri] ?? window.testSearch ?? []})), blocked:[] };
    }
    if (id === 'studio.internalSearchBotChats') {
      if (args[1]==='stale') await new Promise(resolve=>window.releaseSearch=resolve);
      return args[1] && window.testSearch ? [{key:history[4].uri,id:window.testSearch[1].id,excerpt:args[1]+' · '+(zh?'会议记录已整理':'Meeting notes')}]:[];
    }
    if (id === 'studio.internalDetectProjectTypes') return args[0].map(uri=>({uri,artwork:{},...detected.get(uri)}));
    if (id === 'studio.listLibraryExtraProjects') {
      if (window.testReload) { window.readingInstances = true; await window.instanceScan; }
      if (startupBot && window.holdFolderBotStartup) {
        await new Promise(resolve => { window.resumeFolderBotStartup = resolve; });
      }
      const projects = startupBot ? [...folderBots, { ...startupBot, parentUri: args[0].find(uri => uri === history[6].uri) ?? startupBot.parentUri }] : [...folderBots];
      return { projects, hiddenUris: [...removedFolderBots, ...(startupRemoved ? [startupRemoved.toString()] : [])] };
    }
    if (id === 'studio.listFolderBotActions') {
      if (args[0].kind!=='folder' || args[0].missing) return [];
      if (args[0].name==='Imported folder' && window.holdFolderActions) await new Promise(resolve=>window.resumeFolderActions=resolve);
      return [{id:'create-folder-bot',label:zh?'用 Bot 打开…':'Open with Bot…',icon:'beaker'}];
    }
    if (id === 'studio.runFolderBotAction' && args[1] === 'create-folder-bot') {
      if (window.cancelFolderBot) return;
      const file = 'Folder Bot ' + (folderBots.length + 1), uri = URI.file('/profile/'+file+'.code-workspace').toString();
      const name = folderBots.length === 0 ? ${JSON.stringify(primaryFolderBotName)} : file;
      const avatarUrl=projectAvatarDataUrl({icon:'brain',iconColor:'#eef2ff',iconBackgroundColor:'#4338ca'},'bot');
      const entryAvatarUrl=projectAvatarDataUrl({icon:'bot',iconColor:'#f0f9ff',iconBackgroundColor:'#0369a1'},'bot');
      window.folderBotAvatar=entryAvatarUrl;
      folderBots.push({uri,name,kind:'workspace',managed:true,parentUri:args[0],path:URI.parse(args[0]).fsPath,projectType:'bot',avatarUrl,
        botSource:{name:zh?'研发助手':'Developer assistant',entryName:zh?'开发助手':'Developer Bot',entryAvatarUrl}});
      kernelCommand('LibraryProjectCategoryChanged');
      return {workspace:uri};
    }
    if (id === 'studio.runFolderBotAction' && args[1] === 'open-folder-bot') return {workspace:args[0]};
    if (id === 'studio.runFolderBotAction' && args[1] === 'remove-folder-bot') {
      folderBots.splice(folderBots.findIndex(bot=>bot.uri===args[0]),1);
      removedFolderBots.push(args[0]);
      kernelCommand('LibraryProjectCategoryChanged');
      return;
    }
    if (id === 'studio.listLibraryProjectActions') {
      if (args[0].name==='Imported folder' && window.folderDetailImGate) await window.folderDetailImGate;
      if (args[0].managed && args[0].name === ${JSON.stringify(primaryFolderBotName)}) return [
        { id: 'contact', label: zh ? '打开 Bot 对话' : 'Open Bot chat', icon: 'comment-discussion' },
        { id: 'review-folder-permission', label: zh ? '确认 IM 权限…' : 'Review IM permissions…', icon: 'shield' },
        { id: 'unbind-folder-bot', label: zh ? '解除 IM 绑定…' : 'Unlink from IM…', icon: 'debug-disconnect' },
      ];
      if (args[0].managed) return [{ id: 'bind', label: zh ? '添加到 IM 通讯录' : 'Add to IM contacts', icon: 'comment-discussion' }];
      return args[0].name==='Project 8' ? [{id:'fixture',label:zh?'示例操作':'Fixture action'}] : [];
    }
    if (id === 'studio.runLibraryProjectAction') return {};
    if (id === 'studio.getLibraryProjectCategory') {
      const projectUris = account.scopeKey === 'a'.repeat(64) ? args[0].filter(uri=>window.libraryCategoryUris.includes(uri)) : [];
      if (window.holdLibraryCategory) {
        window.holdLibraryCategory=false;
        await new Promise(resolve=>window.resumeLibraryCategory=resolve);
      }
      return {label:zh?'已关联项目':'Linked projects',emptyLabel:zh?'没有已关联的项目。':'No linked projects.',projectUris};
    }
    if (id === 'studio.internalGetAccountMenuState') return account;
    if (id === 'studio.internalGetAccountBilling') {
      if (args[0] !== account.billingScope || !account.hasAccount) throw new Error('Wrong billing scope');
      if (window.delayUsage) await new Promise(resolve => window.finishUsage = resolve);
      return window.previewUsage;
    }
    if (id === 'studio.getLocalCatalog') {
      if (window.pauseCatalog) await new Promise(resolve => { window.resumeCatalog = resolve; });
      const {page,query,type}=args[0], pageSize=2, rows=window.storeFixture.items.filter(p=>p.name.toLowerCase().includes(query.toLowerCase()) && (!type || type===p.projectType));
      return {items:rows.slice((page-1)*pageSize,page*pageSize),total:rows.length,pageSize};
    }
    if(id==='studio.internalNotifications'){
      const [owner,op]=args;
      if(owner!==(window.serviceAccountScope??account.scopeKey??'local'))throw new Error('Stale notification owner');
      const rows=activeRows().filter(r=>r.origin==='local'||account.status==='authenticated').sort((a,b)=>b.time-a.time);
      if (op.kind==='summary' && window.holdScopedSocialSnapshot) {
        window.holdScopedSocialSnapshot=false;
        await new Promise(resolve=>{window.resumeScopedSocialSnapshot=resolve;});
      }
      if(op.kind==='summary') {
        const previews=rows.filter(r=>!r.read&&!r.archived),counts={};
        const byOrigin={local:{},online:{}};
        for(const n of previews){
          counts[n.category]=(counts[n.category]??0)+(n.count??1);
          if(n.origin!=='chat'){
            const bucket=byOrigin[n.origin];
            bucket[n.category]=(bucket[n.category]??0)+1;
          }
        }
        return structuredClone({heads,counts,byOrigin,chatUnread:previews.filter(r=>r.origin==='chat').reduce((n,r)=>n+(r.count??1),0),unread:previews.reduce((n,r)=>n+(r.count??1),0),latest:rows.find(r=>!r.archived),previews,offline:false});
      }
      if(op.kind==='page'){
        const q=op.query;
        const items=rows.filter(r=>(!q.category||r.category===q.category)&&(!q.origin||r.origin===q.origin)&&r.archived===(q.filter==='archived')&&
          (q.filter!=='unread'||!r.read)&&(q.filter!=='pending'||r.task==='open')&&r.title.toLowerCase().includes(q.q.toLowerCase()));
        const start=Number(q.before??0), end=start+(window.noticePageSize??40);
        return structuredClone({heads,items:items.slice(start,end),next:end<items.length?String(end):undefined});
      }
      if(op.kind==='open')return structuredClone(rows.find(n=>n.id===op.id));
      if(op.kind==='runHistory'){
        const items=runHistory.get(op.id)??[];
        return structuredClone(op.query.before ? {items:items.slice(2)} : {items:items.slice(0,2),next:'older'});
      }
      if (op.kind === 'studio') {
        const modelSettings = op.destination === 'models', profile = op.destination === 'account';
        await commands.executeCommand('studio.openSettings', {
          section: modelSettings ? 'models' : 'account',
          ...(!modelSettings && !profile ? { reveal: op.destination } : {}),
        });
        return true;
      }
      if(op.kind==='change'){
        if(window.markAllFails)throw new Error('Try again');
        for(const row of rows)if(row.origin!=='chat'&&(!op.ids||op.ids.includes(row.id))&&(!op.query?.category||op.query.category===row.category)&&(!op.query?.origin||op.query.origin===row.origin)){
          if(op.action==='read'){
            if (row.origin==='local' && op.ids && op.heads?.local!==row.version) throw new Error('Only read the displayed local revision');
            row.read=true;row.version++;
          }
          else if(row.task!=='open'&&row.read)row.archived=op.action==='archive';
        }
        heads.online++;return true;
      }
      if(op.kind==='respond'){rows.find(r=>r.id===op.id).task='done';heads.online++;return true;}
      return true;
    }
    if(id==='studio.getSocialSnapshot') {
      if (window.socialGate) await window.socialGate;
      if (window.socialFailure === 'unsupported') return {unavailable:'unsupported'};
      if (window.socialFailure) throw new Error('Service unavailable');
      return account.scopeKey==='a'.repeat(64)?structuredClone({people:people.filter(p=>p.name.toLowerCase().includes(args[0].toLowerCase())),favorites,requests}):{people:[],favorites:[],requests:[]};
    }
    if (id === 'studio.changeSocial') {
      const {action,id:key}=args[0];
      if(action==='remove') people.find(p=>p.id===key).relation='removed';
      else if(action==='unfavorite') favorites.splice(favorites.findIndex(f=>f.id===key),1);
      else if(action==='accept-invite'||action==='decline-invite'){
        const n=requests.find(n=>n.inviteId===key); if(!n) throw new Error('Invalid invitation');
        people.find(p=>p.name===n.title).relation=action==='accept-invite'?'friend':'removed'; requests.splice(requests.indexOf(n),1);
      }
      return;
    }
    if (id === 'studio.openSettings') {
      window.settingsDestination = args[0];
      await kernelCommand('ShowLaunchpadSettings',zh?'设置':'Settings');
    }
    if (id === 'studio.getLaunchpadInbox') return window.guest || account.scopeKey !== 'a'.repeat(64) ? {items:[],message:'Signed out',connection:'guest'} : structuredClone(chats);
    if (id === 'studio.searchLaunchpadInbox') {
      const { kind, keyword } = args[0];
      const items = chats.items.filter(row => kind === 'users' && row.name.toLowerCase().includes(keyword.toLowerCase()) ||
        kind === 'history' && row.preview?.toLowerCase().includes(keyword.toLowerCase()));
      return { items, next: items.length, more: false };
    }
    if (id === 'studio.getLaunchpadDirectory') {
      if (window.directoryFailure) throw new Error('Group directory unavailable');
      if (window.socialFailure) return;
      return { groups: account.scopeKey === 'a'.repeat(64) ? [{id:'unlisted',name:'Unlisted group',conversation:'group_unlisted',members:5}] : [], conversations: [] };
    }
    if (id === 'studio.changeLaunchpadConversation') {
      const { id: cid, setting, value } = args[0];
      const chat = chats.items.find(item => item.id === cid);
      if (setting === 'star') chat.starred = value;
      return;
    }
    if (id === 'studio.openLaunchpadInbox') {
      if (window.imError) return window.imError;
      if (window.delayOpen) await new Promise(resolve => window.finishOpening = resolve);
      const [, conversation, user, action, title = 'IM'] = args;
      const target = action ? '/' + action : '/chat?' + new URLSearchParams(user ? { user_id: user } : { conversation_id: conversation });
      const ok=await kernelCommand('ShowLaunchpadApp','account-key',args[0],{ id: conversation ?? user ?? action, title, html: hostedSidebarHtml(zh?'zh-cn':'en',title,imPreview,target) });
      window.actions.push(['opened', args[0]]);
      return ok;
    }
    if (id === 'studio.createProject') {
      const labels = zh ? { create:'新建项目', cancel:'取消', confirmCreate:'创建', projectType:'项目类型', template:'项目模板',
        starter:'最小项目', examples:'示例', dependencyMode:'依赖方式', 'dependency.studio':'跟随 Studio', 'dependency.fixed':'固定版本', 'dependency.npm':'npm',
        'dependencyHint.studio':'使用当前 Studio 自带的 Core 和 CLI。', 'dependencyHint.fixed':'在项目中保存当前 Core 和 CLI 的归档。',
        'dependencyHint.npm':'使用 npm 上 Core 和 CLI 共同发布的最新稳定版本。',
        projectName:'项目名称', projectNamePlaceholder:'例如：my-project', parentDirectory:'项目存放目录',
        browse:'选择文件夹', createLocation:'将创建于 {0}', 'type.workflow':'工作流', 'type.kanban':'看板' }
        : { create:'New Project', cancel:'Cancel', confirmCreate:'Create', projectType:'Project Type', template:'Project Template',
          starter:'Minimal Project', examples:'Examples', dependencyMode:'Dependency mode', 'dependency.studio':'Follow Studio', 'dependency.fixed':'Fixed version', 'dependency.npm':'npm',
          'dependencyHint.studio':'Use the Core and CLI bundled with the current Studio.', 'dependencyHint.fixed':'Save the current Core and CLI archives in the project.',
          'dependencyHint.npm':'Pin the latest stable version available for both packages on npm.',
          projectName:'Project Name', projectNamePlaceholder:'e.g. my-project', parentDirectory:'Project Parent Folder',
          browse:'Choose Folder', createLocation:'Will create in {0}', 'type.workflow':'Workflow', 'type.kanban':'Kanban' };
      const dialog = new StudioProjectCreateDialog({ labels:{...labels,'type.bot':'Bot'},
        templates:[
          {id:'starter',name:zh?'工作流':'Workflow',description:zh?'最小工作流项目':'Minimal workflow project',projectType:'workflow',kind:'starter'},
          {id:'hello',name:zh?'Hello 工作流':'Hello Workflow',description:zh?'流式输出 Hello':'Streams Hello output',projectType:'workflow',kind:'example'},
        ],parentDirectory:'/projects' }, commands,
        {softDispatch:()=>({kind:0})}, layout, {setWindowDimmed(){}});
      try { await dialog.show(); } finally { dialog.dispose(); }
    }
  } };
  const folders = Array.from({length:8}, (_,i)=>URI.file('/projects/Project '+(8-i)));
  folders[1] = URI.file('/projects/folder.code-workspace');
  const workspace = URI.file('/projects/Sample.code-workspace');
  const historyChange = new Emitter();
  const recent = { workspaces: [{ workspace:{id:'workspace',configPath:workspace} },...folders.map(folderUri=>({folderUri}))] };
  const profileStorage = URI.file('/var/studio/User/globalStorage');
  const workstationStorage = URI.joinPath(profileStorage, 'studio.studio-workstation');
  const canonicalWorkstationStorage = workstationStorage.with({ path: '/private' + workstationStorage.path });
  const userHome = URI.file('/home/studio-test');
  const builtinProjectId = 'a3aca697-b086-459b-84e4-d357ad2d9fb2';
  const builtinBuilds = URI.joinPath(userHome, '.steamharness', 'accounts', 'local', 'projects', builtinProjectId, 'builds');
  const builtinUri = URI.joinPath(builtinBuilds, 'a'.repeat(24), 'project');
  const builtin = { uri: builtinUri.toString(), path: builtinUri.fsPath, kind: 'folder', distribution: 'release', projectType: 'bot',
    projectId: builtinProjectId, name: zh ? 'steamharness 助手' : 'steamharness assistant' };
  window.seedBuiltinHistory = () => {
    window.builtinErrors = [];
    window.builtinScans = 0;
    recent.workspaces.unshift({ folderUri: builtinUri }, { folderUri: URI.joinPath(builtinBuilds, 'b'.repeat(24)) });
    historyChange.fire();
    return { path: builtin.path, uriPath: builtinUri.path };
  };
  const startupOrdinary = URI.file('/projects/folder-bots/035a4096-66aa-496b-8ebc-f94288f3bc76.code-workspace');
  let startupBot, startupRemoved;
  window.seedFolderBotStartup = () => {
    const recentWorkspace = configPath => ({ workspace: { id: configPath.toString(), configPath } });
    recent.workspaces.unshift(recentWorkspace(startupOrdinary));
    if (window.hasAccountService) {
      const configPath = URI.joinPath(canonicalWorkstationStorage, 'folder-bots', 'b488125a-b8f6-478c-9cbd-c0f37d26a549.code-workspace');
      startupRemoved = URI.joinPath(workstationStorage, 'folder-bots', '56941969-b1e9-4858-986a-ccccccecc7bc.code-workspace');
      startupBot = { uri: configPath.toString(), name: 'Project 2 · Local assistant', kind: 'workspace', managed: true,
        parentUri: URI.file('/canonical/Project 2').toString(), path: folders[6].fsPath, projectType: 'bot' };
      windows.push({ id: 39, ...recentWorkspace(configPath) });
      recent.workspaces.unshift(recentWorkspace(configPath), recentWorkspace(startupRemoved));
      window.holdFolderBotStartup = true;
    }
  };
  window.clearFolderBotStartup = () => {
    const remove = new Set([startupOrdinary.toString(), startupBot?.uri, startupRemoved?.toString()]);
    recent.workspaces = recent.workspaces.filter(row => !remove.has(row.workspace?.configPath.toString()));
    if (startupBot) { windows.splice(windows.findIndex(row => row.id === 39), 1); }
    startupBot = startupRemoved = undefined;
    historyChange.fire();
  };
  const avatar = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="4" fill="#2563eb"/></svg>');
  const history = folders.map((uri,i) => ({uri:uri.toString(),kind:'folder',label:uri.path.split('/').at(-1),lastOpened:1700000000000-i*86400000}));
  window.libraryCategoryUris = [history[2].uri, history[4].uri];
  window.setLibraryCategory = names => {
    window.libraryCategoryUris = [...history.filter(row=>names.includes(row.label)), ...folderBots.filter(row=>names.includes(row.name))].map(row=>row.uri);
    kernelCommand('LibraryProjectCategoryChanged');
  };
  const detected = new Map([[history[0].uri,{projectType:'workflow',version:'1.2.0',projectId:'294b1eec-23fa-42cf-9fd3-2417f71c0570',distribution:'source',entries:[{entryId:'main',name:'Main workflow',type:'workflow',primary:true},{entryId:'chat',name:'Chat',type:'bot',primary:false}],artwork:{entries:[avatar,avatar]},avatarUrl:avatar}],[history[2].uri,{projectType:'bot',distribution:'download',artwork:{entries:[avatar]}}],[history[3].uri,{artwork:{files:['notes.txt','demo.js','README.md']}}]]);
  detected.set(history[1].uri,{projectType:'kanban',distribution:'source',artwork:{cover:{name:window.coverName,mtime:1}}});
  detected.set(history[4].uri,{projectType:'bot',distribution:'release',artwork:{entries:[avatar]},entries:[
    {entryId:'main',name:'Release bot',type:'bot',primary:true},{entryId:'board',name:'Release board',type:'kanban',primary:false}]});
  const savedDownload = detected.get(history[2].uri);
  window.setLibraryUpdate = enabled => {
    const uri = history[2].uri;
    window.storeUpdates = enabled ? new Map([[uri, '1.1.0']]) : undefined;
    detected.set(uri, enabled ? { ...savedDownload, storeImported:true, version:'1.0.0' } : savedDownload);
    window.activateProjects();
  };
  const startEvent = new Emitter();
  let startVisible = false;
  const start = { state:undefined, onDidChange:startEvent.event, setVisible(_id, visible) {
    if (startVisible === visible) return;
    startVisible = visible;
    if (visible) return window.holdStartVisibility ? new Promise(resolve => { window.resumeStartVisibility = resolve; }) : Promise.resolve();
  } };
  const storage = { getExtensionState:(id,global)=>global && JSON.parse(localStorage.getItem(id)) };
  window.activateProjects = () => {
    state.recent=applyRecentMetadata(history,detected);
    localStorage.setItem('studio.studio-workstation',JSON.stringify({[RECENT_PROJECTS_KEY]:state.recent}));
    start.state=state; startEvent.fire();
  };
  window.delayProjects = () => {start.state=undefined; startEvent.fire();};
  window.publishProjectScope = (restoring, owner, paths = ['/projects/account-project']) => {
    start.state = { ...state, workspaceRestoring: restoring, workspaceOwner: owner,
      recent: owner ? paths.map(path => ({ uri: URI.file(path).toString(), kind: 'folder', label: 'Account project', distribution: 'source', lastOpened: 1 })) : [] };
    startEvent.fire();
  };
  window.finishFolderSignIn = () => {
    window.updateAccount({status:'checking'});
    const uri = kernelCommand('GetSignInFolder');
    const owner = 'd'.repeat(64);
    const recent = start.state.recent.filter(row => row.uri === uri);
    kernelCommand('SetLibraryPreviewScope',{key:'f'.repeat(64),owner});
    window.updateAccount({status:'authenticated',hasAccount:true,scopeKey:owner,workspaceOwner:owner});
    kernelCommand('ResumeSignInFolder',owner,uri);
    start.state = {...state,workspaceOwner:owner,workspaceRestoring:false,recent};
    startEvent.fire();
    return uri;
  };
  const windows = [{ id:23, dirty:false, workspace:{id:'folder',uri:folders[0]} },{id:24,dirty:true,workspace:{id:'bot',uri:folders[2]}},{id:25,dirty:false,workspace:{id:'third',uri:folders[3]}}];
  window.setScopedProjectWindow = (id, owner, opened, path = '/projects/account-project', notify = true) => {
    const i = windows.findIndex(row => row.id === id);
    if (i >= 0) { windows.splice(i, 1); }
    const workspace = { id:path, [path.endsWith('.code-workspace') ? 'configPath' : 'uri']:URI.file(path) };
    if (opened) { windows.push({ id, studioWorkspaceOwner: owner, dirty:false, workspace }); }
    if (notify) { changed(); }
  };
  const folderBots = [], removedFolderBots = [];
  window.seedScopedFolderBot = (path, parent) => {
    folderBots.push({uri:URI.file(path).toString(),name:'Scoped Folder Bot',kind:'workspace',managed:true,parentUri:URI.file(parent).toString(),path:parent,projectType:'bot'});
    kernelCommand('LibraryProjectCategoryChanged');
  };
  const edits = new Emitter();
  window.projectReads = { windows:0, history:0, stats:0 };
  window.openRequests = [];
  window.trayAction = (id, action, scope = window.trayState.scope) => window.events['vscode:studioTrayNotificationAction']({}, id, scope, action);
  window.editProject = (id, dirty) => { windows.find(w=>w.id===id).dirty=dirty; edits.fire({windowId:id,dirty}); };
  const native = {onDidChangeWindowDirty:edits.event, getWindows:async()=>{window.projectReads.windows++; if(window.previewScan) await window.previewScan; return windows.map(w=>({...w}));}, focusWindow:async o=>window.actions.push(['focus',o.targetWindowId]),
    focusStudioProjectWindow:async (uri,owner,preferred,entry)=>{
      if(entry?.assistantNotice)window.assistantFocus={uri:uri.toString(),entry};
      const matches = windows.filter(w=>w.studioWorkspaceOwner===owner && (w.workspace.configPath ?? w.workspace.uri)?.toString()===uri.toString());
      const live = matches.find(w=>w.id===preferred) ?? matches[0];
      if (live) window.actions.push(['focus',live.id]);
      return !!live;
    },
    setStudioTrayNotifications:async (notices,scope)=>{ window.trayState={...notices,scope}; },
    finishStudioTrayNotificationAction:async (id,success)=>{ window.trayActionResult={id,success}; },
    showItemInFolder:async path=>window.actions.push(['reveal',path]),
    async showMessageBox({message,detail,buttons}) {
      const dialog = document.createElement('dialog'); dialog.className = 'native-message';
      dialog.append(message, detail ?? ''); document.body.append(dialog);
      const response = await new Promise(resolve => {
        buttons.forEach((label, i) => { const b=document.createElement('button'); b.textContent=label; b.onclick=()=>resolve(i); dialog.append(b); }); dialog.showModal();
      }); dialog.remove(); return {response};
    },
    openWindow:async (entries,opts)=>{
      const openables=entries.map(entry=>{const kind=Object.keys(entry)[0]; return {kind,path:entry[kind].path};});
      window.openRequests.push({openables,forceNewWindow:opts.forceNewWindow,...(opts.studioProjectEntry ? {studioProjectEntry:opts.studioProjectEntry} : {}),
        ...(opts.studioNewProjectWindow ? {studioNewProjectWindow:true} : {}),
        ...(opts.noRecentEntry ? {noRecentEntry:true} : {})});
      window.actions.push(['open',openables[0].kind,opts.forceNewWindow]);
      if (openables[0].path === builtinUri.path) {
        windows.push({ id: 60, workspace: { id: 'builtin', uri: builtinUri } });
        changed();
      }
      if (openables[0].path.startsWith('/profile/Folder Bot ')) {
        windows.push({id:windows.length+100,dirty:false,workspace:{id:openables[0].path,configPath:entries[0].workspaceUri}});
        changed();
      }
    }};
  const dialogs = { pickFolderAndOpen:async opts=>window.actions.push(['pickFolder',opts.forceNewWindow]), pickWorkspaceAndOpen:async opts=>window.actions.push(['pickWorkspace',opts.forceNewWindow]),
    showOpenDialog: async opts=>{ window.actions.push(['pickPaths',opts]); return window.selectedPaths?.map(path=>URI.file(path)); } };
  const opener = {open:async (uri,opts)=>window.actions.push(['external',uri.toString(),opts.openExternal])};
  const files = {readFile:async uri=>{
    if (uri.path === builtinUri.path + '/steamharness.json') return {value:VSBuffer.fromString(JSON.stringify({id:builtin.projectId, name:builtin.name, version:'1.0.0', defaultEntry:'main', distribution:{kind:'release',version:1}}))};
    if (uri.path === builtinUri.path + '/steamharness.release.json') {
      if (window.builtinReleaseMissing) throw new FileOperationError('Missing', FileOperationResult.FILE_NOT_FOUND);
      return {value:VSBuffer.fromString(JSON.stringify({kind:'steamharness.project.release',version:1,projectId:builtin.projectId,projectVersion:'1.0.0',entries:[{entryId:'main'}]}))};
    }
    return {value:decodeBase64(window.coverBytes)};
  }, realpath: async uri => uri.toString() === workstationStorage.toString() ? canonicalWorkstationStorage : undefined, stat: async uri=>{
    window.projectReads.stats++;
    if (uri.path===window.missingPath) throw new FileOperationError('Missing',FileOperationResult.FILE_NOT_FOUND);
    const isFile=uri.path===workspace.path||uri.path===window.droppedPath('notes.txt')||uri.path.endsWith('/'+window.coverName);
    return {isFile,isDirectory:!isFile,size:window.coverBytes.length*3/4};
  } };
  const contextKeys = { createScoped:()=>contextKeys, createKey:()=>({set(){},reset(){},get(){}}), dispose(){} };
  const webviews = { createWebviewOverlay(init) { return new OverlayWebview(init,layout,this,contextKeys,{onDidChangeSizes:Event.None},{onDidColorThemeChange:Event.None}); }, createWebviewElement({title}) {
    const frame = document.createElement('iframe'); frame.title = title; frame.style.cssText = 'width:100%;height:100%;border:0;display:block';
    const messages = new Emitter(); const receive=e=>{if(e.source===frame.contentWindow && e.data.fixtureHost) messages.fire({message:e.data.fixtureHost});};
    let owner=window;
    return { onMessage:messages.event, onFatalError:Event.None, onDidFocus:Event.None, onDidBlur:Event.None, onDidClickLink:Event.None,
      onMissingCsp:Event.None, onDidWheel:Event.None, onDidScroll:Event.None, onDidUpdateState:Event.None,
      intrinsicContentSize:observableValue('fixture',undefined), setContextKeyService(){}, hideFind(){},
      mountTo:parent=>{owner=parent.ownerDocument.defaultView;owner.addEventListener('message',receive);parent.append(frame);}, setHtml:html=>{window.actions.push(['setHtml',title]);frame.srcdoc=html;},
      async postMessage(msg){frame.contentWindow.postMessage(msg,window.origin);return true;}, focus:()=>frame.focus(), dispose:()=>{owner.removeEventListener('message',receive);messages.dispose();frame.remove();} };
  } };
  const webviewViews = new WebviewViewService();
  webviewViews.register('studio.launchpadBotChat', { async resolve({webview}) {
    const id = JSON.parse(webview.state).conversationId ?? crypto.randomUUID();
    webview.setHtml('<textarea aria-label="Chat"></textarea><script>let id='+JSON.stringify(id)+';const ready=flushed=>parent.postMessage({fixtureHost:{type:"workflow-bot-chat",id,flushed}}, "*");ready();onmessage=({data})=>{if(data.botChat){if(data.botChat.action==="open")id=data.botChat.id;if(data.botChat.action==="new" && parent.newFolderChat)id=parent.newFolderChat();ready(data.botChat.requestId)}};</script>');
  } });
  webviewViews.register('studio.launchpadStore', { async resolve({webview}) {
    if (!window.hasAccountService) throw new Error('The offline fixture has no Store service');
    if (window.storeFailure) throw new Error('Store fixture unavailable');
    const ready = window.pauseStoreReady ? '' : '<script>window.parent.postMessage({fixtureHost:{type:"store-ready"}}, "*");</script>';
    webview.setHtml('<h1>' + (zh ? 'SteamHarness 商店' : 'SteamHarness Store') + '</h1><input aria-label="' + (zh ? '搜索项目' : 'Search projects') + '">' + ready);
  } });
  const settingsResolver = webviewViews.register('studio.launchpadSettings', { async resolve({webview}) {
    if (window.settingsError) throw new Error('Settings fixture failure');
    if (window.pauseSettings) await new Promise(resolve => { window.resumeSettings = resolve; });
    const ready = webview.onMessage(({message}) => {
      if (message?.type !== 'ready') return;
      const { name:displayName, email, avatarUrl, status, hasAccount } = account;
      void webview.postMessage({type:'settings',state:window.settingsSnapshot});
      void webview.postMessage({type:'account',state:{status,serverUrl,user:hasAccount?{displayName,email,avatarUrl,userId:'fixture'}:undefined}});
      void webview.postMessage({type:'settings-navigate',state:window.settingsDestination});
    });
    webview.onDidDispose(() => ready.dispose());
    webview.setHtml(window.settingsHtml);
  } });
  const changed = () => window.events['vscode:studioProjectWindowsChanged']();
  window.startLaunchpad = () => {
    root.classList.add('studio-launchpad-window');
    const noticeStorage = window.homeStorage ?? new InMemoryStorageService();
    if (window.testHome && !window.homeStorage) {
      window.homeStorage = noticeStorage;
      noticeStorage.store(IS_NEW_KEY, true, StorageScope.PROFILE, StorageTarget.MACHINE);
    }
    if (window.testLibraryPreview) {
      const owner = window.hasAccountService ? 'a'.repeat(64) : 'local';
      window.previewHint = { key:'c'.repeat(64), owner };
      if(window.hasAccountService) account={...account,status:'checking',workspaceOwner:owner};
      window.previewScan = new Promise(resolve => { window.releasePreviewScan = resolve; });
      const snapshot = new StudioLibrarySnapshot(noticeStorage);
      if (window.testReload) {
        const parent = { uri:'file:///projects/source', kind:'folder', name:'Source', path:'/projects/source', distribution:'source', projectType:'bot', artwork:{} };
        const other = { uri:'file:///projects/second', kind:'folder', name:'Second', path:'/projects/second', artwork:{} };
        const id = '256e0699-d871-42f9-a864-ab0075f2c404';
        const config = URI.joinPath(userHome,'.steamharness','accounts',owner,'folder-bots',id+'.code-workspace');
        const instance = { uri:config.toString(), kind:'workspace', managed:true, parentUri:parent.uri, name:'Source · Assistant', path:parent.path, projectType:'bot' };
        folderBots.push(instance);
        const ordinary = { uri:startupOrdinary.toString(), kind:'workspace', name:'Ordinary', path:startupOrdinary.fsPath };
        const staleId = 'b488125a-b8f6-478c-9cbd-c0f37d26a549';
        const missing = URI.joinPath(userHome,'.steamharness','accounts',owner,'folder-bots',staleId+'.code-workspace');
        const stale = { uri:missing.toString(), kind:'workspace', name:staleId };
        snapshot.write(window.previewHint, [instance, parent, stale, other, ordinary], [builtin]);
        const appearance = snapshot.readAppearance(window.previewHint, 'en');
        appearance.remoteRows = [{name:'Remote bot',entryTypes:['bot']}];
        snapshot.writeAppearance(window.previewHint, 'en', appearance);
        window.remoteCards = [{uri:'https://studio.example.test/remote-projects/'+id,path:'https://studio.example.test/remote-projects/'+id,kind:'folder',remote:true,projectType:'bot',entryTypes:['bot'],name:'Remote bot'}];
        window.remoteScan = new Promise(resolve=>{window.releaseRemoteScan=resolve;});
        window.instanceScan = new Promise(resolve=>{window.releaseInstanceScan=resolve;});
        window.publishReloadHistory = () => {
          const history = [{uri:instance.uri,kind:'workspace',label:id,managed:true,lastOpened:1785000000000}, {...parent,label:parent.name,lastOpened:1}, {...stale,label:staleId}, {...other,label:other.name}, {...ordinary,label:ordinary.name}];
          window.setScopedProjectWindow(77,owner,true,config.fsPath,false);
          window.updateAccount({status:'checking',scopeKey:owner,workspaceOwner:owner});
          start.state = {...state,workspaceOwner:owner,workspaceRestoring:false,recent:history};
          startEvent.fire(); window.resumeStartVisibility(); window.resumeHistory();
        };
      } else {
        const rows = ['account-project','removed','switch'].map(name => ({ uri:URI.file('/projects/'+name).toString(), path:'/projects/'+name,
          name:'Cached '+name, kind:'folder', distribution:'source', projectType:'bot', windowId:42, dirty:true }));
        const id = '2620ce6f-f012-46fc-9326-2cf1bf9eb5d0'; rows[0].projectId = id;
        snapshot.write(window.previewHint,rows,[{...rows[0],uri:'file:///builtin/multi',name:'Multi-entry',distribution:'release',entryTypes:['bot','workflow']}]);
        if (window.hasAccountService) {
          const language = window._VSCODE_NLS_LANGUAGE;
          window.previewAvatar = chatAvatar;
          window.previewHint.avatar = {name:'M', avatarUrl:chatAvatar};
          const appearance = snapshot.readAppearance(window.previewHint, language);
          appearance.categoryLabel = zh ? '已关联项目' : 'Linked projects';
          snapshot.updateListings(window.previewHint,language,appearance,{[id]:{name:'Cached Store title',avatarUrl:chatAvatar,accentColor:'#123456'}},[id]);
        }
      }
      window.readLibraryCache = () => snapshot.read(window.previewHint);
      window.changePreview = next => kernelCommand('SetLibraryPreviewScope',next);
    }
    const launchpadNotifications = new NotificationService(noticeStorage), projectNotifications = new NotificationService(noticeStorage);
    const notices = new StudioNotificationInbox(noticeStorage, commands);
    projectNotifications.notify({severity:Severity.Error,message:'Transient editor error'});
    const contextView = new ContextViewService(layout);
    const menus = new ContextMenuService({publicLog2(){}},{error:e=>{throw e;}},contextView,{lookupKeybinding:()=>undefined},{},contextKeys);
    const hoverConfiguration = {getValue:key=>key==='workbench.hover.delay'?40:undefined};
    const hoverKeybindings = {lookupKeybinding:()=>undefined,softDispatch:()=>({kind:0})};
    const accessibility = {isScreenReaderOptimized:()=>false};
    const hover = new HoverService({createInstance:(Widget,options)=>new Widget(options,hoverKeybindings,hoverConfiguration,{},accessibility)},
      hoverConfiguration,menus,hoverKeybindings,layout,accessibility);
    const quickConfig = {onDidChangeConfiguration:Event.None, getValue:key=>key==='workbench.quickOpen.closeOnFocusLost' ? true : hoverConfiguration.getValue(key)};
    const quickKeys = new ContextKeyService(quickConfig);
    const keybindings = {...hoverKeybindings, mightProducePrintableCharacter:()=>false};
    const theme = new TestThemeService();
    const lists = new ListService();
    const services = new ServiceCollection(
      [IConfigurationService,quickConfig], [IContextKeyService,quickKeys], [IContextMenuService,menus], [IContextViewService,contextView],
      [ILayoutService,layout], [IListService,lists], [IThemeService,theme], [IStorageService,noticeStorage], [IHoverService,hover],
      [IKeybindingService,keybindings], [IAccessibilityService,accessibility],
    );
    const instantiation = new InstantiationService(services, true);
    const quickInput = new QuickInputService(quickConfig,instantiation,keybindings,quickKeys,theme,layout);
    services.set(IQuickInputService, quickInput);
    const menuCommands = { async executeCommand(id, ...args) {
      const command = CommandsRegistry.getCommand(id);
      return command ? instantiation.invokeFunction(command.handler, ...args) : commands.executeCommand(id, ...args);
    } };
    const menuService = new MenuService(menuCommands, keybindings, noticeStorage);
    services.set(IMenuService, menuService);
    services.set(ICommandService, menuCommands);
    services.set(IActionViewItemService, { lookUp:()=>undefined, onDidChange:Event.None });
    services.set(ITelemetryService, { publicLog2(){} });
    services.set(IEditorGroupsService, { partOptions:{showTabs:'multiple'}, onDidChangeEditorPartOptions:Event.None });
    quickKeys.createKey('isWorkspaceTrusted', true);
    const projectContext = Object.fromEntries(['projectAvailable','projectReleaseAvailable','projectUploadAvailable','platformAvailable']
      .map(key => [key, quickKeys.createKey('studio.'+key, false)]));
    const projectLabels = Object.entries(window.projectCommandLabels).map(([id, title]) => MenuRegistry.addCommand({ id, title }));
    let projectCenter;
    window.showProjectTitlebar = () => {
      root.querySelector('.studio-launchpad').hidden = true;
      root.classList.remove('studio-launchpad-window');
      const header = root.querySelector('.titlebar-container');
      projectCenter = instantiation.createInstance(CommandCenterControl, {
        workspaceName:'Project 8', value:'Project 8', onDidChange:Event.None,
        getCommandCenterLabel:()=> 'Project 8', getTitleDecorations:()=>({}), isCustomTitleFormat:()=>false,
      }, undefined);
      header.insertBefore(projectCenter.element, header.querySelector('.titlebar-right'));
    };
    window.setProjectActions = ({ run = true, release = false, upload = false, platform = false } = {}) => {
      projectContext.projectAvailable.set(run); projectContext.projectReleaseAvailable.set(release);
      projectContext.projectUploadAvailable.set(upload); projectContext.platformAvailable.set(platform);
      return menuService.getMenuActions(MenuId.CommandCenterCenter, quickKeys).flatMap(([,actions]) => actions.map(action => action.id));
    };
    // The fixture has no workbench keybinding dispatcher. Invoke the actual Quick Input actions.
    const dispatchQuickInputKey = event => {
      const id = event.key === 'Escape' ? 'quickInput.hide' : event.key === 'Enter' ? 'quickInput.accept' : undefined;
      if (id && !event.defaultPrevented && !event.isComposing && event.target.closest('.quick-input-widget')) {
        event.preventDefault();
        instantiation.invokeFunction(CommandsRegistry.getCommand(id).handler);
      }
    };
    root.addEventListener('keydown', dispatchQuickInputKey);
    const auxiliaryWindows = { async open(options) {
      window.actions.push(['auxiliaryWindow', options]);
      const popup = window.open('about:blank', '_blank', 'popup,width=1100,height=760');
      popup.vscodeWindowId = 42;
      const unload = new Emitter();
      popup.addEventListener('pagehide', () => unload.fire(), { once:true });
      return { window: popup, container: popup.document.body, onUnload: unload.event,
        dispose() { unload.dispose(); popup.close(); } };
    } };
    const trust = {onDidChangeTrustedFolders:Event.None,onDidChangeTrust:Event.None};
    const controller = new StudioLaunchpad(notices,start,native,{userHome},{getRecentlyOpened:async()=>{
      window.projectReads.history++;
      if (window.delayHistory) {
        window.delayHistory=false;
        await new Promise(resolve=>window.resumeHistory=()=>{delete window.resumeHistory;resolve();});
      }
      return recent;
    },onDidChangeRecentlyOpened:historyChange.event,addRecentlyOpened:async entries=>{
      const paths=new Set(entries.map(row=>row.folderUri.path)); window.actions.push(['import',...paths]);
      recent.workspaces=[...entries,...recent.workspaces.filter(row=>!paths.has((row.folderUri??row.workspace.configPath).path))]; historyChange.fire();
    },removeRecentlyOpened:async ([uri])=>{
      window.actions.push(['forget',uri.path]); recent.workspaces=recent.workspaces.filter(row=>(row.folderUri??row.workspace.configPath).path!==uri.path); historyChange.fire();
    }},layout,commands,dialogs,{error:e=>{if(window.builtinErrors && /built-in project release|内置项目的发行文件/.test(e.message)) window.builtinErrors.push(e.message); else throw e;}},opener,{ webviews, views:webviewViews },contextKeys,trust,files,storage,{get windowControls(){
      const controls=side=>root.querySelector('.titlebar-'+side+' .window-controls-container');
      return {left:controls('left'),right:controls('right')};
    }},menus,hover,{writeText:async text=>window.actions.push(['copy',text])},
    {profiles: [{ globalStorageHome: profileStorage.with({ scheme: 'vscode-userdata' }) }]}, noticeStorage, {}, undefined, quickInput, {createInstance:()=>({ready:Promise.resolve(),setVisible(){},layout(){},dispose(){}})}, auxiliaryWindows);
    window.addSearchProject=()=>{
      window.testSearch=[{id:crypto.randomUUID(),title:zh?'开发计划':'Development plan',updatedAt:Date.now()-90000},
        {id:crypto.randomUUID(),title:zh?'每周报告':'Weekly report',updatedAt:Date.now()-300000}];
      kernelCommand('AddToWorkbench',null,history[4].uri,true);
    };
    window.clearHistory=()=>{recent.workspaces=[];historyChange.fire();};
    window.refreshInbox=()=>CommandsRegistry.getCommand('studio.internalLaunchpadInboxChanged').handler(undefined,true);
    window.refreshSocial=()=>window.events['vscode:studioSocialChanged']({});
    window.closeProject=id=>{ if (id===undefined) windows.length=0; else windows.splice(windows.findIndex(w=>w.id===id),1); changed(); };
    window.duplicateProject=(id,newId)=>{ windows.push({...windows.find(w=>w.id===id),id:newId,dirty:true}); changed(); };
    window.showHome=()=>CommandsRegistry.getCommand('studio.internalShowLaunchpad').handler();
    window.openInbox=()=>CommandsRegistry.getCommand('studio.internalOpenLaunchpadInbox').handler();
    window.stopLaunchpad=()=>{
      root.removeEventListener('keydown', dispatchQuickInputKey);
      projectCenter?.dispose();projectCenter?.element.remove();projectLabels.forEach(label=>label.dispose());menuService.dispose();
      controller.dispose();quickInput.dispose();root.querySelector('.quick-input-widget')?.remove();
      instantiation.dispose();lists.dispose();quickKeys.dispose();hover.dispose();menus.dispose();contextView.dispose();notices.dispose();
      for (const notifications of [launchpadNotifications,projectNotifications]) {
        for (const item of [...notifications.model.notifications]) item.close();
        notifications.dispose();
      }
      if (!window.homeStorage) noticeStorage.dispose();
    };
    window.cleanup=()=>{ window.stopLaunchpad(); window.homeStorage?.dispose(); settingsResolver.dispose(); webviewViews.dispose(); sashes.forEach(sash=>sash.dispose()); commandEvent.dispose(); startEvent.dispose(); edits.dispose(); historyChange.dispose(); layoutChange.dispose(); window.removeEventListener('resize',resize); };
  };
` }, tsconfig: `${kernel}/src/tsconfig.json`, bundle: true, write: false, outdir: 'out', target: 'es2022',
  loader: { '.svg':'dataurl', '.ttf':'dataurl', '.png':'dataurl' } });
const js = bundle.outputFiles.find(file=>file.path.endsWith('.js')).text;
const css = bundle.outputFiles.find(file=>file.path.endsWith('.css')).text;
const settingsBundle = await build({ entryPoints:[fileURLToPath(new URL('../extensions/studio-workstation/webview/account.ts',import.meta.url))],
  bundle:true, write:false, outdir:'out', target:'es2022', loader:{'.svg':'dataurl'},
  plugins:[{name:'fixture-model-icons', setup(builder) {
    builder.onResolve({filter:/^\$\{model:[a-z]+\}$/}, ({path}) => ({
      path:fileURLToPath(new URL(`../../shared/model-icons/resources/model-icons/${path.slice('${model:'.length,-1)}.svg`,import.meta.url)),
    }));
  }}] });
const settingsJs = settingsBundle.outputFiles.find(file=>file.path.endsWith('.js')).text;
const settingsCss = settingsBundle.outputFiles.find(file=>file.path.endsWith('.css')).text;
const chinese = JSON.parse(await readFile(new URL('../extensions/studio-workstation/l10n/bundle.l10n.zh-cn.json',import.meta.url),'utf8'));
const projectCommandLabels = Object.fromEntries(await Promise.all(['en','zh-cn'].map(async language => {
  const nls = JSON.parse(await readFile(new URL(`../extensions/studio-workstation/package.nls${language === 'en' ? '' : '.zh-cn'}.json`,import.meta.url),'utf8'));
  return [language,Object.fromEntries(['openProject','openProjectRelease','uploadProject'].map(id=>['studio.'+id,nls['command.'+id]]))];
})));
const proof = new URL('../.studio/launchpad-ui/', import.meta.url);
await mkdir(proof, {recursive:true});
const hostFocusCss = '.monaco-workbench [tabindex=\"-1\"]:focus, .monaco-workbench button:focus { outline: 2px solid #007acc; outline-offset: -1px; }';
const codicons = new URL('../node_modules/@vscode/codicons/dist/', import.meta.url);
const iconCss = (await readFile(new URL('codicon.css',codicons),'utf8')).replace(/url\([^)]+\)/,`url(data:font/ttf;base64,${(await readFile(new URL('codicon.ttf',codicons))).toString('base64')})`);
function workbenchConfig({ isStudioLaunchpad, language, light, reduceMotion, cached = true, highContrast = false }) {
  return {
    windowId: 1, isStudioLaunchpad, nls: { language, messages: [] }, studioLaunchpadReduceMotion: reduceMotion, appRoot: '/studio',
    autoDetectHighContrast: true, autoDetectColorScheme: true, colorScheme: { dark: !light, highContrast },
    partsSplash: cached ? {
      baseTheme: light ? 'vs' : 'vs-dark',
      colorInfo: { background: light ? '#fafafa' : '#191b1e', foreground: light ? '#202020' : '#eeeeee',
        editorBackground: '#191b1e', titleBarBackground: '#292929', activityBarBackground: '#292929', statusBarNoFolderBackground: '#292929' },
      layoutInfo: { modernUI: true, sideBarSide: 'left', titleBarHeight: 44, statusBarHeight: 22, activityBarWidth: 48, sideBarWidth: 0, auxiliaryBarWidth: 0 },
    } : undefined,
  };
}

function installBootstrapFixture(config) {
  window._VSCODE_USE_RELATIVE_IMPORTS = true;
  window.startupIpc = [];
  window.vscode = {
    ...window.vscode,
    process: { platform: 'darwin', env: { VSCODE_DEV: '1' } },
    context: { resolveConfiguration: async () => config },
    ipcRenderer: { ...window.vscode?.ipcRenderer, send(channel) { window.startupIpc.push(channel); } },
  };
}

async function routeBootstrap(page) {
  await page.route(`${workbenchPath}/workbench.js`, route => route.fulfill({ contentType: 'text/javascript', body: bootstrap.outputFiles[0].text }));
}

async function startWorkbench(page, options, loadWorkbench) {
  await routeBootstrap(page);
  await page.route(workbenchMain, async route => {
    await loadWorkbench;
    return route.fulfill({ contentType: 'text/javascript', body: `export async function main(config) {
      if (config.isStudioLaunchpad) { window.delayHistory = true; window.startLaunchpad(); }
    }` });
  });
  await page.evaluate(installBootstrapFixture, workbenchConfig(options));
  await page.addScriptTag({ type: 'module', url: `${workbenchPath}/workbench.js` });
}

async function checkDesktopBundle(browser, failure) {
  const page = await browser.newPage();
  const key = 'a'.repeat(64);
  const bundleRoot = `${origin}/out/studio-desktop/${key}`;
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.addInitScript(({ config, key, origin }) => {
      // Chromium has no Electron vscode-file protocol handler. Map just the fixture app root.
      window.URL = class extends URL {
        constructor(url, base) { super(String(url).replace('vscode-file://vscode-app/C:/studio/', origin + '/'), base); }
      };
      window.modules = [];
      window.vscode = {
        process: { platform: 'win32', env: { VSCODE_DEV: '1', STEAMHARNESS_STUDIO_DEV_WORKBENCH: key } },
        context: { resolveConfiguration: async () => config }, ipcRenderer: { send() {} },
      };
      document.addEventListener('securitypolicyviolation', event => window.modules.push(event.violatedDirective));
    }, { config: { ...workbenchConfig({ isStudioLaunchpad: true, language: 'zh-cn', light: true }),
      appRoot: 'C:/studio', cssModules: ['vs/workbench/source.css'] }, key, origin });
    const html = await readFile(new URL('../upstream/vscode/src/vs/code/electron-browser/workbench/workbench-dev.html', import.meta.url), 'utf8');
    await page.route(`${workbenchPath}/workbench-dev.html`, route => route.fulfill({ contentType: 'text/html', body: html }));
    await routeBootstrap(page);
    const entry = label => `window.modules.push('${label}'); export function main() {
      window.atStartup = getComputedStyle(document.body).getPropertyValue('--bundle-loaded');
      document.getElementById('studio-launchpad-splash').remove();
    }`;
    await page.route(`${bundleRoot}/workbench.css`, route => failure === 'styles' ? route.abort()
      : route.fulfill({ contentType: 'text/css', body: 'body{--bundle-loaded:yes}' }));
    await page.route(`${bundleRoot}/workbench.js`, route => failure === 'script' ? route.abort()
      : route.fulfill({ contentType: 'text/javascript', body: entry('bundle') }));
    await page.route(workbenchMain, route => route.fulfill({ contentType: 'text/javascript', body: "import './source.css';" + entry('source') }));
    await page.route(`${origin}/out/vs/workbench/source.css`, route => route.fulfill({ contentType: 'text/css', body: 'body{--source-loaded:yes}' }));
    await page.goto(`${workbenchPath}/workbench-dev.html`);
    await page.waitForFunction(() => window.atStartup !== undefined, undefined, { timeout: 10_000 });
    assert.deepEqual(await page.evaluate(() => window.modules), [failure ? 'source' : 'bundle']);
    assert.equal(await page.evaluate(() => window.atStartup), failure ? '' : 'yes');
    if (failure) await page.waitForFunction(() => getComputedStyle(document.body).getPropertyValue('--source-loaded') === 'yes');
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

async function checkStartupRecovery(browser, cause, language) {
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  try {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      window.cspViolations = [];
      document.addEventListener('securitypolicyviolation', event => window.cspViolations.push(event.violatedDirective));
    });
    const slow = cause === 'slow' || cause === 'late-failure';
    await page.addInitScript(installBootstrapFixture, workbenchConfig({
      isStudioLaunchpad: true, language, light: true, reduceMotion: false, highContrast: slow,
    }));
    if (slow) await page.clock.install();
    const html = await readFile(new URL('../upstream/vscode/src/vs/code/electron-browser/workbench/workbench.html', import.meta.url), 'utf8');
    await page.route(`${workbenchPath}/workbench.html`, route => route.fulfill({ contentType: 'text/html', body: html }));
    await page.route(`${origin}/out/vs/workbench/workbench.desktop.main.css`, route => route.fulfill({ contentType: 'text/css', body: '' }));
    await routeBootstrap(page);
    await page.route(workbenchMain, route => cause === 'import' ? route.abort() : route.fulfill({ contentType: 'text/javascript', body: `
      export async function main() {
        ${slow ? 'await new Promise(resolve => { window.finishStartup = resolve; });' : ''}
        ${cause === 'slow' ? "document.getElementById('studio-launchpad-splash').remove();" : `
          const workbench = document.createElement('div'); workbench.className = 'monaco-workbench studio-launchpad-window';
          document.body.append(workbench);
          throw new Error('workbench initialization failed');`}
      }` }));
    await page.goto(`${workbenchPath}/workbench.html`);
    await page.waitForFunction(() => window.startupIpc.includes('vscode:studioLaunchpadPainted'));
    const splash = page.locator('#studio-launchpad-splash');
    await splash.locator('img').evaluate(img => img.decode());
    if (slow) {
      assert.equal(await splash.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(255, 255, 255)', 'stale cache is ignored for a high contrast switch');
      assert.equal(await splash.locator('.studio-splash-progress').evaluate(el => getComputedStyle(el, '::after').animationName),
        'studio-splash-progress', 'explicit Studio motion setting overrides the OS preference');
      await page.waitForFunction(() => typeof window.finishStartup === 'function');
      await page.clock.fastForward(30000);
    }
    const retry = splash.getByRole('button', { name: language === 'zh-cn' ? '重试' : 'Retry' });
    await retry.waitFor();
    if (slow) {
      assert.equal(await splash.getByRole('status').textContent(), language === 'zh-cn' ? '启动台仍在加载，请稍候…' : 'Launchpad is still loading. Please wait…');
      assert.equal(await splash.locator('.studio-splash-progress').isVisible(), true);
      assert.equal(await retry.evaluate(el => el === document.activeElement), false);
      await page.keyboard.press('Enter');
      assert.deepEqual(await page.evaluate(() => window.startupIpc), ['vscode:studioLaunchpadPainted']);
      await page.evaluate(() => window.finishStartup());
      if (cause === 'slow') {
        await splash.waitFor({ state: 'detached' });
        assert.deepEqual(errors, []);
        assert.deepEqual(await page.evaluate(() => window.cspViolations), []);
        return;
      }
    }
    assert.equal(await splash.getByRole('alert').textContent(), language === 'zh-cn' ? '无法打开启动台' : 'Could not open Launchpad');
    assert.equal(await splash.locator('.studio-splash-progress').isVisible(), false);
    assert.equal(await page.locator('.monaco-workbench:not([inert]), #monaco-parts-splash').count(), 0);
    assert.equal(await retry.evaluate(el => el === document.activeElement), true);
    await retry.press('Enter');
    assert.deepEqual(await page.evaluate(() => window.startupIpc), ['vscode:studioLaunchpadPainted', 'vscode:reloadWindow']);
    assert.deepEqual(await page.evaluate(() => window.cspViolations), []);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

// Sample each editor sash away from the intersection, including its actual pointer target.
const sashPoints = [[400,160], [160,365]];
async function checkEditorSashes(page, visible) {
  const rendered = await page.locator('.sash-container > .monaco-sash').evaluateAll(sashes => sashes.map(s => s.getClientRects().length > 0));
  const hits = await page.evaluate(points => points.map(([x,y]) => !!document.elementFromPoint(x,y)?.closest('.monaco-sash')), sashPoints);
  assert.deepEqual({ rendered, hits }, { rendered:[visible,visible], hits:[visible,visible] }, 'both editor sashes must belong only to the project window');
  assert.ok(await page.locator('.titlebar-drag-region').evaluate(region => {
    const {left, top, width, height} = region.getBoundingClientRect();
    const y = top + height / 2;
    for (let x = left + 12; x < left + width - 24; x += 24) {
      if (document.elementFromPoint(x,y) === region && document.elementFromPoint(x+16,y) === region) return true;
    }
    return false;
  }), 'the native titlebar still has reachable drag space outside its action buttons');
}
async function checkLaunchpadChrome(page, language) {
  const home=page.locator('.studio-launchpad'), collaboration=home.locator('#lp-tab-profile');
  assert.equal(await collaboration.textContent(), language==='zh-cn'?'协作':'Collaboration');
  assert.equal(await collaboration.locator('.codicon-comment-discussion').count(),1,'Collaboration uses the discussion icon');
  assert.equal(await collaboration.locator('.codicon-account').count(),0,'Collaboration no longer uses the account icon');
  assert.equal(await home.locator('.lp-titlebar .lp-status-open').count(),0,'the fixed Open project header action is removed');
  assert.equal(await home.locator('.lp-titlebar').getByText(language==='zh-cn'?'打开项目…':'Open project…',{exact:true}).count(),0);
}

async function checkWindowControlLayout(page) {
  const bar = page.locator('.lp-titlebar');
  const controls = page.locator('.window-controls-container');
  const frame = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.equal((await controls.boundingBox()).width, page.viewportSize().width);
  assert.ok(await bar.evaluate(el => el.querySelector('.lp-brand').getBoundingClientRect().right <=
    el.querySelector('.lp-current-page').getBoundingClientRect().left), 'unstyled controls must not collapse the brand and page into each other');
  // Neither loading the stylesheet nor changing the overlay width dispatches a workbench layout event.
  for (const width of [138, 115]) {
    await controls.evaluate((el, width) => { el.style.width = width + 'px'; }, width);
    await frame();
    const native = await controls.boundingBox(), title = await bar.boundingBox();
    assert.equal(title.x + title.width, native.x, 'controls must reserve their actual width without a window resize');
  }
  await bar.locator('.lp-command-center').click({ trial:true });
  await bar.locator('#lp-tab-notifications').click({ trial:true });
  const nativeBar = page.locator('.part.titlebar');
  await nativeBar.evaluate(el => { el.style.display = 'none'; });
  await frame();
  assert.equal((await bar.boundingBox()).width, page.viewportSize().width, 'a hidden native titlebar must clear the inset');
  await nativeBar.evaluate(el => { el.style.display = ''; });
  await frame();
  assert.equal((await bar.boundingBox()).width, (await controls.boundingBox()).x);
  await page.evaluate(() => window.placeWindowControls('left'));
  // Native macOS traffic lights have no DOM box to resize when fullscreen changes.
  await controls.evaluate(el => { el.style.display = 'none'; });
  await frame();
  assert.equal((await bar.boundingBox()).x, 76);
  await page.evaluate(() => window.setWorkbenchFullscreen(true));
  assert.equal((await bar.boundingBox()).x, 0, 'fullscreen reclaims the space without another layout');
  await page.evaluate(() => window.setWorkbenchFullscreen(false));
  assert.equal((await bar.boundingBox()).x, 76, 'leaving fullscreen restores the traffic light inset');
  await controls.evaluate(el => { el.style.display = ''; });
}

async function checkProjectDrop(page, language, hasAccountService) {
  const home=page.locator('.studio-launchpad'), title=home.locator('.lp-library-heading h1'), hint=page.locator('.lp-project-drop');
  const warning=page.locator('.lp-dialog');
  const count=await page.evaluate(()=>window.openRequests.length);
  const fileTransfer=names=>page.evaluateHandle(names=>{
    const transfer=new DataTransfer();
    for (const name of names) transfer.items.add(new File([],name));
    return transfer;
  },names);
  const dataTransfer=await fileTransfer(['拖入 project']);
  await home.dispatchEvent('dragenter',{dataTransfer});
  await home.dispatchEvent('dragover',{dataTransfer});
  assert.ok(await hint.isVisible());
  assert.equal(await hint.textContent(),language==='zh-cn'?'松开以导入项目文件夹':'Drop folders to import projects');
  assert.ok((await hint.boundingBox()).y >= (await home.locator('.lp-titlebar').boundingBox()).height,'drop hint clears native controls');
  assert.equal(await hint.evaluate(el=>getComputedStyle(el).pointerEvents),'none');
  await title.dispatchEvent('dragenter',{dataTransfer});
  await home.dispatchEvent('dragleave',{dataTransfer});
  assert.ok(await hint.isVisible(),'crossing launchpad children does not clear the drop target');
  await title.dispatchEvent('dragleave',{dataTransfer});
  assert.equal(await hint.isVisible(),false,'leaving without dropping cancels the hint');
  assert.equal(await page.evaluate(()=>window.openRequests.length),count);

  await title.dispatchEvent('dragenter',{dataTransfer});
  await title.dispatchEvent('dragover',{dataTransfer});
  await title.dispatchEvent('drop',{dataTransfer});
  await home.locator('.lp-current-project',{hasText:'拖入 project'}).waitFor();
  await browseImportedFolder(page, language, hasAccountService, '拖入 project');
  assert.equal(await hint.isVisible(),false);
  assert.ok(await home.isVisible(),'importing a dropped folder leaves the launchpad resident');

  if (await home.locator('.lp-sidebar').isHidden()) await home.locator('.lp-window-controls .lp-tool').click();
  await home.locator('#lp-tab-community').click();
  const batch=await fileTransfer(['Batch A','notes.txt','Batch B','Batch A']); await home.dispatchEvent('drop',{dataTransfer:batch});
  await home.locator('.lp-current-project',{hasText:'Batch A'}).waitFor();
  await browseImportedFolder(page, language, hasAccountService, 'Batch A');
  assert.equal(await home.getAttribute('data-page'),'workbench');
  for (const name of ['Batch A','Batch B']) assert.equal(await home.locator('.lp-chat-tree .lp-index-row',{hasText:name}).count(),1);
  const dropRoot = process.platform === 'win32' ? '/c:/projects/' : '/projects/';
  assert.deepEqual(await page.evaluate(()=>window.actions.filter(([id])=>id==='import').at(-1)),['import',dropRoot+'Batch A',dropRoot+'Batch B']);
  for (const name of ['Batch B', 'Batch A']) {
    if (await home.locator('.lp-sidebar').isHidden()) await home.locator('.lp-window-controls .lp-tool').click();
    await home.locator('.lp-chat-tree .lp-index-row',{hasText:name}).click();
    await home.locator('.lp-current-project',{hasText:name}).waitFor();
    if (name === 'Batch B') await browseImportedFolder(page, language, hasAccountService, name);
    else assert.ok(await warning.isHidden(), 'returning to the first folder does not prompt again');
  }

  const link=await page.evaluateHandle(()=>{const transfer=new DataTransfer(); transfer.setData('text/uri-list','file:///projects/untrusted-link'); return transfer;});
  await home.dispatchEvent('dragover',{dataTransfer:link});
  assert.equal(await hint.isVisible(),false,'links cannot activate folder import');
  await home.dispatchEvent('drop',{dataTransfer:link});
  const file=await fileTransfer(['notes.txt']);
  await home.dispatchEvent('drop',{dataTransfer:file});
  await warning.waitFor();
  assert.ok((await warning.textContent()).includes(language==='zh-cn'?'没有可导入的项目文件夹':'No project folders could be imported'));
  await warning.locator('.lp-primary').click();
  assert.equal(await page.evaluate(()=>window.openRequests.length),count,'dropping folders, links or regular files never opens an editor');
  await page.evaluate(()=>{window.selectedPaths=['/projects/From picker'];});
  await home.press('Control+o');
  await home.getByRole('button',{name:language==='zh-cn'?'打开文件夹…':'Open folder…',exact:true}).click();
  await home.locator('.lp-current-project',{hasText:'From picker'}).waitFor();
  await browseImportedFolder(page, language, hasAccountService, 'From picker');
  assert.equal(await home.getAttribute('data-page'),'workbench');
  assert.equal(await page.evaluate(()=>window.openRequests.length),count);
  await page.evaluate(()=>{window.selectedPaths=undefined;});
}

async function checkProjectStatusGuide(page, language) {
  const zh = language === 'zh-cn';
  await page.locator('.lp-library-name .lp-tool').click();
  const heading = page.locator('#lp-page-library .lp-rail-heading');
  const help = heading.getByRole('button', { name: zh ? '项目状态说明' : 'Project status guide' });
  const guide = page.locator('.monaco-hover .lp-status-guide');
  await help.hover();
  await guide.waitFor();
  assert.deepEqual(await guide.locator('strong').allTextContents(), zh
    ? ['蓝点：项目已打开', '绿点：任务正在运行', '橙点：已加入对话的 Bot']
    : ['Blue: project is open', 'Green: a task is running', 'Orange: Bot linked to chat']);
  assert.equal(await guide.evaluate(node => getComputedStyle(node).userSelect), 'text');
  await guide.hover();
  await page.mouse.move(0, 0);
  await guide.waitFor({ state: 'hidden' });
  await help.press('Enter');
  await guide.waitFor();
  await page.keyboard.press('Escape');
  await guide.waitFor({ state: 'hidden' });
  await page.locator('.lp-library-name .lp-tool').click();
  const viewport = page.viewportSize();
  await page.setViewportSize({ ...viewport, width: 680 });
  assert.equal(await help.isVisible(), false, 'do not show the legend when the project index is hidden');
  await page.setViewportSize(viewport);
}

async function showLibraryIndex(page) {
  if (await page.locator('.lp-library-index').isHidden()) await page.locator('.lp-library-name .lp-tool, .lp-index-host .lp-tool').click();
}

async function checkIndexPinOverlay(page, row) {
  const pin = row.locator('..').locator('.lp-index-pin');
  const away = page.locator('#lp-page-library .lp-rail-heading h2');
  const name = row.locator('.lp-project-name');
  const layout = () => row.evaluate(button => {
    const content = button.querySelector(':scope > .lp-index-caption, :scope > .lp-project-name');
    const status = button.querySelector('.lp-index-status');
    return {
      contentRight: content.getBoundingClientRect().right,
      rowEnd: button.getBoundingClientRect().right - parseFloat(getComputedStyle(button).paddingInlineEnd),
      statusWidth: status.getBoundingClientRect().width,
      dots: status.childElementCount,
    };
  });
  const appearance = () => pin.evaluate(button => [getComputedStyle(button).opacity, getComputedStyle(button).pointerEvents]);
  const dots = row.locator('.lp-index-status');
  await away.hover(); await row.focus();
  const before = await layout();
  assert.deepEqual(await appearance(), ['0', 'none']);
  if (!before.dots) {
    assert.equal(before.statusWidth, 0);
    assert.ok(Math.abs(before.contentRight - before.rowEnd) < 1, 'idle captions reach the row padding');
  } else { assert.ok(await dots.isVisible()); }

  await name.hover();
  assert.deepEqual(await appearance(), ['1', 'auto']);
  assert.ok(await dots.isHidden());
  assert.deepEqual(await layout(), before, 'showing the pin must not resize the caption or row');
  await pin.hover();
  assert.deepEqual(await appearance(), ['1', 'auto']);
  await away.hover();
  assert.deepEqual(await appearance(), ['0', 'none']);
  await row.press('Tab');
  assert.ok(await pin.evaluate(button => button.matches(':focus-visible')));
  assert.deepEqual(await appearance(), ['1', 'auto']);
  await pin.press('Shift+Tab');
  assert.deepEqual(await appearance(), ['0', 'none']);
  if (before.dots) { assert.ok(await dots.isVisible()); }
}

async function checkBuiltinProjects(page, language, screenshot) {
  const t = (en, zh) => language === 'zh-cn' ? zh : en;
  const name = t('steamharness assistant', 'steamharness 助手');
  const library = page.locator('#lp-page-library');
  const { path, uriPath } = await page.evaluate(() => { const value = window.seedBuiltinHistory(); window.activateProjects(); return value; });
  const index = library.getByRole('region', { name: t('Built-in projects', '内置项目'), exact: true });
  const row = index.getByRole('button', { name, exact: true });
  const cards = library.locator('.lp-builtins');
  const builtinToggle = index.locator('.lp-section-toggle');
  await showLibraryIndex(page);
  await builtinToggle.waitFor();
  assert.equal(await builtinToggle.getAttribute('aria-expanded'), 'false');
  await builtinToggle.click();
  await row.waitFor();
  assert.ok(await page.evaluate(() => window.builtinScans >= (window.hasAccountService ? 3 : 4)), 'Failed, pending and stale scans recover without reopening the window.');
  await library.locator('.lp-recent').waitFor();
  assert.ok(await index.evaluate(section => section === section.parentElement.lastElementChild));
  assert.equal(await library.locator('.lp-rail .lp-index-row', { hasText: name }).count(), 1);
  assert.equal(await library.locator('.lp-index-row', { hasText: 'b'.repeat(24) }).count(), 0, 'Old built-in versions are not workspace history.');
  assert.equal(await library.locator('.lp-all').getByText(name, { exact: true }).count(), 0);
  assert.equal(await library.locator('.lp-recent').getByText(name, { exact: true }).count(), 1);
  const projectRow = name => library.locator('.lp-index-projects .lp-index-row').filter({ has: page.getByText(name, { exact: true }) });
  const folder = projectRow('Project 5'), idle = projectRow('Project 1');
  assert.equal(await idle.locator('.lp-index-dot').count(), 0);
  await checkIndexPinOverlay(page, idle);
  await folder.locator('.lp-index-dot-open').waitFor();
  await checkIndexPinOverlay(page, folder);
  if (await page.evaluate(() => window.hasAccountService)) {
    const linked = projectRow('Project 6');
    await linked.locator('.lp-index-dot-linked').waitFor();
    assert.equal(await linked.locator('.lp-index-dot').count(), 2);
    await checkIndexPinOverlay(page, linked);
  }
  await folder.click();
  await showLibraryIndex(page);
  await folder.hover();
  await library.getByRole('button', {name:t('Pin: Project 5','固定: Project 5'),exact:true}).click();
  const pins = library.getByRole('region', {name:t('Pinned','已固定'),exact:true});
  await pins.getByRole('button', {name:'Project 5',exact:true}).waitFor();
  assert.ok(await pins.evaluate(node => node === node.parentElement.firstElementChild));
  assert.equal(await folder.count(), 1);
  assert.equal(await folder.getAttribute('aria-current'), 'page');
  await checkIndexPinOverlay(page, folder);
  await folder.hover();
  await folder.locator('..').getByRole('button', { name: t('Unpin: Project 5', '取消固定: Project 5'), exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', {name:t('Unpin','取消固定'),exact:true}).click({delay:150});
  await pins.waitFor({state:'detached'});
  await page.locator('#lp-tab-library').click();
  await showLibraryIndex(page);
  await folder.waitFor();
  await screenshot();

  const search = library.getByRole('searchbox', { name: t('Find a project', '查找项目') });
  await search.fill('Project 8');
  assert.equal(await index.count(), 0);
  await search.fill(name);
  await cards.getByText(name, { exact: true }).waitFor();
  await search.fill('');
  await library.getByRole('button', { name: t('Source', '源码'), exact: true }).click();
  assert.equal(await cards.count(), 0);
  assert.ok(await row.isHidden(), 'Built-in release packages are not development sources.');
  await library.getByRole('button', { name: t('Installed', '已安装'), exact: true }).click();
  await cards.getByText(name, { exact: true }).waitFor();

  await showLibraryIndex(page);
  await row.click({ button: 'right' });
  const menu = page.getByRole('menu');
  const reveal = t('Show in file manager', '在文件管理器中显示');
  const copy = t('Copy path', '复制路径');
  const steam = t('Open in Steam mode', '在 Steam 模式打开');
  await menu.getByRole('menuitem', { name: steam, exact: true }).waitFor();
  assert.equal(await menu.getByRole('menuitem', { name: /Remove|移除|\bIDE\b/ }).count(), 1);
  await menu.getByRole('menuitem',{name:t('Remove from Workbench','从工作台移除'),exact:true}).waitFor();
  await menu.getByRole('menuitem', { name: reveal, exact: true }).click({ delay: 150 });
  await page.waitForFunction(() => window.actions.some(([id]) => id === 'reveal'));
  assert.deepEqual(await page.evaluate(() => window.actions.findLast(([id]) => id === 'reveal')), ['reveal', path]);

  const viewport = page.viewportSize();
  await page.setViewportSize({ ...viewport, width: 680 });
  assert.equal(await row.isVisible(), false);
  await cards.getByText(name, { exact: true }).click();
  const details = library.locator('.lp-project-details');
  const open = details.getByRole('button', { name: t('Run project (Steam)', '运行项目（Steam）'), exact: true });
  await open.waitFor();
  assert.equal(await details.getByRole('button', { name: /\bIDE\b|Open with Bot|用 Bot 打开/ }).count(), 0);
  await details.getByRole('button', { name: t('Project actions', '项目操作'), exact: true }).click();
  await menu.getByRole('menuitem', { name: copy, exact: true }).click({ delay: 150 });
  await page.waitForFunction(() => window.actions.some(([id]) => id === 'copy'));
  assert.deepEqual(await page.evaluate(() => window.actions.findLast(([id]) => id === 'copy')), ['copy', path]);

  await page.evaluate(() => { window.builtinReleaseMissing = true; });
  await open.click();
  await page.waitForFunction(() => window.builtinErrors.length === 1);
  assert.match(await page.evaluate(() => window.builtinErrors[0]), language === 'zh-cn' ? /内置项目的发行文件不可用/ : /built-in project release is unavailable/);
  assert.deepEqual(await page.evaluate(() => window.openRequests), [], 'Missing release files must not open an IDE.');
  await page.evaluate(() => { window.builtinReleaseMissing = false; });
  await open.evaluate(button => { button.click(); button.click(); });
  const focus = details.getByRole('button', { name: t('Switch to window', '切换到项目窗口'), exact: true });
  await focus.waitFor();
  assert.deepEqual(JSON.parse(await page.evaluate(() => JSON.stringify(window.openRequests))),
    [{openables:[{kind:'folderUri',path:uriPath}],forceNewWindow:true,studioProjectEntry:{},noRecentEntry:true}]);
  await focus.click();
  await page.waitForFunction(() => window.actions.some(([id, windowId]) => id === 'focus' && windowId === 60));
  assert.equal(await page.evaluate(() => window.openRequests.length), 1);
  await details.getByRole('button', { name: t('Project actions', '项目操作'), exact: true }).click();
  await menu.getByRole('menuitem', { name: t('Open in new window', '在新窗口中打开'), exact: true }).click({ delay: 150 });
  await page.waitForFunction(() => window.openRequests.length === 2);
  assert.deepEqual(await page.evaluate(() => JSON.parse(JSON.stringify(window.openRequests[1]))),
    { openables: [{ kind: 'folderUri', path: uriPath }], forceNewWindow: true, studioNewProjectWindow: true, noRecentEntry: true, studioProjectEntry: {} });

  await page.setViewportSize(viewport);
  await page.evaluate(() => window.clearHistory());
  await showLibraryIndex(page);
  await row.waitFor();
  assert.ok(await row.isVisible());
  assert.equal(await page.evaluate(() => window.actions.some(([id]) => id === 'forget')), false);
}

async function checkAccountProjectLoading(page, language, hasAccountService) {
  const t = (en, zh) => language === 'zh-cn' ? zh : en;
  const loading = page.locator('.lp-library-loading');
  const projects = page.locator('.lp-library-card[data-key^="all:"]');
  const local = projects.filter({ hasText: 'Sample.code-workspace' });
  const importProject = page.getByRole('button', { name: language === 'zh-cn' ? '导入项目' : 'Import project', exact: true });
  // Give the already-returned native recent list time to paint if it leaks into the initial view.
  const assertPending = async () => {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.ok(await loading.isVisible());
    assert.equal(await loading.getByRole('status').textContent(), language === 'zh-cn' ? '正在加载项目…' : 'Loading projects…');
    assert.equal(await page.locator('.lp-library-card, .lp-index-row, .lp-empty').count(), 0);
    assert.ok(await importProject.isDisabled());
  };
  await assertPending();
  if (hasAccountService) {
    await page.evaluate(() => {
      window.updateAccount({ status: 'checking', hasAccount: false, scopeKey: undefined });
      window.publishProjectScope(true);
      window.resumeStartVisibility();
    });
    await assertPending();
    await page.evaluate(() => window.updateAccount({ status: 'authenticated', hasAccount: true, scopeKey: 'a'.repeat(64), workspaceOwner: 'a'.repeat(64) }));
    await assertPending();
    await page.evaluate(() => window.publishProjectScope(false, 'a'.repeat(64)));
    await projects.filter({ hasText: 'Account project' }).waitFor();
    assert.equal(await projects.count(), 1);
    assert.equal(await local.count(), 0);
    const row = page.locator('.lp-index-row[data-key="index:file:///projects/account-project"]');
    const dot = row.locator('.lp-index-dot-open');
    const sameName = page.locator('.lp-index-row[data-key="index:file:///projects/another/account-project"]');
    const more = page.locator('.lp-detail-actions').getByRole('button', { name: t('Project actions', '项目操作'), exact: true });
    const switched = page.getByRole('menuitem', { name: t('Switch to window', '切换到项目窗口'), exact: true });
    const switchWindow = () => page.locator('.lp-detail-actions').getByRole('button', { name: t('Switch to window', '切换到项目窗口'), exact: true }).click();
    await showLibraryIndex(page);
    await row.click();
    await showLibraryIndex(page);
    await page.evaluate(() => {
      window.publishProjectScope(false, 'a'.repeat(64), ['/projects/account-project', '/projects/another/account-project']);
      window.setScopedProjectWindow(70, 'b'.repeat(64), true);
      window.setScopedProjectWindow(71, 'b'.repeat(64), true, '/projects/other-owner');
      window.setScopedProjectWindow(72, null, true);
      window.setScopedProjectWindow(73, 'a'.repeat(64), true);
    });
    const variants = page.locator('.lp-variants-toggle').filter({ hasText: 'Account project' });
    await variants.waitFor();
    const toggle = variants.locator('..').locator('.lp-index-toggle');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true', 'an existing selection stays visible when a second copy appears');
    await toggle.click();
    assert.ok(await row.isHidden());
    await page.locator('.lp-detail-facts').getByText(t('Open', '已打开'), { exact: true }).waitFor();
    await variants.press('Enter');
    await showLibraryIndex(page);
    await dot.waitFor();
    assert.equal(await row.getAttribute('aria-description'), t('Open', '已打开'));
    assert.notEqual(await sameName.getAttribute('aria-label'), await row.getAttribute('aria-label'));
    assert.equal(await sameName.locator('.lp-project-name').textContent(), t('Development source', '开发源码'));
    assert.ok((await sameName.locator('.lp-variant-location').textContent()).includes('another'));
    assert.ok((await page.locator('[data-key="group:file:///projects/another/account-project"] .lp-variant-location').textContent()).includes('another'));
    assert.equal(await sameName.locator('.lp-index-dot-open').count(), 0, 'a same-name project at a different path is not open');
    await checkIndexPinOverlay(page, sameName);
    await sameName.hover();
    await sameName.locator('..').locator('.lp-index-pin').click();
    await page.locator('.lp-index-pinned [data-key="shortcut:file:///projects/another/account-project"]').waitFor();
    await sameName.waitFor();
    assert.equal(await page.locator('.lp-index-pinned .lp-index-row').count(), 1);
    assert.equal(await page.evaluate(() => window.actions.findLast(([id])=>id==='studio.internalSetLibraryPinned')[1]), 'a'.repeat(64));
    assert.equal(await page.locator('.lp-index-row[data-key="index:file:///projects/other-owner"]').count(), 0);
    await row.click();
    await switchWindow();
    await page.waitForFunction(() => window.actions.some(([action, id]) => action === 'focus' && id === 73));
    const count = await page.evaluate(() => window.openRequests.length);
    await more.click();
    await page.getByRole('menuitem', { name: t('Open in new window', '在新窗口中打开'), exact: true }).click({ delay: 150 });
    await page.waitForFunction(count => window.openRequests.length === count + 1, count);
    assert.deepEqual(await page.evaluate(() => JSON.parse(JSON.stringify(window.openRequests.at(-1)))), {
      openables: [{kind: 'folderUri', path: '/projects/account-project'}], forceNewWindow: true, noRecentEntry: true, studioNewProjectWindow: true, studioProjectEntry: {},
    });
    const focused = await page.evaluate(() => window.actions.filter(([action]) => action === 'focus').length);
    await page.evaluate(() => window.setScopedProjectWindow(73, 'a'.repeat(64), false, undefined, false));
    await switchWindow();
    await dot.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: t('Run project (IDE)', '运行项目（IDE）'), exact: true }).waitFor();
    await more.click();
    assert.equal(await switched.count(), 0, 'another account’s window must not keep the same project marked open');
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => window.actions.filter(([action]) => action === 'focus').length), focused);
    assert.equal(await page.evaluate(() => window.openRequests.length), count + 1, 'a stale switch must not turn into an open request');
    await page.evaluate(() => {
      window.updateAccount({ scopeKey: 'b'.repeat(64), workspaceOwner: 'b'.repeat(64) });
      window.publishProjectScope(false, 'b'.repeat(64));
    });
    await showLibraryIndex(page);
    await dot.waitFor();
    await page.keyboard.press('Escape');
    await switchWindow();
    await page.waitForFunction(() => window.actions.some(([action, id]) => action === 'focus' && id === 70));
    await page.evaluate(() => {
      const path = '/profile/scoped-bot.code-workspace';
      window.seedScopedFolderBot(path, '/projects/account-project');
      window.setScopedProjectWindow(74, 'a'.repeat(64), true, path);
      window.setScopedProjectWindow(75, 'b'.repeat(64), true, path);
    });
    await showLibraryIndex(page);
    const bot = page.locator('.lp-library-index').getByRole('button', { name: 'Scoped Folder Bot', exact: true });
    const botDot = bot.locator('.lp-index-dot-open');
    await botDot.waitFor();
    await bot.click();
    await page.getByRole('button', { name: t('Switch to window', '切换到项目窗口'), exact: true }).click();
    await page.waitForFunction(() => window.actions.some(([action, id]) => action === 'focus' && id === 75));
    await page.evaluate(() => window.setScopedProjectWindow(75, 'b'.repeat(64), false));
    await botDot.waitFor({ state: 'detached' });
    await page.evaluate(() => { window.signOut(); window.activateProjects(); });
  } else {
    // When activation returns without a Studio state, a local-only profile can still open its history.
    await page.evaluate(() => window.resumeStartVisibility());
  }
  await local.waitFor();
  assert.equal(await projects.filter({ hasText: 'Account project' }).count(), 0);
  assert.ok(await importProject.isEnabled());
  if (hasAccountService) {
    await page.evaluate(() => {
      window.holdStartVisibility = false;
      window.updateAccount({status:'signed-out',hasAccount:false,scopeKey:undefined,workspaceOwner:'local'});
      window.publishProjectScope(false,'local',[]);
      window.selectedPaths = ['/projects/Current', '/projects/Unopened'];
    });
    await importProject.click();
    await page.locator('.lp-dialog').getByRole('button',{name:t('Add folder','添加文件夹')}).click();
    await page.locator('.lp-dialog .lp-primary').click();
    await browseImportedFolder(page, language, true, 'Current');
    await page.locator('.lp-account').click();
    const back = page.locator('.studio-launchpad-app-close');
    await back.waitFor();
    assert.equal(await page.evaluate(() => window.finishFolderSignIn()), 'file:///projects/Current');
    await back.click();
    await page.locator('.lp-current-project').getByText('Current',{exact:true}).waitFor();
    assert.equal(await page.locator('.lp-chat-tree .lp-index-row').filter({hasText:'Unopened'}).count(),0);
    assert.equal(await page.locator('.lp-dialog[open]').count(),0);
    await page.locator('#lp-tab-library').click();
    await page.locator('.lp-recent .lp-library-card').filter({hasText:'Current'}).waitFor();
    assert.equal(await page.locator('.lp-library-card').filter({hasText:/Current|Unopened/}).count(),1);
  }
}

async function checkProjectWindowActions(page, language, hasAccountService, screenshot) {
  const t = (en, cn) => language === 'zh-cn' ? cn : en;
  const titlebar = page.locator('.titlebar-container');
  const center = titlebar.locator('.command-center-quick-pick');
  const quick = page.locator('.monaco-workbench > .quick-input-widget');
  const options = quick.getByRole('option'), query = quick.locator('.quick-input-box input');
  const run = t('Run Project','运行项目');
  const steam = t('Run in Steam Mode','以 Steam 运行');
  const setContext = availability => page.evaluate(value => window.setProjectActions(value), availability);
  await page.evaluate(() => window.showProjectTitlebar());
  assert.deepEqual(await setContext({run:false}), ['workbench.action.quickOpenWithModes']);
  await center.getByText('Project 8', { exact: true }).waitFor();

  const open = async (availability, labels) => {
    assert.deepEqual(await setContext(availability), ['studio.showProjectActions']);
    await titlebar.locator('.command-center-quick-pick[aria-description="' + t('Project Actions','项目操作') + ': Project 8"]').click();
    await query.waitFor();
    assert.equal(await query.getAttribute('placeholder'), t('Search project actions','搜索项目操作'));
    await options.first().waitFor();
    assert.deepEqual(await options.locator('.label-name').allTextContents(), labels);
  };
  const ran = id => page.waitForFunction(command => window.actions.at(-1)?.[0] === command, id);
  await open({ release:true, upload:true, platform:hasAccountService }, [run,steam]);
  await screenshot('project-window-actions');
  await query.fill(steam);
  assert.equal(await options.count(), 1);
  await query.press('Enter');
  await ran('studio.enterSteamMode');
  await open({}, [run,steam]);
  await options.first().click();
  await ran('studio.openProject');
  const runs = await page.evaluate(() => window.actions.filter(([id]) => id === 'studio.openProject').length);
  await open({}, [run,steam]);
  await setContext({ run:false });
  await options.getByText(run, { exact:true }).click();
  await quick.waitFor({state:'hidden'});
  assert.equal(await page.evaluate(() => window.actions.filter(([id]) => id === 'studio.openProject').length), runs);
}

const browser = await chromium.launch({ headless:true, executablePath:process.env.STUDIO_START_TEST_BROWSER_PATH || undefined });
const statusGuideOnly = process.argv.includes('--status-guide-only');
const searchOnly = process.argv.includes('--search-only');
const folderBotsOnly = process.argv.includes('--folder-bots-only');
const profileRowsOnly = process.argv.includes('--profile-rows-only');
const notificationsOnly = process.argv.includes('--notifications-only');
const builtinProjectsOnly = process.argv.includes('--builtin-projects-only');
const accountProjectLoadingOnly = process.argv.includes('--account-project-loading-only');
const previewOnly = process.argv.includes('--library-preview-only');
const reloadOnly = process.argv.includes('--library-reload-only');
const storeOnly = process.argv.includes('--store-only');
const downloadsOnly = process.argv.includes('--downloads-only');
const resourcesOnly = process.argv.includes('--resources-only');
const homeOnly = process.argv.includes('--home-only');
const projectDropOnly = process.argv.includes('--project-drop-only');
const accountUsageOnly = process.argv.includes('--account-usage-only');
try {
  await checkLibraryPalette(browser);
  const project = await browser.newPage();
  await project.route('http://127.0.0.1:4321/', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  await project.goto('http://127.0.0.1:4321/');
  await startWorkbench(project, { isStudioLaunchpad: false, language: 'en', light: false }, Promise.resolve());
  await project.locator('#monaco-parts-splash').waitFor({ state: 'attached' });
  assert.ok(await project.locator('#monaco-parts-splash > div').count() > 1, 'project startup retains its editor layout preview');
  assert.equal(await project.locator('#studio-launchpad-splash').count(), 0, 'the branded splash is exclusive to launchpad windows');
  assert.deepEqual(await project.evaluate(() => window.startupIpc), []);
  await project.close();

  for (const failure of [undefined, 'styles', 'script']) await checkDesktopBundle(browser, failure);
  await checkStartupRecovery(browser, 'import', 'en');
  await checkStartupRecovery(browser, 'initialization', 'zh-cn');
  await checkStartupRecovery(browser, 'slow', 'en');
  await checkStartupRecovery(browser, 'late-failure', 'zh-cn');
  console.log('launchpad import rejection, initialization rejection and stalled startup recovery passed');

  for (const [language, hasAccountService, light] of [['zh-cn',true,true],['en',true,false],['en',false,true]]) {
    if ((reloadOnly || downloadsOnly) && !hasAccountService) continue;
    const page = await browser.newPage({viewport:{width:1120,height:680}, reducedMotion:language==='zh-cn'?'reduce':'no-preference'});
    const stem = `${language}-${hasAccountService?'connected':'local'}-${light?'light':'dark'}`;
    const errors=[]; page.on('pageerror', e=>errors.push(e.message));
    page.on('console', message => {
      if (message.type() === 'error' && message.text().startsWith('[Studio Launchpad] Failed to start')) { errors.push(message.text()); }
    });
    await page.context().addInitScript(() => { window.acquireVsCodeApi = () => ({ postMessage:fixtureHost=>parent.postMessage({fixtureHost},window.origin) }); });
    let loads=0;
    await page.context().route('http://127.0.0.1:4321/**', route => {
      if (new URL(route.request().url()).pathname === '/app') loads++;
      return route.fulfill({contentType:'text/html',body:`<main><output></output><input aria-label="draft"></main><script>
        const hash=location.hash.slice(1),q=new URLSearchParams(hash.split('?')[1]);
        const send=(type,data)=>parent.postMessage({type:'steamharness:web-app-'+type,nonce:'fixture',...data},'*');
        document.querySelector('output').textContent=q.get('conversation_id')||q.get('user_id')||hash;
        if(hash==='/create-group')for(const [label,run] of [
          ['Cancel',()=>send('close')],
          ['Open new group',()=>send('open-conversation',{conversation:'group_created',closeSource:true})],
        ]){const b=document.createElement('button');b.textContent=label;b.onclick=run;document.querySelector('main').append(b);}
        send('ready');
        </script>`});
    });
    await page.route('http://127.0.0.1:4321/settings-fixture.js',route=>route.fulfill({contentType:'text/javascript',body:settingsJs}));
    await page.route(`${origin}/store-preview/*.png`,route=>route.fulfill({path:fileURLToPath(new URL(`../../docs/images/studio/${language}/${new URL(route.request().url()).pathname.split('/').pop()}`,import.meta.url))}));
    await page.goto('http://127.0.0.1:4321/');
    await page.setContent(`<style>
      :root{--vscode-foreground:#d4d4d4;--vscode-editor-background:#1f1f1f;--vscode-sideBar-background:#252526;--vscode-panel-border:#3a3a3a;--vscode-textLink-foreground:#68b6ed;--vscode-button-background:#007acc;--vscode-button-foreground:white;--vscode-descriptionForeground:#aaa;--vscode-focusBorder:#007acc;--vscode-badge-background:#38383c;--vscode-badge-foreground:#eee;--vscode-list-hoverBackground:#303030;--vscode-input-background:#272727;--vscode-input-foreground:#ddd;--vscode-charts-yellow:#dcbd85;}
      :root{--vscode-quickInput-background:var(--vscode-sideBar-background);--vscode-quickInput-foreground:var(--vscode-foreground);--vscode-quickInputList-focusBackground:#0069c2;--vscode-quickInputList-focusForeground:#fff;--vscode-pickerGroup-foreground:var(--vscode-descriptionForeground);--vscode-pickerGroup-border:var(--vscode-panel-border);--vscode-cornerRadius-xLarge:9px;--vscode-shadow-xl:0 6px 25px #0003;}
      main,body{margin:0}.monaco-workbench{position:fixed;inset:0;background:var(--vscode-editor-background);color:var(--vscode-foreground);font:13px system-ui}.part.statusbar{height:22px}.part.titlebar{height:38px}.titlebar-container{display:flex;align-items:center;justify-content:space-between;height:100%}.titlebar-right{display:flex}.monaco-workbench .part.titlebar>.titlebar-container>.titlebar-right>.action-toolbar-container:not(.has-no-actions){display:flex}
      .monaco-grid-view {position:absolute;inset:0}
      .part.titlebar {position:relative}.titlebar-drag-region {position:absolute;inset:0;-webkit-app-region:drag}.window-controls-container {position:relative}
      .titlebar-left,.titlebar-right {height:100%}
      .window-controls-container {height:100%;display:flex;align-items:center;justify-content:space-around;border:none;padding:0;background:transparent;color:var(--vscode-foreground)}
      .mac .window-controls-container {padding-left:7px;box-sizing:border-box}
      .mac .window-controls-container span {width:12px;height:12px;border-radius:50%;background:#ff5f57}
      .mac .window-controls-container span:nth-child(2) {background:#ffbd2e}
      .mac .window-controls-container span:nth-child(3) {background:#28c840}
      .windows .window-controls-container .codicon {font-size:12px}
      </style><div class="monaco-workbench modern-ui ${light?'vs':'vs-dark'}"><div class="monaco-grid-view"><div class="monaco-split-view2 vertical"><div class="sash-container"></div><div class="monaco-split-view2 horizontal"><div class="sash-container"></div>
      <div class="part titlebar"><div class="titlebar-container"><div class="titlebar-drag-region"></div><div class="titlebar-left"><button>IDE</button><button class="window-controls-container" style="width:66px">×</button></div><div class="titlebar-right"><div class="action-toolbar-container"><button>Layout</button></div></div></div></div><div class="part editor"><button>Editor</button></div><div class="part statusbar"></div></div></div></div></div>`);
    if (light) await page.addStyleTag({content:':root{--vscode-foreground:#262626;--vscode-editor-background:#fff;--vscode-sideBar-background:#f6f6f6;--vscode-panel-border:#d9d9d9;--vscode-descriptionForeground:#565656;--vscode-input-background:#fafafa;--vscode-input-foreground:#333;--vscode-textLink-foreground:#005fb8;--vscode-list-hoverBackground:#ededed;--vscode-badge-background:#dedede;--vscode-badge-foreground:#333}'});
    await page.addStyleTag({content:'.vs{--vscode-list-warningForeground:#855f00}.vs-dark{--vscode-list-warningForeground:#cca700}.hc-black,.hc-light{--vscode-contrastBorder:currentColor}'});
    await page.evaluate(({language,hasAccountService,coverBytes,coverName,store,projectCommandLabels,windows})=>{
      window.storeFixture=store; window.projectCommandLabels=projectCommandLabels;
      window.coverBytes=coverBytes; window.coverName=coverName;
      window._VSCODE_NLS_LANGUAGE=language; window.hasAccountService=hasAccountService; window.actions=[]; window.events={};
      window.vscodeWindowId=1; // The UI fixture loads before the bootstrap replaces this with the real window ID.
      window.droppedPath = name => (windows ? '/c:/projects/' : '/projects/') + name;
      window.vscode={ipcRenderer:{on:(id,fn)=>window.events[id]=fn,removeListener:id=>delete window.events[id]},
        webUtils:{getPathForFile:file=>windows ? 'c:\\projects\\'+file.name : window.droppedPath(file.name)}};
    },{language,hasAccountService,coverBytes:coverBytes.toString('base64'),coverName,store:storeFixture(language==='zh-cn'),projectCommandLabels:projectCommandLabels[language],windows:process.platform==='win32'});
    {
      const localization = JSON.stringify({locale:language,bundle:language==='zh-cn'?chinese:{}}).replace(/</g,'\\u003c');
      // The webview host injects horizontal padding before the extension's own styles.
      const html = `<!doctype html><html lang="${language}"><head><style>body { padding: 0 20px; }\n${settingsThemeCss(light?'light':'dark')}\n${settingsCss}\n${iconCss}</style></head>
        <body data-platform="${hasAccountService}" data-launchpad="true"><main id="account-app"></main><script id="studio-localization" type="application/json">${localization}</script><script src="/settings-fixture.js"></script></body></html>`;
      const snapshot = {...settingsFixture(language),workspaceAvailable:false};
      await page.evaluate(({html,snapshot})=>{window.settingsHtml=html;window.settingsSnapshot=snapshot;},{html,snapshot});
    }
    await page.addStyleTag({content:hostFocusCss}); await page.addStyleTag({content:css+'\n'+iconCss}); await page.addScriptTag({content:js});
    if (homeOnly) await page.evaluate(()=>{
      window.testHome=true;
      window.homeCatalogue=new Promise(resolve=>{window.resolveHome=resolve;});
    });
    if (accountProjectLoadingOnly || previewOnly || reloadOnly) {
      await page.evaluate(([preview,reload])=>{window.holdStartVisibility=true;window.testLibraryPreview=preview;window.testReload=reload;},[previewOnly || reloadOnly,reloadOnly]);
    }
    await checkEditorSashes(page, true);
    for (const [x,y] of sashPoints) { await page.mouse.move(x,y); await page.mouse.down(); await page.mouse.move(x+10,y+10); await page.mouse.up(); }
    assert.equal(await page.evaluate(()=>new Set(window.sashDrags).size),2,'both resize directions still work in a project window');
    await page.mouse.move(0,0);
    // The native controls are a full-width block until the titlebar stylesheet arrives.
    await page.evaluate(() => window.placeWindowControls('right', '100vw'));
    const workbench = Promise.withResolvers();
    let startupMark, startupProgress;
    try {
      await startWorkbench(page, { isStudioLaunchpad: true, language, light, reduceMotion: hasAccountService ? undefined : true, cached: hasAccountService }, workbench.promise);
      const splash = page.locator('#studio-launchpad-splash');
      await splash.waitFor();
      await splash.locator('img').evaluate(img => img.decode());
      startupMark = await splash.locator('img').boundingBox();
      startupProgress = await splash.locator('.studio-splash-progress').boundingBox();
      assert.equal(await splash.getByRole('status').textContent(), language==='zh-cn'?'正在打开启动台…':'Opening Launchpad…');
      assert.deepEqual(await splash.boundingBox(), { x:0, y:0, width:1120, height:680 });
      assert.equal(await splash.evaluate(el => getComputedStyle(el).backgroundColor), light ? (hasAccountService ? 'rgb(250, 250, 250)' : 'rgb(255, 255, 255)') : 'rgb(25, 27, 30)');
      assert.equal(await splash.locator('.studio-splash-progress').evaluate(el => getComputedStyle(el, '::after').animationName),
        language==='en' && hasAccountService ? 'studio-splash-progress' : 'none');
      assert.equal(await page.locator('#monaco-parts-splash, .studio-launchpad').count(), 0, 'the splash paints before the workbench without IDE placeholders');
      await page.waitForFunction(() => window.startupIpc.includes('vscode:studioLaunchpadPainted'));
      await page.screenshot({path:fileURLToPath(new URL(`${stem}-startup.png`,proof))});
    } finally {
      workbench.resolve();
    }
    await page.locator('.studio-launchpad').waitFor({timeout:5000}).catch(error=>{throw new Error(errors.join('\n') || error.message);});
    assert.equal(await page.locator('#studio-launchpad-splash').count(), 0, 'the splash leaves as soon as the launchpad renders');
    assert.equal(await page.evaluate(() => typeof window.resumeHistory), 'function', 'history has not returned at handoff');
    await checkWindowControlLayout(page);
    if (accountUsageOnly) {
      page.setDefaultTimeout(4500);
      await page.evaluate(() => { window.activateProjects(); window.resumeHistory(); });
      const anchor = page.locator('.lp-account');
      const card = page.locator('.studio-account-usage');
      await anchor.waitFor();
      if (hasAccountService) {
        await page.locator('.lp-account-name').filter({ hasText: 'My account' }).waitFor();
        await page.evaluate(value => { window.previewUsage = value; window.updateAccount({ billingScope: 'first' }); }, await usageFixture(language));
        await page.locator('#lp-tab-home').focus();
        const focus = await page.evaluateHandle(() => document.activeElement);
        const list = page.locator('.lp-sidebar');
        const before = await list.boundingBox();
        await checkUsageCard(page, anchor, true, language);
        assert.ok(await focus.evaluate(el => document.activeElement === el));
        assert.deepEqual(await list.boundingBox(), before);
        await page.screenshot({ path: fileURLToPath(new URL(`${stem}-account-usage.png`, proof)) });
        await card.hover();
        await page.waitForTimeout(260);
        assert.ok(await card.isVisible(), 'Moving from the anchor to the usage card must not close it');
        await page.keyboard.press('Escape');
        await card.waitFor({ state: 'detached' });
        await page.evaluate(() => { window.delayUsage = true; });
        await anchor.hover();
        await page.waitForFunction(() => !!window.finishUsage);
        await page.waitForFunction(() => document.querySelector('.lp-account').classList.contains('studio-usage-pending'));
        assert.equal(await card.count(), 0, 'A slow hover must not add a temporary loading panel');
        assert.deepEqual(await list.boundingBox(), before);
        await page.evaluate(() => { window.updateAccount({ billingScope: 'second' }); window.finishUsage(); window.delayUsage = false; });
        await page.waitForTimeout(100);
        assert.equal(await card.count(), 0, 'Never display a late balance for the previous account');
        assert.equal(await anchor.getAttribute('aria-busy'), null);
        await page.mouse.move(500, 200);
        await anchor.hover();
        await card.waitFor();
        await page.mouse.move(550, 240);
        await card.waitFor({ state: 'detached' });
        await anchor.hover();
        await card.waitFor();
        await page.evaluate(() => window.signOut());
        await card.waitFor({ state: 'detached' });
      }
      const reads = () => page.evaluate(() => window.actions.filter(([key]) => key === 'studio.internalGetAccountBilling').length);
      const count = await reads();
      await page.mouse.move(500, 200);
      await anchor.hover();
      await page.waitForTimeout(400);
      assert.equal(await reads(), count);
      assert.equal(await card.count(), 0, 'Signed-out and offline footers have no billing hover');
      await page.evaluate(() => window.cleanup());
      assert.deepEqual(errors, []); await page.close();
      console.log(stem + ': account usage, keyboard dismissal, stable sidebar, scope changes and offline behavior passed');
      continue;
    }
    if (projectDropOnly) {
      page.setDefaultTimeout(6000);
      await page.evaluate(() => { window.activateProjects(); window.resumeHistory(); });
      const library = page.locator('#lp-tab-library');
      if (await library.isHidden()) await page.locator('.lp-window-controls .lp-tool').click();
      await library.click();
      await page.locator('#lp-page-library .lp-library-heading h1').waitFor();
      await page.waitForFunction(() => !document.querySelector('#lp-page-library .lp-outline')?.disabled);
      await checkProjectDrop(page, language, hasAccountService);
      await page.evaluate(() => window.cleanup());
      assert.deepEqual(errors, []);
      await page.close();
      console.log(`${stem}: project folder drops and picker imports passed`);
      continue;
    }
    if (homeOnly) {
      page.setDefaultTimeout(6000);
      const home = page.locator('#lp-page-home'), brand = page.locator('#lp-tab-home');
      const workbench = page.locator('#lp-page-workbench');
      const restartAt = async expected => {
        const firstPage = await page.evaluate(() => {
          window.stopLaunchpad();
          // Simulate a fresh desktop window, with only the profile surviving the restart.
          window.sessionStorage.removeItem('studio.launchpad.lastPage');
          window.startLaunchpad();
          return document.querySelector('.studio-launchpad').dataset.page;
        });
        assert.equal(firstPage, expected, 'the first frame should already be on the saved page');
        await page.locator('#lp-page-' + expected).waitFor();
      };
      const breadcrumb = page.locator('.lp-location .lp-current-page');
      const projectTitle = page.locator('.lp-location .lp-current-project');
      const titleMenu = page.locator('.studio-workbench-menu.monaco-menu-container');
      const checkStudioHome = async () => {
        assert.equal(await breadcrumb.textContent(),language==='zh-cn'?'首页':'Home');
        assert.equal(await page.locator('.lp-location button:visible').count(),1);
        assert.equal(await page.locator('.lp-location > .codicon:visible').count(),0);
      };
      const ask = home.locator('.lp-home-assistant button');
      assert.ok(await home.isVisible());
      await checkStudioHome();
      await checkLaunchpadChrome(page, language);
      assert.equal(await brand.getAttribute('aria-current'),'page');
      assert.ok(await ask.isDisabled());
      assert.match(await home.locator('h1').textContent(), /SteamHarness Studio/);
      assert.match(await home.locator('.lp-home-assistant p').textContent(), /AI (助手|assistant)/);
      assert.match(await home.locator('.lp-home-folder p').textContent(), /Bot/);
      assert.match(await home.locator('.lp-home-store p').textContent(), /Kanban/);
      await page.evaluate(()=>{window.activateProjects();window.resumeHistory();window.resolveHome();});
      await page.waitForFunction(()=>!document.querySelector('.lp-home-assistant button').disabled);
      const viewport=page.viewportSize();
      for(const width of [viewport.width,375]) {
        await page.setViewportSize({...viewport,width});
        assert.ok(await home.evaluate(node=>{
          const bounds=node.getBoundingClientRect();
          return node.scrollWidth<=node.clientWidth && node.querySelector('header img').naturalWidth>0 &&
            [...node.querySelectorAll('section')].every(item=>{
              const description=item.querySelector('p').getBoundingClientRect(), button=item.querySelector('button').getBoundingClientRect();
              return button.right<=bounds.right && (button.left>=description.right || button.top>=description.bottom);
            });
        }));
        await page.screenshot({path:fileURLToPath(new URL(stem+'-welcome-'+width+'.png',proof))});
      }
      await page.setViewportSize(viewport);
      await ask.click();
      await workbench.waitFor();
      await page.waitForFunction(()=>window.actions.some(([id,owner,targets])=>id==='studio.internalListBotChats' && targets.some(target=>target.uri.endsWith('/project'))));
      await page.locator('.lp-current-project',{hasText:language==='zh-cn'?'steamharness 助手':'steamharness assistant'}).waitFor();
      assert.equal(await page.evaluate(()=>window.openRequests.length),0);
      assert.equal(await breadcrumb.textContent(),language==='zh-cn'?'工作台':'Workbench');
      assert.equal(await projectTitle.getAttribute('aria-haspopup'),'menu');
      for (const width of [viewport.width,375]) {
        await page.setViewportSize({...viewport,width});
        await page.mouse.move(0,200);
        assert.ok(await breadcrumb.isVisible());
        assert.ok(await projectTitle.locator('.codicon-chevron-down').isVisible());
        await page.screenshot({path:fileURLToPath(new URL(stem+'-project-title-'+width+'.png',proof))});
        await projectTitle.click();
        await titleMenu.getByRole('menuitem',{name:language==='zh-cn'?'存档对话':'Archive chats'}).waitFor();
        assert.equal(await projectTitle.getAttribute('aria-expanded'),'true');
        const box=await titleMenu.boundingBox(), anchor=await projectTitle.boundingBox();
        assert.ok(box.y>=anchor.y+anchor.height-1 && box.x>=0 && box.x+box.width<=width+1);
        assert.ok(anchor.x+anchor.width<=(await page.locator('.lp-window-actions').boundingBox()).x);
        await page.screenshot({path:fileURLToPath(new URL(stem+'-project-title-menu-'+width+'.png',proof))});
        await page.keyboard.press('Escape');
        await titleMenu.waitFor({state:'hidden'});
        assert.equal(await projectTitle.getAttribute('aria-expanded'),'false');
      }
      await breadcrumb.click();
      await page.locator('.lp-workbench-home').waitFor();
      assert.ok(await projectTitle.isHidden());
      await page.setViewportSize(viewport);
      await brand.click();
      await checkStudioHome();
      await home.locator('.lp-home-store button').click();
      await page.locator('#lp-page-store').waitFor();
      await brand.press('Enter');
      await page.evaluate(()=>{window.selectedPaths=['/projects/Notes'];});
      await home.locator('.lp-home-folder button').click();
      await page.locator('.lp-current-project',{hasText:'Notes'}).waitFor();
      assert.equal(await page.locator('.lp-open-folder-bot').isVisible(),hasAccountService);
      const prompt = page.locator('.lp-dialog[open]');
      if (hasAccountService) {
        await prompt.getByRole('heading', {name:/Notes/}).waitFor();
        for (const width of [viewport.width, 375]) {
          await page.setViewportSize({...viewport, width});
          assert.ok(await prompt.evaluate(node => node.scrollWidth <= node.clientWidth && [...node.querySelectorAll('button')].every(button => {
            const box = button.getBoundingClientRect();
            return box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight && button.scrollWidth <= button.clientWidth;
          })));
          await page.screenshot({path:fileURLToPath(new URL(stem+'-folder-prompt-'+width+'.png',proof))});
        }
        await page.setViewportSize(viewport);
        await page.keyboard.press('Escape');
      }
      assert.equal(await prompt.count(), 0);
      await projectTitle.press('ArrowDown');
      await titleMenu.getByRole('menuitem',{name:language==='zh-cn'?'固定项目':'Pin project',exact:true}).click({delay:150});
      await page.locator('.lp-index-pinned .lp-index-row',{hasText:'Notes'}).waitFor();
      assert.equal(await projectTitle.getAttribute('aria-expanded'),'false');
      assert.ok(await projectTitle.evaluate(el=>el===document.activeElement));
      await projectTitle.press('Enter');
      assert.equal(await titleMenu.getByRole('menuitem',{name:/存档|Archive/}).count(),0);
      await titleMenu.getByRole('menuitem',{name:language==='zh-cn'?'取消固定项目':'Unpin project',exact:true}).click({delay:150});
      await page.locator('.lp-index-projects .lp-index-row',{hasText:'Notes'}).waitFor();
      await breadcrumb.click();
      await page.locator('.lp-workbench-home').waitFor();
      assert.ok(await projectTitle.isHidden());
      await restartAt('workbench');
      await page.locator('.lp-workbench-home').waitFor();
      await page.locator('.lp-workbench-home .lp-workbench-project').nth(2).waitFor();
      assert.ok(await projectTitle.isHidden());
      await brand.click();
      await home.locator('.lp-home-workbench').click();
      const landing = page.locator('.lp-workbench-home');
      const project = name => landing.locator('.lp-workbench-project', {hasText:name});
      await project('Notes').waitFor();
      assert.equal(await page.locator('#lp-tab-workbench').getAttribute('aria-current'),'page');
      assert.ok(await page.locator('.lp-open-folder-bot').isHidden());
      assert.ok(await page.locator('.lp-current-project').isHidden());
      assert.equal(await landing.locator('.lp-workbench-project').count(), 3, 'both installed assistants and the imported folder');
      assert.equal(await project('Project 2').count(), 0, 'history alone does not join a project');
      for (const width of [viewport.width, 375]) {
        await page.setViewportSize({...viewport, width});
        assert.ok(await landing.evaluate(node => node.scrollWidth <= node.clientWidth && [...node.querySelectorAll('button')].every(button => {
          const box = button.getBoundingClientRect();
          return box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight && button.scrollWidth <= button.clientWidth;
        })));
        await page.screenshot({path:fileURLToPath(new URL(stem+'-workbench-home-'+width+'.png',proof))});
        await project('Notes').click({button:'right'});
        const menu = page.locator('.studio-workbench-menu.monaco-menu-container');
        const pin = menu.getByRole('menuitem', {name:language==='zh-cn'?'固定项目':'Pin project',exact:true});
        await pin.waitFor();
        assert.equal(await menu.getByRole('menuitem', {name:/存档|Archive/}).count(),0);
        await page.screenshot({path:fileURLToPath(new URL(stem+'-workbench-home-menu-'+width+'.png',proof))});
        const bounds = await menu.boundingBox();
        assert.ok(bounds.x >= 0 && bounds.y >= 0 && Math.round(bounds.x + bounds.width) <= width && Math.round(bounds.y + bounds.height) <= viewport.height, JSON.stringify(bounds));
        assert.ok(await menu.getByRole('menuitem').evaluateAll(items=>items.every(item=>item.scrollWidth<=item.clientWidth)));
        await pin.click({delay:150});
        await project('Notes').locator('.codicon-pinned').waitFor();
        await project('Notes').press('Shift+F10');
        await menu.getByRole('menuitem',{name:language==='zh-cn'?'取消固定项目':'Unpin project',exact:true}).click({delay:150});
        await project('Notes').locator('.codicon-pinned').waitFor({state:'detached'});
        assert.ok(await landing.isVisible());
      }
      await page.setViewportSize(viewport);
      await page.locator('#lp-tab-workbench').waitFor();
      await page.locator('#lp-tab-workbench').press('ArrowUp');
      assert.equal(await page.locator('#lp-tab-profile').getAttribute('aria-current'),'page');
      await page.locator('#lp-tab-profile').press('ArrowDown');
      await landing.waitFor();
      await landing.locator('.lp-primary').click();
      await prompt.locator('.lp-import-library').waitFor();
      await page.keyboard.press('Escape');
      await project('Notes').click();
      await page.locator('.lp-current-project',{hasText:'Notes'}).waitFor();
      const folderRow = name => page.locator('.lp-chat-tree .lp-index-row', { hasText: name });
      if (hasAccountService) {
        await page.evaluate(()=>{window.selectedPaths=['/projects/Notes','/projects/Research'];});
        await page.locator('.lp-chat-add').click();
        await prompt.getByRole('heading', {name:language==='zh-cn'?'导入到工作台':'Import to Workbench'}).waitFor();
        await prompt.getByRole('button', {name:language==='zh-cn'?'添加文件夹':'Add folder'}).click();
        await prompt.locator('.lp-primary').click();
        await folderRow('Research').waitFor();
        assert.equal(await prompt.count(), 0, 'reimporting an existing folder does not prompt again');
      }
      await restartAt('workbench');
      assert.ok(await home.isHidden());
      await page.locator('.lp-current-project',{hasText:'Notes'}).waitFor();
      assert.equal(await prompt.count(), 0, 'a restart does not prompt again after Escape');
      await brand.click(); await home.waitFor();
      await restartAt('home');
      await checkStudioHome();
      await page.locator('#lp-tab-workbench').click(); await workbench.waitFor();
      await restartAt('workbench');
      await landing.getByRole('heading', {name:language==='zh-cn'?'新建任务':'New task'}).waitFor();
      if (hasAccountService) {
        await page.evaluate(()=>{window.cancelFolderBot=true;});
        await page.screenshot({path:fileURLToPath(new URL(stem+'-workbench-new-task.png',proof))});
        await project('Research').click();
        await prompt.getByRole('heading', {name:/Research/}).waitFor();
        await prompt.getByRole('button',{name:language==='zh-cn'?'用 Bot 打开':'Open with Bot',exact:true}).click();
        assert.deepEqual(await page.evaluate(()=>window.actions.filter(([id,,action])=>id==='studio.runFolderBotAction' && action==='create-folder-bot').map(([,uri])=>uri)), ['file:///projects/Research']);
        await folderRow('Notes').click();
        await folderRow('Research').click();
        assert.equal(await prompt.count(), 0, 'canceling Bot selection keeps the ordinary folder');
        await page.evaluate(()=>{window.cancelFolderBot=false;});
        await page.locator('.lp-open-folder-bot').click();
        await page.locator('.lp-current-project',{hasText:primaryFolderBotName}).waitFor();
        const rail=page.locator('.lp-chat-tree');
        const rows=kind=>rail.locator('.lp-index-projects > .lp-index-list > .lp-index-line > .lp-index-row[data-kind='+kind+']');
        const directory=rows('folder').filter({hasText:'Research'});
        const instance=rows('bot').filter({hasText:primaryFolderBotName});
        await instance.waitFor();
        assert.ok(await directory.isVisible());
        assert.equal(await rail.locator('.lp-index-branch').count(),0);
        assert.equal(await directory.locator(':scope > .codicon-folder').count(),1);
        assert.equal(await instance.locator(':scope > .codicon-folder + img').count(),1);
        const instanceUri=await instance.getAttribute('data-uri');
        await page.locator('.lp-chat-surface:not([inert]) iframe').contentFrame().locator('textarea').waitFor();
        await page.locator('.lp-chat-surface:not([inert]) iframe').contentFrame().locator('textarea').evaluate((_,uri)=>{
          const id=crypto.randomUUID();
          parent.folderChats={[uri]:[{id,title:'你好',updatedAt:Date.now(),pinnedAt:0},{id:crypto.randomUUID(),title:'hello',pinnedAt:1,updatedAt:Date.now()-3600000}]};
          parent.postMessage({fixtureHost:{type:'workflow-bot-chat',id}},'*');
        },instanceUri);
        const inline=instance.locator('..').locator('.lp-chat-link[aria-current=true]',{hasText:'你好'});
        await inline.waitFor();
        const recent=rail.locator('.lp-index-recent .lp-chat-link',{hasText:'你好'});
        await recent.waitFor();
        assert.equal(await recent.getAttribute('aria-current'),'false');
        assert.equal(await rail.locator('.lp-chat-link[aria-current=true]').count(),1);
        const avatarSrc=await instance.locator(':scope > img').getAttribute('src');
        assert.equal(avatarSrc,await page.evaluate(()=>window.folderBotAvatar));
        await instance.hover();
        const origin=page.locator('.lp-workbench-tip:popover-open');
        await origin.waitFor();
        assert.deepEqual(await origin.locator('[data-identity] small').allTextContents(),language==='zh-cn'
          ? ['工作目录','来源项目','Bot 入口']:['Working directory','Source project','Bot entry']);
        assert.notEqual(await origin.locator('[data-identity=source] img').getAttribute('src'),avatarSrc);
        assert.equal(await origin.locator('[data-identity=entry] img').getAttribute('src'),avatarSrc);
        await page.keyboard.press('Escape');
        assert.equal(avatarSrc,await rail.locator('.lp-index-pinned-chats .lp-chat-link img').getAttribute('src'));
        await page.mouse.move(700,200);
        await page.locator('.lp-sidebar').screenshot({path:fileURLToPath(new URL(stem+'-folder-instance.png',proof))});
        await page.setViewportSize({width:375,height:820});
        await page.locator('.lp-sidebar #lp-tab-home').waitFor({state:'attached'});
        await page.locator('.lp-window-controls .lp-tool').click();
        await inline.waitFor();
        await page.screenshot({path:fileURLToPath(new URL(stem+'-folder-compact.png',proof))});
        await page.setViewportSize({...viewport,height:820});
        await page.locator('.lp-window-controls #lp-tab-home').waitFor();
        await instance.click();
        await inline.waitFor({state:'hidden'});
        await recent.waitFor();
        assert.equal(await recent.locator('img').getAttribute('src'),avatarSrc);
        await page.mouse.move(700,200);
        await page.locator('.lp-sidebar').screenshot({path:fileURLToPath(new URL(stem+'-instance-recent.png',proof))});
        await instance.click();
        await inline.waitFor();
        await projectTitle.click();
        await titleMenu.getByRole('menuitem',{name:language==='zh-cn'?'固定项目':'Pin project',exact:true}).click({delay:150});
        assert.equal(await rail.locator('.lp-index-pinned .lp-index-row > .codicon-folder + img').getAttribute('src'),avatarSrc);
        assert.ok(await directory.isVisible());
        await projectTitle.click();
        await titleMenu.getByRole('menuitem',{name:language==='zh-cn'?'取消固定项目':'Unpin project',exact:true}).click({delay:150});
        await inline.waitFor();
        await page.evaluate(uri=>{
          window.newFolderChat=()=>{
            const id=crypto.randomUUID();
            window.folderChats[uri].unshift({id,title:'Second chat',updatedAt:Date.now(),pinnedAt:0});
            return id;
          };
        },instanceUri);
        await instance.hover();
        await instance.locator('..').locator(':scope > .lp-row-tools .codicon-new-session').click();
        await instance.locator('..').locator('.lp-chat-link[aria-current=true]',{hasText:'Second chat'}).waitFor();
        const secondRecent=rail.locator('.lp-index-recent .lp-chat-link',{hasText:'Second chat'});
        assert.equal(await secondRecent.getAttribute('aria-current'),'false');
        await secondRecent.click();
        const secondInline=instance.locator('..').locator('.lp-chat-link',{hasText:'Second chat'});
        assert.equal(await secondInline.getAttribute('aria-current'),'false');
        assert.equal(await secondRecent.getAttribute('aria-current'),'true');
        await secondInline.click();
        assert.equal(await secondInline.getAttribute('aria-current'),'true');
        assert.equal(await secondRecent.getAttribute('aria-current'),'false');
        await directory.click();
        await projectTitle.filter({hasText:'Research'}).waitFor();
        assert.equal(await prompt.count(),0);
        await page.locator('.lp-open-folder-bot').click();
        await page.locator('.quick-input-widget').getByText(primaryFolderBotName,{exact:true}).click();
        await projectTitle.filter({hasText:primaryFolderBotName}).waitFor();
        assert.equal(await directory.count(),1);
        assert.equal(await instance.count(),1);
        assert.equal(await instance.locator('..').locator('.lp-chat-link').count(),2);
      }
      for (const id of ['store', 'downloads', 'community', 'profile', 'library']) {
        await page.locator('#lp-tab-' + id).click();
        await restartAt(id);
        await page.locator('.lp-chat-tree .lp-index-row').first().waitFor();
        assert.equal(await page.locator('#lp-tab-' + id).getAttribute('aria-current'), 'page');
        assert.ok(await workbench.isHidden(), 'loading the project list must preserve the restored page');
      }
      await page.evaluate(()=>window.cleanup()); assert.deepEqual(errors,[]); await page.close();
      console.log(`${stem}: first launch, home actions, compact layout and last page restoration passed`);
      continue;
    }
    assert.ok(await page.locator('#lp-page-workbench').isVisible());
    await checkLaunchpadChrome(page, language);
    const transition = page.locator('.lp-workbench-transition');
    if (await transition.isVisible()) {
      for (const [selector, expected] of [['.lp-transition-mark', startupMark], ['.lp-transition-track', startupProgress]]) {
        const actual = await transition.locator(selector).boundingBox();
        assert.ok(['x','y','width','height'].every(key => Math.abs(actual[key]-expected[key]) <= 1), JSON.stringify({selector,expected,actual}));
      }
    }
    await page.locator('#lp-tab-library').click();
    if (reloadOnly) {
      await page.locator('.lp-library-name .lp-tool').click();
      page.setDefaultTimeout(6000);
      const index=page.locator('.lp-library-index .lp-index');
      await index.locator('.lp-remote-preview').waitFor();
      await page.evaluate(async () => {
        await document.fonts.ready;
        window.railFrames = new Set();
        const capture = () => {
          const visible = [...document.querySelectorAll('.lp-library-index :is(.lp-project-name,.lp-index-section-title)')].filter(node=>node.getClientRects().length);
          window.railFrames.add(JSON.stringify(visible.map(node=>[node.textContent,node.getBoundingClientRect().top])));
          window.frameId = requestAnimationFrame(capture);
        };
        capture(); window.publishReloadHistory();
      });
      const frame = () => page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
      await frame();
      await page.evaluate(()=>{window.updateAccount({status:'authenticated'});window.releasePreviewScan();});
      await page.waitForFunction(()=>window.readingInstances);
      await frame();
      await page.evaluate(()=>window.releaseRemoteScan());
      await index.getByRole('button',{name:'Remote bot',exact:true}).waitFor();
      await frame();
      await page.evaluate(()=>window.releaseInstanceScan());
      await index.locator('.lp-index-children .lp-index-pin[data-key$=".code-workspace"]').waitFor({state:'attached'});
      await frame();
      const frames=await page.evaluate(()=>{cancelAnimationFrame(window.frameId);return [...window.railFrames].map(f=>JSON.parse(f));});
      assert.equal(frames.length,1,JSON.stringify(frames));
      assert.deepEqual(frames[0].slice(1,-1).map(([name])=>name), ['Source','Second','Ordinary','Remote bot']);
      await index.locator('.lp-index-toggle').click();
      await index.getByText('Assistant',{exact:true}).click();
      const lastOpened = await page.evaluate(lang => new Date(1785000000000).toLocaleString(lang), language);
      await page.locator('.lp-detail-facts').getByText(lastOpened, { exact: true }).waitFor();
      await page.evaluate(()=>{window.cleanup();}); assert.deepEqual(errors,[]); await page.close();
      console.log(stem+': stable sidebar throughout cached preview, account history, native windows, remote projects and Bot catalogue'); continue;
    }
    if (previewOnly) {
      await showLibraryIndex(page);
      const row = name => page.locator('.lp-library-index .lp-index-row').getByText(name,{exact:true});
      const title = hasAccountService ? 'Cached Store title' : 'Cached account-project';
      await row(title).waitFor();
      const header = page.locator('.lp-sidebar');
      const dot = page.locator('.lp-titlebar .lp-bell-count:not([hidden])');
      if (hasAccountService) {
        await page.waitForFunction(() => document.querySelector('.lp-account img')?.naturalWidth > 0);
        await page.evaluate(() => { window.firstToolbarAvatar = document.querySelector('.lp-account img'); });
        assert.equal(await dot.count(), 0, 'a preview must not restore legacy unread state without a live account');
        assert.equal(await page.locator('.lp-latest-notice:not([hidden])').count(), 0);
      } else { assert.equal(await header.locator('.lp-account img').count(), 0); assert.equal(await dot.count(), 0); }
      assert.equal(await page.locator('.lp-builtins .lp-art-stack > img').count(),2);
      if (hasAccountService) {
        const card = page.locator('[data-key="all:file:///projects/account-project"]');
        assert.equal(await card.locator('.lp-published-badge').count(),1);
        assert.equal(await card.locator('.lp-art-stack img').getAttribute('src'),await page.evaluate(()=>window.previewAvatar));
        const filter=page.locator('.lp-filter-btn[data-id="product"]');
        assert.ok(await filter.isVisible()); assert.ok(await filter.isDisabled());
      }
      assert.equal(await page.locator('.lp-library-loading').isVisible(),false);
      assert.equal(await page.locator('.lp-index-dot-open, .lp-index-dot-running').count(),0);
      await page.locator('.lp-library .lp-query').fill('Cached');
      await showLibraryIndex(page);
      await row(title).click();
      const open = page.locator('.lp-project-details button[data-key^="open:"]');
      await open.evaluate(b => { b.click(); b.click(); });
      await showLibraryIndex(page); await row('Cached removed').click(); await open.click();
      await page.evaluate(() => { window.holdPreviewOpen = true; });
      await showLibraryIndex(page); await row('Cached switch').click(); await open.click();
      assert.equal(await page.evaluate(() => window.openRequests.length),0);
      await page.evaluate(() => {
        const { owner } = window.previewHint;
        window.updateAccount({status:window.hasAccountService?'error':'signed-out',hasAccount:!!window.hasAccountService,scopeKey:window.hasAccountService?owner:undefined,workspaceOwner:owner});
        window.publishProjectScope(false,owner); window.resumeStartVisibility();
      });
      await page.waitForFunction(() => window.openRequests.length === 1 && typeof window.finishPreviewOpen === 'function');
      if (hasAccountService) {
        assert.ok(await page.evaluate(() => window.firstToolbarAvatar === document.querySelector('.lp-account img')));
        assert.equal(await dot.count(), 0, 'a preview must not restore legacy unread state without a live account');
      }
      assert.deepEqual(await page.evaluate(() => window.openRequests[0]), {openables:[{kind:'folderUri',path:'/projects/account-project'}],forceNewWindow:true,noRecentEntry:true});
      assert.equal(await page.evaluate(() => window.actions.filter(([id, , uri])=>id==='studio.internalResolveLibraryPreviewProject' && uri.endsWith('/account-project')).length),1);
      await row('Cached removed').waitFor({state:'detached'});
      assert.equal(await page.evaluate(() => window.readLibraryCache().recent.some(p=>p.name==='Cached removed')),false);
      const library = page.locator('.lp-library');
      await page.locator('#lp-tab-library').click();
      await library.locator('.lp-query').fill('');
      const label = (en, zh) => language === 'zh-cn' ? zh : en;
      const create = library.getByRole('button',{name:label('New project','新建项目'),exact:true});
      const importProject = library.getByRole('button',{name:label('Import project','导入项目'),exact:true});
      // Native window discovery is still held. The local account history already owns these actions.
      assert.ok(await create.isEnabled()); assert.ok(await importProject.isEnabled());
      await create.click(); await page.getByRole('dialog').waitFor(); await page.keyboard.press('Escape');
      await page.evaluate(()=>{window.selectedPaths=['/projects/Imported folder'];});
      await importProject.click();
      await page.locator('.lp-dialog').getByRole('button',{name:label('Add folder','添加文件夹')}).click();
      await page.locator('.lp-dialog .lp-primary').click();
      await page.locator('.lp-current-project',{hasText:'Imported folder'}).waitFor();
      await browseImportedFolder(page, language, hasAccountService, 'Imported folder');
      await page.locator('#lp-tab-library').click();
      assert.equal(await page.evaluate(()=>window.actions.findLast(([id])=>id==='studio.internalEditWorkspaceHistory')[1] === window.previewHint.owner),true);
      await showLibraryIndex(page);
      await row(hasAccountService ? title : 'Account project').click();
      await library.getByRole('button',{name:label('Run project (IDE)','运行项目（IDE）'),exact:true}).click();
      await page.waitForFunction(()=>window.openRequests.length===2 && window.openRequests[1].studioProjectEntry);
      if (hasAccountService) {
        await page.evaluate(() => { window.holdScopedSocialSnapshot = true; window.updateAccount({status:'authenticated'}); });
        await page.waitForFunction(() => typeof window.resumeScopedSocialSnapshot === 'function');
        assert.ok(await page.evaluate(() => window.firstToolbarAvatar === document.querySelector('.lp-account img')));
      }
      await page.evaluate(() => { window.changePreview({key:'e'.repeat(64),owner:'b'.repeat(64)}); window.finishPreviewOpen(); window.resumeHistory(); window.releasePreviewScan(); });
      if (hasAccountService) {
        await page.evaluate(() => window.resumeScopedSocialSnapshot());
        assert.equal(await header.locator('.lp-account img').count(), 0); assert.equal(await dot.count(), 0);
      }
      assert.equal(await row(title).count(),0); assert.ok(await page.locator('.lp-filter-btn[data-id="product"]').isHidden());
      if (hasAccountService) {
        for (const status of ['signed-out','expired']) {
          await page.evaluate(status => {
            window.updateAccount({status, hasAccount:false, scopeKey:undefined, workspaceOwner:'local'});
            window.changePreview(window.previewHint);
          }, status);
          assert.equal(await header.locator('.lp-account img').count(), 0); assert.equal(await dot.count(), 0);
        }
      }
      assert.equal(await page.evaluate(() => window.openRequests.length),2);
      await page.evaluate(() => window.cleanup()); assert.deepEqual(errors,[]); await page.close();
      console.log(`${stem}: cached preview, offline local run/create/import, removed item and account switch passed`); continue;
    }
    if (folderBotsOnly) {
      await page.evaluate(() => {
        window.seedFolderBotStartup();
        if (window.hasAccountService) { window.signOut(); }
        window.activateProjects();
      });
    }
    await page.evaluate(() => { window.showHome(); window.resumeHistory(); });
    assert.equal(await page.locator('#studio-launchpad-splash').count(), 0, 'revealing the resident launchpad does not replay startup');
    if (resourcesOnly) {
      page.setDefaultTimeout(6000);
      await page.addStyleTag({path:kernel+'src/vs/workbench/browser/media/style.css'});
      const checkTyping = async (input, wrapper, value) => {
        const surface = () => input.evaluate((node, wrapper) => [node, node.closest(wrapper)].map(field => {
          const style = getComputedStyle(field);
          return { outline:style.outlineStyle, shadow:style.boxShadow, border:style.border };
        }),wrapper);
        await input.evaluate(el=>el.blur());
        const before = await surface();
        await input.click();
        await input.pressSequentially(value);
        assert.ok(await input.evaluate(el=>el===document.activeElement && el.matches(':focus-visible')));
        const after = await surface();
        assert.deepEqual(after,before);
        assert.ok(after.every(style=>style.outline==='none' && style.shadow==='none'));
      };
      await page.evaluate(() => window.activateProjects());
      await page.locator('#lp-tab-workbench').click();
      await page.locator('.lp-chat-tree > p').waitFor({state:'hidden'});
      await page.screenshot({path:fileURLToPath(new URL(stem+'-home.png',proof))});
      assert.equal(await page.locator('.lp-chat-rail :is(.lp-search-field,.lp-quick-filter,input)').count(),0);
      assert.equal(await page.locator('.lp-titlebar .lp-command-center').count(),1);
      await page.locator('.lp-workbench-home .lp-outline').click();
      await page.locator('.quick-input-widget input').fill(await page.evaluate(() => window.nativeProjectPath('/projects/Project 2')));
      await page.getByRole('option', {name:/Project 2/}).click();
      const project = page.locator('.lp-chat-rail .lp-index-row').filter({hasText:'Project 2'}).first();
      for (const sheet of ['roundedCorners', 'frostedGlass']) {
        await page.addStyleTag({path:kernel+'src/vs/workbench/contrib/modernUI/browser/media/'+sheet+'.css'});
      }
      await page.addStyleTag({content:`:root {
        --vscode-editorWidget-background:var(--vscode-sideBar-background);
        --vscode-menu-background:var(--vscode-sideBar-background);
        --vscode-widget-shadow:#0003; --vscode-shadow-lg:0 6px 20px #0003;
        --vscode-cornerRadius-small:4px; --vscode-cornerRadius-large:8px; --vscode-strokeThickness:1px;
        --vscode-editor-foreground:var(--vscode-foreground); --vscode-input-border:var(--vscode-panel-border);
      }`});
      await page.locator('.monaco-workbench').evaluate(root=>root.classList.add('modern-ui-frosted-glass'));
      await project.hover();
      await page.locator('.lp-workbench-tip:popover-open').waitFor();
      await page.screenshot({path:fileURLToPath(new URL(stem+'-project-hover.png',proof))});
      await project.click({button:'right'});
      await page.getByRole('menu').waitFor();
      await page.locator('.studio-workbench-menu .codicon-pin').first().waitFor();
      await page.screenshot({path:fileURLToPath(new URL(stem+'-workbench-menu.png',proof))});
      const menu = page.locator('.studio-workbench-menu.monaco-menu-container');
      const checkSurface = async (surface, inner) => {
        for (const glass of [true, false]) {
          const geometry = await surface.evaluate((outer, {inner, glass}) => {
            outer.closest('.monaco-workbench').classList.toggle('modern-ui-frosted-glass',glass);
            const face = outer.querySelector(inner);
            const layers = [outer, outer.querySelector(':scope > .monaco-scrollable-element'), face].filter(Boolean);
            return {
              extraWidth: outer.offsetWidth - face.offsetWidth,
              extraHeight: outer.offsetHeight - face.offsetHeight,
              radii: new Set(layers.map(el=>getComputedStyle(el).borderTopLeftRadius)).size,
              shadows: layers.filter(el=>getComputedStyle(el).boxShadow!=='none').length,
              glassBehindDialog: outer.matches('.dialog-shadow') && getComputedStyle(outer,'::before').content!=='none',
            };
          },{inner,glass});
          assert.deepEqual(geometry,{extraWidth:0,extraHeight:0,radii:1,shadows:1,glassBehindDialog:false});
        }
        await page.locator('.monaco-workbench').evaluate(root=>root.classList.add('modern-ui-frosted-glass'));
      };
      await checkSurface(menu, '.monaco-menu');
      await page.keyboard.press('Escape');
      await page.locator('#lp-tab-library').click();
      await page.locator('.lp-location .lp-current-page').getByText(language === 'zh-cn' ? '仓库' : 'Library').waitFor();
      await page.screenshot({path:fileURLToPath(new URL(stem+'-library.png',proof))});
      const librarySearch = page.locator('.lp-library .lp-query');
      await checkTyping(librarySearch,'.lp-search-field','Project');
      await librarySearch.fill('');
      await page.locator('.lp-library-actions .lp-primary').click();
      const creation = page.locator('.dialog-shadow:has(> .studio-create-dialog)');
      await creation.waitFor();
      await page.screenshot({path:fileURLToPath(new URL(stem+'-create-dialog.png',proof))});
      await checkSurface(creation, '.studio-create-dialog');
      await checkTyping(creation.locator('input[data-field="projectName"]'),'.monaco-inputbox','Example');
      const viewport = page.viewportSize();
      for (const width of [viewport.width, 375]) {
        await page.setViewportSize({ ...viewport, width });
        const [name, directory] = await creation.locator('.studio-create-field').evaluateAll(items => items.map(field => ({
          label: field.querySelector('label').getBoundingClientRect(), input: field.querySelector('input').getBoundingClientRect(),
        })));
        assert.ok(directory.label.top >= name.input.bottom, 'the name input must not cover the parent folder label');
        assert.equal(directory.input.height, name.input.height);
        if (width === 375) await page.screenshot({path:fileURLToPath(new URL(stem+'-create-compact.png',proof))});
      }
      await page.setViewportSize(viewport);
      await page.keyboard.press('Escape');
      await creation.waitFor({state:'detached'});
      await page.locator('.lp-library-actions .lp-outline').click();
      await page.screenshot({path:fileURLToPath(new URL(stem+'-import.png',proof))});
      await page.keyboard.press('Escape');
      await checkLaunchpadResources({ page, language, hasAccountService });
      await page.evaluate(()=>window.addSearchProject());
      const zh=language==='zh-cn', title=zh?'每周报告':'Weekly report';
      await page.locator('.lp-chat-tree .lp-chat-link').filter({hasText:title}).first().waitFor();
      const quick=page.locator('.quick-input-widget'), field=quick.locator('.quick-input-box input');
      await page.locator('.lp-command-center').click();
      await quick.getByText(zh?'快捷操作':'Quick actions',{exact:true}).waitFor();
      await quick.getByText(zh?'新对话':'New conversation',{exact:true}).waitFor();
      await page.screenshot({path:fileURLToPath(new URL(stem+'-workbench-search.png',proof))});
      await field.fill('stale');
      await page.waitForFunction(()=>typeof window.releaseSearch==='function');
      await field.fill(zh?'你好':'hello');
      await page.evaluate(()=>window.releaseSearch());
      const record=quick.getByRole('option').filter({hasText:title});
      await record.getByText(zh?'你好 · 会议记录已整理':'hello · Meeting notes',{exact:true}).waitFor();
      assert.equal(await quick.getByText(/stale/).count(),0);
      assert.equal(await field.evaluate(el=>getComputedStyle(el.closest('.monaco-inputbox')).outlineStyle),'none');
      await page.screenshot({path:fileURLToPath(new URL(stem+'-message-match.png',proof))});
      await page.setViewportSize({...viewport,width:375});
      await page.locator('.lp-sidebar .lp-command-center').waitFor({state:'attached'});
      await record.waitFor();
      assert.ok(await quick.evaluate(node => node.getBoundingClientRect().right <= innerWidth && node.getBoundingClientRect().left >= 0));
      await page.screenshot({path:fileURLToPath(new URL(stem+'-message-compact.png',proof))});
      await page.setViewportSize(viewport);
      await field.press('Enter');
      await quick.waitFor({state:'hidden'});
      await page.locator('.lp-index-projects .lp-chat-link[aria-current=true]').filter({hasText:title}).waitFor();
      assert.equal(await page.locator('.lp-index-recent .lp-chat-link').filter({hasText:title}).getAttribute('aria-current'),'false');
      await page.evaluate(() => window.cleanup());
      assert.deepEqual(errors, []);
      await page.close();
      console.log(`${stem}: persistent sidebar, drawer and About resources passed`);
      continue;
    }
    if (downloadsOnly) {
      page.setDefaultTimeout(6000);
      await page.evaluate(() => window.activateProjects());
      await page.locator('#lp-tab-library').click();
      await checkDownloads(page, (en, zh) => language === 'zh-cn' ? zh : en,
        name => page.screenshot({ path: fileURLToPath(new URL(`${stem}-${name}.png`, proof)) }));
      await page.evaluate(() => window.cleanup());
      assert.deepEqual(errors, []);
      await page.close();
      console.log(`${stem}: Downloads and preview extensions passed`);
      continue;
    }
    if (storeOnly) {
      const t = (en, zh) => language === 'zh-cn' ? zh : en;
      await page.evaluate(() => window.activateProjects());
      await checkStoreExperience({ page, t, hasAccountService });
      await page.evaluate(() => window.cleanup());
      assert.deepEqual(errors, []);
      await page.close();
      console.log(`${stem}: ${hasAccountService ? 'shared Store tab, retry and retained navigation' : 'offline catalog and example creation'} passed`);
      continue;
    }
    if (searchOnly) {
      page.setDefaultTimeout(6000);
      await page.evaluate(() => window.activateProjects());
      await page.locator('.lp-library-index .lp-index-row').getByText('Project 8', { exact: true }).waitFor({state:'attached'});
      const screenshot = name => page.screenshot({ path: fileURLToPath(new URL(`${stem}-${name}.png`, proof)) });
      await checkLaunchpadSearch({ page, language, hasAccountService, screenshot });
      await checkProjectWindowActions(page, language, hasAccountService, screenshot);
      await page.evaluate(() => window.cleanup());
      assert.deepEqual(errors, []);
      await page.close();
      console.log(`${stem}: Launchpad avatars, native Quick Pick and project-window actions passed`);
      continue;
    }
    if (accountProjectLoadingOnly) {
      await checkAccountProjectLoading(page, language, hasAccountService);
      await page.evaluate(() => window.cleanup());
      assert.deepEqual(errors, []);
      await page.close();
      console.log(`${stem}: recent projects wait for the resolved account or local profile`);
      continue;
    }
    await checkProjectStatusGuide(page, language);
    if (builtinProjectsOnly) {
      await checkBuiltinProjects(page, language, () => page.screenshot({ path: fileURLToPath(new URL(stem+'-builtin-projects.png', proof)) }));
      await page.evaluate(() => window.cleanup());
      assert.deepEqual(errors, []);
      await page.close();
      console.log(stem + ': built-in library grouping, menu, and release window actions passed');
      continue;
    }
    if (statusGuideOnly) {
      await page.evaluate(() => window.cleanup());
      assert.deepEqual(errors, []);
      await page.close();
      console.log(`${stem}: project status legend, mouse and keyboard interaction, and narrow layout passed`);
      continue;
    }
    if (folderBotsOnly) {
      await checkFolderBotStartup({ page, hasAccountService });
      await checkFolderBotBranches({ page, language, hasAccountService,
        screenshot: name => page.screenshot({ path: fileURLToPath(new URL(stem+'-'+name+'.png', proof)) }) });
      await page.evaluate(() => window.cleanup());
      assert.deepEqual(errors, []);
      await page.close();
      console.log(`${stem}: folder Bot first paint, creation, library branches and filters passed`);
      continue;
    }
    if (profileRowsOnly) {
      const t = (en, zh) => language === 'zh-cn' ? zh : en;
      await page.evaluate(() => { window.activateProjects(); if (window.hasAccountService) { window.prewarm(); } });
      await page.locator('#lp-tab-profile').click();
      const profile = page.locator('#lp-page-profile');
      await checkProfileAccountConnection({ page, profile, t, hasAccountService });
      await checkProfileRowInteractions({ page, profile, t, hasAccountService,
        screenshot: name => page.screenshot({ path: fileURLToPath(new URL(stem+'-'+name+'.png',proof)) }) });
      await page.evaluate(() => window.cleanup());
      assert.deepEqual(errors, []);
      await page.close();
      console.log(`${stem}: profile account states, row navigation, menus, dates and unread indicators passed`);
      continue;
    }
    if (notificationsOnly) {
      const t=(en,cn)=>language==='zh-cn'?cn:en;
      await page.evaluate(()=>{window.activateProjects();window.notify('Local error',true);});
      await page.locator('.lp-latest-notice').getByText('Local error: Workflow').waitFor();
      await page.locator('#lp-tab-notifications').click();
      const center=page.locator('#lp-page-notifications');
      await center.getByRole('heading',{name:t('Notifications','通知中心'),exact:true}).waitFor();
      const rows=center.locator('.lp-notice-row');
      const showDetails=async row=>{
        await row.locator('.lp-notice-main').click({button:'right'});
        await page.getByRole('menuitem',{name:t('View details','查看详情'),exact:true}).click({delay:150});
      };
      await rows.filter({hasText:'Local error'}).waitFor();
      await page.locator('#lp-tab-library').click();
      const warm = await page.evaluate(() => {
        const count = () => window.actions.filter(([id,,op]) => id === 'studio.internalNotifications' && op.kind === 'page').length;
        const first = count();
        const row = document.querySelector('.lp-notice-row');
        const start = performance.now();
        document.querySelector('#lp-tab-notifications').click();
        const visible = !!document.querySelector('.lp-notice-row')?.getClientRects().length;
        return { calls: count()-first, visible, stable: row === document.querySelector('.lp-notice-row'),
          loading: !!document.querySelector('.lp-notice-status .studio-loading-inline'), ms: performance.now()-start };
      });
      assert.ok(warm.visible && warm.stable && !warm.loading && !warm.calls, JSON.stringify(warm));
      console.log(stem+' cached inbox visible in the same click, no request, '+warm.ms.toFixed(1)+' ms');
      assert.equal(await rows.filter({hasText:'Transient editor error'}).count(),0);
      assert.equal(await center.getByRole('checkbox').count(),0);
      assert.equal(await center.getByRole('button',{name:t('Mark as read','标为已读'),exact:true}).count(),0);
      const localRow=rows.filter({hasText:'Local error'});
      const unreadDot=row=>row.getByRole('img',{name:t('Unread','未读'),exact:true});
      const allRead=center.getByRole('button',{name:t('Mark all as read','全部已读'),exact:true});
      await unreadDot(localRow).waitFor();
      await localRow.locator('.lp-notice-mark[data-icon=failure] img').waitFor();
      await page.locator('.lp-latest-notice .lp-notice-mark img').waitFor();
      assert.equal(await rows.locator('.lp-notice-mark').count(),await rows.count());
      assert.equal(await localRow.locator('.lp-notice-mark img').evaluate(img=>img.naturalWidth),64);
      if(hasAccountService){
        await rows.locator('.lp-notice-mark[data-icon=chat] img').waitFor();
        assert.equal(await rows.locator('.lp-notice-mark[data-icon=store] img').count(),0);
      }
      assert.equal(await localRow.locator('.lp-notice-title').evaluate(el=>getComputedStyle(el).fontWeight),'600');
      assert.equal(await page.locator('#lp-tab-library').locator('..').locator('.lp-notice-count').textContent(),'1');
      if(hasAccountService){
        assert.equal(await page.locator('#lp-tab-store').locator('..').locator('.lp-notice-count').textContent(),'1');
        assert.equal(await page.locator('#lp-tab-profile').locator('..').locator('.lp-notice-count').textContent(),'3');
        await page.locator('#lp-tab-store').locator('..').locator('.lp-notice-count').click();
        await rows.filter({hasText:'Review approved'}).waitFor();assert.equal(await rows.count(),1);
        await page.locator('#lp-tab-notifications').click();
        await rows.filter({hasText:'Team'}).waitFor();
      }
      await center.getByRole('searchbox').fill('Local');
      await page.waitForFunction(()=>document.querySelectorAll('.lp-notice-row').length===1);
      assert.ok(await allRead.isDisabled());
      await center.getByRole('searchbox').fill('');
      await center.locator('.lp-notice-head .lp-notice-actions button:enabled').waitFor();
      await page.locator('#lp-tab-notifications').focus();
      await page.screenshot({path:fileURLToPath(new URL(stem+'-inbox.png',proof))});
      if(process.argv.includes('--document-inbox') && hasAccountService) {
        await page.evaluate(()=>window.translateInboxExample());
        await rows.filter({hasText:t('Run failed','运行失败')}).waitFor();
        const example=rows.filter({hasText:t('Project package approved','项目代码审核通过')});
        await showDetails(example);
        await example.getByRole('button',{name:t('Archive','归档')}).waitFor();
        await center.locator('.lp-notice-detail').getByRole('button',{name:t('Close','关闭')}).click();
        await page.mouse.move(4,4);
        await page.screenshot({path:fileURLToPath(new URL(stem+'-inbox-doc.png',proof))});
        await page.evaluate(()=>window.cleanup());assert.deepEqual(errors,[]);await page.close();continue;
      }
      if(hasAccountService){
        const review=rows.filter({hasText:'Review approved'});
        const openCalls = () => page.evaluate(() => window.actions.filter(([id,,op]) =>
          id === 'studio.internalNotifications' && op.kind === 'open' && op.id === 'review').length);
        const beforeOpen = await openCalls();
        await unreadDot(review).click();
        await unreadDot(review).waitFor({state:'detached'});
        assert.equal(await center.locator('.lp-notice-detail').isVisible(),false);
        assert.ok(await page.evaluate(()=>window.actions.some(([id,,op])=>id==='studio.internalNotifications'&&op.kind==='settings'&&op.id==='review')));
        await showDetails(review);
        const details = center.locator('.lp-notice-detail');
        await details.getByText('Review approved').waitFor();
        await details.getByRole('button', { name: t('Open in Web', '在 Web 中打开') }).waitFor();
        assert.equal(await details.getByRole('button', { name: t('Open in Studio', '在 Studio 中打开') }).count(), 0);
        assert.equal(await openCalls(), beforeOpen, 'Fresh page data also supplies the notification detail');
        await page.locator('#lp-tab-store').locator('..').locator('.lp-notice-count:visible').waitFor({state:'detached'});
        await page.keyboard.press('Escape');
        assert.ok(await review.locator('.lp-notice-main').evaluate(el=>el.ownerDocument.activeElement===el));
        assert.equal(await page.locator('#lp-tab-profile').locator('..').locator('.lp-notice-count').textContent(),'3');

        await page.evaluate(() => window.addOnlineNotices([
          {id:'receipt',title:'Top-up completed',detail:'CNY 100',kind:'order.completed',target:{type:'orders'}},
          {id:'plan',title:'Plan activated',detail:'Monthly plan',kind:'order.completed',target:{type:'orders',ref:'plans'}},
          {id:'model',title:'Model prices updated',detail:'System model',kind:'model.updated',category:'models',target:{type:'models'}},
          {id:'welcome',title:'Welcome pack',kind:'ai.welcome-pack',category:'models',task:'open',target:{type:'account'}},
          {id:'pending-order',title:'Payment is due',detail:'CNY 70',kind:'order.pending',target:{type:'orders'}},
        ]));
        const receipt = rows.filter({ hasText: 'Top-up completed' });
        const inStudio = details.getByRole('button', { name: t('Open in Studio', '在 Studio 中打开') });
        const inWeb = details.getByRole('button', { name: t('Open in Web', '在 Web 中打开') });
        const settingsTitle = t('Settings', '设置');
        const settings = page.frameLocator('iframe[title="' + settingsTitle + '"]');
        const closeSettings = page.getByRole('button', { name: t('Close Settings', '关闭 设置'), exact: true });
        const opened = () => page.evaluate(() => window.actions.filter(([id,,op]) =>
          id === 'studio.internalNotifications' && ['settings', 'studio'].includes(op.kind)).at(-1)[2]);
        const checkStudio = async (section, reveal) => {
          await settings.locator('#settings-main[data-page="' + section + '"]').waitFor();
          assert.deepEqual(await page.evaluate(() => window.settingsDestination), {section, ...(reveal && {reveal})});
          await closeSettings.click();
        };

        await receipt.locator('.lp-notice-main').click();
        await checkStudio('account', 'overview');
        assert.equal(await details.isVisible(), false);
        assert.deepEqual(await opened(), { kind: 'studio', id: 'receipt', destination: 'overview' });
        await unreadDot(receipt).waitFor({state:'detached'});
        await showDetails(receipt);
        assert.ok(await inStudio.evaluate(button => button.classList.contains('lp-primary')));
        await inWeb.click();
        assert.deepEqual(await opened(), { kind: 'settings', id: 'receipt' });
        await inStudio.click();
        await checkStudio('account', 'overview');
        await page.keyboard.press('Escape');

        await rows.filter({hasText:'Plan activated'}).locator('.lp-notice-main').press('Enter');
        await checkStudio('account', 'plans');
        await rows.filter({hasText:'Model prices updated'}).locator('.lp-notice-main').click();
        await checkStudio('models');
        await showDetails(rows.filter({ hasText: 'Welcome pack' }));
        await inStudio.waitFor();
        assert.equal(await inWeb.count(), 0);
        await inStudio.click();
        await checkStudio('account');
        assert.deepEqual(await opened(), { kind: 'studio', id: 'welcome', destination: 'account' });
        await page.keyboard.press('Escape');
        const pending = rows.filter({hasText:'Payment is due'});
        await pending.locator('.lp-notice-main').click();
        assert.deepEqual(await opened(), { kind: 'settings', id: 'pending-order' });
        await showDetails(pending);
        assert.ok(await inWeb.evaluate(button => button.classList.contains('lp-primary')));
        await inStudio.click();
        await checkStudio('account', 'orders');
        await page.keyboard.press('Escape');
      }
      await page.waitForFunction(()=>window.trayState?.items.some(item=>item.title==='Local error'));
      await page.evaluate(async()=>{
        const {id,icon,time,avatar}=window.trayState.items.find(n=>n.title==='Local error');
        if(!avatar?.startsWith('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEgAAABI')) throw new Error('Missing 72px project thumbnail');
        if(window.trayState.items.find(n=>n.id==='review')?.avatar) throw new Error('Unexpected remote image in tray');
        if(icon!=='failure'||!time) throw new Error('Missing task metadata in tray preview');
        const chat=window.trayState.items.find(n=>n.icon==='chat');
        if(window.hasAccountService && chat?.chatCount!==2) throw new Error('Missing tray conversation count');
        await window.trayAction('center','openCenter');
        if(!window.trayActionResult.success) throw new Error('Could not open the notification center from the tray');
        await window.trayAction('wrong-scope',{open:id},'stale');
        if(window.trayActionResult.success) throw new Error('A stale tray preview was accepted');
        await window.trayAction('open',{open:id});
      });
      assert.equal(await page.evaluate(()=>window.trayActionResult.success),true);
      assert.equal(await center.locator('.lp-notice-detail').isVisible(),false);
      await unreadDot(localRow).waitFor({state:'detached'});
      await showDetails(localRow);
      await center.locator('.lp-notice-detail').getByText('Local error').waitFor();
      await center.locator('.lp-notice-detail .lp-notice-mark[data-icon=failure] img').waitFor();
      await page.keyboard.press('Escape');
      await rows.filter({hasText:'Local error'}).getByRole('button',{name:t('Archive','归档')}).click();
      await rows.filter({hasText:'Local error'}).waitFor({state:'detached'});
      await center.getByRole('button',{name:t('Archived','已归档')}).click();
      await rows.filter({hasText:'Local error'}).getByRole('button',{name:t('Restore','恢复')}).click();
      await rows.filter({hasText:'Local error'}).waitFor({state:'detached'});
      await center.getByRole('button',{name:t('All','全部'),exact:true}).click();
      await page.evaluate(()=>window.notify('Read by opening'));
      const fresh=rows.filter({hasText:'Read by opening'});
      await unreadDot(fresh).waitFor();
      await center.getByRole('button',{name:t('Unread','未读'),exact:true}).click();
      await page.evaluate(()=>{window.markAllFails=true;});
      await page.setViewportSize({width:660,height:660});
      await fresh.locator('.lp-notice-main').press('Enter');
      await center.locator('.lp-notice-status button').waitFor();
      assert.equal(await center.locator('.lp-notice-detail').isVisible(),false);
      await showDetails(fresh);
      const details=center.locator('.lp-notice-detail');
      await details.getByText('Read by opening').waitFor();
      await details.getByRole('status').waitFor();
      assert.ok(await details.evaluate(el=>el.clientWidth>=el.scrollWidth));
      assert.equal(await unreadDot(fresh).count(),1);
      await page.evaluate(()=>{window.markAllFails=false;});
      await details.getByRole('button',{name:t('Retry','重试')}).click();
      await fresh.waitFor({state:'detached'});
      assert.equal(await details.getByText('Read by opening').count(),1);
      await details.getByRole('button',{name:t('Close','关闭')}).click();
      await page.setViewportSize({width:1120,height:680});
      await center.getByRole('button',{name:t('All','全部'),exact:true}).click();
      await fresh.waitFor();
      assert.equal(await unreadDot(fresh).count(),0);
      await page.evaluate(()=>{window.notify('Local first');window.notify('Local second');});
      await rows.filter({hasText:'Local second'}).waitFor();
      // The first page has already been read. The local count includes later pages.
      await page.evaluate(()=>{window.noticePageSize=1;});
      const origin=center.getByRole('combobox',{name:t('Online and local','线上和本地')});
      await origin.selectOption('local');
      await center.getByRole('button',{name:t('Next','下一页')}).waitFor();
      assert.equal(await rows.count(),1);
      assert.equal(await unreadDot(rows).count(),0);
      assert.ok(await allRead.isEnabled());
      await allRead.click();
      await page.waitForFunction(()=>window.localNotices().every(n=>n.read));
      await center.locator('.lp-notice-head .lp-notice-actions button:disabled').waitFor();
      assert.equal(await center.locator('.lp-notice-row.unread').count(),0);
      await page.evaluate(()=>{window.noticePageSize=undefined;});
      await origin.selectOption('');
      await fresh.waitFor();
      if(!hasAccountService)assert.ok(await allRead.isDisabled());
      const assistantId = await page.evaluate(()=>{
        window.notify('Assistant task',true);
        const item=window.localNotices()[0];
        item.assistant={folder:'file:///projects/notification-folder'};
        item.target={type:'run',ref:'a3aca697-b086-459b-84e4-d357ad2d9fb2',entry:'main',session:crypto.randomUUID(),id:'assistant-'+crypto.randomUUID()};
        window.refreshSocial();
        return item.id;
      });
      const assistant=rows.filter({hasText:'Assistant task'});
      await assistant.waitFor();
      await page.waitForFunction(id=>window.trayState?.items.some(row=>row.id===id),assistantId);
      await page.evaluate(id=>window.trayAction('assistant',{open:id}),assistantId);
      assert.equal(await page.evaluate(()=>window.trayActionResult.success),'external');
      assert.equal(await page.evaluate(()=>window.openRequests.at(-1).openables[0].path),'/projects/notification-folder');
      assert.equal(await page.evaluate(()=>window.openRequests.at(-1).studioProjectEntry.assistantNotice),assistantId);
      await unreadDot(assistant).waitFor({state:'detached'});
      await page.evaluate(()=>{window.setScopedProjectWindow(301,undefined,true,'/projects/notification-folder');window.assistantFocus=undefined;});
      await assistant.locator('.lp-notice-main').press('Enter');
      await page.waitForFunction(id=>window.assistantFocus?.entry.assistantNotice===id&&window.actions.some(([name,id])=>name==='focus'&&id===301),assistantId);
      assert.equal(await center.locator('.lp-notice-detail').isVisible(),false);
      await showDetails(assistant);
      await page.evaluate(()=>{window.assistantFocus=undefined;});
      await center.locator('.lp-notice-detail').getByRole('button',{name:t('Open','前往查看')}).click();
      await page.waitForFunction(id=>window.assistantFocus?.entry.assistantNotice===id,assistantId);
      await page.keyboard.press('Escape');
      if(hasAccountService) {
        await unreadDot(rows.filter({hasText:'Erin'})).waitFor();
        await allRead.click();
        await page.waitForFunction(()=>window.trayState?.count===2&&!window.trayState.canMarkRead);
        await unreadDot(rows.filter({hasText:'Team'})).waitFor();
        await page.waitForFunction(()=>document.querySelector('.lp-notice-head .lp-notice-actions button')?.disabled);
        await center.getByRole('button',{name:t('Pending','待处理'),exact:true}).click();
        await showDetails(rows.filter({hasText:'Erin'}));
        await center.locator('.lp-notice-detail').getByRole('button',{name:t('Accept','同意')}).click();
        await rows.filter({hasText:'Erin'}).waitFor({state:'detached'});
        await page.evaluate(()=>window.updateAccount({scopeKey:'b'.repeat(64)}));
        await page.waitForFunction(()=>window.trayState?.count===0);
        assert.equal(await center.getByText('Local error').count(),0);
      }
      await page.evaluate(() => window.seedProjectNotices());
      const grouped = rows.filter({ hasText: 'Grouped project' });
      await unreadDot(grouped).waitFor();
      assert.equal(await grouped.count(), 1);
      await grouped.locator('.lp-notice-main').click();
      const history = center.locator('.lp-notice-history');
      await history.getByRole('heading', { name: t('Notification history', '通知历史'), exact: true }).waitFor();
      await history.getByText('Latest run', { exact: true }).waitFor();
      await unreadDot(grouped).waitFor({ state: 'detached' });
      assert.deepEqual(await history.locator('h4').allTextContents(), ['Latest run', 'Earlier run']);
      await history.getByRole('button', { name: t('Load older notifications', '加载更早的通知'), exact: true }).click();
      await history.getByText('Oldest run', { exact: true }).waitFor();
      assert.deepEqual(await history.locator('h4').allTextContents(), ['Latest run', 'Earlier run', 'Oldest run']);
      await page.evaluate(()=>window.cleanup());assert.deepEqual(errors,[]);await page.close();
      console.log(stem+': unified inbox, actions, badges, scope isolation and chat independence passed');
      continue;
    }
    await checkLibraryExperience({ page, language, hasAccountService, checkEditorSashes, checkProjectDrop,
      screenshot: name => page.screenshot({path:fileURLToPath(new URL(stem+'-'+name+'.png',proof))}), loads:()=>loads });
    if (hasAccountService) {
      await page.evaluate(() => {
        window.updateAccount({status:'authenticated',hasAccount:true,scopeKey:'a'.repeat(64)});
        window.notify('Local Studio notification');
        window.refreshInbox();
      });
      await page.waitForFunction(()=>window.trayState?.items.some(item=>item.title==='Local Studio notification'));
      await page.evaluate(async()=>{window.serviceAccountScope='b'.repeat(64);await window.trayAction('stale','markAllRead');delete window.serviceAccountScope;});
      assert.equal(await page.evaluate(()=>window.trayActionResult.success),false);
      await page.evaluate(()=>window.trayAction('read-all','markAllRead'));
      await page.waitForFunction(()=>window.trayActionResult?.success&&window.trayState.count===2);
    }
    await page.evaluate(()=>window.cleanup()); assert.deepEqual(errors,[]); await page.close(); console.log(`${language}: launchpad resources, layout, keyboard actions, window changes, library import, drag and drop, creation${hasAccountService?', account and settings':''} passed`);
  }
} finally { await browser.close(); }
