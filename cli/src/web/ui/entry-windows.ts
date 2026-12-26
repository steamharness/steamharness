import { entryIconSource } from './entry-icon';
import { EntryPane,matchSelection,type Navigation } from './entry-pane';
import { hostedAppearance } from './studio-project-appearance';
import type { ProjectCardMetadata } from '@steamharness/project-card-metadata';
import { projectAvatarDataUrl } from '@steamharness/project-card-metadata/avatar';
import { t } from '../localization';
import { projectTypeLabels, type Project, type ProjectKind } from '../workflow-types';
import { iconButton, iconHtml } from './ui';
import './entry-windows.css';

interface EntryWindow {
  entryId: string; name: string; type: ProjectKind; href: string; status: string;
  projectCard?: ProjectCardMetadata;
}
interface AggregateWindows { projectId: string; name: string; defaultEntry: string; entries: EntryWindow[] }
type OpenError = { type: 'entry-open-error'; requestId: string; message: string };
const reportOpenError = (data: OpenError) => window.dispatchEvent(new MessageEvent('message', { data }));

/** Each entry opens an independent tab on the shared aggregate host. */
export function mountEntryWindows(toolbar: Element) {
  const lifecycle = new AbortController();
  let disposed = false, pane:EntryPane|undefined, navigation:Navigation|undefined;
  let selected:Partial<Navigation>|undefined, confirmed='';
  let pendingOpen: { requestId: string; report(error: OpenError): void } | undefined;
  const ready = () => {
    if(!navigation || !selected || !matchSelection(navigation,selected) || document.hidden || confirmed===navigation.requestId) return;
    const request=navigation;
    requestAnimationFrame(()=>requestAnimationFrame(()=>{
      if(navigation!==request || !selected || !matchSelection(request,selected) || disposed || document.hidden ||
        !document.querySelector('#app')?.getClientRects().length || confirmed===request.requestId) return;
      confirmed=request.requestId;
      window.parent.postMessage({type:'workflow-entry-ready',version:1,...selected,requestId:confirmed},'*');
    }));
  };
  document.addEventListener('visibilitychange',ready,{signal:lifecycle.signal});
  const trigger = iconButton('layout', t('Project windows'), () => {
    if (!dialog.open) { dialog.showModal(); trigger.setAttribute('aria-expanded', 'true'); }
  });
  trigger.classList.add('entry-windows-button');
  trigger.setAttribute('aria-haspopup', 'dialog'); trigger.setAttribute('aria-expanded', 'false');
  trigger.disabled = true; toolbar.prepend(trigger);
  const dialog = document.createElement('dialog');
  dialog.className = 'conversation-dialog entry-windows-dialog'; dialog.id = `entry-windows-${crypto.randomUUID()}`;
  dialog.setAttribute('aria-label', t('Project windows')); trigger.setAttribute('aria-controls', dialog.id);
  dialog.innerHTML = `<header><span class="entry-windows-heading-icon">${iconHtml('layout')}</span><div class="entry-windows-heading"><h2>${t('Project windows')}</h2><p class="entry-windows-project"></p></div><button type="button" class="icon-button" aria-label="${t('Close')}" title="${t('Close')}">${iconHtml('close')}</button></header><div class="dialog-body"><div class="entry-windows-list"></div></div>`;
  document.body.append(dialog);
  const list = dialog.querySelector<HTMLElement>('.entry-windows-list')!;
  let project: Project | undefined, aggregate: AggregateWindows | undefined;
  let hosted = false, signature = '', scheduled = false;
  const closeDialog = () => { if (dialog.open) dialog.close(); };
  dialog.querySelector('header button')!.addEventListener('click', closeDialog);
  dialog.addEventListener('close', () => { trigger.setAttribute('aria-expanded', 'false'); trigger.focus({ preventScroll: true }); });
  dialog.addEventListener('click', event => { if (event.target === dialog) { const rect = dialog.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) closeDialog(); } });

  const openNew = (entry: EntryWindow, runId?: string, conversationId?: string) => {
    if (hosted && project) window.parent.postMessage({ type: 'workflow-open-entry', version: 1, projectId: project.id, entryId: entry.entryId, ...(runId && {runId}), ...(conversationId && {conversationId}) }, '*');
    else {
      const url = new URL(entry.href, location.href);
      if (url.origin !== location.origin || url.pathname !== `/entries/${entry.entryId}/`) throw new Error('Invalid entry window URL.');
      const locale = new URLSearchParams(location.search).get('projectLocale');
      if (locale) url.searchParams.set('projectLocale', locale);
      url.searchParams.set('projectView', crypto.randomUUID());
      if (runId) url.searchParams.set('projectRun',runId);
      if (conversationId) {
        url.searchParams.set('conversationId',conversationId);
        url.searchParams.set('studioConversation',conversationId);
        url.searchParams.set('entryConversation',conversationId);
      }
      window.open(url.href, '_blank', 'noopener');
    }
  };
  const render = () => {
    if (disposed || !aggregate || !project) return;
    trigger.disabled = false;
    dialog.querySelector('.entry-windows-project')!.textContent = hostedAppearance(project.id)?.name ?? aggregate.name;
    const next = JSON.stringify([hosted, aggregate.defaultEntry, project.entryId, aggregate.entries.map(({ status, ...entry }) => entry)]);
    if (next !== signature) {
      signature = next; list.replaceChildren();
      for (const entry of aggregate.entries) {
        const row = document.createElement('section'); row.className = 'entry-window-row'; row.dataset.entryId = entry.entryId;
        const current = entry.entryId === project.entryId;
        row.classList.toggle('is-current', current);
        if (entry.projectCard) {
          const image = document.createElement('img'); image.className = 'entry-window-icon'; image.alt = '';
          image.src = projectAvatarDataUrl(entry.projectCard, entry.type); row.append(image);
        }
        const identity = document.createElement('div'); identity.className = 'entry-window-identity';
        const heading = document.createElement('div'); heading.className = 'entry-window-heading';
        const name = document.createElement('strong'); name.textContent = entry.name; heading.append(name);
        if (current) {
          const badge = document.createElement('span'); badge.className = 'entry-window-current'; badge.textContent = t('Current window'); heading.append(badge);
        }
        const detail = document.createElement('div'); detail.className = 'entry-window-details';
        const type = document.createElement('span'); type.textContent = projectTypeLabels[entry.type]; detail.append(type);
        if (entry.entryId === aggregate.defaultEntry) {
          const badge = document.createElement('span'); badge.className = 'entry-window-default'; badge.textContent = t('Default window'); detail.append(badge);
        }
        const status = document.createElement('span'); status.className = 'entry-window-status'; status.setAttribute('role', 'status');
        detail.append(status); identity.append(heading, detail);
        const label = hosted ? t('Open in new Studio tab') : t('Open in new browser tab');
        const fresh = iconButton('link-external', label, () => { openNew(entry); closeDialog(); });
        fresh.classList.add('entry-window-open'); fresh.dataset.action = 'open';
        fresh.setAttribute('aria-label', `${entry.name}: ${label}`);
        row.append(identity, fresh); list.append(row);
      }
    }
    for (const entry of aggregate.entries) {
      const row = [...list.children].find(row => (row as HTMLElement).dataset.entryId === entry.entryId) as HTMLElement;
      const status = row.querySelector<HTMLElement>('.entry-window-status')!;
      status.dataset.status = entry.status; status.textContent = t(entry.status);
    }
  };
  function scheduleRender() {
    if (scheduled) return;
    scheduled = true; requestAnimationFrame(() => { scheduled = false; render(); });
  }
  addEventListener('message', event => {
    if (event.source !== null && event.source !== window.parent) return;
    const message = event.data;
    if(event.source===null && message?.type==='entry-target') {
      if (!openResource(message)) reportOpenError({ type: 'entry-open-error', requestId: message.requestId, message: t('The entry failed to open.') });
      return;
    }
    if(event.source===window.parent && message?.type==='workflow-host') {
      if (message.entryNavigation) {
        if (message.checkEntryVisibility === true) confirmed='';
        navigation=message.entryNavigation;
        window.dispatchEvent(new CustomEvent('entry-navigation',{detail:navigation}));
        ready();
      }
      if (message.entryWorkbench) {
        document.documentElement.dataset.entryWorkbench='true';
        window.dispatchEvent(new Event('entry-host-change'));
      }
      if (pendingOpen && message.entryOpened?.requestId === pendingOpen.requestId) {
        const { requestId, report } = pendingOpen;
        pendingOpen = undefined;
        if (message.entryOpened.error) report({ type: 'entry-open-error', requestId, message: message.entryOpened.error });
      }
    }
    if (message?.type === 'state') {
      if (message.project) project = message.project;
      if (message.aggregate) aggregate = message.aggregate;
      scheduleRender();
    } else if (event.source === window.parent && message?.type === 'workflow-host' && message.entryWindowVersion !== undefined) {
      hosted = message.entryWindowVersion === 1; scheduleRender();
    }
  }, { signal: lifecycle.signal });
  const dispose = () => {
    if (disposed) return;
    disposed = true; lifecycle.abort(); dialog.remove(); trigger.remove();
  };
  addEventListener('pagehide', event => { if (!event.persisted) dispose(); }, { signal: lifecycle.signal });
  function openResource(reply: Record<string,any>, report: (error: OpenError) => void = reportOpenError) {
    const {projectId,entryId,runId,conversationId,requestId:turnId}=reply.target ?? {};
    if (document.body.dataset.remoteViewer || reply.target?.source!=='local') return false;
    if (disposed || !aggregate || !project || aggregate.projectId !== projectId || project.id !== projectId) return false;
    if (runId !== undefined && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(runId)) return false;
    if (conversationId !== undefined && (runId || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(conversationId))) return false;
    if(reply.dependency) {
      if(typeof reply.read!=='function' || !/^[a-z][a-z0-9_-]{0,63}$/.test(entryId)) return false;
      const kind=runId?'run':conversationId?'bot':'kanban';
      (pane ??= new EntryPane(lifecycle.signal)).open(reply.title,{projectId,entryId,runId,conversationId,turnId,params:reply.params,
        requestId:reply.requestId},projectAvatarDataUrl(reply.projectCard,kind==='run'?'workflow':kind),{card:{id:reply.reference.cardId,title:reply.title,entryLink:true,target:reply.target,kind,
          preview:true,dependency:reply.dependency},read:reply.read});
      return true;
    }
    const entry = aggregate.entries.find(item => item.type === (runId ? 'workflow' : conversationId ? 'bot' : 'kanban') && item.entryId === entryId);
    if (!entry) return false;
    const target:Navigation={projectId,entryId,requestId:reply.requestId ?? crypto.randomUUID(),...(runId && {runId}),
      ...(conversationId && {conversationId}),...(turnId && {turnId}),...(reply.params && {params:reply.params}),...(reply.workbench && {workbench:true})};
    if (!hosted) {
      const ancestors=[...(navigation?.ancestors ?? []),project.entryId];
      if (ancestors.length>2 || ancestors.includes(entryId)) return false;
      target.ancestors=ancestors;
    }
    if(hosted) {
      pendingOpen = { requestId: target.requestId, report };
      window.parent.postMessage({type:'workflow-open-entry',version:1,...target},'*');
    }
    else (pane ??= new EntryPane(lifecycle.signal)).open(entry.name,target,entryIconSource(entry.type,project,entry.entryId));
    return true;
  }
  return {trigger,dispose,openResource,
    get navigation(){return navigation;},
    rendered(value:Partial<Navigation>) { selected=value; ready(); }
  };
}
