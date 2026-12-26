import { projectAvatarDataUrl } from '@steamharness/project-card-metadata/avatar';
import { setEntryIcon } from './entry-icon';
import type { EntryPreview } from '../entry-preview';
import type { ResourceCard } from '../resource-cards';
import { locale, t } from '../localization';
import { iconButton, markdownFor, updateIcon } from './ui';
import { runStatusLabels } from './history-status';
import { stripAnsi } from './process-log';
import './entry-preview.css';

function line(tag: string, text: string, style = '') {
  const node = document.createElement(tag);
  node.className = style;
  node.textContent = text;
  return node;
}
const statusLabel = (status: string) => runStatusLabels[status] ?? t(status);
type Action = 'open' | 'inline' | 'project' | 'check';

/** Read-only native content inside an answer. No resume, send, approval or launch handlers. */
export class InlineEntry {
  private readonly content = document.createElement('div');
  private readonly status = line('span', '', 'entry-badge');
  private readonly lifetime = new AbortController();
  private readonly visibility?: IntersectionObserver;
  private readonly theme = new MutationObserver(() => this.syncBoard());
  private readonly refresh: HTMLButtonElement;
  private readonly zoom: HTMLButtonElement;
  private readonly toggle: HTMLButtonElement;
  private current?: EntryPreview;
  private params?: Record<string, unknown>;
  private request?: string;
  private openRequest?: string;
  private openError?: HTMLElement;
  private timer?: ReturnType<typeof setTimeout>;
  private timeout?: ReturnType<typeof setTimeout>;
  private frame?: HTMLIFrameElement;
  private readonly reads = new Map<string, string>();
  private visible = false;
  private tab = 'Result';
  private connected = true;
  constructor(
    private readonly root: HTMLElement,
    private readonly row: HTMLElement,
    private readonly card: ResourceCard,
    private readonly send: (action: Action, id: string, bridge?: object) => void
  ) {
    root.classList.add('entry-preview');
    this.content.id = 'entry-preview-' + crypto.randomUUID();
    this.content.className = 'entry-content';
    this.content.hidden = card.preview === false;
    this.content.textContent = t('Loading...');
    this.status.setAttribute('role', 'status');
    this.toggle = iconButton('chevron-down', t('Expand preview'), () => {
      this.content.hidden = !this.content.hidden;
      this.controls();
      if (this.content.hidden) this.pause(true);
      else this.read();
    });
    this.toggle.dataset.action = 'inline';
    this.toggle.setAttribute('aria-controls', this.content.id);
    this.refresh = iconButton('refresh', t('Refresh'), () => this.read());
    this.refresh.dataset.action = 'refresh';
    this.zoom = iconButton('zoom-in', t('Enlarge preview'), () => {
      const enlarged = this.content.classList.toggle('expanded');
      updateIcon(this.zoom, enlarged ? 'zoom-out' : 'zoom-in');
      this.zoom.title = this.zoom.ariaLabel = enlarged ? t('Restore preview size') : t('Enlarge preview');
      this.zoom.setAttribute('aria-pressed', String(enlarged));
    });
    this.zoom.dataset.action = 'expand';
    this.zoom.setAttribute('aria-controls', this.content.id);
    this.zoom.setAttribute('aria-pressed', 'false');
    const open = iconButton('open-preview', t('Open beside'), () => this.open('open'));
    open.dataset.action = 'open-' + card.kind;
    // Keep the disclosure in place when the preview-only actions disappear.
    row.append(this.status, this.refresh, this.zoom, this.toggle, open);
    if (window.parent !== window && !card.dependency) {
      const workbench = iconButton('layout', t('Go to workbench'), () => this.open('project'));
      workbench.dataset.action = 'workbench';
      workbench.hidden = true;
      const reveal = () => {
        workbench.hidden = document.documentElement.dataset.entryWorkbench !== 'true';
      };
      window.addEventListener('entry-host-change', reveal, { signal: this.lifetime.signal });
      reveal();
      row.append(workbench);
    }
    root.append(row, this.content);
    this.controls();
    if (typeof IntersectionObserver === 'undefined')
      queueMicrotask(() => {
        this.visible = true;
        this.read();
      });
    else
      this.visibility = new IntersectionObserver(
        (entries) => {
          this.visible = !!entries[0]?.isIntersecting;
          if (this.visible) this.read();
          else this.pause(false);
        },
        { rootMargin: '120px' }
      );
    this.visibility?.observe(root);
    this.theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    window.addEventListener('message', this.receive, { signal: this.lifetime.signal });
    document.addEventListener('visibilitychange', () => (document.hidden ? this.pause(false) : this.read()), {
      signal: this.lifetime.signal,
    });
  }
  open(action: 'open' | 'project') {
    this.openError?.remove();
    this.openError = undefined;
    this.openRequest = crypto.randomUUID();
    this.send(action, this.openRequest);
  }
  private controls() {
    const show = !this.content.hidden;
    updateIcon(this.toggle, show ? 'chevron-up' : 'chevron-down');
    this.toggle.setAttribute('aria-expanded', String(show));
    this.toggle.title = this.toggle.ariaLabel = show ? t('Collapse preview') : t('Expand preview');
    this.refresh.hidden = this.zoom.hidden = !show;
  }
  private pause(release: boolean) {
    clearTimeout(this.timer);
    clearTimeout(this.timeout);
    this.request = undefined;
    this.refresh.disabled = false;
    if (release || this.frame || this.card.dependency) {
      this.reads.clear();
      this.frame = undefined;
      this.current = undefined;
      this.content.textContent = t('Loading...');
    }
  }
  dispose() {
    this.pause(true);
    this.visibility?.disconnect();
    this.theme.disconnect();
    this.lifetime.abort();
  }
  setConnected(connected: boolean) {
    this.connected = connected;
    if (connected) this.read();
    else this.pause(true);
  }
  private read(check = false) {
    if (!this.visible || !this.connected || this.content.hidden || document.hidden || this.lifetime.signal.aborted) return;
    clearTimeout(this.timer);
    clearTimeout(this.timeout);
    this.refresh.disabled = true;
    this.root.dataset.previewRequest = this.request = crypto.randomUUID();
    this.timeout = setTimeout(() => this.fail(t('Connection changed.')), 15000);
    this.send(check ? 'check' : 'inline', this.request);
  }
  private fail(message: string) {
    this.pause(true);
    this.status.textContent = t('Unavailable');
    this.content.replaceChildren(line('div', message, 'entry-failure'));
    this.content.setAttribute('role', 'alert');
  }
  private syncBoard() {
    const nonce = this.current?.board?.nonce;
    if (!nonce || !this.frame) return;
    const send = (message: object) => this.frame?.contentWindow?.postMessage({ ...message, nonce }, '*');
    send({ type: 'steamharness:kanban-theme', theme: document.documentElement.dataset.theme });
    send({ type: 'steamharness:kanban-presentation', presentation: { mode: 'card', params: this.params } });
  }
  private readonly receive = (event: MessageEvent) => {
    const data = event.data;
    // Opening the saved record and reading its inline preview are independent.
    if (event.source === null && data?.type === 'entry-open-error') {
      if (!this.openRequest || data.requestId !== this.openRequest) return;
      this.openRequest = undefined;
      this.openError = line('div', data.message, 'entry-failure');
      this.openError.setAttribute('role', 'alert');
      this.row.after(this.openError);
      return;
    }
    if (event.source && event.source === this.frame?.contentWindow && data?.nonce === this.current?.board?.nonce) {
      if (data.type === 'steamharness:kanban-ready') {
        clearTimeout(this.timeout);
        this.status.textContent = t('Preview');
        this.syncBoard();
      }
      if (data.type === 'steamharness:kanban-bridge-request') {
        if (
          !this.card.dependency &&
          data.operation === 'entries.workflow' &&
          data.input?.action === 'call' &&
          this.reads.size < 8
        ) {
          const requestId = crypto.randomUUID();
          this.reads.set(requestId, data.requestId);
          this.send('inline', requestId, { operation: data.operation, input: data.input, requestId: data.requestId });
          return;
        }
        const ok = data.operation === 'runtime.getLocale';
        this.frame?.contentWindow?.postMessage(
          {
            type: 'steamharness:kanban-bridge-response',
            nonce: data.nonce,
            requestId: data.requestId,
            ok,
            value: ok ? locale() : undefined,
            error: ok ? undefined : { code: 'KANBAN_BRIDGE_UNAVAILABLE' },
          },
          '*'
        );
      }
      return;
    }
    if (
      event.source === null &&
      this.reads.has(data?.requestId) &&
      (data.type === 'entry-bridge' || data.type === 'error')
    ) {
      this.frame?.contentWindow?.postMessage(
        {
          type: 'steamharness:kanban-bridge-response',
          nonce: this.current?.board?.nonce,
          requestId: this.reads.get(data.requestId),
          ok: data.type === 'entry-bridge',
          value: data.value,
          error: { code: 'KANBAN_BRIDGE_UNAVAILABLE' },
        },
        '*'
      );
      this.reads.delete(data.requestId);
      return;
    }
    if (event.source !== null || !this.request || data?.requestId !== this.request) return;
    if (data.type === 'error') return this.fail(data.message);
    if (data.type !== 'entry-preview') return;
    this.request = undefined;
    this.refresh.disabled = false;
    clearTimeout(this.timeout);
    if (data.entryWorkbench) {
      document.documentElement.dataset.entryWorkbench = 'true';
      window.dispatchEvent(new Event('entry-host-change'));
    }
    const state: EntryPreview = data.preview;
    if (state?.entryId !== this.card.target.entryId || state.kind !== this.card.kind)
      return this.fail(t('This resource no longer exists.'));
    if ((this.card.target.runId && this.card.target.runId!==state.id) ||
      (this.card.target.conversationId && this.card.target.conversationId!==state.id) ||
      (this.card.target.requestId && this.card.target.requestId!==state.requestId))
      return this.fail(t('This resource no longer exists.'));
    // Mounted documents and dependency cards have no local target catalogue.
    // Resolve their icon only from the validated preview of this exact entry.
    if (!this.current || JSON.stringify(state.projectCard) !== JSON.stringify(this.current.projectCard)) {
      const title = this.row.querySelector<HTMLElement>('.resource-target');
      if (!title || this.card.dependency) {
        setEntryIcon(title ?? this.row, projectAvatarDataUrl(state.projectCard, state.kind === 'run' ? 'workflow' : state.kind));
      }
    }
    this.content.removeAttribute('role');
    if (state.kind === 'kanban') {
      if (state.board) {
        const { path, nonce } = state.board;
        if (
          !/^\/(?:p\/[\w-]{43}\/)?entries\/[a-z0-9_-]+\/kanban\/[\w-]{32}\//.test(path) ||
          !path.includes('/kanban/' + nonce + '/')
        )
          return this.fail(t('Invalid resource preview URL.'));
        this.reads.clear();
        this.current = state;
        this.params = data.params;
        const frame = document.createElement('iframe');
        this.frame = frame;
        frame.title = this.card.title;
        frame.sandbox.add('allow-scripts');
        frame.referrerPolicy = 'no-referrer';
        frame.src = path;
        frame.onload = () => this.syncBoard();
        this.content.replaceChildren(frame);
        this.timeout = setTimeout(() => this.fail(t('Failed to load Kanban')), 10000);
      }
    } else if (JSON.stringify(this.current) !== JSON.stringify(state)) {
      this.current = state;
      this.render(state);
    }
    const running = ['running', 'queued', 'waiting_for_input', 'paused'].includes(state.status);
    if (running || this.card.dependency)
      this.timer = setTimeout(() => this.read(state.kind === 'kanban'), running ? 750 : 2500);
  };
  private render(state: EntryPreview) {
    this.status.textContent = statusLabel(state.status);
    this.status.dataset.status = state.status;
    this.root.dataset.recordId = state.id;
    if (state.requestId) this.root.dataset.requestIdRef = state.requestId;
    const fragment = document.createDocumentFragment();
    const steps = state.steps ?? [];
    if (state.kind === 'run') {
      const tabs = document.createElement('nav');
      tabs.className = 'entry-sections';
      for (const tab of ['Result', 'Flow', 'Logs', 'Attachments']) {
        const label = tab === 'Attachments' && state.files?.length ? t(tab) + ' (' + state.files.length + ')' : t(tab);
        const button = line('button', label) as HTMLButtonElement;
        button.type = 'button';
        button.setAttribute('aria-pressed', String(this.tab === tab));
        button.onclick = () => {
          this.tab = tab;
          this.render(state);
        };
        tabs.append(button);
      }
      fragment.append(tabs);
      if (steps.length) {
        const progress = document.createElement('progress');
        progress.max = steps.length;
        progress.value = steps.filter((step) => step.status === 'success').length;
        progress.ariaLabel = t('Progress');
        fragment.append(progress);
      }
    }
    const body = document.createElement('div');
    body.className = 'entry-body';
    if (state.question) body.append(line('div', state.question, 'entry-question'));
    if (this.tab === 'Flow' || state.kind === 'bot')
      for (const step of steps)
        body.append(line('div', [step.title, statusLabel(step.status)].filter(Boolean).join(' · '), 'entry-step'));
    if (this.tab === 'Attachments') for (const name of state.files ?? []) body.append(line('div', name, 'entry-step'));
    if (this.tab === 'Logs' && state.logs) body.append(line('pre', stripAnsi(state.logs)));
    if (this.tab === 'Result')
      for (const part of state.content ?? []) {
        if (part.title) body.append(line('strong', part.title));
        const node = line('div', part.text, part.markdown ? 'markdown' : 'entry-text');
        if (part.markdown) {
          const template = document.createElement('template');
          template.innerHTML = markdownFor(node, part.text);
          for (const el of template.content.querySelectorAll('a,img,video,audio,source,iframe'))
            el.replaceWith(el.textContent || el.getAttribute('alt') || '');
          node.replaceChildren(template.content);
        }
        body.append(node);
      }
    if (state.pending) body.append(line('div', state.pending, 'entry-step'));
    if (state.error) body.append(line('div', state.error, 'entry-failure'));
    if (!body.childNodes.length)
      body.append(line('div', state.status === 'running' ? t('Running...') : t('No content'), 'entry-empty'));
    fragment.append(body);
    this.content.replaceChildren(fragment);
  }
}
