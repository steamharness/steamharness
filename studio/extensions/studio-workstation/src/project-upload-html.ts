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
progress{width:min(180px,100%);height:6px;accent-color:var(--vscode-progressBar-background)}
#message{white-space:pre-wrap}#message[data-state="failed"]{color:var(--vscode-errorForeground)}#message[data-state="unconfirmed"]{color:var(--vscode-editorWarning-foreground)}
body,textarea{scrollbar-width:thin;scrollbar-color:transparent transparent}
:is(body,textarea):hover{scrollbar-color:var(--vscode-scrollbarSlider-background) transparent}
[hidden]{display:none!important}
@media(max-width:420px){dl{grid-template-columns:1fr;gap:4px}dd+dt{margin-top:6px}}
</style></head><body><main>
<h1>${escape(t('Upload Project'))}</h1>
<dl>${rows.filter(([, value]) => value).map(([label, value]) => `<dt>${escape(label)}</dt><dd>${escape(value)}</dd>`).join('')}</dl>
<form id="form"><label for="notes">${escape(t('Release Notes'))}</label><textarea id="notes" rows="6" readonly></textarea>
<div class="actions"><button id="submit" type="submit" hidden>${escape(t('Upload'))}</button>
<button id="cancel" class="secondary" type="button" hidden>${escape(t('Cancel'))}</button>
<progress id="progress" aria-label="${escape(t('Project Upload'))}" hidden></progress></div></form>
<p id="message" role="status" aria-live="polite" aria-atomic="true"></p>
</main><script nonce="${nonce}">
const host=acquireVsCodeApi(), byId=id=>document.getElementById(id);
const notes=byId('notes'), submit=byId('submit'), cancel=byId('cancel'), message=byId('message');
byId('form').addEventListener('submit',event=>{
  event.preventDefault();
  if(submit.hidden)return;
  host.postMessage({type:'submit',notes:notes.value});
});
cancel.addEventListener('click',()=>host.postMessage({type:'cancel'}));
addEventListener('message',({data})=>{
  if(data?.type==='upload-notes'){notes.value=data.value;return;}
  if(data?.type!=='upload-state')return;
  notes.readOnly=!data.canSubmit;
  submit.hidden=!data.canSubmit;
  cancel.hidden=!data.canCancel;
  byId('progress').hidden=!data.active;
  message.dataset.state=data.state;
  if(message.textContent!==data.message)message.textContent=data.message;
});
host.postMessage({type:'ready'});
</script></body></html>`;
}
