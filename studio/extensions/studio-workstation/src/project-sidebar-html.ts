import type { HostedSidebarPreview } from './project-sidebar-types';

const escape = (text: string) => text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
const newNonce = () => globalThis.crypto.randomUUID().replaceAll('-', '');

export function sidebarStatusDocument(lang: string, message: string, label?: string): string {
  const nonce = newNonce();
  return `<!doctype html><html lang="${escape(lang)}"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<style nonce="${nonce}">body{margin:0;padding:16px;font:var(--vscode-font-size) var(--vscode-font-family);color:var(--vscode-descriptionForeground)}p{margin:0 0 10px;overflow-wrap:anywhere;white-space:pre-wrap}button{font:inherit;padding:5px 9px;border:1px solid transparent;color:var(--vscode-button-foreground);background:var(--vscode-button-background);cursor:pointer}button:hover{background:var(--vscode-button-hoverBackground)}button:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:2px}</style>
<p role="status">${escape(message)}</p>${label ? `<button id="action" type="button">${escape(label)}</button><script nonce="${nonce}">const host=acquireVsCodeApi();document.getElementById('action').addEventListener('click',()=>host.postMessage({type:'studio-sidebar-action'}));</script>` : ''}</html>`;
}

export function hostedSidebarHtml(lang: string, title: string, preview: HostedSidebarPreview, route?: string, titlebarOverlay = false, projectLinks = false, hostHistory = false): string {
  const nonce = newNonce(), url = new URL(preview.url), origin = url.origin;
  if (route !== undefined) {
    if (!route.startsWith('/') || route.startsWith('//')) throw new Error('Invalid hosted application route');
    url.searchParams.set('studio-language', lang);
    if (route === '/home') url.searchParams.set('studio-im', 'full');
    if (hostHistory) url.searchParams.set('studio-history', '1');
    if (projectLinks) url.searchParams.set('studio-project-links', '1');
    url.hash = route;
  }
  return `<!doctype html><html lang="${escape(lang)}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; frame-src ${escape(origin)}">
<style nonce="${nonce}">html,body{width:100%;height:100%;margin:0;padding:0;overflow:hidden}body.vscode-light,body.vscode-high-contrast-light{color-scheme:light}body.vscode-dark,body.vscode-high-contrast:not(.vscode-high-contrast-light){color-scheme:dark}iframe{display:block;border:0;width:100%;height:100%;${route !== undefined ? 'background:var(--vscode-editor-background);color:var(--vscode-editor-foreground)' : 'background:var(--vscode-sideBar-background)'}}</style>
<iframe id="project-frame" title="${escape(title)}" sandbox="allow-scripts allow-forms allow-downloads allow-same-origin" allow="${preview.microphone ? 'microphone' : "microphone 'none'"}" referrerpolicy="no-referrer" src="${escape(url.href)}"></iframe>
<script nonce="${nonce}">const host=acquireVsCodeApi(),frame=document.getElementById('project-frame'),origin=${JSON.stringify(origin)},nonce=${JSON.stringify(preview.nonce)};
${route !== undefined ? `const validRequestId=id=>typeof id==='string'&&id.length>0&&id.length<=128;
let themeObserver;
function syncTheme(){
  const {colorScheme,backgroundColor,color}=getComputedStyle(frame);
  if(colorScheme!=='light'&&colorScheme!=='dark')return;
  frame.contentWindow?.postMessage({type:'steamharness:web-app-theme',version:1,nonce,colorScheme,backgroundColor,color},origin);
}
addEventListener('vscode-webview-exec-command',event=>{
  const command=typeof event.detail==='string'?event.detail:event.detail?.command;
  if(document.activeElement!==frame||!document.hasFocus()||!['copy','paste'].includes(command))return;
  if(command==='paste'&&(!event.detail?.clipboard||!validRequestId(event.detail.requestId)))return;
  event.preventDefault();
  frame.contentWindow?.postMessage({type:'steamharness:web-app-edit',version:1,command,...(command==='paste'?{requestId:event.detail.requestId,clipboardData:event.detail.clipboard}:{}),nonce},origin);
});` : ''}
window.addEventListener('message',event=>{
  if(event.source===frame.contentWindow){
    if(event.origin!==origin||event.data?.nonce!==nonce)return;
    if(event.data.type==='steamharness:web-app-account')host.postMessage({type:'studio-sidebar-account'});
    ${titlebarOverlay ? `if(event.data.type==='steamharness:web-app-titlebar-request')host.postMessage({type:'studio-launchpad-titlebar-request'});
    if(event.data.type==='steamharness:web-app-titlebar-controls'){
      const {width,left,height,controls}=event.data;
      if(width===frame.clientWidth&&Array.isArray(controls)&&controls.length<=32){
        host.postMessage({type:'studio-launchpad-titlebar-controls',width,left,height,controls});
      }
    }` : ''}
    ${route !== undefined ? `
    if(event.data.type==='steamharness:web-app-ready'){
      if(!themeObserver){
        themeObserver=new MutationObserver(syncTheme);
        themeObserver.observe(document.documentElement,{attributes:true,attributeFilter:['style']});
        themeObserver.observe(document.body,{attributes:true,attributeFilter:['class']});
      }
      if(!event.data.requestId)syncTheme();
      host.postMessage({type:'studio-launchpad-ready',
        ...(event.data.switchChat===true?{switchChat:true}:{}),...(validRequestId(event.data.requestId)?{requestId:event.data.requestId}:{})});
    }
    if(event.data.type==='steamharness:web-app-close')host.postMessage({type:'studio-launchpad-close'});
    if(event.data.type==='steamharness:web-app-inbox-changed')host.postMessage({type:'studio-launchpad-inbox-changed'});
    if(event.data.type==='steamharness:web-app-search-history'){
      const {conversation}=event.data;
      if(typeof conversation==='string'&&conversation.length>0&&conversation.length<=256)host.postMessage({type:'studio-launchpad-search-history',conversation});
    }
    if(event.data.type==='steamharness:web-app-open-conversation'){
      const {conversation,user}=event.data;
      if(typeof conversation==='string'&&conversation.length>0&&conversation.length<=256)host.postMessage({type:'studio-launchpad-open-conversation',conversation,...(event.data.closeSource===true?{closeSource:true}:{})});
      else if(typeof user==='string'&&user.length>0&&user.length<=100)host.postMessage({type:'studio-launchpad-open-conversation',user});
    }
    if(event.data.version!==1||document.activeElement!==frame||!document.hasFocus()||!validRequestId(event.data.requestId))return;
    const {type,requestId,text,x,y,editable,selection}=event.data;
    ${projectLinks ? `if(type==='steamharness:web-app-project-link'){
      const {link}=event.data;
      if(typeof link==='string'&&link.length>0&&link.length<=256)host.postMessage({type:'studio-web-app-project-link',requestId,link});
    }` : ''}
    if(type==='steamharness:web-app-clipboard'){
      if(typeof text==='string'&&text.length>0&&text.length<=1000000)host.postMessage({type:'studio-web-app-clipboard',requestId,text});
    }
    if(type==='steamharness:web-app-paste')frame.dispatchEvent(new CustomEvent('vscode-webview-paste',{bubbles:true,detail:{requestId}}));
    if(type==='steamharness:web-app-contextmenu'){
      const rect=frame.getBoundingClientRect();
      if(Number.isFinite(x)&&Number.isFinite(y)&&x>=0&&y>=0&&x<=frame.clientWidth&&y<=frame.clientHeight&&typeof editable==='boolean'&&typeof selection==='boolean'&&(editable||selection)){
        host.postMessage({type:'studio-web-app-contextmenu',requestId,x:rect.left+x,y:rect.top+y,editable,selection});
      }
    }` : ''}
  }${titlebarOverlay ? `else if(event.origin===window.origin&&event.data?.type==='studio-launchpad-titlebar'){
    const {left,height}=event.data;
    if(Number.isFinite(left)&&left>=0&&left<=1024&&Number.isFinite(height)&&height>=32&&height<=256){
      frame.contentWindow?.postMessage({type:'steamharness:web-app-titlebar',nonce,left,height},origin);
    }
  }` : ''}
  ${route !== undefined ? `// The webview preload replaces window.parent with window before running this script.
  const fromHost=window.parent===window&&event.source!==window&&event.source!==frame.contentWindow&&
    (event.data?.type==='studio-launchpad-switch-chat'||event.data?.type==='studio-launchpad-focus-search');
  if((event.source===window.parent||fromHost)&&event.origin===window.origin&&validRequestId(event.data?.requestId)){
    const {type,requestId,ok,command}=event.data;
    ${route === '/add-contact' || route === '/create-group' || route.startsWith('/search?') ? `if(type==='studio-launchpad-focus-search'){
      // The webview preload may still be revealing this document when the picker reports ready.
      const focusSearch=()=>{
        if(document.activeElement===document.body)frame.contentWindow?.focus();
      };
      if(!document.hasFocus())window.addEventListener('focus',focusSearch,{once:true});
      requestAnimationFrame(focusSearch);
    }` : ''}
    if(type==='studio-launchpad-switch-chat'){
      const {conversation,user,title}=event.data;
      if(typeof conversation==='string'&&conversation.length>0&&conversation.length<=256){
        frame.contentWindow?.postMessage({type:'steamharness:web-app-switch-chat',version:1,nonce,requestId,conversation,
          ...(typeof user==='string'&&user.length>0&&user.length<=100?{user}:{}),
          ...(typeof title==='string'?{title:title.slice(0,120)}:{})},origin);
      }
    }
    if(type==='studio-web-app-clipboard-result'&&typeof ok==='boolean')frame.contentWindow?.postMessage({type:'steamharness:web-app-clipboard-result',version:1,nonce,requestId,ok},origin);
    ${projectLinks ? `if(type==='studio-web-app-project-link-result'&&typeof ok==='boolean')frame.contentWindow?.postMessage({type:'steamharness:web-app-project-link-result',version:1,nonce,requestId,ok},origin);` : ''}
    if(type==='studio-web-app-contextmenu-action'&&['copy','paste'].includes(command))frame.contentWindow?.postMessage({type:'steamharness:web-app-contextmenu-action',version:1,nonce,requestId,command},origin);
  }` : ''}
});</script></html>`;
}
