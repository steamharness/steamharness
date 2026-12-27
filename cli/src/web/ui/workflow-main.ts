import { OutputFollow } from './output-follow';
import { mountAggregateToolbar } from './aggregate';
import { mountProjectConfigurations } from './project-configurations';
import { t, locale } from '../localization';
import './style.css';
import './range-field.css';
import './workflow-style.css';
import './history-row.css';
import { acquireProjectHost } from './host';
import { requestAction } from './action-dialog';
import { fileSelectionOptions } from './image-cropper';
import { renderRequestError } from './request-error';
import { Fields } from './workflow-fields';
import { renderRunInput, renderRunSubtitle, type HistoryRun } from './workflow-run-input';
import { WorkflowOutputPager, type WorkflowOutputPage } from './workflow-output-pager';
import { ConversationOutput } from './conversation-output';
import { runResourceItems } from '../resource-cards';
import { InputPrompt } from './input-prompt';
import { ConversationTools } from './conversation-tools';
import { updateProjectAvatar } from './avatar';
import { iconHtml, iconButton, escapeHtml } from './ui';
import { runStatusLabels as statusLabels, updateRunningCount } from './history-status';
import { historyItemPinned } from '../history-pins';
import { historyMenuItems } from './history-menu';
import { HistoryList } from './history-list';
import { historyBusy } from './history-row';
import { bindProjectReload, bindStoreUpdate, narrowMenuDismiss, projectToolbarButtons } from './toolbar';
import { projectParameters, projectParamValue, type Project, type ParamState, type ParamValues, type Attachment } from '../workflow-types';
import type { Draft, RunRecord } from '../workflow-workspace';
import type { AccountState } from '../workflow-auth-client';
import { layoutProjectGraph } from '../workflow-graph';
import { StateRevisions } from './state-revisions';
import { extractLocalUrls, formatRunDuration, stripAnsi } from './process-log';

interface State { parameterRevision?: number;
  project: Project;
  runs: HistoryRun[];
  run?: RunRecord;
  occupiedRun?: RunRecord;
  occupiedId?: string;
  occupiedRuns?: RunRecord[];
  occupiedIds?: string[];
  drafts: Record<string, Draft>;
  history: { total: number; hasMore: boolean; query: string };
  running: boolean;
  runningCount?: number;
  account?: AccountState;
  authenticationRevision: number;
}
const app = document.querySelector<HTMLElement>('#app')!;
const embedded = document.documentElement.dataset.workflowLayout;
const host = acquireProjectHost();
const viewQuery = new URLSearchParams(window.location?.search);
const workbench = window.parent !== window && !!viewQuery.get('projectView') && viewQuery.get('studioProjectWorkbench') === '1';
app.classList.add('workflow-app');
app.innerHTML = `
  <header class="toolbar"><div class="project-title"><button id="menu-toggle" class="icon-button" aria-label="${t("Show runs")}" title="${t("Show runs")}">${iconHtml('layout-sidebar-left')}</button><h1 id="workflow-title">Workflow</h1></div><div class="toolbar-actions"><span id="running-count" class="running-count" hidden></span>${projectToolbarButtons()}</div></header>
  <aside id="project-menu" class="project-menu" aria-label="${t("Runs")}"><div class="menu-heading"><span>${t("Runs")}</span><div class="menu-actions"><button id="history-toggle" class="icon-button" aria-label="${t("Search runs")}" title="${t("Search runs")}">${iconHtml('search')}</button><button id="new" class="icon-button" aria-label="${t("New run")}" title="${t("New run")}">${iconHtml('add')}</button><button id="hide-menu" class="icon-button" aria-label="${t("Hide runs")}" title="${t("Hide runs")}">${iconHtml('chevron-left')}</button></div></div><section id="run-history"><nav id="run-list"></nav><div id="empty-history" class="no-history">${t("No runs")}</div><div id="history-paging"></div></section></aside>
  <main><div id="error" class="error" role="alert" hidden></div><div id="active-run" class="workflow-active" hidden><div id="active-run-list" class="workflow-active-list"></div></div>
    <div id="workspace-scroll" class="workspace-scroll"><section id="entrypoints" class="workflow-entrypoints" aria-label="${t("Workflow entrypoint")}"></section>
      <section id="run-detail" class="workflow-run" hidden><header class="run-heading"><div><h2 id="run-title"></h2><div id="run-meta"></div></div><div class="run-heading-actions"><button id="stop-run" class="workflow-stop-button" title="${t("Stop run")}" aria-label="${t("Stop run")}" hidden>${iconHtml('debug-stop')}<span>${t("Stop")}</span></button><button id="rerun" class="icon-button" title="${t("Rerun")}" aria-label="${t("Rerun")}">${iconHtml('debug-restart')}</button><button id="export-run" class="icon-button" title="${t("Export record")}" aria-label="${t("Export record")}">${iconHtml('export')}</button><button id="delete-run" class="icon-button" title="${t("Delete record")}" aria-label="${t("Delete record")}">${iconHtml('trash')}</button></div></header>
      <details id="run-input">
        <summary>${iconHtml('chevron-right')}<span>${t('Run parameters')}</span><span id="run-input-preview"></span></summary>
        <dl id="run-arguments"></dl>
        <div id="run-input-masked" hidden>${t('Sensitive values are masked.')}</div>
        <details id="run-args-json">
          <summary>${iconHtml('chevron-right')}${t('JSON argument array')}</summary>
          <div><pre id="run-args-text"></pre><button type="button" id="copy-run-args" class="icon-button" aria-label="${t('Copy JSON argument array')}" title="${t('Copy JSON argument array')}">${iconHtml('copy')}</button></div>
        </details>
        <dl id="run-identity"></dl>
      </details>
      <nav class="workflow-tabs" role="tablist"><button id="tab-result" role="tab" aria-controls="result-view" aria-selected="true">${t("Result")}</button><button id="tab-flow" role="tab" aria-controls="flow-view" aria-selected="false">${t("Graph")}</button><button id="tab-logs" role="tab" aria-controls="logs-view" aria-selected="false">${t("Logs")}</button></nav><div id="run-error" class="error" hidden></div>
      <div id="result-view" role="tabpanel" aria-labelledby="tab-result"><nav id="output-pagination" hidden></nav><div id="run-output" class="message-content"></div><section id="run-live-logs" class="process-log-card workflow-live-logs" hidden><header class="process-log-header"><span class="process-log-caption"><span id="live-logs-icon" class="process-log-icon"></span><span id="live-logs-title" class="process-log-title">${t("Live logs")}</span></span><span id="live-logs-status" class="process-log-status"></span><button id="copy-live-logs" class="icon-button" title="${t("Copy logs")}" aria-label="${t("Copy logs")}">${iconHtml('copy')}</button></header><div id="live-logs-urls" class="process-log-urls" hidden></div><pre id="live-logs-output" class="process-log-output"></pre></section><div id="run-files" class="attachments"></div><div id="run-prompt"></div></div>
      <div id="flow-view" role="tabpanel" aria-labelledby="tab-flow" hidden><div class="graph-toolbar"><button id="zoom-out" class="icon-button" title="${t("Zoom out")}" aria-label="${t("Zoom out")}">${iconHtml('zoom-out')}</button><span id="graph-scale">100%</span><button id="zoom-in" class="icon-button" title="${t("Zoom in")}" aria-label="${t("Zoom in")}">${iconHtml('zoom-in')}</button><button id="fit-graph" class="icon-button" title="${t("Fit graph")}" aria-label="${t("Fit graph")}">${iconHtml('screen-full')}</button></div><div id="graph-viewport"><div id="graph-size"><div id="graph-surface"></div></div></div><div id="graph-diagnostics"></div></div>
      <pre id="logs-view" role="tabpanel" aria-labelledby="tab-logs" hidden></pre></section>
    </div>
    <button id="follow-output" class="workflow-latest-output" hidden>${t("Scroll to latest")}</button><section id="workflow-form" class="workflow-form" aria-label="${t("Entrypoint parameters")}"><div class="workflow-form-top"><div id="input-mode" class="input-mode" role="group" aria-label="${t("Parameter mode")}"><button data-mode="form" aria-pressed="true">${t("Form")}</button><button data-mode="raw" aria-pressed="false">JSON</button></div><button id="refresh-params" class="icon-button" title="${t("Refresh parameters")}" aria-label="${t("Refresh parameters")}">${iconHtml('refresh')}</button></div><div id="main-fields" class="workflow-main-fields"></div><textarea id="raw-args" aria-label="${t("JSON argument array")}" spellcheck="false" rows="4" hidden></textarea><div id="parameter-error" class="error" role="alert" hidden></div><div class="workflow-form-bottom"><div id="parameter-actions" class="parameter-actions"></div><span id="parameter-status" class="parameter-status" hidden>${iconHtml('loading')}</span><button id="run" class="workflow-run-button">${iconHtml('play')}<span>${t("Run")}</span></button></div></section>
  </main><dialog id="history-dialog" class="conversation-dialog"><header><label class="history-search">${iconHtml('search')}<input id="search-history" type="search" placeholder="${t("Search runs")}" aria-label="${t("Search runs")}"></label><button id="close-history" class="icon-button" title="${t("Close")}" aria-label="${t("Close")}">${iconHtml('close')}</button></header><div id="search-results" class="dialog-body"></div><div id="history-empty" class="no-history" hidden></div><button id="search-more" class="all-history" hidden>${t("Load more")}</button></dialog>
  <div id="run-menu" class="session-menu" popover="manual" role="menu" aria-label="${t('Run actions')}">
    ${historyMenuItems({ export: t('Export record'), delete: t('Delete record') })}
  </div>
  <dialog id="node-dialog" class="conversation-dialog"><header><h2 id="node-title"></h2><button id="close-node" class="icon-button" title="${t("Close")}" aria-label="${t("Close")}">${iconHtml('close')}</button></header><pre id="node-detail" class="dialog-body web-preview"></pre></dialog>`;
const configurationPanel = mountProjectConfigurations(host, {
  open: () => { if (state) { fields.close(); dialogs.projectInfo(state.project, 'configurations'); } },
  isOpen: () => dialogs.activeSection === 'configurations',
});
const entryWindows = mountAggregateToolbar();
const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const traceButton = iconButton('history', t("Trace"), () => post({ type: 'trace', runId: state?.run?.id }));
traceButton.id = 'open-trace'; document.querySelector('.run-heading-actions')!.prepend(traceButton);
let state: State | undefined, entrypointId: string | undefined, entrySignature = '', renderedRun = '', selectedArgumentPreview = '';
function activeRuns(current: State | undefined = state): RunRecord[] {
  if (!current) return [];
  if (Array.isArray(current.occupiedRuns)) return current.occupiedRuns;
  return current.occupiedRun ? [current.occupiedRun] : [];
}
function activeRunIds(current: State | undefined = state): Set<string> {
  const ids = new Set<string>();
  for (const id of current?.occupiedIds ?? []) ids.add(id);
  if (current?.occupiedId) ids.add(current.occupiedId);
  for (const run of activeRuns(current)) ids.add(run.id);
  return ids;
}
function isRunOccupied(id: string | undefined, current: State | undefined = state): boolean {
  return !!id && activeRunIds(current).has(id);
}
const histories = new HistoryList<State['runs'][number]>({
  kind: 'workflow',
  select: id => { fields.close(); post({ type: 'workflow-select', id }); element<HTMLDialogElement>('history-dialog').close(); },
  status: run => run.status,
  // Older hosts only include the arguments of the selected run.
  extra: (button, run) => renderRunSubtitle(button, run, run.id === state?.run?.id ? selectedArgumentPreview : undefined),
  protectedReason: run => isRunOccupied(run.id) || historyBusy(run.status) ? t('Only finished runs can be archived.') : undefined,
  refresh: () => renderHistory(false),
  action: (action, id, run) => {
    switch (action) {
      case 'rename': void renameRun(id, run.title); break;
      case 'pin': post({ type: 'workflow-pin', id, pinned: !historyItemPinned(run) }); break;
      case 'export': post({ type: 'workflow-export', id }); break;
      case 'delete': void deleteRun(id); break;
    }
  },
  embedded: !!embedded,
});
const runMenu = histories.menu;
let connected = false, resolving = false, submitting = false, draftsLoaded = false, requestId = 0, revision = -1;
let historyReady = true;
let errorScope = 0;
const stateRevisions = new StateRevisions();
let paramStates: Record<string, ParamState> = {};
const drafts: Record<string, Draft> = {};
const saved = (host.getState() ?? {}) as { menuOpen?: boolean; entrypointId?: string; tab?: string };
let menuOpen = !workbench && (saved.menuOpen ?? true), tab = 'result', scale = 1, graphWidth = 400, graphHeight = 160, graphSignature = '';
if (workbench) document.querySelector('.toolbar-actions')!.prepend(element('new'));
let editTimer: ReturnType<typeof setTimeout> | undefined, searchTimer: ReturnType<typeof setTimeout> | undefined, durationTimer: ReturnType<typeof setInterval> | undefined;
let prompt: InputPrompt | undefined, promptKey = '';
let renderedLogsText = '', renderedLiveLogsText = '', renderedLiveLogsIcon = '', renderedLiveLogsUrls = '', renderedActiveSignature = '';
const narrow = matchMedia('(max-width: 680px)'), dialogs = new ConversationTools({
  path: target => post({ type: 'open-path', ...target }),
  checkPaths: host.checkOutputPaths,
  browser: url => post({ type: 'open-url', url }),
  copyText: host.copyText,
  account: () => post({ type: 'open-account' }),
  configurations: configurationPanel,
  skills: { load: (requestId, skillId) => post({ type: 'project-skills', requestId, skillId, entrypointId }) },
  tools: () => ({ parameters: parameters(), policies: draft().policies, readOnly: !connected,
    changed: policies => { draft().policies = structuredClone(policies); post({ type: 'tool-policy', policies }); } }),
  usage: { available: () => !!state?.account?.aiConfigured,
    load: requestId => post({ type: 'usage', requestId }) },
});
const output = new ConversationOutput(element('run-output'), {
  entryLinks: !document.body.dataset.remoteViewer,
  project: () => state?.project,
  copy: text => host.postMessage({ type: 'copy', text }), plan: text => dialogs.plan(text), downloadPlan: host.downloadPlan, file: id => host.postMessage({ type: 'open-file', id }),
  path: target => post({ type: 'open-path', ...target }),
  checkPaths: host.checkOutputPaths,
  browser: url => post({ type: 'open-url', url }),
  image: (src, title) => dialogs.image(src, title), resource: (card, action, requestId, bridge) => {
    if (card.entryLink) {
      post({type:action==='inline' || action==='check' ? 'preview-entry-card' : 'open-entry-card',
        runId:state?.run?.id,cardId:card.id,requestId:requestId ?? crypto.randomUUID(),check:action==='check',workbench:action==='project',...(bridge && {bridge})});
      return;
    }
    post({ type: 'resource', cardId: card.id, runId: state?.run?.id, action, requestId });
  },
});
let outputPage: WorkflowOutputPage | undefined;
const outputFollow = new OutputFollow(element('workspace-scroll'), element('run-detail'), element<HTMLButtonElement>('follow-output'));
const inputPanel = element<HTMLDetailsElement>('run-input');
const syncOutputFollow = (): void => {
  const runId = state?.run?.id ?? '';
  const live = historyBusy(state?.run?.status) || isRunOccupied(runId);
  outputFollow.setScope(runId, !!runId && !inputPanel.open && (tab === 'logs' || (live && outputPager.followingLatest && tab === 'result')));
};
inputPanel.addEventListener('toggle', syncOutputFollow);
const outputPager = new WorkflowOutputPager(element('output-pagination'), {
  request: input => post({ type: 'workflow-output-page', ...input }),
  render: page => { outputPage = page; renderRun(); },
  followChanged: following => { syncOutputFollow(); if (following) outputFollow.resume(); },
});
const parameters = () => state ? projectParameters(state.project, entrypointId) : { fields: [] };
const draft = (): Draft => drafts[entrypointId ?? ''] ??= { scopeId: '', values: {}, rawArgs: '[]', inputMode: 'form', policies: {} };
const disabled = () => !connected || !historyReady || submitting;
const fields = new Fields(element('main-fields'), element('parameter-actions'), {
  openUserSetting: key => host.postMessage({ type: 'open-user-setting', key }),
  values: () => draft().values, states: () => paramStates, disabled, loading: () => resolving,
  modelConfigurationRequired: () => configurationPanel.needsAgentModels(), configureModel: () => parameters().fields.some(field => field.userSetting?.key === 'agent.model') ? host.postMessage({ type: 'open-user-setting', key: 'agent.model' }) : configurationPanel.openAgentModels(),
  change: (name, value) => { draft().values[name] = value; fields.update(); scheduleResolve({ kind: 'param', paramName: name }); },
  file: name => post({ type: 'attach', entrypointId, paramName: name, ...fileSelectionOptions(parameters().fields.find(field => field.name === name)) }),
  pasteFile: name => post({ type: 'attach', clipboard: true, entrypointId, paramName: name, ...fileSelectionOptions(parameters().fields.find(field => field.name === name)) }),
  fileUrl: id => host.fileUrl?.(id) ?? `/api/file/${encodeURIComponent(id)}`,
  image: (src, title) => dialogs.image(src, title),
});
function clearError(invalidate = true): void {
  if (invalidate) { ++errorScope; }
  renderRequestError(element('error'));
}
function post(message: Record<string, unknown>): void {
  if (['workflow-select', 'workflow-pin', 'workflow-rename', 'workflow-delete', 'workflow-run', 'workflow-rerun', 'workflow-resume', 'attach'].includes(String(message.type))) { clearError(); }
  if (message.type === 'workflow-select') { submitting = false; controls(); }
  if (submitting) reportWorkbench();
  host.postMessage({ projectUri: state?.project.uri, entrypointId, ...message, errorScope });
}
async function renameRun(id: string, currentTitle: string): Promise<void> {
  const title = await requestAction({ title: t('Rename run'), label: t('Run name'), value: currentTitle, confirm: t('Save') });
  if (title !== undefined) post({ type: 'workflow-rename', id, title });
}
async function deleteRun(id: string): Promise<void> {
  const confirmed = await requestAction({ title: t('Delete this run?'), confirm: t('Delete'), danger: true });
  if (confirmed !== undefined) post({ type: 'workflow-delete', id });
}
function persist(): void { host.setState({ menuOpen, entrypointId, tab }); }
function menu(open: boolean): void {
  menuOpen = open; app.classList.toggle('menu-open', open); element('menu-toggle').hidden = workbench || open;
  element('menu-toggle').setAttribute('aria-expanded', String(open));
  persist();
}
menu(menuOpen); narrow.addEventListener('change', () => menu(menuOpen));
function scheduleResolve(trigger: Record<string, unknown>): void {
  ++requestId; resolving = !!parameters().paramResolver?.enabled; controls(); clearTimeout(editTimer);
  editTimer = setTimeout(() => { editTimer = undefined; resolve(trigger); }, 200);
}
function resolve(trigger: Record<string, unknown> = { kind: 'init' }): void {
  if (!state || !connected || !historyReady || embedded === 'run') { return; }
  // Resolving parameters writes a draft. Viewing history must not take another window's run lease.
  if (workbench && trigger.kind === 'init' && state.run) return;
  resolving = true; controls();
  post({ type: 'resolve', requestId: ++requestId, params: draft().values, rawArgs: draft().rawArgs, inputMode: draft().inputMode, trigger });
}
function revealForm(): void {
  const entry = element('workflow-form').parentElement as HTMLDetailsElement | null;
  if (!entry?.classList.contains('workflow-entry')) return;
  const group = entry.parentElement;
  if (group?.classList.contains('workflow-group')) (group as HTMLDetailsElement).open = true;
  entry.open = true;
  entry.scrollIntoView({ block: 'nearest' });
}
function selectEntrypoint(id?: string, initialize = false): void {
  if (entrypointId !== id) dialogs.close();
  if (editTimer && state && entrypointId !== id) { post({ type: 'workflow-draft', params: draft().values, rawArgs: draft().rawArgs, inputMode: draft().inputMode }); }
  clearTimeout(editTimer); editTimer = undefined; ++requestId; clearError(); submitting = false; fields.close(); entrypointId = id;
  paramStates = {}; const current = draft();
  for (const field of parameters().fields) { current.values[field.name] ??= projectParamValue(field, field.defaultValue ?? (field.type === 'boolean' ? 'false' : '')); }
  const detail = Array.from(element('entrypoints').querySelectorAll<HTMLDetailsElement>('.workflow-entry')).find(detail => detail.dataset.entrypoint === (id ?? ''));
  if (detail) {
    for (const other of Array.from(element('entrypoints').querySelectorAll<HTMLDetailsElement>('.workflow-entry'))) { if (other !== detail) { other.open = false; } }
    detail.open = true; detail.append(element('workflow-form'));
  }
  element<HTMLTextAreaElement>('raw-args').value = current.rawArgs;
  element('parameter-error').hidden = true; fields.render(parameters()); controls(); persist();
  if (!initialize) resolve();
}
function renderEntrypoints(): boolean {
  if (!state) { return false; }
  const signature = JSON.stringify([state.project.id, state.project.entrypoints, state.project.fields]);
  if (signature === entrySignature) { return false; }
  entrySignature = signature; const form = element('workflow-form'); form.remove(); const root = element('entrypoints'); root.replaceChildren();
  const entries = state.project.entrypoints.length ? [...state.project.entrypoints].sort((a, b) => (a.group?.order ?? 0) - (b.group?.order ?? 0)) : [{ id: '', title: state.project.name, fields: state.project.fields }];
  const defaultId = state.project.defaultEntrypoint ?? entries[0]?.id;
  const groups = new Map<string, HTMLElement>();
  for (const entry of entries) {
    let parent: HTMLElement = root;
    if (entry.group) {
      if (!groups.has(entry.group.id)) {
        const group = document.createElement('details'); group.className = 'workflow-group'; group.open = entries.some(item => item.id === defaultId && item.group?.id === entry.group!.id);
        const summary = document.createElement('summary'); summary.textContent = entry.group.title; group.append(summary); root.append(group); groups.set(entry.group.id, group);
      }
      parent = groups.get(entry.group.id)!;
    }
    const detail = document.createElement('details'); detail.className = 'workflow-entry'; detail.dataset.entrypoint = entry.id;
    const summary = document.createElement('summary'); summary.innerHTML = `${iconHtml('chevron-right')}<span>${escapeHtml(entry.title || entry.id)}</span>${entry.id === defaultId ? `<small>${t("Default")}</small>` : ''}`;
    summary.addEventListener('click', event => {
      if (workbench && submitting) { event.preventDefault(); return; }
      if (!detail.open) { event.preventDefault(); selectEntrypoint(entry.id || undefined); }
    });
    detail.append(summary);
    if (entry.description) { const description = document.createElement('p'); description.textContent = entry.description; detail.append(description); }
    parent.append(detail);
  }
  root.append(form);
  selectEntrypoint(entries.some(entry => entry.id === saved.entrypointId) ? saved.entrypointId : defaultId || undefined, true);
  return true;
}
function controls(): void {
  dialogs.updatePermissions?.();
  if (state) { updateProjectAvatar(element('project-info'), state.project); }
  element('entrypoints').hidden = !!state?.run;
  if (workbench) element<HTMLButtonElement>('new').disabled = !historyReady || !connected || submitting;
  element<HTMLButtonElement>('run').disabled = disabled() || resolving;
  element<HTMLButtonElement>('rerun').disabled = disabled();
  const runStoppable = !!state?.run && (state.run.status === 'running' || state.run.status === 'waiting_for_input' || isRunOccupied(state.run.id));
  element('stop-run').hidden = !runStoppable;
  element<HTMLButtonElement>('stop-run').disabled = !connected;
  element<HTMLButtonElement>('delete-run').disabled = !connected || isRunOccupied(state?.run?.id) || historyBusy(state?.run?.status);
  for (const button of Array.from(element('active-run-list').querySelectorAll<HTMLButtonElement>('.workflow-active-stop'))) { button.disabled = !connected; }
  element<HTMLButtonElement>('refresh-params').disabled = disabled() || resolving;
  element<HTMLTextAreaElement>('raw-args').disabled = disabled();
  element('raw-args').hidden = draft().inputMode !== 'raw'; element('main-fields').hidden = draft().inputMode !== 'form';
  element('parameter-actions').hidden = draft().inputMode !== 'form'; element('parameter-status').hidden = !resolving;
  element('workflow-form').setAttribute('aria-busy', String(resolving));
  for (const button of Array.from(element('input-mode').querySelectorAll<HTMLButtonElement>('button'))) { button.setAttribute('aria-pressed', String(button.dataset.mode === draft().inputMode)); button.disabled = disabled(); }
  if (draft().inputMode === 'form') { fields.update(); }
  prompt?.setBusy(!connected || state?.run?.status === 'running' || submitting);
  app.dataset.connection = connected ? 'connected' : 'disconnected';
}
function renderHistory(reveal: boolean): void {
  if (!state || workbench) return;
  const { project, account, runs, run, history } = state;
  histories.update(project, account, runs);
  const visible = histories.visible(runs);
  if (!history.query) {
    histories.sidebar(element('run-list'), visible, run?.id, reveal,
      history.hasMore ? () => post({ type: 'workflow-history', query: '', more: true }) : undefined);
    element('empty-history').hidden = !!visible.length || history.hasMore;
  }
  histories.render(element('search-results'), histories.visible(runs, true), run?.id);
  element('search-more').hidden = !history.hasMore;
}
function applyTabVisibility(): void {
  syncOutputFollow();
  for (const name of ['result', 'flow', 'logs']) { element(`${name}-view`).hidden = tab !== name; element(`tab-${name}`).setAttribute('aria-selected', String(tab === name)); }
  if (tab === 'flow') { renderGraph(); }
}
function changeTab(value: string): void {
  tab = value;
  applyTabVisibility();
  persist();
}
function renderGraph(): void {
  if (!state?.run || tab !== 'flow') { return; }
  const signature = JSON.stringify([state.run.id, state.run.status, state.run.nodes, state.run.entrypointId]);
  if (signature === graphSignature) { return; }
  const first = !graphSignature; graphSignature = signature;
  const graph = layoutProjectGraph(state.project, state.run.entrypointId, state.run); graphWidth = graph.width; graphHeight = graph.height;
  const surface = element('graph-surface'); surface.replaceChildren(); surface.style.width = `${graph.width}px`; surface.style.height = `${graph.height}px`;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('width', String(graph.width)); svg.setAttribute('height', String(graph.height)); svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = '<defs><marker id="workflow-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 Z" /></marker></defs>';
  for (const edge of graph.edges) {
    const path = document.createElementNS(svg.namespaceURI, 'path'); path.setAttribute('d', edge.points.map((point, i) => `${i ? 'L' : 'M'}${point.x},${point.y}`).join(' ')); path.setAttribute('class', 'graph-edge'); path.setAttribute('marker-end', 'url(#workflow-arrow)'); svg.append(path);
    if (edge.label && edge.points[1]) { const text = document.createElementNS(svg.namespaceURI, 'text'); text.setAttribute('x', String(edge.points[1].x + 6)); text.setAttribute('y', String(edge.points[1].y)); text.textContent = edge.label; svg.append(text); }
  }
  surface.append(svg);
  for (const node of graph.nodes) {
    const button = document.createElement('button'); button.className = `graph-node graph-${node.kind}`; button.dataset.status = node.status ?? 'idle'; button.dataset.executionId = node.executionId ?? '';
    button.style.left = `${node.x - node.width / 2}px`; button.style.top = `${node.y - node.height / 2}px`; button.style.width = `${node.width}px`; button.style.height = `${node.height}px`;
    const nodeIcon = node.kind === 'branch' ? 'git-compare'
      : node.kind === 'loop' ? 'sync'
      : node.status === 'success' ? 'pass'
      : node.status === 'running' ? 'loading'
      : node.status === 'failed' || node.status === 'timed_out' ? 'error'
      : node.status === 'aborted' || node.status === 'interrupted' ? 'debug-stop'
      : node.status === 'waiting_for_input' ? 'question'
      : 'symbol-method';
    button.innerHTML = `${iconHtml(nodeIcon)}<span>${escapeHtml(node.label)}</span><small>${escapeHtml(statusLabels[node.status ?? ''] ?? '')}</small>`;
    button.title = node.label; button.onclick = () => {
      element('node-title').textContent = node.label; element('node-detail').textContent = JSON.stringify(node.detail ?? {}, null, 2); element<HTMLDialogElement>('node-dialog').showModal();
    }; surface.append(button);
  }
  element('graph-diagnostics').textContent = graph.diagnostics.join('\n'); if (first) { zoom(Math.max(0.6, Math.min(1, (element('graph-viewport').clientWidth - 16) / graphWidth))); } else { zoom(scale); }
}
function zoom(value: number): void {
  scale = Math.min(2, Math.max(0.2, value)); element('graph-surface').style.transform = `scale(${scale})`;
  element('graph-size').style.width = `${graphWidth * scale}px`; element('graph-size').style.height = `${graphHeight * scale}px`; element('graph-scale').textContent = `${Math.round(scale * 100)}%`;
}
function fitGraph(): void { zoom(Math.min(1, (element('graph-viewport').clientWidth - 16) / graphWidth, (element('graph-viewport').clientHeight - 16) / graphHeight)); }
function renderRunMeta(run: RunRecord): void {
  const usage = run.tokenUsage?.display ? run.tokenUsage.run : undefined;
  const tokens = usage && (usage.totalTokens ?? (Number(usage.inputTokens ?? 0) + Number(usage.outputTokens ?? 0)));
  const duration = run.status === 'running'
    ? formatRunDuration(Date.now() - run.createdAt, true)
    : run.durationMs === undefined ? '' : formatRunDuration(run.durationMs);
  element('run-meta').textContent = [statusLabels[run.status] ?? run.status, new Date(run.createdAt).toLocaleString(locale()),
    duration, tokens === undefined ? '' : `${tokens} tokens`].filter(Boolean).join(' \u00b7 ');
}
function syncDurationTimer(run?: RunRecord): void {
  if (run?.status === 'running') {
    if (!durationTimer) {
      durationTimer = setInterval(() => {
        if (state?.run?.status === 'running') renderRunMeta(state.run);
        else syncDurationTimer(undefined);
      }, 1_000);
    }
  } else if (durationTimer) {
    clearInterval(durationTimer);
    durationTimer = undefined;
  }
}
function renderLiveLogs(run: RunRecord, cleanedLogs: string, hasStructuredOutput: boolean): boolean {
  const panel = element('run-live-logs');
  const visible = cleanedLogs.length > 0 && (run.status === 'running' || !hasStructuredOutput);
  panel.hidden = !visible;
  if (!visible) return false;
  const statusKey = run.status === 'running' ? 'running' : run.status === 'failed' || run.status === 'timed_out' ? 'failed'
    : run.status === 'aborted' || run.status === 'interrupted' ? 'stopped' : 'success';
  panel.dataset.status = statusKey;
  panel.setAttribute('aria-busy', String(run.status === 'running'));
  const iconName = statusKey === 'running' ? 'loading' : statusKey === 'failed' ? 'error' : statusKey === 'stopped' ? 'debug-stop' : 'pass';
  if (iconName !== renderedLiveLogsIcon) {
    renderedLiveLogsIcon = iconName;
    element('live-logs-icon').innerHTML = iconHtml(iconName);
  }
  element('live-logs-status').textContent = statusLabels[run.status] ?? run.status;
  if (cleanedLogs !== renderedLiveLogsText) {
    renderedLiveLogsText = cleanedLogs;
    element('live-logs-output').textContent = cleanedLogs;
  }
  const urls = extractLocalUrls(cleanedLogs);
  const urlsSignature = JSON.stringify(urls);
  if (urlsSignature !== renderedLiveLogsUrls) {
    renderedLiveLogsUrls = urlsSignature;
    const urlsRow = element('live-logs-urls');
    urlsRow.hidden = urls.length === 0;
    urlsRow.replaceChildren(...urls.map(url => {
      const link = document.createElement('button');
      link.type = 'button';
      link.className = 'process-log-url';
      link.title = t('Open {0}', url);
      link.innerHTML = `${iconHtml('globe')}<span>${escapeHtml(url)}</span>`;
      link.onclick = () => post({ type: 'open-url', url });
      return link;
    }));
  }
  return true;
}
function renderRun(): void {
  const run = state?.run;
  element('run-detail').hidden = !run;
  syncDurationTimer(run);
  if (!run) {
    outputFollow.setScope('', false); outputPager.update('', 0, 0); outputPage = undefined;
    if (renderedRun) {
      fields.close();
      output.update({id:'',role:'assistant',content:'',items:[]},state!.project.id,state!.project.entryId,'',[]);
    }
    renderedRun = ''; renderedLogsText = ''; renderedLiveLogsText = ''; renderedLiveLogsUrls = ''; controls(); return;
  }
  if (renderedRun !== run.id) {
    outputPage = undefined; renderedRun = run.id; tab = 'result'; graphSignature = ''; prompt = undefined; promptKey = '';
    renderedLogsText = ''; renderedLiveLogsText = ''; renderedLiveLogsIcon = ''; renderedLiveLogsUrls = '';
    element('run-prompt').replaceChildren();
    element('workspace-scroll').scrollTop = 0;
  }
  element('run-title').textContent = run.title;
  renderRunMeta(run);
  renderRequestError(element('run-error'), run.error);
  syncOutputFollow();
  outputPager.update(run.id, run.outputSummary?.total ?? run.items.length, run.outputSummary?.revision ?? run.updatedAt);
  syncOutputFollow();
  const page = outputPage?.runId === run.id ? outputPage : undefined;
  const files = page?.files ?? run.files;
  const items = runResourceItems(page?.items ?? [], run.entryCards);
  const hasStructuredOutput = !!items.length || (run.outputSummary?.total ?? items.length) > 0 || run.report?.result?.data !== undefined;
  const cleanedLogs = stripAnsi(run.logs || '');
  const showingLiveLogs = renderLiveLogs(run, cleanedLogs, hasStructuredOutput);
  element('run-output').hidden = (!page && (run.outputSummary?.total ?? 0) > 0) || (showingLiveLogs && !hasStructuredOutput);
  output.update({ id: run.id, role: 'assistant', content: (run.outputSummary?.total ?? 0) || run.report?.result?.data === undefined ? '' : JSON.stringify(run.report.result.data, null, 2),
    items, status: run.status, pendingInput: run.pendingInput, resolvedInputs: run.resolvedInputs, submittingInput: run.submittingInput,
    events: run.events, timers: run.timers }, state!.project.id, state!.project.entryId, run.scopeId, files, 'local');
  const pendingLabel = element('run-output').querySelector('.pending > span:last-child'); if (pendingLabel) { pendingLabel.textContent = t("Running..."); }
  const inlineImages = new Set(Array.from(element('run-output').querySelectorAll<HTMLImageElement>('img[data-record-file]')).map(image => image.dataset.recordFile));
  element('run-files').replaceChildren(...files.filter(file => !inlineImages.has(file.id)).map(file => {
    const button = iconButton('file', file.name, () => host.postMessage({ type: 'open-file', id: file.id })); button.className = 'workflow-file';
    button.append(document.createTextNode(file.name)); return button;
  }));
  const key = run.pendingInput ? `${run.id}:${run.pendingInput.requestId}` : '';
  if (key !== promptKey) {
    promptKey = key; element('run-prompt').replaceChildren(); prompt = undefined;
    if (run.pendingInput) {
      prompt = new InputPrompt(run.pendingInput, {
        submit: values => { submitting = true; controls(); post({ type: 'workflow-resume', id: run.id, requestId: run.pendingInput!.requestId, values }); },
        stop: () => post({ type: 'workflow-stop', id: run.id }),
        files: name => post({ type: 'attach', runId: run.id, requestId: run.pendingInput!.requestId, paramName: name, entrypointId: run.entrypointId, ...fileSelectionOptions(run.pendingInput!.params.find(field => field.name === name)) }),
      }); element('run-prompt').append(prompt.root);
    }
  }
  const processLogs = !cleanedLogs
    ? items.filter(item => item.metadata?.kind === 'process-log' && typeof item.content === 'string' && item.content)
      .map(item => stripAnsi(String(item.content))).join('\n\n')
    : '';
  const nextLogs = cleanedLogs || processLogs || t("No logs");
  if (nextLogs !== renderedLogsText) {
    renderedLogsText = nextLogs;
    element('logs-view').textContent = nextLogs;
  }
  applyTabVisibility(); controls();
}
function renderActiveRuns(next: State): void {
  const active = activeRuns(next);
  const bar = element('active-run');
  bar.hidden = active.length === 0;
  const signature = JSON.stringify([next.run?.id ?? '', connected, active.map(run => [run.id, run.title, run.status])]);
  if (signature === renderedActiveSignature) return;
  renderedActiveSignature = signature;
  const list = element('active-run-list');
  list.replaceChildren(...active.map(run => {
    const item = document.createElement('div');
    item.className = 'workflow-active-item';
    item.dataset.runId = run.id;
    item.dataset.status = run.status;
    item.dataset.current = String(run.id === next.run?.id);
    const link = document.createElement('button');
    link.type = 'button';
    link.className = 'workflow-active-link';
    link.innerHTML = `${iconHtml(run.status === 'waiting_for_input' ? 'question' : 'loading')}<span>${escapeHtml(`${run.title} \u00b7 ${statusLabels[run.status] ?? run.status}`)}</span>`;
    link.onclick = () => post({ type: 'workflow-select', id: run.id });
    const stop = iconButton('debug-stop', t('Stop run'), () => post({ type: 'workflow-stop', id: run.id }));
    stop.classList.add('workflow-active-stop');
    stop.disabled = !connected;
    item.append(link, stop);
    return item;
  }));
}
function applyState(next: State): void {
  const previous = state;
  // State can arrive before the current request finishes, including a save failure.
  if (state?.project.uri !== next.project.uri || state?.run?.id !== next.run?.id) { clearError(false); }
  const authChanged = revision !== next.authenticationRevision; revision = next.authenticationRevision; state = next;
  const parametersChanged = authChanged || previous?.parameterRevision !== next.parameterRevision;
  if (authChanged) { dialogs.close(); }
  if (!draftsLoaded) {
    for (const key of Object.keys(drafts)) { delete drafts[key]; }
    Object.assign(drafts, structuredClone(next.drafts)); draftsLoaded = true;
  }
  element('workflow-title').textContent = next.project.name;
  const active = activeRuns(next);
  const runningCount = next.runningCount ?? active.filter(run => run.status === 'running').length;
  updateRunningCount(element('running-count'), runningCount, t('Running workflows: {0}', runningCount));
  const run = next.run;
  if (run && (parametersChanged || previous?.run?.id !== run.id || previous.project.uri !== next.project.uri)) {
    selectedArgumentPreview = renderRunInput(run, projectParameters(next.project, run.entrypointId).fields);
  }
  renderHistory(previous?.run?.id !== next.run?.id || (!!previous?.history.query && !next.history.query));
  renderActiveRuns(next);
  // Draft writes can broadcast state before the submitted run even exists.
  const hasNewRun = next.runs.some(run => !previous?.runs.some(prev => prev.id === run.id));
  if (previous?.run?.id !== next.run?.id || hasNewRun || (!workbench && !previous?.running && next.running)) submitting = false;
  app.dataset.runState = next.running
    ? active.some(run => !!run.pendingInput) && !active.some(run => run.status === 'running') ? 'waiting' : 'running'
    : 'idle';
  const rebuilt = renderEntrypoints();
  renderRun();
  entryWindows?.rendered({projectId:next.project.id,entryId:next.project.entryId,runId:next.run?.id});
  const returnedToForm = workbench && !next.run && !!previous?.run;
  if (workbench && !next.run && (rebuilt || returnedToForm)) revealForm();
  if (parametersChanged) { ++requestId; resolving = false; paramStates = {}; }
  if (parametersChanged || (rebuilt && (!workbench || !next.running)) || returnedToForm || workbench && previous?.running && !next.running) { resolve(); controls(); }
}
element('menu-toggle').onclick = () => menu(true); element('hide-menu').onclick = () => menu(false);
document.querySelector('main')!.addEventListener('click', narrowMenuDismiss(narrow, () => menuOpen, () => menu(false)));
function newRun(): void {
  if (workbench && (!historyReady || !connected || submitting)) return;
  if (workbench && !state?.run) revealForm();
  post({ type: 'workflow-select' }); fields.close();
}
element('new').onclick = newRun;
element('stop-run').onclick = () => post({ type: 'workflow-stop', id: state?.run?.id });
element('copy-run-args').onclick = () => host.postMessage({ type: 'copy', text: element('run-args-text').textContent });
element('copy-live-logs').onclick = () => { if (renderedLiveLogsText) host.postMessage({ type: 'copy', text: renderedLiveLogsText }); };
element('search-more').onclick = () => post({ type: 'workflow-history', query: state?.history.query, more: true });
element('history-toggle').onclick = () => { element<HTMLDialogElement>('history-dialog').showModal(); element<HTMLInputElement>('search-history').focus(); };
element('close-history').onclick = () => element<HTMLDialogElement>('history-dialog').close();
element('history-dialog').addEventListener('close', () => {
  if (element('history-dialog').contains(runMenu.element)) runMenu.close();
});
element<HTMLDialogElement>('history-dialog').addEventListener('close', () => { element<HTMLInputElement>('search-history').value = ''; post({ type: 'workflow-history', query: '' }); });
element('search-history').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => post({ type: 'workflow-history', query: element<HTMLInputElement>('search-history').value }), 200); });
element('refresh-params').onclick = () => resolve();
for (const button of Array.from(element('input-mode').querySelectorAll<HTMLButtonElement>('button'))) { button.onclick = () => { draft().inputMode = button.dataset.mode as 'form' | 'raw'; controls(); scheduleResolve({ kind: 'init' }); }; }
element('raw-args').addEventListener('input', () => { draft().rawArgs = element<HTMLTextAreaElement>('raw-args').value; scheduleResolve({ kind: 'input' }); });
element('run').onclick = () => {
  if (disabled() || resolving) { return; } clearTimeout(editTimer); editTimer = undefined; ++requestId; submitting = true; controls();
  post({ type: 'workflow-run', params: draft().values, inputMode: draft().inputMode, rawArgs: draft().rawArgs });
};
element('rerun').onclick = () => { submitting = true; controls(); post({ type: 'workflow-rerun', id: state?.run?.id }); };
element('export-run').onclick = () => post({ type: 'workflow-export', id: state?.run?.id });
element('delete-run').onclick = () => { if (state?.run) void deleteRun(state.run.id); };
for (const name of ['result', 'flow', 'logs']) { element(`tab-${name}`).onclick = () => changeTab(name); }
element('zoom-in').onclick = () => zoom(scale + 0.1); element('zoom-out').onclick = () => zoom(scale - 0.1); element('fit-graph').onclick = fitGraph;
element('close-node').onclick = () => element<HTMLDialogElement>('node-dialog').close();
bindStoreUpdate();
bindProjectReload(host, message => renderRequestError(element('error'), message), () => {
  if (!state || !editTimer) return;
  clearTimeout(editTimer); editTimer = undefined;
  return { type: 'workflow-draft', projectUri: state.project.uri, entrypointId,
    params: draft().values, rawArgs: draft().rawArgs, inputMode: draft().inputMode };
});
element('project-info').onclick = () => { if (state) { fields.close(); dialogs.projectInfo(state.project); } };
const validRunId = (value: unknown): value is string => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
const initialRun = viewQuery.get('projectRun');
let pendingScheduleRun = validRunId(initialRun) ? initialRun : undefined;
let lastSelection: string | undefined, pendingFlush: string | undefined;
function reportWorkbench(): void {
  if (!workbench || !state || !connected || !historyReady) return;
  const id = state.run?.id;
  const busy = submitting || state.running;
  const flushed = !editTimer && !resolving && !submitting ? pendingFlush : undefined;
  const signature = JSON.stringify([id, busy, state.history.total, state.runs.map(run => [run.id, run.title, run.pinnedAt, run.status])]);
  if (!flushed && signature === lastSelection) return;
  if (flushed) pendingFlush = undefined;
  lastSelection = signature;
  // Keep parameters, results and logs inside the project page.
  window.parent.postMessage({ type: 'workflow-workbench', version: 1, id, busy, flushed }, '*');
}
function handleWorkbench(request: Record<string, unknown>): void {
  if (!state || !connected || !historyReady) return;
  const { action, id, requestId, pinned, title } = request;
  if (action === 'flush' && validRunId(requestId)) { pendingFlush = requestId; reportWorkbench(); return; }
  if (action === 'new' && id === undefined) { newRun(); return; }
  if (!validRunId(id)) return;
  switch (action) {
    case 'open': fields.close(); post({ type: 'workflow-select', id }); break;
    case 'pin': if (typeof pinned === 'boolean') post({ type: 'workflow-pin', id, pinned }); break;
    case 'rename': void renameRun(id, state.runs.find(run => run.id === id)?.title ?? (typeof title === 'string' ? title : '')); break;
    case 'export': post({ type: 'workflow-export', id }); break;
    case 'delete': void deleteRun(id); break;
  }
}
const openScheduledRun = () => {
  if (!state || !connected || !pendingScheduleRun) return;
  const id = pendingScheduleRun; pendingScheduleRun = undefined;
  post({ type: 'workflow-select', id });
};
addEventListener('message', event => {
  if (event.source !== null && event.source !== window.parent) return;
  const message = event.data;
  if (workbench && event.source === window.parent && message?.type === 'workflow-host' && message.workflowRun) {
    handleWorkbench(message.workflowRun); return;
  }
  if (message?.type === 'workflow-host' && event.source && event.source === window.parent && window.parent !== window
    && typeof message.showScheduledRun === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(message.showScheduledRun)) {
    pendingScheduleRun = message.showScheduledRun; openScheduledRun(); return;
  }
  if (message?.type === 'workflow-output-page') { outputPager.receive(message); return; }
  if (message?.type === 'project-skills-result' || message?.type === 'error' && message.requestType === 'project-skills') {
    dialogs.skillsResult(message.requestId, message.value, message.type === 'error' ? message.message : undefined); return;
  }
  if (message?.type === 'workflow-started') { submitting = false; controls(); reportWorkbench(); return; }
  if (message?.type === 'state' && message.project?.projectType === 'workflow') {
    if (!stateRevisions.accept(message)) return;
    if (workbench && message.runtimeStorage?.ready === false) {
      historyReady = false; lastSelection = undefined; controls(); return;
    }
    historyReady = true;
    applyState(message);
    openScheduledRun();
    reportWorkbench();
  }
  else if (message?.type === 'connection') {
    const restored = !connected && message.status === 'connected'; connected = message.status === 'connected';
    outputPager.setConnected(connected); output.setConnected(connected);
    controls(); if (restored) { resolve(); }
    openScheduledRun();
    reportWorkbench();
    if (!connected) { lastSelection = undefined; dialogs.close(); }
  } else if (message?.type === 'params' && message.requestId === requestId && message.entrypointId === entrypointId) {
    resolving = false;
    if (message.error) { renderRequestError(element('parameter-error'), message.error); }
    else { element('parameter-error').hidden = true; paramStates = message.params ?? {}; draft().values = message.values ?? draft().values; }
    controls(); reportWorkbench();
  } else if (message?.type === 'attachments') {
    if (message.runId && prompt && message.requestId === prompt.request.requestId) { prompt.fileValue(message.paramName, JSON.stringify(message.files)); }
    else if (message.entrypointId === entrypointId) {
      const field = parameters().fields.find(field => field.name === message.paramName);
      if (field) { const files = (message.files as Attachment[]).map(({ previewUrl: _, ...file }) => file); draft().values[field.name] = JSON.stringify(field.multiple ? files : files[0] ?? null); fields.update(); scheduleResolve({ kind: 'param', paramName: field.name }); }
    }
  } else if (message?.type === 'usage') { dialogs.usageResult(message.requestId, message.usage); }
  else if (message?.type === 'error') {
    if (message.requestType === 'workflow-output-page') { outputPager.fail(message.requestId, message.message); return; }
    if ((message.requestType === 'resource' || message.requestType === 'preview-entry-card') && message.requestId) { return; }
    if (message.requestType === 'usage') { dialogs.usageResult(message.requestId, undefined, message.message); return; }
    // Parameter replies have their own sequence. A preview failure must not acknowledge a pending draft or submission.
    if (message.requestType === 'resolve') {
      if (message.requestId !== undefined && message.requestId !== requestId) return;
      resolving = false;
    }
    if (message.errorScope !== undefined && message.errorScope !== errorScope) {
      if (message.requestType === 'resolve') { controls(); reportWorkbench(); }
      return;
    }
    if (['workflow-run', 'workflow-rerun', 'workflow-resume'].includes(message.requestType)) submitting = false;
    controls(); reportWorkbench();
    if (!message.silent) { renderRequestError(element('error'), message.message); }
    if (message.requestType === 'workflow-resume') { prompt?.setBusy(false, message.message); }
  }
});
host.postMessage({ type: 'ready' });
