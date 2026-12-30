import { mountAggregateToolbar } from './aggregate';
import { t } from '../localization';
import './style.css';
import './kanban-style.css';
import { acquireProjectHost } from './host';
import { mountProjectConfigurations } from './project-configurations';
import { entryIconSource } from './entry-icon';
import { windowEntryName } from './studio-project-appearance';
import { ConversationTools } from './conversation-tools';
import { updateProjectAvatar } from './avatar';
import { iconHtml, iconButton } from './ui';
import { bindProjectReload, bindStoreUpdate, projectToolbarButtons } from './toolbar';
import {
  createKanbanMethodSession, parseKanbanBridgeCall, createKanbanBridgeError,
  KANBAN_BRIDGE_MAX_PENDING_REQUESTS, KANBAN_PREVIEW_READY_MESSAGE, KANBAN_BRIDGE_REQUEST_MESSAGE, KANBAN_BRIDGE_RESPONSE_MESSAGE, KANBAN_ENTRY_BRIDGE_REQUEST_TIMEOUT_MS,
  type KanbanInjectedConfiguration, type KanbanPresentationMode,
} from '@steamharness/kanban-project';
import type { Project } from '../workflow-types';
import { StateRevisions } from './state-revisions';
import { createBoardPorts } from './board-ports';

type Message = Record<string, any>;
let frameContextMenu = false;
async function copyText(text: string): Promise<boolean> {
  try {
    if (host.copyText) return await host.copyText(text);
    return (await host.postMessage({ type: 'copy', text })) !== false;
  } catch {
    return false;
  }
}
interface KanbanState { revision: number; configurations: {id:string;name:string}[]; activeConfigurationId?: string; configuration: KanbanInjectedConfiguration; params: Project['fields']; preview: { url: string; nonce: string; webApp?: boolean; permissions?: string[]; accountUrl?: string }; }
const app = document.querySelector<HTMLElement>('#app')!, host = acquireProjectHost({ conversationPage: true });
// Studio project entries wait for intent. Standalone previews and hosted tools keep their direct view.
// The remote ticket selects the entry and strips unrelated query parameters.
const launchMode = document.body.dataset.remoteViewer === 'true' && window.parent !== window
  ? '1' : new URLSearchParams(location.search).get('studioKanban');
const manualLaunch = launchMode === '1' || launchMode === 'legacy';
app.classList.add('kanban-app');
app.innerHTML = `
<header class="toolbar"><div class="project-title"><h1 id="kanban-title">${t("Kanban")}</h1><span id="kanban-state" hidden></span></div>
<div class="toolbar-actions">
<button id="stop-kanban" class="workflow-stop-button" title="${t('Stop Kanban')}" aria-label="${t('Stop Kanban')}" hidden>${iconHtml('debug-stop')}<span>${t('Stop')}</span></button>
<div id="preview-modes" class="kanban-modes" role="group" aria-label="${t("Preview size")}"></div><button id="dimensions" class="icon-button" title="${t("Resize preview")}" aria-label="${t("Resize preview")}" hidden>${iconHtml('settings')}</button><button id="methods" class="icon-button" title="${t("Page methods")}" aria-label="${t("Page methods")}">${iconHtml('wrench')}</button>${projectToolbarButtons()}</div></header>
<main><div id="error" class="error" hidden role="alert"></div><section id="kanban-launch" aria-labelledby="kanban-name" hidden>
  <div class="kanban-start-content">
    <img id="kanban-avatar" alt="" draggable="false">
    <h2 id="kanban-name" dir="auto"></h2>
    <button id="kanban-configuration" aria-haspopup="dialog" title="${t('Project configurations')}">${iconHtml('settings-gear')}<span>${t('Current configuration')}</span><strong dir="auto"></strong>${iconHtml('chevron-right')}</button>
    <button id="start-kanban" class="workflow-run-button" disabled>${iconHtml('play')}<span>${t('Start Kanban')}</span></button>
    <p id="kanban-help">${t('The board keeps running when you switch projects.')}<br>${t('Select Stop in the toolbar to return here.')}</p>
    <p id="kanban-elsewhere" hidden>${t('This board is running in another tab or window.')}<br>${t('Stop it there to end that session.')}</p>
  </div>
</section>
<div id="preview-stage"><div id="preview-viewport"><iframe id="kanban-preview" title="Kanban" sandbox="allow-scripts"></iframe><button id="resize-preview" class="kanban-resize" title="${t("Resize preview")}" aria-label="${t("Resize preview")}" hidden>${iconHtml('arrow-both')}</button></div><div id="preview-status" class="kanban-status" role="status" data-error="false">${iconHtml('loading')}<span>${t("Loading Kanban")}</span><button id="retry-preview" class="icon-button" title="${t("Retry")}" aria-label="${t("Retry")}" hidden>${iconHtml('refresh')}</button></div><div id="preview-offline" hidden></div></div></main>
<dialog id="dimensions-dialog" class="conversation-dialog"><header><h2>${t("Preview size")}</h2><button id="close-dimensions" class="icon-button" title="${t("Close")}" aria-label="${t("Close")}">${iconHtml('close')}</button></header><form class="dialog-body"><label>${t("Width")}<input id="preview-width" type="number" min="160" max="4096" required></label><label>${t("Height")}<input id="preview-height" type="number" min="96" max="4096" required></label><div class="dimension-actions"><button id="reset-dimensions" type="button">${iconHtml('discard')}${t("Reset")}</button><button type="submit">${iconHtml('check')}${t("Apply")}</button></div></form></dialog>
<dialog id="methods-dialog" class="conversation-dialog"><header><h2>${t("Page methods")}</h2><button id="close-methods" class="icon-button" title="${t("Close")}" aria-label="${t("Close")}">${iconHtml('close')}</button></header><div class="dialog-body"><select id="method-name" aria-label="${t("Page methods")}"></select><p id="method-description"></p><pre id="method-schema"></pre><label class="method-input">${t("Parameters JSON")}<textarea id="method-args" rows="5">{}</textarea></label><button id="invoke-method" type="button">${iconHtml('play')}${t("Execute")}</button><pre id="method-result" role="status"></pre></div></dialog>`;
const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id)! as T;
const entryWindows = mountAggregateToolbar();
const frame = element<HTMLIFrameElement>('kanban-preview');
const configurationPanel = mountProjectConfigurations(host, {
  open: () => { if (project) dialogs.projectInfo(project, 'configurations'); },
  isOpen: () => dialogs.activeSection === 'configurations',
});
const dialogs = new ConversationTools({
  browser: url => host.postMessage({ type: 'open-url', url }),
  copyText,
  account: () => { void host.postMessage({ type: 'open-account' }); },
  configurations: configurationPanel,
  usage: { available: () => usageAvailable, load: requestId => { host.postMessage({ type: 'usage', requestId }); } },
});
const pending = new Map<string, { resolve(value: Message): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
const narrow = matchMedia('(max-width: 820px)');
const saved = host.getState() as { mode?: KanbanPresentationMode; sizes?: Record<string, { width: number; height: number }> } | undefined;
const defaults = { phone: { width: 390, height: 844 }, tablet: { width: 768, height: 1024 }, card: { width: 360, height: 200 } };
let sizes = { ...defaults, ...saved?.sizes }, mode: KanbanPresentationMode = saved?.mode ?? 'fullscreen';
if (!['fullscreen', 'phone', 'tablet', 'card'].includes(mode)) { mode = 'fullscreen'; }
let state: KanbanState | undefined, project: Project | undefined;
type BoardPhase = 'open' | 'starting' | 'running' | 'failed';
let phase: BoardPhase = manualLaunch ? 'open' : 'starting';
let pageRevision = 0;
let lastNavigation: string | undefined;
const startButton = element<HTMLButtonElement>('start-kanban');
const stopButton = element<HTMLButtonElement>('stop-kanban');
const configurationButton = element<HTMLButtonElement>('kanban-configuration');
if (manualLaunch) frame.remove();
let usageAvailable = false;
let connected = false, working = false, methodWorking = false, previewKey = '', configurationKey = '', mountedViewRevision = -1;
const stateRevisions = new StateRevisions();
let serverInstanceId: string | undefined;
let authenticationRevision: number | undefined;
let readyTimer: ReturnType<typeof setTimeout> | undefined, pendingBridge = 0;
let methodSession: ReturnType<typeof createKanbanMethodSession> | undefined;
let methodPublishTimer: ReturnType<typeof setTimeout> | undefined;
let methodHeartbeat: ReturnType<typeof setInterval> | undefined;
const methodCalls = new Map<string, AbortController>();
function persist(): void { host.setState({ mode, sizes }); }
function pageIdentity() {
  return launchMode === '1' ? { nonce: state?.preview.nonce, pageRevision } : {};
}
function request(message: Message): Promise<Message> {
  if (!connected) { return Promise.reject(Object.assign(new Error(t("Connection interrupted.")), { code: 'KANBAN_BRIDGE_UNAVAILABLE' })); }
  const requestId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timeout = message.type === 'project-server-check' ? 180_000
      : ['kanban-native', 'kanban-workflow-native', 'kanban-board'].includes(message.type) || ['entries.project', 'entries.workflow', 'entries.kanban', 'conversations.viewMessage'].includes(message.call?.operation) ? KANBAN_ENTRY_BRIDGE_REQUEST_TIMEOUT_MS
      : message.call?.operation?.startsWith('files.') ? 120_000 : 20_000;
    const timer = setTimeout(() => { pending.delete(requestId); reject(Object.assign(new Error(t("The request timed out. Check the current status.")), { code: 'KANBAN_BRIDGE_TIMEOUT' })); }, timeout);
    pending.set(requestId, { resolve, reject, timer }); host.postMessage({ projectUri: project?.uri, ...pageIdentity(), ...message, requestId });
  });
}
function showError(error: unknown): void { element('error').textContent = (error as Error).message ?? String(error); element('error').hidden = false; }
function controls(): void {
  element<HTMLButtonElement>('retry-preview').disabled = !connected || working;
  element<HTMLButtonElement>('methods').disabled = !connected || !methodSession?.getState().ready;
  element<HTMLButtonElement>('invoke-method').disabled = !connected || methodWorking || !methodSession?.getState().methods.length;
  element('preview-offline').hidden = connected;
  app.dataset.connection = connected ? 'connected' : 'disconnected'; app.dataset.saving = String(working);
  startButton.disabled = !connected || !state || phase !== 'open';
  configurationButton.disabled = !connected || !project;
}
function reportPhase(): void {
  if (manualLaunch && window.parent !== window) window.parent.postMessage({ type: 'workflow-kanban', version: 1, phase }, '*');
}
function setPhase(next: BoardPhase): void {
  const changed = app.dataset.kanbanState !== next;
  phase = next;
  app.dataset.kanbanState = next;
  if (!manualLaunch) return;
  const open = phase === 'open', running = phase === 'running';
  element('kanban-launch').hidden = !open || !project;
  element('preview-stage').hidden = open && !!project;
  element('preview-viewport').inert = !running;
  element('preview-stage').setAttribute('aria-busy', String(phase === 'starting'));
  element('preview-modes').hidden = element('methods').hidden = !running;
  element('dimensions').hidden = !running || mode === 'fullscreen';
  stopButton.hidden = open;
  const badge = element('kanban-state');
  badge.hidden = !project;
  badge.textContent = running ? t('Running') : phase === 'starting' ? t('Starting…') : t('Board open');
  controls();
  if (changed) reportPhase();
}
function showIdentity(): void {
  if (!project) return;
  const name = windowEntryName(project);
  element('kanban-title').textContent = name;
  updateProjectAvatar(element('project-info'), project);
  if (!manualLaunch) return;
  element('kanban-name').textContent = name;
  const image = element<HTMLImageElement>('kanban-avatar');
  const src = entryIconSource('kanban', project);
  if (image.getAttribute('src') !== src) image.src = src;
}
function startBoard(): void {
  if (!state || !connected || phase !== 'open' && phase !== 'failed') return;
  element('error').hidden = true;
  mountPreview();
}
function navigate(): void {
  const target = entryWindows?.navigation;
  if (manualLaunch && connected && project && target && target.requestId !== lastNavigation &&
      target.projectId === project.id && target.entryId === project.entryId && !target.runId && !target.conversationId) {
    lastNavigation = target.requestId;
    startBoard();
  }
}
function update(next: KanbanState): void {
  if (state && next.revision < state.revision) { return; }
  state = next;
  if (manualLaunch) {
    configurationButton.querySelector('strong')!.textContent = next.configuration.name;
    if (phase === 'open' || phase === 'failed') { setPhase(phase); navigate(); return; }
  }
  if (previewKey !== next.preview.url) { mountPreview(); } else { inject(); }
  controls();
}
function inject(): void {
  if (!state || !methodSession) { return; }
  frame.style.colorScheme = document.documentElement.dataset.theme ?? 'normal';
  const nextConfigurationKey = JSON.stringify(state.configuration);
  const configurationChanged = nextConfigurationKey !== configurationKey;
  configurationKey = nextConfigurationKey;
  for (const message of [
    ...(configurationChanged ? [{ type: 'steamharness:kanban-configuration', configuration: state.configuration }] : []),
    { type: 'steamharness:kanban-theme', theme: document.documentElement.dataset.theme },
    { type: 'steamharness:kanban-presentation', presentation: { mode, instanceId:methodSession?.instanceId,params:entryWindows?.navigation?.params } },
    { type: 'steamharness:kanban-keyboard-host', version: 1, enabled: host.keyboard?.enabled === true },
    { type: 'steamharness:kanban-edit-host', version: 1, enabled: host.editing?.enabled === true },
  ]) { frame.contentWindow?.postMessage({ ...message, nonce: state.preview.nonce }, '*'); }
}
function publishMethods(): void {
  if (methodPublishTimer || !connected || !state || !methodSession) return;
  methodPublishTimer = setTimeout(() => {
    methodPublishTimer = undefined;
    if (connected && state && methodSession) host.postMessage({ type: 'kanban-method-state', ...pageIdentity(), nonce: state.preview.nonce, instanceId: methodSession.instanceId, ...methodSession.getState() });
  }, 50);
}
let methodDocument: string | undefined;
function resetMethods(nonce: string) {
  methodDocument = undefined;
  methodSession?.close();
  methodSession = createKanbanMethodSession({ nonce, getConfiguration: () => state?.configuration, getPresentation: () => ({ mode }), postMessage: message => frame.contentWindow?.postMessage(message, '*') });
}
function releasePreview(stop = false): void {
  clearTimeout(readyTimer);
  clearTimeout(methodPublishTimer);
  clearInterval(methodHeartbeat);
  methodPublishTimer = undefined;
  frameContextMenu = false;
  ++traceRequest;
  clearRunPorts();
  if (manualLaunch) {
    for (const waiting of pending.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(Object.assign(new Error(t('Connection changed.')), { code: 'KANBAN_BRIDGE_SESSION_INVALID' }));
    }
    pending.clear();
  }
  boardPorts.clear();
  for (const call of methodCalls.values()) call.abort();
  methodCalls.clear();
  methodSession?.close();
  methodSession = undefined;
  methodDocument = undefined;
  pendingBridge = 0;
  previewKey = configurationKey = '';
  if (manualLaunch) {
    frame.remove();
    frame.removeAttribute('src');
    entryWindows?.rendered({});
    pageRevision++;
    if (connected && state) {
      if (launchMode === 'legacy') {
        if (stop) host.replacePage?.();
      } else void host.postMessage({ type: 'kanban-page-close', ...pageIdentity() });
    }
  }
}
function stopBoard(): void {
  if (!manualLaunch || phase === 'open') return;
  for (const id of ['methods-dialog', 'dimensions-dialog']) {
    const dialog = element<HTMLDialogElement>(id);
    if (dialog.open) dialog.close();
  }
  if (methodSession) releasePreview(true);
  element('error').hidden = true;
  setPhase('open');
}
function mountPreview(): void {
  if (!state) return;
  if (methodSession) releasePreview();
  pageRevision++;
  setPhase('starting');
  previewKey = state.preview.url; configurationKey = '';
  resetMethods(state.preview.nonce);
  methodHeartbeat = setInterval(publishMethods, 5_000);
  element('preview-status').hidden = false; element('preview-status').dataset.error = 'false'; element('preview-status').querySelector('span:nth-child(2)')!.textContent = t("Loading Kanban"); element('retry-preview').hidden = true;
  readyTimer = setTimeout(() => {
    if (manualLaunch) releasePreview(true);
    setPhase('failed');
    element('preview-status').dataset.error = 'true';
    element('preview-status').querySelector('span:nth-child(2)')!.textContent = t("Failed to load Kanban");
    element('retry-preview').hidden = false;
  }, 10_000);
  frame.setAttribute('sandbox', `allow-scripts allow-forms allow-downloads${state.preview.webApp ? ' allow-same-origin' : ''}`);
  frame.allow = state.preview.webApp && state.preview.permissions?.includes('microphone') ? 'microphone' : '';
  frame.src = state.preview.url; frame.title = project?.name ?? t('Kanban');
  if (!frame.isConnected) element('preview-viewport').prepend(frame);
  layoutPreview();
}
frame.addEventListener('load', () => { configurationKey = ''; inject(); });
addEventListener('entry-navigation', () => { navigate(); inject(); });
configurationButton.onclick = () => { if (project) dialogs.projectInfo(project, 'configurations'); };
startButton.onclick = () => { startBoard(); if (!stopButton.hidden) stopButton.focus(); };
stopButton.onclick = () => { stopBoard(); startButton.focus(); };
addEventListener('workflow-keyboard-host-change', inject);
addEventListener('workflow-edit-host-change', inject);
addEventListener('pointerdown', event => { if (event.target !== frame) frameContextMenu = false; }, true);
addEventListener('focusin', event => { if ((event.target as Element | null)?.matches('input,textarea,button,[contenteditable=true]')) frameContextMenu = false; });
addEventListener('project-edit-command', event => {
  const { command, restoreFocus, clipboardData } = (event as CustomEvent).detail ?? {};
  if (state && (document.activeElement === frame || restoreFocus && frameContextMenu) && ['copy', 'cut', 'paste', 'selectAll', 'undo', 'redo'].includes(command)) {
    frameContextMenu = false; event.preventDefault();
    frame.contentWindow?.postMessage({ type: 'steamharness:kanban-edit-command', nonce: state.preview.nonce, command, restoreFocus, clipboardData }, '*');
  }
});
function layoutPreview(): void {
  const stage = element('preview-stage'), viewport = element('preview-viewport'); app.dataset.previewMode = mode;
  element('dimensions').hidden = manualLaunch && phase !== 'running' || mode === 'fullscreen'; element('resize-preview').hidden = mode === 'fullscreen';
  for (const button of Array.from(element('preview-modes').children)) { button.setAttribute('aria-pressed', String((button as HTMLElement).dataset.mode === mode)); }
  if (mode === 'fullscreen') { viewport.style.cssText = ''; frame.style.width = '100%'; frame.style.height = '100%'; frame.style.transform = ''; }
  else {
    const size = sizes[mode], scale = Math.min(1, Math.max(0.1, (stage.clientWidth - 24) / size.width), Math.max(0.1, (stage.clientHeight - 24) / size.height));
    viewport.style.width = `${size.width * scale}px`; viewport.style.height = `${size.height * scale}px`;
    frame.style.width = `${size.width}px`; frame.style.height = `${size.height}px`; frame.style.transform = `scale(${scale})`;
  }
}
for (const [value, label, icon] of [['fullscreen', t("Full screen"), 'screen-full'], ['phone', t("Phone"), 'device-mobile'], ['tablet', t("Tablet"), 'device-desktop'], ['card', t("Card"), 'preview']]) {
  const button = iconButton(icon, label, () => { mode = value as KanbanPresentationMode; layoutPreview(); inject(); persist(); }); button.dataset.mode = value; element('preview-modes').append(button);
}
async function refreshPreview(): Promise<void> {
  if (!connected || working) return;
  working = true; controls();
  try { const result = await request({ type: 'kanban-refresh' }); element('error').hidden = true; update(result.kanban); }
  catch (error) { showError(error); }
  finally { working = false; controls(); }
}
element('retry-preview').onclick = () => { if (manualLaunch) startBoard(); else void refreshPreview(); };
bindStoreUpdate();
bindProjectReload(host, showError);
element('dimensions').onclick = () => { if (mode === 'fullscreen') { return; } element<HTMLInputElement>('preview-width').value = String(sizes[mode].width); element<HTMLInputElement>('preview-height').value = String(sizes[mode].height); element<HTMLDialogElement>('dimensions-dialog').showModal(); };
element('close-dimensions').onclick = () => element<HTMLDialogElement>('dimensions-dialog').close();
element('dimensions-dialog').querySelector('form')!.onsubmit = event => { event.preventDefault(); if (mode === 'fullscreen') { return; } sizes[mode] = { width: Number(element<HTMLInputElement>('preview-width').value), height: Number(element<HTMLInputElement>('preview-height').value) }; layoutPreview(); persist(); element<HTMLDialogElement>('dimensions-dialog').close(); };
element('reset-dimensions').onclick = () => { if (mode !== 'fullscreen') { sizes[mode] = { ...defaults[mode] }; element<HTMLInputElement>('preview-width').value = String(sizes[mode].width); element<HTMLInputElement>('preview-height').value = String(sizes[mode].height); } };
element('resize-preview').onpointerdown = event => { if (mode === 'fullscreen') { return; } const selected = mode, initial = { ...sizes[selected] }, x = event.clientX, y = event.clientY, button = element('resize-preview'); button.setPointerCapture(event.pointerId);
  button.onpointermove = move => { sizes[selected] = { width: Math.max(160, Math.min(4096, initial.width + move.clientX - x)), height: Math.max(96, Math.min(4096, initial.height + move.clientY - y)) }; layoutPreview(); };
  button.onpointerup = () => { button.onpointermove = null; persist(); };
};
function methodDescription(): void { const selected = methodSession?.getState().methods.find(item => item.name === element<HTMLSelectElement>('method-name').value); element('method-description').textContent = selected?.description ?? t("No page methods registered"); element('method-schema').textContent = selected ? JSON.stringify(selected.inputSchema, null, 2) : ''; element<HTMLButtonElement>('invoke-method').disabled = !selected || !connected; }
element('methods').onclick = () => { element<HTMLSelectElement>('method-name').replaceChildren(...(methodSession?.getState().methods ?? []).map(item => new Option(item.name, item.name))); methodDescription(); element('method-result').textContent = ''; element<HTMLDialogElement>('methods-dialog').showModal(); };
element<HTMLSelectElement>('method-name').onchange = methodDescription;
element('close-methods').onclick = () => element<HTMLDialogElement>('methods-dialog').close();
element('invoke-method').onclick = async () => { if (!connected || methodWorking) { return; } methodWorking = true; controls();
  try { const result = await methodSession!.invoke({ instanceId: methodSession!.instanceId, configurationId: state!.configuration.id, method: element<HTMLSelectElement>('method-name').value, args: JSON.parse(element<HTMLTextAreaElement>('method-args').value) }); element('method-result').textContent = JSON.stringify(result, null, 2); }
  catch (error) { element('method-result').textContent = (error as Error).message; } finally { methodWorking = false; controls(); }
};
element('project-info').onclick = () => { if (project) { dialogs.projectInfo(project); } };
const workflowPorts = new Map<string, { port: MessagePort; entryId: string; refresh(): void }>();
const boardPorts = createBoardPorts(request,copyText,message => frame.contentWindow?.postMessage({...message,nonce:state?.preview.nonce},'*'));
function clearRunPorts() {
  for (const { port } of workflowPorts.values()) port.close();
  workflowPorts.clear();
}
window.addEventListener('pagehide', clearRunPorts);
const studioTrace = () => !document.body.dataset.remoteViewer && host.trace?.active === true;
let traceRequest = 0;
function openTrace(result: Message, target: Message, request: number): void {
  if (request !== traceRequest || !connected) return;
  const state = result.messages?.find((item: Message) => item.type === 'state');
  if (!studioTrace() || !state || !host.trace?.openEntry(state, target)) throw new Error(t('The resource project is unavailable.'));
}
const themeRunViews = () => {
  for (const { port } of workflowPorts.values()) port.postMessage({ type: 'theme', theme: document.documentElement.dataset.theme, trace: studioTrace() });
};
new MutationObserver(themeRunViews).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
// Consume only the reply to a proof-checked native click, never a message
// sent by the project or a target extracted from the iframe's DOM.
function nativeReply(reply:Message) {
  return reply.type==='entry-preview' ? {...reply,entryWorkbench:document.documentElement.dataset.entryWorkbench==='true'} : reply;
}
function openEntryCard(result: Message, report: (error: Message) => void, read:(requestId:string,check:boolean)=>Promise<Message>): void {
  const reply = result.messages?.[0];
  const target = reply?.type === 'entry-target' && reply.target;
  if (!connected || document.body.dataset.remoteViewer || target?.source !== 'local'
      || !entryWindows?.openResource({...reply,read}, report)) {
    throw new Error(t('The resource project is unavailable.'));
  }
}
function connectRunView(port: MessagePort, { proof, viewId, entryId }: Message, sendNative: typeof request) {
  if (typeof proof !== 'string' || typeof viewId !== 'string' || typeof entryId !== 'string' || workflowPorts.size >= 8) { port.close(); return; }
  const session = methodSession;
  let active = false, refreshing = false, dirty = false;
  const close = () => {
    if (workflowPorts.get(viewId)?.port === port) workflowPorts.delete(viewId);
    port.close();
  };
  const send = async (message: Message) => {
    if (session !== methodSession) return close();
    if (message.type === 'dispose') return close();
    if (!active && message.type !== 'ready') return;
    if (message.type === 'copy') { await copyText(String(message.text)); return; }
    if (['aggregate-ready', 'project-configurations-ready', 'trace-active', 'file-icons', 'drop-target'].includes(message.type)) return;
    const trace = message.type === 'trace' ? ++traceRequest : undefined;
    try {
      const result = await sendNative({ type: 'kanban-workflow-native', proof, viewId, message });
      if (session !== methodSession) return close();
      if (!active) {
        active = true;
        workflowPorts.get(viewId)?.port.close();
        workflowPorts.set(viewId, { port, entryId, refresh });
        themeRunViews();
        port.postMessage({ type: 'connection', status: 'connected' });
      }
      if (trace !== undefined) {
        if (workflowPorts.get(viewId)?.port === port) openTrace(result, message, trace);
        return;
      }
      if (message.type === 'open-entry-card') {
        if (workflowPorts.get(viewId)?.port === port) openEntryCard(result, error => {
          if (session === methodSession && workflowPorts.get(viewId)?.port === port) port.postMessage(error);
        }, async(requestId,check)=>{
          if(workflowPorts.get(viewId)?.port!==port) throw new Error(t('Connection changed.'));
          return (await sendNative({type:'kanban-workflow-native',proof,viewId,
            message:{...message,type:'preview-entry-card',requestId,check}})).messages[0];
        });
        return;
      }
      for (const reply of result.messages) port.postMessage(nativeReply(reply));
    } catch (error) {
      if (trace !== undefined && (trace !== traceRequest || workflowPorts.get(viewId)?.port !== port)) return;
      port.postMessage({ type: 'error', requestType: message.type, requestId: message.requestId, message: (error as Error).message });
      if (!active) close();
    }
  };
  const refresh = async () => {
    if (refreshing) { dirty = true; return; }
    refreshing = true;
    try { do { dirty = false; await send({ type: 'ready' }); } while (dirty && connected); }
    finally { refreshing = false; }
  };
  port.onmessage = event => { if (event.data?.type) void send(event.data); };
}
window.addEventListener('message', event => {
  const message: Message = event.data;
  if (event.source === window.parent && message?.type === 'workflow-host') {
    if (message.traceVersion !== undefined) themeRunViews();
    if (message.projectAppearance) showIdentity();
    if (message.entryWindowVersion !== undefined) reportPhase();
    if (message.stopKanban === true) stopBoard();
  }
  if (!methodSession && event.source && event.source !== window.parent) return;
  if (message?.type === 'steamharness:board-connect' && event.ports[0] && event.source && event.source !== frame.contentWindow && event.source !== window.parent) {
    void boardPorts.connect(event.source as Window,event.ports[0],message); return;
  }
  if (message?.type === 'steamharness:workflow-native' && event.ports[0] && event.source && event.source !== frame.contentWindow && event.source !== window.parent) {
    connectRunView(event.ports[0], message, boardPorts.forNative(event.source as Window)); return;
  }
  if (message?.type === 'steamharness:bot-native' && event.source && event.source !== frame.contentWindow && event.source !== window.parent
    && typeof message.proof === 'string' && typeof message.viewId === 'string' && ['resume', 'tool-policy', 'open-entry-card', 'preview-entry-card', 'trace', 'open-user-setting'].includes(message.message?.type)) {
    const source = event.source as Window, generation = methodSession;
    const trace = message.message.type === 'trace' ? ++traceRequest : undefined;
    const reply = (value: Message) => {
      if (generation === methodSession && !source.closed) source.postMessage({ type: 'steamharness:native-result', viewId: message.viewId, message: value }, '*');
    };
    const hosted = trace !== undefined && studioTrace();
    const input = trace === undefined ? message.message : { ...message.message, studioTrace: hosted };
    void boardPorts.forNative(source)({ type: 'kanban-native', viewId: message.viewId, proof: message.proof, message: input })
      .then(result => {
        if (generation !== methodSession || source.closed) return;
        if (message.message.type === 'open-user-setting') {
          const setting = result.messages.find((item: Message) => item.type === 'open-user-setting');
          if (setting?.key === 'agent.model' || setting?.key === 'agent.permissionPolicy') {
            return host.postMessage({ type: 'open-user-setting', key: setting.key });
          }
          return;
        }
        if (trace !== undefined) {
          if (trace !== traceRequest) return;
          if (hosted) return openTrace(result, input, trace);
          const preview = result.messages.find((item: Message) => item.type === 'preview');
          if (preview) reply(preview);
          return;
        }
        if (message.message.type === 'open-entry-card') return openEntryCard(result,reply,async(requestId,check)=>{
          if(generation!==methodSession || source.closed) throw new Error(t('Connection changed.'));
          return (await boardPorts.forNative(source)({type:'kanban-native',viewId:message.viewId,proof:message.proof,
            message:{...message.message,type:'preview-entry-card',requestId,check}})).messages[0];
        });
        for (const item of result.messages) reply(nativeReply(item));
      })
      .catch(error => {
        if (trace !== undefined && trace !== traceRequest) return;
        reply({ type: 'error', message: error.message, requestType: message.message.type, requestId: message.message.requestId, sessionId: message.message.sessionId });
      });
    return;
  }
  if (event.source && event.source === frame.contentWindow) {
    if (!state || message?.nonce !== state.preview.nonce) { return; }
    if (message.type === 'steamharness:kanban-copy' && message.version === 1) {
      if (typeof message.requestId !== 'string' || !message.requestId || message.requestId.length > 128 || typeof message.text !== 'string' || message.text.length > 1000000) return;
      const target = frame.contentWindow, nonce = state.preview.nonce;
      void Promise.resolve(host.postMessage({ type: 'copy', text: message.text })).then(result => {
        if (nonce === state?.preview.nonce && target === frame.contentWindow) target?.postMessage({ type: 'steamharness:kanban-copy-result', version: 1, nonce, requestId: message.requestId, ok: result !== false }, '*');
      }).catch(() => { if (nonce === state?.preview.nonce) target?.postMessage({ type: 'steamharness:kanban-copy-result', version: 1, nonce, requestId: message.requestId, ok: false }, '*'); });
      return;
    }
    if (message.type === 'steamharness:kanban-contextmenu' && message.version === 1) {
      if (!Number.isFinite(message.x) || !Number.isFinite(message.y) || typeof message.editable !== 'boolean' || typeof message.selection !== 'boolean') return;
      const rect = frame.getBoundingClientRect();
      frameContextMenu = true;
      void host.postMessage({ type: 'context-menu', x: rect.left + message.x * rect.width / (frame.clientWidth || rect.width || 1),
        y: rect.top + message.y * rect.height / (frame.clientHeight || rect.height || 1), editable: message.editable, selection: message.selection });
      return;
    }
    if (message.type === 'steamharness:web-app-account' && state.preview.webApp && event.origin === new URL(state.preview.url, window.location.href).origin) { if (state.preview.accountUrl) void host.postMessage({ type: 'open-url', url: state.preview.accountUrl }); return; }
    if (message.type === 'steamharness:web-app-edit' && state.preview.webApp && event.origin === new URL(state.preview.url, window.location.href).origin) {
      if (message.version !== 1 || !state?.preview.webApp || !['copy','paste','cut','selectAll','undo','redo'].includes(message.command)) return;
      const { command, clipboardData, nonce } = message;
      frame.contentWindow?.postMessage({ type: 'steamharness:kanban-edit-command', nonce, command, ...(command === 'paste' && clipboardData ? { clipboardData } : {}) }, '*');
      return;
    }
    if (message.type === 'steamharness:web-app-contextmenu' && state.preview.webApp && event.origin === new URL(state.preview.url, window.location.href).origin) {
      if (message.version !== 1 || !Number.isFinite(message.x) || !Number.isFinite(message.y) || typeof message.editable !== 'boolean' || typeof message.selection !== 'boolean') return;
      const rect = frame.getBoundingClientRect();
      void host.postMessage({ type: 'context-menu', x: rect.left + message.x * rect.width / (frame.clientWidth || rect.width || 1), y: rect.top + message.y * rect.height / (frame.clientHeight || rect.height || 1), editable: message.editable, selection: message.selection });
      return;
    }
    if (message.type === 'steamharness:web-app-clipboard' && state.preview.webApp && event.origin === new URL(state.preview.url, window.location.href).origin) {
      if (message.version !== 1 || typeof message.requestId !== 'string' || !message.requestId || message.requestId.length > 128 || typeof message.text !== 'string' || message.text.length > 1000000) return;
      const nonce = state.preview.nonce, target = frame.contentWindow;
      void copyText(message.text).then(ok => {
        if (nonce === state?.preview.nonce && target === frame.contentWindow) target?.postMessage({ type: 'steamharness:web-app-clipboard-result', version: 1, nonce, requestId: message.requestId, ok: ok !== false }, '*');
      }).catch(() => { if (nonce === state?.preview.nonce && target === frame.contentWindow) target?.postMessage({ type: 'steamharness:web-app-clipboard-result', version: 1, nonce, requestId: message.requestId, ok: false }, '*'); });
      return;
    }
    if (message.type === 'steamharness:kanban-keyboard' && message.version === 1) {
      if (document.activeElement === frame) host.keyboard?.forward(message.event);
      return;
    }
    if (message.type === KANBAN_PREVIEW_READY_MESSAGE && typeof message.documentId === 'string') {
      if (methodDocument && methodDocument !== message.documentId) resetMethods(state.preview.nonce);
      methodDocument = message.documentId;
    }
    methodSession?.receive(message); controls();
    if (message.type === KANBAN_PREVIEW_READY_MESSAGE || message.type === 'steamharness:kanban-method-catalog') { publishMethods(); }
    if (message.type === KANBAN_PREVIEW_READY_MESSAGE) { clearTimeout(readyTimer); element('preview-status').hidden = true; setPhase('running'); inject();
      if(project) entryWindows?.rendered({projectId:project.id,entryId:project.entryId}); return; }
    if (message.type !== KANBAN_BRIDGE_REQUEST_MESSAGE) { return; }
    const nonce = state.preview.nonce, target = frame.contentWindow, generation = methodSession;
    const respond = (reply: Message) => { if (generation === methodSession && nonce === state?.preview.nonce) { target?.postMessage({ type: KANBAN_BRIDGE_RESPONSE_MESSAGE, nonce, requestId: message.requestId, ...reply }, '*'); } };
    if (!connected || pendingBridge >= KANBAN_BRIDGE_MAX_PENDING_REQUESTS) { respond({ ok: false, error: { code: connected ? 'KANBAN_BRIDGE_BUSY' : 'KANBAN_BRIDGE_UNAVAILABLE', message: t("The Kanban connection is unavailable.") } }); return; }
    let call;
    try { if (Object.keys(message).some(key => !['type', 'nonce', 'requestId', 'operation', 'input'].includes(key))) { throw new Error('Invalid request.'); } call = parseKanbanBridgeCall({ requestId: message.requestId, operation: message.operation, input: message.input }); }
    catch (error) { respond({ ok: false, error: createKanbanBridgeError(error) }); return; }
    pendingBridge++;
    void request({ type: 'kanban-bridge', nonce, call }).then(reply => respond({ ok: reply.ok, value: reply.value, error: reply.error })).catch(error => respond({ ok: false, error: createKanbanBridgeError(error) })).finally(() => { if (generation === methodSession) pendingBridge = Math.max(0, pendingBridge - 1); }); return;
  }
  if (event.source !== null && event.source !== window.parent) { return; }
  if (!message || typeof message.type !== 'string') { return; }
  if (boardPorts.receive(message)) return;
  if (message.type === 'kanban-workflow-changed' && state?.preview.nonce === message.nonce) {
    boardPorts.broadcast({type:'steamharness:workflow-changed',entryId:message.entryId});
    frame.contentWindow?.postMessage({ type: 'steamharness:workflow-changed', entryId: message.entryId, nonce: message.nonce }, '*');
    for (const view of workflowPorts.values()) if (view.entryId === message.entryId) view.refresh();
    return;
  }
  if (message.type === 'connection') {
    connected = message.status === 'connected';
    controls();
    if (connected) {
      clearRunPorts();
      boardPorts.reconnect();
      publishMethods();
      navigate();
    } else {
      dialogs.close();
      for (const waiting of pending.values()) {
        clearTimeout(waiting.timer);
        waiting.reject(Object.assign(new Error(t("Connection interrupted.")), { code: 'KANBAN_BRIDGE_UNAVAILABLE' }));
      }
      pending.clear();
      for (const call of methodCalls.values()) call.abort();
    }
    const event = {type:'steamharness:kanban-conversation-view-connection',status:message.status};
    boardPorts.broadcast(event);
    frame.contentWindow?.postMessage({...event,nonce:state?.preview.nonce},'*');
    for (const view of workflowPorts.values()) view.port.postMessage({ type: 'connection', status: message.status });
    return;
  }
  if (message.type === 'kanban-method-invoke' && methodSession && message.instanceId === methodSession.instanceId) {
    const abort = new AbortController(); methodCalls.set(message.requestId, abort);
    const session = methodSession;
    const respond = (reply: Message) => {
      if (session !== methodSession || abort.signal.aborted) return;
      void host.postMessage({ type: 'kanban-method-reply', requestId: message.requestId, instanceId: message.instanceId, ...reply });
    };
    void session.invoke({ instanceId: message.instanceId, configurationId: message.configurationId, method: message.method, args: message.args }, abort.signal)
      .then(value => respond({ ok: true, value }), error => respond({ ok: false, error: error.message }))
      .finally(() => methodCalls.delete(message.requestId)); return;
  }
  if (message.type === 'kanban-method-cancel') { methodCalls.get(message.requestId)?.abort(); return; }
  if (message.type === 'kanban-conversation-view') {
    if (state?.preview.nonce === message.nonce) frame.contentWindow?.postMessage({ ...message, type: 'steamharness:kanban-conversation-view' }, '*');
    return;
  }
  if (message.requestId && pending.has(message.requestId)) { const waiting = pending.get(message.requestId)!; clearTimeout(waiting.timer); pending.delete(message.requestId); message.type === 'error' ? waiting.reject(Object.assign(new Error(message.message), { code: message.connectionError ? 'KANBAN_BRIDGE_UNAVAILABLE' : message.code })) : waiting.resolve(message); }
  if (message.type === 'state') {
    if (!stateRevisions.accept(message)) return;
    if (message.serverInstanceId !== serverInstanceId) { state = undefined; previewKey = ''; mountedViewRevision = -1; dialogs.close(); }
    serverInstanceId = message.serverInstanceId;
    project = message.project;
    showIdentity();
    element('kanban-elsewhere').hidden = message.otherKanbanRunning !== true;
    element('kanban-help').hidden = message.otherKanbanRunning === true;
    const viewRevision = message.kanbanViewRevision ?? message.authenticationRevision;
    if (mountedViewRevision !== viewRevision) {
      mountedViewRevision = viewRevision;
      previewKey = '';
      // A legacy CLI refreshes its board revision on the first configuration read.
      if (authenticationRevision !== message.authenticationRevision || dialogs.activeSection !== 'configurations') dialogs.close();
    }
    authenticationRevision = message.authenticationRevision;
    usageAvailable = !!message.account?.aiConfigured; update(message.kanban);
  }
  if (message.type === 'usage') { dialogs.usageResult(message.requestId, message.usage); }
  if (message.type === 'error' && message.requestType === 'usage') { dialogs.usageResult(message.requestId, undefined, message.message); return; }
  if (message.type === 'error' && !message.silent && !message.requestId) { showError(message.message); }
});
new ResizeObserver(layoutPreview).observe(element('preview-stage'));
new MutationObserver(inject).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
narrow.addEventListener('change', layoutPreview); layoutPreview(); setPhase(phase); controls();
addEventListener('pagehide', () => {
  clearInterval(methodHeartbeat);
  clearTimeout(readyTimer);
  clearTimeout(methodPublishTimer);
  methodPublishTimer = undefined;
  methodSession?.close();
});
addEventListener('pageshow', event => {
  if (!event.persisted) { return; }
  if (phase === 'running' || phase === 'starting') mountPreview();
});
