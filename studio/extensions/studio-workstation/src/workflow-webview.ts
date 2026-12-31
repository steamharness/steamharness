import type { WindowAppearance } from './project-window-appearance';
import { markdownMenuActions } from './webview-context-menu-types.ts';
export interface ProjectWindowChrome { active: boolean; projectUri?: string; height: number; left: number; right: number; revision: number; railHeight?: number; footerHeight?: number; toolsOnly?: boolean }
export interface ConversationSelection { id: string; revision: string; linked?: boolean; entry?: boolean; resume?: true }
interface ProjectFrameDetails { version: 1; revision: string; localUsage: boolean; webCredentials?: boolean }
const projectConversationPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const projectConversationId = (value: unknown): value is string => typeof value === 'string' && projectConversationPattern.test(value);
const escape = (value: string): string => value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]!));

const openingStyle = `#workflow-opening{position:absolute;inset:0;z-index:1;display:grid;place-items:center;padding:16px;overflow:auto;scrollbar-width:thin;scrollbar-color:transparent transparent;background:var(--vscode-editor-background);color:var(--vscode-descriptionForeground,var(--vscode-foreground));font:var(--vscode-font-size,13px) var(--vscode-font-family,sans-serif)}
#workflow-opening:hover{scrollbar-color:var(--vscode-scrollbarSlider-background) transparent}
#workflow-opening[hidden]{display:none}#workflow-opening span{display:flex;align-items:center;gap:10px;min-width:0;overflow-wrap:anywhere;user-select:text}
#workflow-opening i{box-sizing:border-box;flex:none;width:16px;height:16px;border:2px solid var(--vscode-progressBar-background,currentColor);border-inline-end-color:transparent;border-radius:50%;animation:workflow-opening-spin .8s linear infinite}
@keyframes workflow-opening-spin{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){#workflow-opening i{animation:none}}`;
const openingLabel = (label: string): string => `<div id="workflow-opening" role="status"><span><i aria-hidden="true"></i>${escape(label)}</span></div>`;

export function projectOpeningHtml(label: string, language: string, nonce: string): string {
  return `<!doctype html><html lang="${escape(language)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}';">
    <style nonce="${nonce}">html,body{margin:0;height:100%;background:var(--vscode-editor-background)}${openingStyle}</style></head>
    <body>${openingLabel(label)}</body></html>`;
}

export function projectFrameHtml(url: string, title: string, projectUri: string, theme: 'light' | 'dark', nonce: string, language = 'en', windowChrome?: ProjectWindowChrome, conversationView?: 'new' | 'restore', projectSetup = false, platform = false, nativeDownload = true, selection?: ConversationSelection, features?: { contextMenuId?: string; botChats?: boolean; workflowWorkbench?: boolean; kanbanLaunch?: boolean | 'legacy'; showScheduledRun?: string; projectDetails?: ProjectFrameDetails; projectAppearance?: WindowAppearance; isolateLegacyAppearance?: boolean; localFilePaths?: boolean; attachmentPreview?: boolean; loadingLabel?: string; rememberConversation?: boolean }): string {
  const address = new URL(url);
  if (address.protocol !== 'http:' && address.protocol !== 'https:') { throw new Error('Invalid SteamHarness Web URL.'); }
  const locale = language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
  address.searchParams.set('projectLocale', locale);
  if (features?.kanbanLaunch) address.searchParams.set('studioKanban', features.kanbanLaunch === 'legacy' ? 'legacy' : '1');
  const literal = (value: string | ProjectWindowChrome | ConversationSelection | ProjectFrameDetails | WindowAppearance | undefined): string => (JSON.stringify(value) ?? 'undefined').replace(/</g, '\\u003c');
  const tracksConversation = !!(conversationView || selection);
  const loadingLabel = features?.loadingLabel;
  return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src ${escape(address.origin)}; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
    <style nonce="${nonce}">html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:var(--vscode-editor-background)}iframe{display:block;width:100%;height:100%;border:0}
    #legacy-store-update{position:absolute;z-index:2;top:var(--store-upgrade-top);left:var(--store-upgrade-left);box-sizing:border-box;display:flex;align-items:center;justify-content:center;gap:5px;padding-inline:9px;min-inline-size:24px;max-inline-size:calc(100% - 8px);block-size:24px;font-size:12px;font-weight:600;font-variant-numeric:tabular-nums;border-radius:999px;cursor:pointer;
      --update-accent:color-mix(in srgb,var(--vscode-charts-green,var(--vscode-testing-iconPassed)) 55%,var(--vscode-textLink-foreground));
      color:color-mix(in srgb,var(--update-accent) 72%,var(--vscode-editor-foreground));
      border:1px solid var(--vscode-contrastBorder,color-mix(in srgb,var(--update-accent) 23%,transparent));
      background:color-mix(in srgb,var(--update-accent) 11%,var(--vscode-editor-background))}
    body[data-store-upgrade-docked] iframe{height:calc(100% - var(--store-upgrade-inset));margin-top:var(--store-upgrade-inset)}
    #legacy-store-update[hidden],#legacy-store-update-label:empty{display:none}#legacy-store-update-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}#legacy-store-update svg{flex:none}#legacy-store-update:hover:not([aria-disabled=true]){background:color-mix(in srgb,var(--update-accent) 19%,var(--vscode-editor-background))}#legacy-store-update:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:2px}#legacy-store-update[aria-disabled=true]{cursor:progress}${loadingLabel ? openingStyle + 'iframe[inert]{visibility:hidden}' : ''}</style></head>
    <body><span id="legacy-store-update" role="button" tabindex="0" hidden><svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M5 16a5 5 0 0 1 .5-9.4A7 7 0 0 1 19 9a4 4 0 0 1 0 7.5M12 12v9m-4-4 4 4 4-4"/></svg><span id="legacy-store-update-label" aria-live="polite"></span></span><iframe id="workflow-frame" title="${escape(title)}"${loadingLabel ? ' inert' : ''} allow="clipboard-read; clipboard-write; microphone *" sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-popups allow-modals"></iframe>${loadingLabel ? openingLabel(loadingLabel) : ''}
    <script nonce="${nonce}">
      const vscode=acquireVsCodeApi(),frame=document.getElementById('workflow-frame'),origin=${literal(address.origin)},projectDetails=${literal(features?.projectDetails)};
      const legacyStoreUpdate=document.getElementById('legacy-store-update'),legacyStoreUpdateLabel=document.getElementById('legacy-store-update-label');
      let storeUpdate,supportsStoreUpdate=false,supportsStoreProgress=false,storeUpdateTimer,dragSurface,reserveUpgradeSpace=0,lastMenuWidth;
      frame.addEventListener('load',()=>{lastMenuWidth=undefined;});
      const drawLegacyStoreUpdate=()=>{
        const version=storeUpdate?.version;
        const phase=supportsStoreUpdate&&storeUpdate?.phase==='ready'?'confirming':storeUpdate?.phase;
        legacyStoreUpdate.hidden=supportsStoreProgress||supportsStoreUpdate&&!phase||typeof version!=='string'||!/^\\d+\\.\\d+\\.\\d+$/.test(version);
        const feedback=phase==='downloading'?${literal(locale==='zh-CN'?'正在下载更新…':'Downloading update…')}
          :phase==='ready'?${literal(locale==='zh-CN'?'下载完成 · 安装':'Downloaded · Install')}
          :phase==='confirming'?${literal(locale==='zh-CN'?'等待安装确认…':'Waiting for confirmation…')}
          :phase==='installing'?${literal(locale==='zh-CN'?'正在安装更新…':'Installing update…')}:'';
        const caption=legacyStoreUpdate.hidden?'':feedback||${literal(locale==='zh-CN'?'更新 v':'Update v')}+version;
        if(legacyStoreUpdateLabel.textContent!==caption)legacyStoreUpdateLabel.textContent=caption;
        const width=legacyStoreUpdate.offsetWidth;
        const fullChrome=windowChrome?.active===true&&windowChrome?.toolsOnly!==true;
        const chromeHeight=fullChrome?windowChrome.height:0;
        const nativeLeft=fullChrome?(windowChrome?.left??0):0;
        const nativeRight=fullChrome?(windowChrome?.right??0):0;
        const fitsTitlebar=!legacyStoreUpdate.hidden&&fullChrome&&innerWidth-nativeLeft-nativeRight>=width+8;
        const docked=!legacyStoreUpdate.hidden&&!fitsTitlebar;
        const left=fitsTitlebar?nativeLeft+4:Math.max(4,innerWidth-width-8);
        const top=fitsTitlebar?Math.max(0,Math.floor((chromeHeight-24)/2)):chromeHeight+4;
        let regions=dragSurface?.regions;
        if(fitsTitlebar&&regions){
          // Leave the upgrade control out of the native drag surface.
          regions=regions.flatMap(region=>{
            if(region.y>=top+24||region.y+region.height<=top||region.x>=left+width||region.x+region.width<=left)return [region];
            return [{...region,width:left-region.x},{...region,x:left+width,width:region.x+region.width-left-width}].filter(part=>part.width>0);
          }).slice(0,128);
        }
        const reserved=fitsTitlebar?width+8:0;
        if(reserveUpgradeSpace!==reserved){
          reserveUpgradeSpace=reserved;
          postHost({type:'workflow-host',windowChrome});
        }
        document.body.toggleAttribute('data-store-upgrade-docked',docked);
        if(fullChrome&&dragSurface){
          if(docked)clearDragRegions();
          else vscode.postMessage({type:'studio-window-drag-regions',version:1,width:dragSurface.width,height:dragSurface.height,regions});
        }
        if(legacyStoreUpdate.hidden)return;
        legacyStoreUpdate.style.setProperty('--store-upgrade-left',left+'px');
        legacyStoreUpdate.style.setProperty('--store-upgrade-top',top+'px');
        document.body.style.setProperty('--store-upgrade-inset',(chromeHeight+32)+'px');
        legacyStoreUpdate.title=(phase==='ready'?${literal(locale==='zh-CN'?'安装 ':'Install ')}
          :feedback?feedback+' ':${literal(locale==='zh-CN'?'更新到 ':'Update to ')})+version;
        legacyStoreUpdate.setAttribute('aria-label',legacyStoreUpdate.title);
        legacyStoreUpdate.setAttribute('aria-disabled',String(phase!=='ready'&&(!!phase||storeUpdate.busy===true)));
      };
      legacyStoreUpdate.addEventListener('click',()=>{
        if(legacyStoreUpdate.hidden||legacyStoreUpdate.getAttribute('aria-disabled')==='true')return;
        const install=storeUpdate.phase==='ready';
        storeUpdate={...storeUpdate,phase:install?'confirming':'downloading',busy:true};
        drawLegacyStoreUpdate();
        vscode.postMessage({type:'workflow-store-update',version:1,progress:true,apply:!install,install});
      });
      legacyStoreUpdate.addEventListener('keydown',event=>{
        if(event.key!=='Enter'&&event.key!==' ')return;
        event.preventDefault();
        if(!event.repeat)legacyStoreUpdate.click();
      });
      const isNative=()=>document.documentElement.dataset.vscodeNativeClipboard==='1';
      const localFilePaths=()=>${features?.localFilePaths === true}&&isNative();
      let previewTarget;
      let projectAppearance=${literal(features?.projectAppearance)};
      let theme=${literal(theme)},windowChrome=${literal(windowChrome)},editCommands=false,contextMenu=false,clipboardImageRequestId;
      const menuId=${literal(features?.contextMenuId)},markdownActions=${JSON.stringify(markdownMenuActions)};
      let menuSerial=0,markdownMenu;

      const postHost=message=>{
        // The legacy page already reserves space for the native title and controls.
        // Extend that same reservation so its title starts after the upgrade icon.
        if(reserveUpgradeSpace&&message.windowChrome?.active&&message.windowChrome?.toolsOnly!==true){
          message={...message,windowChrome:{...message.windowChrome,left:message.windowChrome.left+reserveUpgradeSpace}};
        }
        if(message.storeUpdate?.phase&&supportsStoreUpdate&&!supportsStoreProgress){
          message={...message,storeUpdate:{version:null}};
        }
        if(${features?.isolateLegacyAppearance === true}&&message.projectAppearance){
          const {projectAppearance,...rest}=message;frame.contentWindow.postMessage({...rest,projectAppearanceV2:projectAppearance},origin);
        }else frame.contentWindow.postMessage(message,origin);
      };
      const clearDragRegions=()=>vscode.postMessage({type:'studio-window-drag-regions',version:1,width:1,height:1,regions:[]});
      addEventListener('resize',drawLegacyStoreUpdate);
      const entryId=${literal(decodeURIComponent(address.pathname.match(/\/entries\/([^/]+)/)?.[1] ?? ''))};
      const saved=vscode.getState?.(),state={...(saved?.projectUri===${literal(projectUri)}&&saved?.entryId===entryId?saved:{}),projectUri:${literal(projectUri)},entryId};
      const validId=value=>typeof value==='string'&&${projectConversationPattern}.test(value);
      const validGitTurn=value=>typeof value==='string'&&value.length>0&&value.length<=512;
      const selection=${literal(selection)};
      const select=validId(selection?.id)&&validId(selection.revision)&&state.selectionRevision!==selection.revision;
      const viewId=select?selection.revision:validId(state.viewId)?state.viewId:validId(state.conversationView?.id)?state.conversationView.id:${literal(globalThis.crypto.randomUUID())};
      if(select)state.selectionRevision=selection.revision;
      state.viewId=viewId;
      const address=new URL(${literal(address.href)});address.searchParams.set('projectView',viewId);
      ${features?.botChats ? "address.searchParams.set('studioBotChats','1');" : ''}
      ${features?.workflowWorkbench ? "address.searchParams.set('studioProjectWorkbench','1');" : ''}
      ${tracksConversation ? `
      const previous=select?(selection.resume===true?{id:selection.id,resume:true}:{id:selection.id,linked:selection.linked!==false,entry:selection.entry}):state.conversationView?.conversation;
      state.conversationView={id:viewId,conversation:validId(previous?.id)?previous:${conversationView === 'new' ? '{id:viewId,create:true}' : 'undefined'}};
      const target=state.conversationView.conversation;
      if(target?.resume===true){
        address.searchParams.set('resumeConversation',target.id);
        address.searchParams.set('conversationId',viewId);
        address.searchParams.set('createConversation','1');
      }else if(target){
        address.searchParams.set('conversationId',target.id);
        if(target.entry===true)address.searchParams.set('entryConversation',target.id);
        if(target.linked===true)address.searchParams.set('studioConversation',target.id);
        else if(target.create===true)address.searchParams.set('createConversation','1');
      }
      ` : ''}
      vscode.setState(state);
      addEventListener('vscode-webview-exec-command',event=>{
        const command=typeof event.detail==='string'?event.detail:event.detail?.command;
        if(command==='paste'&&clipboardImageRequestId){
          event.preventDefault();postHost({type:'workflow-host',clipboardImage:{version:1,requestId:clipboardImageRequestId,image:event.detail?.clipboard?.image}});clipboardImageRequestId=undefined;return;
        }
        if(!editCommands||document.activeElement!==frame&&!contextMenu||!['paste','copy','cut','selectAll','undo','redo'].includes(command))return;
        event.preventDefault();postHost({type:'workflow-host',editCommand:command,...(contextMenu?{restoreFocus:true}:{}),...(command==='paste'&&event.detail?.clipboard?{clipboardData:event.detail.clipboard}:{})});contextMenu=false;
      });
      frame.addEventListener('load',()=>{markdownMenu=undefined;supportsStoreUpdate=false;supportsStoreProgress=false;dragSurface=undefined;reserveUpgradeSpace=0;legacyStoreUpdate.hidden=true;document.body.removeAttribute('data-store-upgrade-docked');clearTimeout(storeUpdateTimer);storeUpdateTimer=setTimeout(drawLegacyStoreUpdate,300);${loadingLabel ? "document.getElementById('workflow-opening').hidden=true;frame.inert=false;" : ''}if(windowChrome?.active&&windowChrome?.toolsOnly!==true)clearDragRegions();editCommands=false;contextMenu=false;clipboardImageRequestId=undefined;const paths=localFilePaths()?1:0;vscode.postMessage({type:'workflow-drop-target',version:1});postHost({type:'workflow-host',theme,windowChrome,projectDetails,projectAppearance,storeUpdateProtocol:1,locale:${literal(locale)},keyboardVersion:1,traceVersion:1,clipboardVersion:1,${features?.contextMenuId ? 'markdownMenuVersion:1,' : ''}nativePasteVersion:isNative()?1:0,clipboardImageVersion:isNative()?1:0,resourceVersion:1,${platform ? 'serverProjectVersion:1,' : ''}${projectSetup ? 'projectSetupVersion:1,' : ''}${features?.showScheduledRun ? `showScheduledRun:${literal(features.showScheduledRun)},` : ''}${features?.attachmentPreview ? 'attachmentPreviewVersion:1,' : ''}recoveryVersion:1,dropVersion:paths,pathPickerVersion:paths,pathOpenVersion:1,pathCheckVersion:1,attachmentOpenVersion:paths,localFilePathsVersion:paths,browserOpenVersion:1,downloadVersion:${nativeDownload ? 1 : 0},userSettingsVersion:1,fileIconsVersion:1,entryWindowVersion:1});vscode.postMessage({type:'workflow-frame-ready'});});
      addEventListener('message',event=>{
        if(event.source===frame.contentWindow){
          if(event.origin!==origin)return;
          const message=event.data;
          if(${!!features?.kanbanLaunch}&&message?.type==='workflow-kanban'&&message.version===1&&['open','starting','running','failed'].includes(message.phase)){
            vscode.postMessage({type:'workflow-kanban',phase:message.phase});return;
          }
          if(${!!features?.workflowWorkbench}&&message?.type==='workflow-workbench'&&message.version===1&&(message.id===undefined||validId(message.id))){
            vscode.postMessage({type:'workflow-workbench',id:message.id,busy:message.busy===true,flushed:validId(message.flushed)?message.flushed:undefined});return;
          }
          if(${!!features?.botChats}&&message?.type==='workflow-bot-git'&&message.version===1&&validId(message.id)){
            const git=message.git;
            const count=n=>Number.isSafeInteger(n)&&n>=0&&n<=1e9;
            const valid=git&&typeof git.branch==='string'&&git.branch.length<=256&&[git.changed,git.ahead,git.behind].every(count);
            const repository=typeof git?.repository==='string'&&/^[0-9a-f]{64}$/.test(git.repository)?git.repository:undefined;
            vscode.postMessage({type:'workflow-bot-git',id:message.id,git:valid?{branch:git.branch,changed:git.changed,ahead:git.ahead,behind:git.behind,repository}:undefined});return;
          }
          if(${!!features?.botChats}&&message?.version===1&&validId(message.id)&&message.type==='workflow-git-open'){
            const {id,messageId,index}=message;
            if(validGitTurn(messageId)&&Number.isSafeInteger(index)&&index>=0&&index<10000)
              vscode.postMessage({type:'workflow-git-open',id,messageId,index});
            return;
          }
          if(${!!features?.botChats}&&message?.version===1&&validId(message.id)&&message.type==='workflow-git-reply'&&validId(message.requestId)){
            const {id,requestId,result}=message;
            if(['bot-git-workspace-result','bot-git-review-result','error','git-result'].includes(result?.type))
              vscode.postMessage({type:'workflow-git-reply',id,requestId,result});
            return;
          }
          if(${!!features?.botChats}&&message?.type==='workflow-git-action'&&message.version===1&&validId(message.ticket)&&validId(message.requestId)){
            const {ticket,requestId,action}=message;
            if(['fetch','pull','push','sync','publish'].includes(action))vscode.postMessage({type:'workflow-git-action',ticket,requestId,action});
            return;
          }
          if(${!!features?.botChats}&&message?.type==='workflow-bot-chat'&&message.version===1&&validId(message.id)){
            vscode.postMessage({type:'workflow-bot-chat',id:message.id,busy:message.busy===true,flushed:validId(message.flushed)?message.flushed:undefined,
              ...(message.unsaved===true?{unsaved:true}:{}),...(validId(message.selectionRequestId)?{selectionRequestId:message.selectionRequestId}:{}),
              ...(validGitTurn(message.gitTurn)?{gitTurn:message.gitTurn}:{})});return;
          }
          if(message?.type==='workflow-store-update'&&message.version===1){
            supportsStoreUpdate=true;supportsStoreProgress=message.progress===true;drawLegacyStoreUpdate();
            vscode.postMessage({type:message.type,version:1,progress:supportsStoreProgress,apply:message.apply===true,install:message.install===true});
            return;
          }
          if(message?.type==='workflow-project-usage'){
            const {type,version,revision,requestId,part,cancel}=message;
            if(projectDetails?.localUsage===true&&version===1&&revision===projectDetails.revision)vscode.postMessage({type,version,revision,requestId,part,cancel});
            return;
          }
          if(message?.type==='workflow-bot-credentials'){
            if(projectDetails?.webCredentials===true&&message.version===1&&message.revision===projectDetails.revision)
              vscode.postMessage({type:message.type,version:1,revision:projectDetails.revision});
            return;
          }
          if(message?.type==='workflow-keyboard'&&message.version===1&&document.activeElement===frame){
            const key=message.event;
            if(key&&['keydown','keyup'].includes(key.type)&&typeof key.key==='string'&&key.key.length<=64&&typeof key.code==='string'&&key.code.length<=64&&Number.isInteger(key.keyCode)&&key.keyCode>=0&&key.keyCode<=255&&['ctrlKey','metaKey','altKey','shiftKey','repeat'].every(name=>typeof key[name]==='boolean')){
              window.dispatchEvent(new KeyboardEvent(key.type,{key:key.key,code:key.code,keyCode:key.keyCode,ctrlKey:key.ctrlKey,metaKey:key.metaKey,altKey:key.altKey,shiftKey:key.shiftKey,repeat:key.repeat,bubbles:true,cancelable:true}));
            }
            return;
          }
          ${tracksConversation ? `
          if(message?.type==='workflow-navigation'&&message.version===1&&validId(message.id)&&typeof message.create==='boolean'){
            const linked=state.conversationView.conversation?.linked===true&&state.conversationView.conversation.id===message.id;
            state.conversationView.conversation={id:message.id,create:message.create,...(linked?{linked:true}:{})};vscode.setState(state);
            ${features?.rememberConversation ? "if(!message.create)vscode.postMessage({type:'workflow-navigation',version:1,id:message.id,create:false});" : ''}
            return;
          }` : ''}
          if(message?.type==='workflow-window-drag'&&message.version===1&&windowChrome?.active===true&&windowChrome?.toolsOnly!==true){
            const {width,height,regions}=message;
            const validSize=[width,height].every(n=>Number.isFinite(n)&&n>0&&n<=32768);
            const validRegions=Array.isArray(regions)&&regions.length<=128&&regions.every(region=>
              region&&[region.x,region.y,region.width,region.height].every(Number.isFinite)
              &&region.x>=0&&region.y>=0&&region.width>0&&region.height>0
              &&region.x+region.width<=width&&region.y+region.height<=Math.min(256,height));
            if(validSize&&validRegions){
              dragSurface={width,height,regions};drawLegacyStoreUpdate();
              if(message.menuWidth!==undefined){
                const menuWidth=Number.isInteger(message.menuWidth)&&message.menuWidth>=200&&message.menuWidth<=320&&width>680?message.menuWidth:0;
                if(menuWidth!==lastMenuWidth){lastMenuWidth=menuWidth;vscode.postMessage({type:'workflow-window-menu',version:1,menuWidth});}
              }
            }
            else{dragSurface=undefined;clearDragRegions();}
          }
          if(message?.type==='workflow-edit'&&message.version===1){editCommands=true;}
          if(message?.type==='workflow-edit'&&message.version===1&&message.command==='paste'&&document.activeElement===frame&&isNative()){
            if(message.clipboardImageRequestId!==undefined){
              if(typeof message.clipboardImageRequestId!=='string'||!message.clipboardImageRequestId||message.clipboardImageRequestId.length>128)return;
              clipboardImageRequestId=message.clipboardImageRequestId;
              const requestId=clipboardImageRequestId;setTimeout(()=>{if(clipboardImageRequestId===requestId)clipboardImageRequestId=undefined;},10000);
            }
            contextMenu=false;
            frame.dispatchEvent(new Event('vscode-webview-paste',{bubbles:true}));
          }
          if(message?.type==='workflow-contextmenu'&&message.version===1&&editCommands&&document.activeElement===frame){
            markdownMenu=undefined;
            const {markdown,editable,selection}=message,rect=frame.getBoundingClientRect();
            const {x,y}=markdown??message;
            if(!Number.isFinite(x)||!Number.isFinite(y)||x<0||y<0||x>rect.width||y>rect.height)return;
            let data;
            if(markdown){
              const {requestId,actions}=markdown;
              if(!menuId||!validId(requestId)||!Array.isArray(actions)||!actions.length||actions.length>markdownActions.length
                ||!actions.every(action=>markdownActions.includes(action)))return;
              markdownMenu={requestId,actions,serial:++menuSerial};
              data={preventDefaultContextMenuItems:true,studioContextMenu:menuId,studioContextRequest:menuSerial};
              for(const action of actions)data['studioContextAction_'+action]=true;
            }else if(editable===true||selection===true){
              data={preventDefaultContextMenuItems:editable!==true,studioFrameSelection:selection===true};
            }else return;
            frame.setAttribute('data-vscode-context',JSON.stringify(data));
            contextMenu=!markdown;
            frame.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:rect.left+x,clientY:rect.top+y}));
            return;
          }
          if(['workflow-drop-target','workflow-path-picker'].includes(message?.type)&&message.version===1){
            if(localFilePaths()){
              if(message.type==='workflow-drop-target')previewTarget=message.draftPreviews===true?message.target:undefined;
              vscode.postMessage(message);
            }
          }
          else if(message?.type==='workflow-resolve-local-files'&&message.version===1&&localFilePaths()){
            const {type,version,target,requestId,files}=message;
            if(typeof target==='string'&&typeof requestId==='string'&&Array.isArray(files)&&files.length>0&&files.length<=32&&files.every(file=>file instanceof File))vscode.postMessage({type,version,target,requestId,files});
          }
          else if(message?.type==='select-workspace-folder'&&message.version===1&&typeof message.requestId==='string')vscode.postMessage({type:'workflow-workspace-folder',version:1,requestId:message.requestId});
          else if(message?.type==='select-workspace-new-project'&&message.version===1)vscode.postMessage({type:'workflow-new-project',version:1});
          else if(['workflow-open-entry','workflow-entry-ready','workflow-trace','workflow-clipboard','workflow-resource','workflow-reconnect','workflow-path-open','workflow-path-check','workflow-browser-open','workflow-user-settings','workflow-file-icons','workflow-workspace-folder',...(${nativeDownload}?['workflow-download']:[]),...(${platform}?['workflow-server-project','workflow-account']:[]),...(${projectSetup}?['workflow-project-upload']:[])].includes(message?.type)&&message.version===1)vscode.postMessage(message.type==='workflow-project-upload'?{type:message.type,version:1}:message);
          return;
        }
        if(event.data?.type==='studio-context-action'){
          const {menu,request,action}=event.data;
          if(!markdownMenu||menu!==menuId||request!==markdownMenu.serial||!markdownMenu.actions.includes(action))return;
          const {requestId}=markdownMenu;
          markdownMenu=undefined;
          postHost({type:'workflow-host',markdownAction:{requestId,action}});
          return;
        }
        if(event.data?.type!=='workflow-host')return;
        if((event.data.drop||event.data.pathSelection||event.data.localFilePaths||event.data.draftFilePreview)&&!localFilePaths())return;
        // Only accept native selections delivered by the workbench. The project iframe
        // must not be able to request bytes for a path by sending a message of its own.
        const nativeDrop=event.data.drop;
        if(nativeDrop&&previewTarget&&nativeDrop.target===previewTarget&&event.origin===window.origin&&event.origin!=='null'
          &&event.source!==window&&Array.isArray(nativeDrop.paths)&&nativeDrop.paths.length){
          vscode.postMessage({type:'workflow-native-drop-preview',version:1,target:previewTarget,paths:nativeDrop.paths});
        }
        if(event.data.draftFilePreview&&event.data.draftFilePreview.target!==previewTarget)return;
        if(event.data.projectUsage&&event.data.projectUsage.revision!==projectDetails?.revision)return;
        if(event.data.storeUpdate){storeUpdate=event.data.storeUpdate;clearTimeout(storeUpdateTimer);if(storeUpdate.phase)drawLegacyStoreUpdate();else storeUpdateTimer=setTimeout(drawLegacyStoreUpdate,300);}
        if(event.data.projectAppearance)projectAppearance=event.data.projectAppearance;
        if(event.data.theme==='dark'||event.data.theme==='light')theme=event.data.theme;
        if(event.data.windowChrome){windowChrome=event.data.windowChrome;if(!windowChrome.active||windowChrome.toolsOnly===true){dragSurface=undefined;lastMenuWidth=undefined;if(windowChrome.toolsOnly!==true)clearDragRegions();}drawLegacyStoreUpdate();}
        postHost(event.data);
      });
      frame.src=address.href;
    </script></body></html>`;
}
