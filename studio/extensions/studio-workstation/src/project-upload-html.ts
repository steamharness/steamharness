import { t } from './localization';
import type { ProjectUploadDetails } from './project-upload-panel';

const escape = (value: string) => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

export function projectUploadHtml(language: string, details: ProjectUploadDetails): string {
  const nonce = globalThis.crypto.randomUUID();
  const rows = [[t('Project'), details.name], [t('Version'), details.version], [t('Server'), details.serverUrl],
    [t('Project Folder'), details.directory], [t('Distribution Mode'), details.distributionMode], [t('Entries'), details.entries]];
  return `<!doctype html><html lang="${escape(language)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'">
<title>${escape(t('Upload Project'))}</title>
<style nonce="${nonce}">
*,*::before,*::after{box-sizing:border-box}
body{margin:0;color:var(--vscode-foreground);background:var(--vscode-editor-background);font:var(--vscode-font-size,13px) var(--vscode-font-family,sans-serif)}
main{max-width:850px;margin:auto;padding:clamp(16px,4vw,36px);display:flex;flex-direction:column;gap:20px}
h1,p,dl,dd{margin:0;overflow-wrap:anywhere}h1{font-size:1.35em}
dl{display:grid;grid-template-columns:minmax(8em,max-content) minmax(0,1fr);gap:8px 20px;padding:14px 0;border-block:1px solid var(--vscode-panel-border)}
dt{color:var(--vscode-descriptionForeground)}
form{display:flex;flex-direction:column;gap:8px}label{font-weight:600}
textarea{width:100%;min-height:8em;padding:8px;resize:vertical;font:inherit;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border,var(--vscode-panel-border));border-radius:3px}
.actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:4px}
button{font:inherit;padding:5px 14px;border:1px solid var(--vscode-button-border,transparent);border-radius:3px;cursor:pointer;color:var(--vscode-button-foreground);background:var(--vscode-button-background)}
button:hover{background:var(--vscode-button-hoverBackground)}button.secondary{color:var(--vscode-button-secondaryForeground);background:var(--vscode-button-secondaryBackground)}
button.secondary:hover{background:var(--vscode-button-secondaryHoverBackground)}
:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:2px}
textarea:focus{outline:none}
progress{width:min(180px,100%);height:6px;accent-color:var(--vscode-progressBar-background)}
#message,#guidance{white-space:pre-wrap}#message[data-state="failed"]{color:var(--vscode-errorForeground)}#message[data-state="unconfirmed"]{color:var(--vscode-editorWarning-foreground)}
#next{display:grid;gap:10px;padding-top:16px;border-top:1px solid var(--vscode-panel-border)}
#next header,.version-link{display:flex;align-items:baseline;gap:8px 16px;flex-wrap:wrap}#next header{justify-content:space-between}
h2{margin:0;font-size:1.05em}#next a{width:fit-content;max-width:100%;color:var(--vscode-textLink-foreground);overflow-wrap:anywhere}#next a:hover{color:var(--vscode-textLink-activeForeground)}
.version-link span{color:var(--vscode-descriptionForeground)}
body,textarea{scrollbar-width:thin;scrollbar-color:transparent transparent}
:is(body,textarea):hover{scrollbar-color:var(--vscode-scrollbarSlider-background) transparent}
[hidden]{display:none!important}
@media(max-width:420px){dl{grid-template-columns:1fr;gap:4px}dd+dt{margin-top:6px}}
</style></head><body><main>
<h1>${escape(t('Upload Project'))}</h1>
<p id="upload-help">${escape(t('Uploading adds a development version to the Console. Store profile and code reviews can run in parallel. Confirm listing in the Console once both pass.'))}</p>
<dl>${rows.filter(([, value]) => value).map(([label, value]) => `<dt>${escape(label)}</dt><dd>${escape(value)}</dd>`).join('')}</dl>
<form id="form"><label for="notes">${escape(t('Release Notes'))}</label><textarea id="notes" rows="6" readonly></textarea>
<div class="actions"><button id="submit" type="submit" hidden>${escape(t('Upload'))}</button>
<button id="cancel" class="secondary" type="button" hidden>${escape(t('Cancel'))}</button>
<progress id="progress" aria-label="${escape(t('Project Upload'))}" hidden></progress></div></form>
<p id="message" role="status" aria-live="polite" aria-atomic="true"></p>
<section id="next" aria-labelledby="next-title" hidden>
<header><h2 id="next-title">${escape(t('Next step'))}</h2><button type="button" id="refresh" class="secondary">${escape(t('Refresh status'))}</button></header>
<p id="guidance" role="status" aria-live="polite"></p>
<a id="store" hidden></a>
<div class="version-link"><span>${escape(t('Version management'))}</span><a id="versions"></a></div>
</section>
</main><script nonce="${nonce}">
const host=acquireVsCodeApi(), byId=id=>document.getElementById(id);
const notes=byId('notes'), submit=byId('submit'), cancel=byId('cancel'), message=byId('message');
byId('form').addEventListener('submit',event=>{
  event.preventDefault();
  if(submit.hidden)return;
  host.postMessage({type:'submit',notes:notes.value});
});
cancel.addEventListener('click',()=>host.postMessage({type:'cancel'}));
byId('refresh').addEventListener('click',()=>host.postMessage({type:'refresh-guidance'}));
for(const destination of ['versions','store']){
  byId(destination).addEventListener('click',event=>{
    event.preventDefault();
    host.postMessage({type:'open-console',destination});
  });
}
addEventListener('message',({data})=>{
  if(data?.type==='upload-notes'){notes.value=data.value;return;}
  if(data?.type!=='upload-state')return;
  notes.readOnly=!data.canSubmit;
  submit.hidden=!data.canSubmit;
  submit.textContent=data.state==='failed' || data.state==='cancelled' ? ${JSON.stringify(t('Retry upload'))} : ${JSON.stringify(t('Upload'))};
  cancel.hidden=!data.canCancel;
  byId('progress').hidden=!data.active;
  message.dataset.state=data.state;
  if(message.textContent!==data.message)message.textContent=data.message;
  byId('upload-help').hidden=data.state!=='ready';
  byId('next').hidden=!data.links;
  if(data.links){
    const versions=byId('versions'), store=byId('store');
    versions.href=data.links.versions; versions.textContent=data.links.versions;
    byId('guidance').textContent=data.guidance?.message ?? ${JSON.stringify(t('Checking Store status…'))};
    byId('refresh').hidden=data.state==='unconfirmed';
    byId('refresh').disabled=!data.guidance;
    store.hidden=!data.guidance?.storeAction;
    if(!store.hidden){store.href=data.links.store;store.textContent=data.guidance.storeAction;}
    else {store.removeAttribute('href');store.textContent='';}
  }
});
host.postMessage({type:'ready'});
</script></body></html>`;
}
