import { setEntryIcon } from './entry-icon';
import { InlineEntry } from './entry-preview';
import type { ResourceCard } from '../resource-cards';
import { iconButton } from './ui';
import { t } from '../localization';
import './entry-pane.css';

export interface Navigation {
  projectId: string;
  entryId: string;
  requestId: string;
  runId?: string;
  conversationId?: string;
  turnId?: string;
  params?: Record<string, unknown>;
  workbench?: boolean;
  ancestors?: string[];
}

interface RestrictedEntry {
  card: ResourceCard;
  read(requestId: string, check: boolean): Promise<Record<string, any>>;
}
interface Tab {
  restricted?: RestrictedEntry;
  preview?: InlineEntry;
  content?: HTMLElement;
  key: string;
  frame: HTMLIFrameElement;
  tab: HTMLElement;
  target: Navigation;
  timeout?: ReturnType<typeof setTimeout>;
  url: URL;
}

export function matchSelection(target: Navigation, actual: Partial<Navigation>) {
  return (
    target.entryId === actual.entryId &&
    target.projectId === actual.projectId &&
    (!target.runId || target.runId === actual.runId) &&
    (!target.conversationId || target.conversationId === actual.conversationId) &&
    (!target.turnId || target.turnId === actual.turnId)
  );
}

/** No project-provided href. Build the URL from the current authenticated aggregate. */
export function entryUrl(target: Navigation) {
  const prefix = /^\/p\/[\w-]{43}(?=\/)/.exec(location.pathname)?.[0] ?? '';
  const url = new URL(prefix + '/entries/' + target.entryId + '/', location.origin);
  const query = url.searchParams,
    locale = new URLSearchParams(location.search).get('projectLocale');
  if (locale) query.set('projectLocale', locale);
  query.set('projectView', crypto.randomUUID());
  if (target.runId) query.set('projectRun', target.runId);
  if (target.conversationId)
    for (const key of ['conversationId', 'studioConversation', 'entryConversation']) query.set(key, target.conversationId);
  return url;
}

export class EntryPane {
  private readonly tabs: Tab[] = [];
  private readonly panel = document.createElement('aside');
  private readonly strip = document.createElement('div');
  private readonly feedback = document.createElement('div');
  private active?: Tab;
  private previous?: HTMLElement;
  constructor(private readonly signal: AbortSignal) {
    this.panel.className = 'entry-pane';
    this.panel.hidden = true;
    this.strip.className = 'entry-tabs';
    this.feedback.className = 'entry-feedback';
    this.feedback.setAttribute('role', 'status');
    const header = document.createElement('header');
    const back = iconButton('arrow-left', t('Back to source'), () => this.hide());
    const separate = iconButton('link-external', t('Open in new browser tab'), () => {
      if (this.active && !this.active.restricted) window.open(entryUrl(this.active.target).href, '_blank', 'noopener');
    });
    separate.dataset.action = 'open-tab';
    header.append(back, this.strip, separate);
    const resize = document.createElement('div');
    resize.className = 'entry-resize';
    resize.tabIndex = 0;
    resize.setAttribute('role', 'separator');
    resize.setAttribute('aria-orientation', 'vertical');
    const adjust = (width: number) =>
      document.documentElement.style.setProperty('--entry-width', Math.max(320, Math.min(innerWidth - 340, width)) + 'px');
    resize.onpointerdown = (e) => resize.setPointerCapture(e.pointerId);
    resize.onpointermove = (e) => {
      if (resize.hasPointerCapture(e.pointerId)) adjust(innerWidth - e.clientX);
    };
    resize.onkeydown = (e) => {
      if (['ArrowLeft', 'ArrowRight'].includes(e.key)) adjust(this.panel.offsetWidth + (e.key === 'ArrowLeft' ? 24 : -24));
    };
    this.panel.append(resize, header, this.feedback);
    document.body.append(this.panel);
    addEventListener(
      'message',
      (e) => {
        const tab = this.active;
        if (!tab || e.source !== tab.frame.contentWindow || e.origin !== location.origin || this.panel.hidden) return;
        if (
          e.data?.type === 'workflow-entry-ready' &&
          e.data.requestId === tab.target.requestId &&
          matchSelection(tab.target, e.data) &&
          tab.frame.getClientRects().length &&
          !document.hidden
        ) {
          clearTimeout(tab.timeout);
          this.feedback.hidden = true;
          tab.frame.dataset.ready = 'true';
        }
      },
      { signal }
    );
    signal.addEventListener(
      'abort',
      () => {
        this.hide();
        for (const item of this.tabs) {
          clearTimeout(item.timeout);
          item.preview?.dispose();
        }
        this.panel.remove();
      },
      { once: true }
    );
  }
  private hide() {
    this.panel.hidden = true;
    document.body.classList.remove('with-entry-pane');
    this.previous?.focus({ preventScroll: true });
  }
  private notify(tab: Tab) {
    tab.frame.contentWindow?.postMessage(
      { type: 'workflow-host', theme: document.documentElement.dataset.theme, entryNavigation: tab.target },
      location.origin
    );
  }
  private select(tab: Tab) {
    this.active = tab;
    for (const item of this.tabs) {
      if (item.content) item.content.hidden = item !== tab;
      item.frame.hidden = item !== tab;
      item.tab.setAttribute('aria-current', String(item === tab));
      clearTimeout(item.timeout);
    }
    if (this.panel.hidden) this.previous = document.activeElement as HTMLElement;
    document.body.classList.add('with-entry-pane');
    this.panel.hidden = false;
    this.panel.querySelector<HTMLButtonElement>('[data-action=open-tab]')!.hidden = !!tab.restricted;
    this.feedback.hidden = !!tab.restricted;
    if (tab.restricted) return;
    this.feedback.textContent = t('Loading...');
    tab.target = { ...tab.target, requestId: crypto.randomUUID() };
    delete tab.frame.dataset.ready;
    tab.timeout = setTimeout(() => {
      if (this.active !== tab || this.panel.hidden) return;
      this.feedback.textContent = t('The entry failed to open.');
      this.feedback.append(
        iconButton('refresh', t('Retry'), () => {
          tab.frame.src = tab.url.href;
          this.select(tab);
        })
      );
    }, 15000);
    this.notify(tab);
  }
  open(name: string, target: Navigation, icon: string, restricted?: RestrictedEntry) {
    const key = JSON.stringify([
      restricted?.card.dependency,
      target.entryId,
      target.runId,
      target.conversationId,
      target.turnId,
      target.params,
    ]);
    const found = this.tabs.find((tab) => tab.key === key);
    if (found) {
      found.target = target;
      found.restricted = restricted;
      this.select(found);
      return;
    }
    const url = entryUrl(target);
    const frame = document.createElement('iframe');
    frame.title = name;
    const tab = document.createElement('div'),
      item: Tab = { frame, tab, key, target, url, restricted };
    const label = document.createElement('button');
    label.textContent = name;
    setEntryIcon(label, icon);
    label.onclick = () => this.select(item);
    const close = iconButton('close', t('Close'), () => {
      clearTimeout(item.timeout);
      item.preview?.dispose();
      item.content?.remove();
      tab.remove();
      frame.remove();
      this.tabs.splice(this.tabs.indexOf(item), 1);
      if (this.active === item) {
        const previous = this.tabs.at(-1);
        if (previous) this.select(previous);
        else {
          this.active = undefined;
          this.hide();
        }
      }
    });
    close.dataset.action = 'close-entry';
    tab.append(label, close);
    this.tabs.push(item);
    this.strip.append(tab);
    if (restricted) {
      // The dependency is not a local entry. Render the same permission-scoped projection;
      // never fall through to the local namesake or expose a second project's browser session.
      const root = document.createElement('section'),
        row = document.createElement('header');
      root.className = 'resource-card entry-restricted';
      row.className = 'resource-card-row';
      const heading = document.createElement('strong');
      heading.textContent = restricted.card.dependency!.alias + ' / ' + name;
      heading.style.flex = '1';
      row.append(heading);
      setEntryIcon(row, icon);
      item.content = root;
      item.preview = new InlineEntry(root, row, restricted.card, (action, id) => {
        void item
          .restricted!.read(id, action === 'check')
          .then((value) => {
            if (value?.type !== 'entry-preview' || value.requestId !== id) throw new Error(t('The entry failed to open.'));
            window.dispatchEvent(new MessageEvent('message', { data: value }));
          })
          .catch((error) =>
            window.dispatchEvent(
              new MessageEvent('message', { data: { type: 'error', requestId: id, message: error.message } })
            )
          );
      });
      row
        .querySelectorAll('[data-action^=open-],[data-action=workbench],[data-action=expand]')
        .forEach((button) => button.remove());
      this.panel.append(root);
      this.select(item);
      return;
    }
    frame.src = url.href;
    frame.onload = () => this.notify(item);
    this.panel.append(frame);
    this.select(item);
  }
}
