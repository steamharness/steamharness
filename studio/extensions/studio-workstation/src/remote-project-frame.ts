import type { ProjectWindowChrome } from './workflow-webview';

const escape = (value: string) => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!));

/** Remote pages receive display geometry only. Never enable the local file, clipboard or tool bridges. */
export function remoteWindowChrome(chrome: ProjectWindowChrome) {
  const { active, left, right, height, railHeight, revision } = chrome;
  return { active, left, right, height, railHeight, footerHeight: 0, revision };
}

export function remoteProjectFrame(url: URL, name: string, language: string, theme: 'dark' | 'light', chrome: ProjectWindowChrome, nonce: string, workbench?: 'bot' | 'workflow' | 'kanban'): string {
  const locale = language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
  const address = new URL(url);
  address.searchParams.set('projectLocale', locale);
  const literal = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');
  return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; frame-src ${escape(address.origin)};">
    <meta name="referrer" content="no-referrer">
    <style nonce="${nonce}">
      html,body,iframe{box-sizing:border-box;border:0;margin:0;padding:0;width:100%;height:100%;display:block;overflow:hidden}
      body{background:var(--vscode-editor-background)}iframe{position:fixed;inset:0}
      /* Hidden cross-origin frames can suspend the animation frame that reports the first layout. */
      body:has(iframe[inert])::after{content:'';position:fixed;inset:0;background:var(--vscode-editor-background)}
    </style></head><body>
    <iframe inert title="${escape(name)}" referrerpolicy="no-referrer" sandbox="allow-scripts allow-same-origin allow-forms allow-downloads"></iframe>
    <script nonce="${nonce}">
      const host=acquireVsCodeApi(),frame=document.querySelector('iframe'),origin=${literal(address.origin)};
      let windowChrome=${literal(remoteWindowChrome(chrome))},theme=${literal(theme)},menuWidth,ready=false;
      const kind=${literal(workbench ?? null)},field=kind==='bot'?'botChat':'workflowRun';
      const valid=id=>typeof id==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);
      const send=payload=>frame.contentWindow.postMessage({type:'workflow-host',...payload},origin);
      const sync=()=>send(kind?{theme}:{theme,windowChrome});
      const show=()=>{if(!ready){ready=true;frame.inert=false;host.postMessage({type:'workflow-frame-ready'});}};
      frame.addEventListener('load',()=>{menuWidth=undefined;sync();if(kind==='kanban')show();});
      addEventListener('message',event=>{
        const message=event.data;
        if(event.source!==frame.contentWindow){
          // VS Code hides the embedding window by assigning window.parent = window.
          if(event.origin!==window.origin||message?.type!=='workflow-host')return;
          if(message.theme==='light'||message.theme==='dark')theme=message.theme;
          if(kind==='kanban'&&ready&&message.stopKanban===true){send({stopKanban:true});return;}
          if(kind&&kind!=='kanban'&&message[field]){
            if(!ready)return;
            const {action,id,requestId,pinned,title,avoidOccupied}=message[field];
            const selection=kind==='bot'&&valid(requestId)&&(action==='new'||action==='open')?{requestId}:{};
            if(action==='flush'&&valid(requestId))send({[field]:{action,requestId}});
            else if(action==='new'||action==='avoid-occupied')send({[field]:{action,...selection}});
            else if(valid(id)&&['open','rename','pin','export'].includes(action)){
              send({[field]:{action,id,...selection,pinned:pinned===true,avoidOccupied:avoidOccupied===true,
                title:action==='rename'&&typeof title==='string'?title.slice(0,512):undefined}});
            }
            return;
          }
          if(!kind&&message.windowChrome?.revision>=windowChrome.revision)windowChrome=message.windowChrome;
          sync();return;
        }
        if(event.origin!==origin||message?.version!==1)return;
        if(kind==='kanban'){
          if(message.type==='workflow-kanban'&&['open','starting','running','failed'].includes(message.phase)){
            host.postMessage({type:'workflow-kanban',phase:message.phase});
          }
          return;
        }
        if(kind){
          if(message.type!==(kind==='bot'?'workflow-bot-chat':'workflow-workbench'))return;
          if((kind==='bot'||message.id!==undefined)&&!valid(message.id))return;
          show();
          host.postMessage({type:message.type,version:1,id:message.id,busy:message.busy===true,
            flushed:valid(message.flushed)?message.flushed:undefined,
            ...(kind==='bot'&&message.unsaved===true?{unsaved:true}:{}),
            ...(kind==='bot'&&valid(message.selectionRequestId)?{selectionRequestId:message.selectionRequestId}:{})});
          return;
        }
        if(message.type==='workflow-account'&&ready){host.postMessage({type:'workflow-account',version:1});return;}
        if(message.type!=='workflow-window-drag'||!windowChrome.active)return;
        const {width,height,regions}=message;
        if(![width,height].every(n=>Number.isFinite(n)&&n>0&&n<=32768)||!Array.isArray(regions)||regions.length>128)return;
        const safe=[];
        for(const region of regions){
          if(!region) return;
          const {x,y,width:w,height:h}=region;
          if(![x,y,w,h].every(Number.isFinite)||x<0||y<0||w<=0||h<=0||x+w>width||y+h>Math.min(256,height))return;
          safe.push({x,y,width:w,height:h});
        }
        host.postMessage({type:'studio-window-drag-regions',version:1,width,height,regions:safe});
        const next=message.menuWidth;
        if(next!==menuWidth&&Number.isInteger(next)&&(next===0||next>=200&&next<=320)){
          menuWidth=next;
          host.postMessage({type:'workflow-window-menu',version:1,menuWidth});
        }
        // A load event also fires on network error pages. Wait for the CLI's layout acknowledgement.
        show();
      });
      frame.src=${literal(address.href)};
    </script></body></html>`;
}
