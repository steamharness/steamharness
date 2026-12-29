import type { ProjectRuntimeDependency } from '@steamharness/project-info/details';

const entryBase = () => document.querySelector<HTMLMetaElement>('meta[name=steamharness-base]')?.content ?? '';
const studioMount = () => /^\/p\/[\w-]{43}(?=\/|$)/.exec(entryBase())?.[0] ?? '';
const sessionKey = () => `steamharness-web-session${studioMount()}`;

/** Embedded Studio frames may not receive the session cookie. Keep the token in a header. */
export function requestBotArtifact(suffix: string, init: RequestInit = {}): Promise<Response> {
  if (!/^(?:\?before=[1-9]\d*|\/ba_[a-f0-9]{32}(?:\/content(?:\?preview=1)?)?)?$/u.test(suffix)) return Promise.reject(new Error('Invalid artifact route.'));
  return requestLocalManagement(`/api/bot-artifacts${suffix}`, init);
}

export function requestBotMemory(input: object, signal?: AbortSignal): Promise<Response> {
  return requestLocalManagement('/api/bot-memory', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input), signal });
}

export async function requestConversationImage(sessionId: string, messageId: string, path: string, signal: AbortSignal): Promise<Blob> {
  const response = await requestLocalManagement('/api/conversation-image', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, messageId, path }), signal });
  if (!response.ok) throw new Error('Image unavailable.');
  return response.blob();
}

export async function requestProjectRuntimeDependencies(signal: AbortSignal): Promise<ProjectRuntimeDependency[] | undefined> {
  const response = await requestLocalManagement('/api/project-runtime-dependencies', { signal });
  if (response.ok) return (await response.json()).dependencies;
}

function requestLocalManagement(route: string, init: RequestInit): Promise<Response> {
  const url = new URL(`${entryBase()}${route}`, location.href);
  if (url.origin !== location.origin) return Promise.reject(new Error('Invalid project management origin.'));
  const headers = new Headers(init.headers);
  const token = sessionStorage.getItem(sessionKey());
  if (token) headers.set('Authorization', `Bearer ${token}`);
  return fetch(url.pathname + url.search, { ...init, headers, cache: 'no-store', redirect: 'error' });
}

function mountedPath(path: string): string {
  const base = entryBase(), mount = studioMount();
  if (!path.startsWith('/') || path.startsWith('//') || mount && path.startsWith(`${mount}/`)) return path;
  return path.startsWith('/entries/') ? mount + path : base + path;
}
import { t } from '../localization';
import { AGENT_COMMAND_REQUEST_TIMEOUT_MS } from '../agent-command-retry';
import { iconHtml } from './ui';
import './connection.css';

type Message = Record<string, any>;
export type ConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'offline' | 'expired';

export class ConnectionError extends Error {}

export class BrowserConnection {
  private clientId = crypto.randomUUID();
  private previousClientId?: string;
  private source?: EventSource;
  private banner?: HTMLElement;
  private connecting?: Promise<void>;
  private handshake?: AbortController;
  private readonly requests = new Map<AbortController, boolean>();
  private epoch = 0;
  private applicationId?: string;
  private retry?: ReturnType<typeof setTimeout>;
  private connectTimer?: ReturnType<typeof setTimeout>;
  private heartbeatTimer?: ReturnType<typeof setTimeout>;
  private snapshotTimer?: ReturnType<typeof setTimeout>;
  private bannerShowTimer?: ReturnType<typeof setTimeout>;
  private hasConnected = false;
  private status: ConnectionState = 'connecting';
  private attempts = 0;
  private closed = false;
  private manual = false;
  private retryFailed = false;
  private token?: string | null;
  private lastState?: Message;
  private resyncing?: Promise<void>;

  constructor(private readonly emit: (message: Message) => void, private readonly live = true, showBanner = true,
    private readonly recoverHost?: () => Promise<string | undefined>, private returnTicket?: string,
    private readonly conversationPage = false, private readonly studioViewId?: string) {
    const hash = new URLSearchParams(location.hash.slice(1));
    const query = new URLSearchParams(location.search);
    this.token = hash.get('session') ?? query.get('session') ?? sessionStorage.getItem(sessionKey());
    if (this.token) sessionStorage.setItem(sessionKey(), this.token);
    this.rememberDocument();
    if (hash.has('session') || query.has('session')) {
      const url = new URL(location.href);
      if (query.has('session')) url.searchParams.delete('session');
      if (hash.has('session')) { hash.delete('session'); url.hash = hash.toString(); }
      history.replaceState(history.state, '', url.href);
    }
    queueMicrotask(() => {
      if (showBanner) {
        this.banner = document.createElement('div');
        this.banner.hidden = true;
        this.banner.id = 'connection-status'; this.banner.className = 'connection-banner'; this.banner.setAttribute('role', 'status'); this.banner.setAttribute('aria-live', 'polite');
        this.banner.innerHTML = `<span class="connection-icon" aria-hidden="true"></span><div class="connection-copy"><strong></strong><span></span></div><button type="button" class="connection-retry">${iconHtml('refresh')}<span>${t("Reconnect")}</span></button>`;
        this.banner.querySelector('button')!.addEventListener('click', () => { void this.reconnect(); });
        const container = document.querySelector('main')!;
        container.classList.add('connection-container');
        container.prepend(this.banner);
      }
      void this.connect();
    });
    addEventListener('offline', () => { this.abortRequests(true); this.disconnect(); this.update('offline'); });
    addEventListener('online', () => { void this.connect(); });
    addEventListener('pagehide', () => {
      if (this.conversationPage) this.presence('leave');
      this.closed = true; this.abortRequests(true); this.disconnect();
      clearTimeout(this.bannerShowTimer); this.bannerShowTimer = undefined; if (this.banner) this.banner.hidden = true;
    });
    addEventListener('pageshow', event => {
      if (!event.persisted) return;
      // A cached document resumes as a new view; an in-flight leave still refers to its old ID.
      if (this.conversationPage) {
        this.clientId = crypto.randomUUID();
        this.rememberDocument();
      }
      this.closed = false; void this.connect();
    });
  }

  private rememberDocument(): void {
    if (!this.conversationPage || !this.studioViewId) return;
    // Each Studio view has its own ID. Only a new document of that view may resume its writer.
    const key = `steamharness-web-document:${entryBase()}:${this.studioViewId}`;
    this.previousClientId = sessionStorage.getItem(key) ?? undefined;
    sessionStorage.setItem(key, this.clientId);
  }

  private presence(action: 'heartbeat' | 'leave'): void {
    void fetch(entryBase() + '/api/conversation-page', {
      method: 'POST', headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, clientId: this.clientId }), redirect: 'error',
      ...(action === 'leave' ? { keepalive: true } : { signal: AbortSignal.timeout(10_000) }),
    }).catch(() => undefined);
  }

  private update(status: ConnectionState): void {
    this.status = status;
    this.emit({ type: 'connection', status, manual: this.manual, retryFailed: this.retryFailed });
    if (!this.banner) { return; }
    if (status === 'connected') this.hasConnected = true;
    // Keep controls and Trace up to date, but don't announce automatic stream recovery.
    const connecting = status === 'connecting' || status === 'reconnecting';
    if (status === 'connected' || connecting && this.hasConnected && !this.manual && !this.retryFailed) {
      clearTimeout(this.bannerShowTimer); this.bannerShowTimer = undefined;
      this.banner.hidden = true;
      return;
    }
    if (status === 'expired' || this.manual || this.retryFailed) {
      clearTimeout(this.bannerShowTimer); this.bannerShowTimer = undefined; this.banner.hidden = false;
    } else if (this.banner.hidden && !this.bannerShowTimer) {
      this.bannerShowTimer = setTimeout(() => { this.bannerShowTimer = undefined; if (!this.closed && this.status !== 'connected') this.banner!.hidden = false; }, 750);
    }
    this.banner.dataset.status = status;
    this.banner.querySelector('.connection-icon')!.innerHTML = iconHtml(connecting ? 'loading' : status === 'expired' ? 'warning' : 'debug-disconnect');
    this.banner.querySelector('strong')!.textContent = status === 'expired' ? t("Project connection expired")
      : status === 'offline' ? t("Reconnection will start when the network is available.")
      : this.retryFailed ? t("Reconnection failed. Retrying automatically; you can retry now.")
      : this.manual ? t("Reconnecting...") : t("Connecting to project");
    this.banner.querySelector('.connection-copy > span')!.textContent = status === 'expired' ? t("Reopen using the project's run URL.") : '';
    const retry = this.banner.querySelector('button')!;
    retry.hidden = !connecting;
    retry.disabled = !connecting || this.manual;
    retry.setAttribute('aria-busy', String(this.manual));
  }

  private disconnect(): void {
    this.epoch++;
    this.lastState = undefined;
    this.handshake?.abort(); this.handshake = undefined; this.connecting = undefined;
    this.source?.close(); this.source = undefined;
    clearTimeout(this.retry);
    clearTimeout(this.connectTimer);
    clearTimeout(this.heartbeatTimer);
    clearTimeout(this.snapshotTimer);
    this.manual = false;
  }

  private interrupted(recoverOnRetry = false): void {
    if (this.manual) { this.retryFailed = true; }
    this.abortRequests();
    this.disconnect();
    this.update(navigator.onLine ? 'reconnecting' : 'offline');
    if (!this.closed && navigator.onLine) {
      this.retry = setTimeout(() => { void this.connect(false, recoverOnRetry); }, Math.min(2_000 * 2 ** this.attempts++, 30_000));
    }
  }

  /** Older Kanban servers release page methods and nested views only on stream close. */
  replacePage(): void {
    if (this.closed) return;
    if (this.conversationPage) this.presence('leave');
    this.abortRequests(true);
    this.disconnect();
    this.clientId = crypto.randomUUID();
    this.rememberDocument();
    this.update('connecting');
    void this.connect();
  }

  async reconnect(): Promise<void> {
    this.abortRequests();
    this.disconnect();
    this.attempts = 0;
    const epoch = this.epoch;
    this.manual = true; this.retryFailed = false; this.update('reconnecting');
    try { await this.recoverHostSession(() => epoch === this.epoch && !this.closed); }
    catch {
      if (epoch === this.epoch && !this.closed) this.interrupted();
      return;
    }
    if (epoch !== this.epoch || this.closed) return;
    return this.connect(true);
  }

  private async recoverHostSession(current = () => !this.closed): Promise<boolean> {
    const token = await this.recoverHost?.();
    if (!token || !current()) return false;
    const changed = token !== this.token;
    this.token = token;
    sessionStorage.setItem(sessionKey(), token);
    return changed;
  }

  private connect(manual = false, recoverOnRetry = false): Promise<void> {
    if (this.connecting) { return this.connecting; }
    clearTimeout(this.retry);
    if (this.closed) { return Promise.resolve(); }
    if (!navigator.onLine) { this.update('offline'); return Promise.resolve(); }
    this.disconnect();
    this.manual = manual;
    if (manual) { this.retryFailed = false; }
    const epoch = this.epoch, handshake = this.handshake = new AbortController();
    const active = () => epoch === this.epoch && !this.closed && navigator.onLine;
    const signal = handshake.signal;
    let authenticating = true;
    // Advance recovery even if an obsolete network request has not settled its abort.
    const armDeadline = () => {
      this.connectTimer = setTimeout(() => { if (active()) this.interrupted(authenticating); }, 10_000);
    };
    const recover = async () => {
      clearTimeout(this.connectTimer);
      await this.recoverHostSession(active);
      if (active()) armDeadline();
    };
    armDeadline();
    this.update(manual || this.attempts ? 'reconnecting' : 'connecting');
    this.connecting = (async () => {
      try {
        // POST both validates the capability and installs the cookie for direct visits.
        // The preview also sends the capability itself, since its cookie may be blocked.
        const authenticate = () => fetch(entryBase() + '/api/session', { method: this.token ? 'POST' : 'GET', headers: this.headers(), signal }).catch(() => undefined);
        if (recoverOnRetry && this.recoverHost) {
          await recover();
          if (!active()) return;
        }
        let session = await authenticate();
        if (!active()) { return; }
        if (!session?.ok && this.attempts && this.recoverHost && !recoverOnRetry) {
          // Try the existing preview first. A dropped event stream often needs
          // only a new HTTP connection, without waiting on the extension host.
          await recover();
          if (!active()) return;
          session = await authenticate();
          if (!active()) { return; }
        }
        if (session?.status === 401) { this.update('expired'); return; }
        if (!session?.ok) { throw new Error('Cannot connect to the project.'); }
        authenticating = false;
        // Embedded card snapshots must not each reserve a browser HTTP connection.
        if (!this.live) { await this.snapshot(epoch, signal); return; }
        const eventsUrl = new URL(this.fileUrl(entryBase() + '/api/events'), location.href);
        eventsUrl.searchParams.set('clientId', this.clientId);
        eventsUrl.searchParams.set('incremental', '1');
        if (this.conversationPage) eventsUrl.searchParams.set('conversationPage', '1');
        if (this.previousClientId) eventsUrl.searchParams.set('previousClientId', this.previousClientId);
        if (this.returnTicket) eventsUrl.searchParams.set('returnTicket', this.returnTicket);
        await new Promise<void>(resolve => {
          const source = this.source = new EventSource(eventsUrl.href);
          const finish = () => { signal.removeEventListener('abort', aborted); resolve(); };
          const aborted = () => finish();
          const alive = () => {
            if (!active()) { return; }
            clearTimeout(this.heartbeatTimer);
            this.heartbeatTimer = setTimeout(() => { if (active()) { this.interrupted(); } }, 45_000);
          };
          signal.addEventListener('abort', aborted, { once: true });
          source.onopen = alive;
          source.addEventListener('heartbeat', () => {
            alive();
            if (this.conversationPage && active()) this.presence('heartbeat');
          });
          source.onmessage = event => {
            if (!active()) { return; }
            let message: Message;
            try { message = this.publicFiles(JSON.parse(event.data)); }
            catch { this.interrupted(); finish(); return; }
            alive();
            if (message.type === 'session-update') {
              const merged = this.applySessionUpdate(message);
              if (!merged) { void this.resyncState(epoch); return; }
              message = merged;
            } else if (message.type === 'state') {
              this.lastState = message;
            }
            if (message.type === 'state' && typeof message.project?.id === 'string') {
              this.applicationId ??= `${message.project.id}:${message.project.entryId}`;
              this.returnTicket = undefined;
            }
            this.emit(message);
            if (active() && message?.type === 'state' && this.status !== 'connected') {
              clearTimeout(this.connectTimer);
              this.attempts = 0; this.manual = false; this.retryFailed = false; this.update('connected'); finish();
            }
          };
          source.onerror = () => { if (active()) { this.interrupted(); } finish(); };
          if (signal.aborted) { aborted(); }
        });
      } catch { if (active()) { this.interrupted(); } }
    })().finally(() => {
      if (epoch !== this.epoch) { return; }
      clearTimeout(this.connectTimer);
      this.connecting = undefined; this.handshake = undefined;
      if (this.manual) { this.manual = false; this.update(this.status); }
    });
    return this.connecting;
  }

  private applySessionUpdate(delta: Message): Message | undefined {
    const base = this.lastState;
    if (!base || base.serverInstanceId !== delta.serverInstanceId || !Array.isArray(base.sessions) || !Array.isArray(delta.sessions)) {
      return undefined;
    }
    const updates = new Map<string, Message>();
    for (const session of delta.sessions) {
      if (typeof session?.id !== 'string') return undefined;
      updates.set(session.id, session);
    }
    const drafts = new Map<string, Message>();
    if (delta.drafts !== undefined) {
      if (!Array.isArray(delta.drafts)) return undefined;
      for (const update of delta.drafts) {
        if (typeof update?.id !== 'string') return undefined;
        drafts.set(update.id, update);
      }
    }
    let matched = 0;
    const sessions = base.sessions.map((session: Message) => {
      const replacement = updates.get(session.id);
      if (replacement) matched++;
      const draft = drafts.get(session.id);
      if (draft) { drafts.delete(session.id); return { ...(replacement ?? session), draft: draft.draft }; }
      return replacement ?? session;
    });
    if (matched !== updates.size || drafts.size) return undefined;
    if (typeof delta.stateRevision === 'number' && typeof base.stateRevision === 'number' && delta.stateRevision < base.stateRevision) {
      return base;
    }
    const next: Message = {
      ...base,
      sessions,
      ...(delta.stateRevision !== undefined ? { stateRevision: delta.stateRevision } : {}),
      ...(delta.activeId !== undefined ? { activeId: delta.activeId } : {}),
      ...(delta.running !== undefined ? { running: delta.running } : {}),
      ...(delta.parameterValues !== undefined ? { parameterValues: delta.parameterValues } : {}),
      ...(delta.conversationAccess !== undefined ? { conversationAccess: delta.conversationAccess } : {}),
    };
    this.lastState = next;
    return next;
  }

  private resyncState(epoch: number): Promise<void> {
    if (this.resyncing) return this.resyncing;
    const task = (async () => {
      try {
        const replies = await this.request({ type: 'ready' });
        if (epoch !== this.epoch || this.closed) return;
        for (const reply of replies) {
          if (reply.type === 'state') this.lastState = reply;
          this.emit(reply);
        }
      } catch {
        // The active EventSource heartbeat/error handling owns reconnection.
      }
    })().finally(() => { if (this.resyncing === task) this.resyncing = undefined; });
    this.resyncing = task;
    return task;
  }

  private async snapshot(epoch: number, signal = AbortSignal.timeout(10_000)): Promise<void> {
    if (epoch !== this.epoch || this.closed) { return; }
    const response = await fetch(entryBase() + '/api/resource-state', { headers: this.headers(), signal });
    if (epoch !== this.epoch || this.closed) { return; }
    if (response.status === 401) { this.disconnect(); this.update('expired'); return; }
    if (!response.ok) { throw new Error('Cannot connect to the project.'); }
    const state = await response.json();
    if (epoch !== this.epoch || this.closed) { return; }
    if (this.status !== 'connected') { this.attempts = 0; this.manual = false; this.retryFailed = false; this.update('connected'); }
    if (state.type === 'state' && typeof state.project?.id === 'string') this.applicationId ??= `${state.project.id}:${state.project.entryId}`;
    this.emit(state);
    this.snapshotTimer = setTimeout(() => {
      void this.snapshot(epoch).catch(() => { if (epoch === this.epoch && !this.closed) { this.interrupted(); } });
    }, 5_000);
  }

  async request(message: Message): Promise<Message[]> {
    if (this.closed || !navigator.onLine) { throw new ConnectionError(t("Connection interrupted.")); }
    const epoch = this.epoch;
    const controller = new AbortController();
    const control = message.type === 'stop' || message.type === 'workflow-stop' || message.type === 'agent-command' && message.command?.type === 'cancel';
    const signal = control && this.recoverHost ? AbortSignal.any([controller.signal, AbortSignal.timeout(AGENT_COMMAND_REQUEST_TIMEOUT_MS + 10_000)]) : controller.signal;
    // A send can already be committed when its event stream drops. Keep the
    // original HTTP receipt alive through reconnect, without resubmitting it.
    const independent = control || message.type === 'project-reload' || message.type === 'send';
    this.requests.set(controller, independent);
    try {
      // Only explicit cancellation can cross process recovery. A failed send or
      // tool action is never replayed by this transport.
      if (control && this.status !== 'connected' && this.recoverHost && await this.recoverHostSession()) { this.disconnect(); void this.connect(); }
      if (this.status === 'expired') { throw new ConnectionError(t("Project connection expired.")); }
      if (this.closed || signal.aborted) throw new ConnectionError(t('Connection changed.'));
      const body = { ...message, ...(this.applicationId ? { applicationId: this.applicationId } : {}), clientId: this.clientId,
        ...(message.type === 'ready' && this.previousClientId && { previousClientId: this.previousClientId }) };
      // Navigation is independent of the event stream and must not wait on its handshake.
      const timeout = ['ready', 'navigate', 'conversation-draft'].includes(message.type) ? 10_000
        : ['bot-credential-input', 'bot-credentials-manage'].includes(message.type) ? 310_000
        : ['project-server-check', 'project-reload'].includes(message.type) ? 180_000
        : ['kanban-bridge', 'resource-bridge'].includes(message.type) && message.call?.operation?.startsWith('files.') ? 125_000
        : ['kanban-native','kanban-workflow-native','kanban-board'].includes(message.type) || message.type === 'kanban-bridge' && ['entries.project','entries.workflow','entries.kanban','conversations.viewMessage'].includes(message.call?.operation) ? AGENT_COMMAND_REQUEST_TIMEOUT_MS
        : control || ['send', 'agent-command', 'queue-promote', 'queue-remove'].includes(message.type) ? AGENT_COMMAND_REQUEST_TIMEOUT_MS : 60_000;
      for (let attempt = 0; ; attempt++) {
        let response: Response, reply: Message;
        try {
          response = await fetch(entryBase() + '/api/message', { method: 'POST', headers: { ...this.headers(), 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) });
          if (this.closed || signal.aborted) { throw new ConnectionError(t("Connection changed.")); }
          if (response.status === 401) {
            if (control && !attempt && this.recoverHost && await this.recoverHostSession()) {
              this.disconnect(); void this.connect(); continue;
            }
            if (epoch === this.epoch) { this.abortRequests(true); this.disconnect(); this.update('expired'); }
            throw new ConnectionError(t("Project connection expired."));
          }
          reply = await response.json();
        } catch (error) {
          if (error instanceof ConnectionError) { throw error; }
          if (control && !attempt && !signal.aborted && await this.recoverHostSession()) {
            if (this.closed || signal.aborted) throw new ConnectionError(t('Connection changed.'));
            this.disconnect(); void this.connect(); continue;
          }
          // One missed draft receipt is retried by its own outbox. Do not tear down
          // the live event stream (or abort another conversation's navigation).
          if (message.type !== 'conversation-draft' && epoch === this.epoch && !this.closed && !controller.signal.aborted) { this.interrupted(); }
          throw new ConnectionError(t("Connection interrupted."));
        }
        if (this.closed || signal.aborted) { throw new ConnectionError(t("Connection changed.")); }
        if (!response.ok) { throw new Error(reply.message || 'Request failed.'); }
        const messages = (reply.messages ?? []).map((message: Message) => this.publicFiles(message));
        if (epoch === this.epoch) {
          for (const item of messages) {
            if (item?.type === 'state' && (!this.lastState || this.lastState.serverInstanceId !== item.serverInstanceId
              || typeof item.stateRevision !== 'number' || typeof this.lastState.stateRevision !== 'number'
              || item.stateRevision >= this.lastState.stateRevision)) {
              this.lastState = item;
            }
          }
        }
        return messages;
      }
    } finally { this.requests.delete(controller); }
  }

  private abortRequests(includeIndependent = false): void {
    for (const [controller, independent] of this.requests) {
      if (includeIndependent || !independent) { controller.abort(); this.requests.delete(controller); }
    }
  }

  private headers(): Record<string, string> { return this.token ? { Authorization: `Bearer ${this.token}` } : {}; }
  fileUrl(path: string): string {
    path = mountedPath(path);
    if (!this.token) { return path; }
    const url = new URL(path, location.href); url.searchParams.set('session', this.token); return `${url.pathname}${url.search}${url.hash}`;
  }
  private publicFiles(value: any, board = false): any {
    if (Array.isArray(value)) { return value.map(entry => this.publicFiles(entry, board)); }
    if (!value || typeof value !== 'object') { return value; }
    // Nested project data is not a trusted client. Never decorate it with this tab's capability.
    board ||= ['kanban-bridge-result','kanban-conversation-view','kanban-native-result','kanban-workflow-result','kanban-board-event','kanban-board-result'].includes(value.type);
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => {
      if (key === 'previewUrl' && typeof entry === 'string' && entry.includes('/api/file/')) return [key, board ? undefined : this.fileUrl(entry)];
      if ((key === 'url' || key === 'path' && value.nonce && /^\/entries\/[a-z0-9_-]+\/kanban\//.test(String(entry))) && studioMount() && typeof entry === 'string') {
        if (/^(?:\/entries\/[a-z0-9_-]+)?\/(?:kanban|resource-assets|resource)\//.test(entry)) return [key, mountedPath(entry)];
        if (value.webApp === true && /^http:\/\/127\.0\.0\.1:\d+\/[\w-]{32}\//.test(entry)) {
          const url = new URL(entry);
          return [key, `${entryBase()}/studio-app${url.pathname}${url.search}${url.hash}`];
        }
      }
      return [key, this.publicFiles(entry, board)];
    }));
  }
}
