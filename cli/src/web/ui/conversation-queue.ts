import { t } from '../localization';
import { attachmentImageUrl } from './attachment-state';
import { diagnosticText } from './model-notice';
import { compactionAccepted, conversationMessageRequestId, sessionRunning, type ConversationQueuedInput, type ConversationSession } from '../workflow-types';
import { iconButton } from './ui';

interface QueueState {
  projectUri: string;
  session: ConversationSession;
  sessions: ConversationSession[];
  durable: boolean;
  ready: boolean;
  canExecute?: boolean;
  pendingIds: Set<string>;
}
export interface QueueAction {
  projectUri: string;
  sessionId: string;
  id: string;
  requestId: string;
  type: 'queue-promote' | 'queue-remove';
}
interface PendingAction extends QueueAction {
  phase: 'waiting' | 'sending' | 'accepted' | 'failed';
  requestedAt: number;
  input: ConversationQueuedInput;
  index: number;
  previousReply?: string;
  error?: string;
}
interface QueueRow {
  root: HTMLDivElement;
  images: HTMLSpanElement;
  imageSignature: string;
  label: HTMLSpanElement;
  status: HTMLSpanElement;
  edit: HTMLButtonElement;
  up: HTMLButtonElement;
  send: HTMLButtonElement;
  remove: HTMLButtonElement;
  error: HTMLDivElement;
  errorText: HTMLSpanElement;
  retry: HTMLButtonElement;
}

function lastReplyId(session: ConversationSession): string | undefined {
  for (let i = session.messages.length - 1; i >= 0; --i) {
    const message = session.messages[i];
    if (message.role === 'assistant' && message.status !== 'sending') return message.id;
  }
}

export class ConversationQueue {
  private state?: QueueState;
  private scope = '';
  private readonly rows = new Map<string, QueueRow>();
  private readonly actions = new Map<string, PendingAction>();
  private readonly pickerImages = new Map<string, Map<string, string>>();
  private readonly heading = document.createElement('div');
  private readonly title = document.createElement('span');
  private readonly list = document.createElement('div');
  private readonly resume: HTMLButtonElement;

  constructor(private readonly root: HTMLElement, private readonly options: {
    action(action: QueueAction): void;
    pendingAction?(action: QueueAction): boolean;
    edit(id: string): void;
    reorder(ids: string[]): void;
    resume(): void;
    changed?(): void;
  }) {
    this.heading.className = 'queue-heading';
    this.resume = iconButton('play', t('Resume queue'), options.resume);
    this.heading.append(this.title, this.resume);
    this.root.replaceChildren(this.heading, this.list);
  }

  update(state: QueueState): void {
    this.state = state;
    const scope = JSON.stringify([state.projectUri, state.session.id]);
    if (scope !== this.scope) { this.scope = scope; this.rows.clear(); this.list.replaceChildren(); }
    for (const [key, action] of this.actions) {
      const session = state.sessions.find(session => session.id === action.sessionId);
      if (action.projectUri !== state.projectUri) continue;
      if (!session || action.phase === 'accepted' && (action.type === 'queue-promote'
        ? session.messages.some(message => conversationMessageRequestId(message) === (action.input.requestId ?? action.id))
        : !session.queuedInputs?.some(input => this.matches(action, input)) && !state.pendingIds.has(action.input.requestId ?? action.id))) this.actions.delete(key);
    }
    if (this.pickerImages.size) {
      const retained = new Set<string>();
      for (const session of state.sessions) {
        for (const input of session.queuedInputs ?? []) {
          // A local submission starts under its request ID. After admission the
          // row ID survives both edits and cancellation of an unplaced turn.
          const row = this.key(input.id, session.id);
          const request = this.key(input.requestId ?? input.id, session.id);
          const images = this.pickerImages.get(request);
          if (row !== request && images) {
            this.releaseRowImages(row);
            this.pickerImages.set(row, images); this.pickerImages.delete(request);
          }
          retained.add(row);
        }
      }
      for (const action of this.actions.values()) {
        if (action.projectUri === state.projectUri) retained.add(this.key(action.input.id, action.sessionId));
      }
      this.releaseImages(retained);
    }
    this.render();
  }

  rememberImages(requestId: string, images: Map<string, string>): void {
    if (images.size) this.pickerImages.set(this.key(requestId), images);
  }

  private releaseRowImages(key: string): void {
    for (const url of this.pickerImages.get(key)?.values() ?? []) URL.revokeObjectURL(url);
    this.pickerImages.delete(key);
  }

  private releaseImages(retained?: Set<string>): void {
    for (const key of this.pickerImages.keys()) if (!retained?.has(key)) this.releaseRowImages(key);
  }

  dispose(): void { this.releaseImages(); }

  receive(message: Record<string, any>): boolean {
    if (message.type !== 'queue-updated' && message.type !== 'error') return false;
    const entry = [...this.actions.values()].find(action => action.requestId === message.requestId && action.sessionId === message.sessionId
      && (message.type === 'error' ? action.type === message.requestType : action.projectUri === message.projectUri && action.id === message.id));
    if (!entry) return false;
    if (message.type === 'error') { entry.phase = 'failed'; entry.error = message.message; }
    else { entry.phase = 'accepted'; delete entry.error; }
    this.render();
    this.options.changed?.();
    return true;
  }

  reconcilePromotions(projectUri: string, sessions: ConversationSession[]): void {
    for (const [key, action] of this.actions) {
      if (action.type !== 'queue-promote' || action.projectUri !== projectUri) continue;
      const session = sessions.find(session => session.id === action.sessionId);
      if (!session) continue;
      const id = action.input.requestId ?? action.id;
      if (compactionAccepted(session, action.input, id)) { this.actions.delete(key); continue; }
      // The automatic queue can win the race with a click or a late transport error.
      if (session.messages.some(message => conversationMessageRequestId(message) === id)) {
        if (action.phase === 'failed' || action.phase === 'waiting') this.actions.delete(key);
        continue;
      }
      if (action.phase !== 'accepted') continue;
      const queued = session.queuedInputs?.find(input => this.matches(action, input));
      // Ignore stale snapshots of the original reply. If another turn has
      // started or this input was cancelled before placement, it is still queued.
      if (queued && ((queued.requestId ?? queued.id) !== id || lastReplyId(session) !== action.previousReply
        || session.agent?.turns.some(turn => turn.conversationId === (session.agentConversationId ?? session.agent?.conversationId)
          && turn.requestId === id && turn.status === 'queued' && turn.mode === 'reject'))) this.actions.delete(key);
    }
  }

  stopPromotions(projectUri: string, sessionId: string): void {
    for (const [key, action] of this.actions) {
      if (action.projectUri === projectUri && action.sessionId === sessionId && action.type === 'queue-promote' && action.phase !== 'failed') this.actions.delete(key);
    }
  }

  promotedInputs(projectUri: string, sessionId: string): ConversationQueuedInput[] {
    return [...this.actions.values()].filter(action => action.projectUri === projectUri && action.sessionId === sessionId
      && action.type === 'queue-promote' && action.phase !== 'failed').map(action => ({ ...action.input, createdAt: action.requestedAt }));
  }

  promoting(projectUri: string, session: ConversationSession): boolean {
    return this.promotedInputs(projectUri, session.id).some(input => !session.messages.some(message =>
      conversationMessageRequestId(message) === (input.requestId ?? input.id)));
  }

  private key(id: string, sessionId = this.state!.session.id): string { return JSON.stringify([this.state!.projectUri, sessionId, id]); }
  private matches(action: PendingAction, input: Pick<ConversationQueuedInput, 'id' | 'requestId'>): boolean {
    return action.id === input.id || action.input.id === input.id || (action.input.requestId ?? action.id) === (input.requestId ?? input.id);
  }
  private actionFor(input: Pick<ConversationQueuedInput, 'id' | 'requestId'>): PendingAction | undefined {
    return [...this.actions.values()].find(action => action.projectUri === this.state!.projectUri
      && action.sessionId === this.state!.session.id && this.matches(action, input));
  }

  private act(id: string, type: QueueAction['type']): void {
    const state = this.state!;
    const input = state.session.queuedInputs?.find(input => input.id === id) ?? [...this.actions.values()].find(action =>
      action.projectUri === state.projectUri && action.sessionId === state.session.id && action.input.id === id)?.input;
    if (!state.ready || type === 'queue-promote' && state.canExecute === false || !input) return;
    const previous = this.actionFor(input);
    if (previous && previous.phase !== 'failed') return;
    const actionId = previous?.id ?? (type === 'queue-promote' ? input.requestId ?? id : id);
    this.actions.set(this.key(actionId), { projectUri: state.projectUri, sessionId: state.session.id, id: actionId, type, input,
      requestedAt: Date.now(), previousReply: lastReplyId(state.session),
      index: previous?.index ?? state.session.queuedInputs!.indexOf(input),
      requestId: previous?.type === type ? previous.requestId : crypto.randomUUID(), phase: 'waiting' });
    this.render();
    this.options.changed?.();
  }

  private createRow(id: string): QueueRow {
    const root = document.createElement('div'); root.className = 'queued-input'; root.dataset.id = id;
    const summary = document.createElement('span'); summary.className = 'queued-input-summary';
    const images = document.createElement('span'); images.className = 'queued-input-images'; images.hidden = true;
    const label = document.createElement('span'); label.className = 'queued-input-label';
    summary.append(images, label);
    const status = document.createElement('span'); status.className = 'queued-input-status'; status.setAttribute('role', 'status');
    const controls = document.createElement('div'); controls.className = 'queued-input-actions';
    const edit = iconButton('edit', t('Edit'), () => this.options.edit(id));
    const up = iconButton('arrow-up', t('Move up'), () => {
      const ids = this.state!.session.queuedInputs!.map(input => input.id), index = ids.indexOf(id);
      if (index <= 0) return;
      [ids[index - 1], ids[index]] = [ids[index], ids[index - 1]]; this.options.reorder(ids);
    });
    const send = iconButton('send', t('Send now'), () => this.act(id, 'queue-promote'));
    const remove = iconButton('close', t('Withdraw input'), () => this.act(id, 'queue-remove'));
    const error = document.createElement('div'); error.className = 'queued-input-error'; error.setAttribute('role', 'alert');
    const errorText = document.createElement('span');
    const retry = iconButton('refresh', t('Retry'), () => {
      const input = this.state?.session.queuedInputs?.find(input => input.id === id);
      const action = this.actionFor(input ?? { id });
      if (action?.phase === 'failed') this.act(id, action.type);
    });
    error.append(errorText, retry);
    controls.append(edit, up, send, remove); root.append(summary, status, controls, error);
    root.addEventListener('dragstart', event => { if (root.draggable) event.dataTransfer?.setData('application/x-studio-queue', id); });
    root.addEventListener('dragover', event => { if (root.draggable && event.dataTransfer?.types.includes('application/x-studio-queue')) event.preventDefault(); });
    root.addEventListener('drop', event => {
      const source = event.dataTransfer?.getData('application/x-studio-queue');
      const queue = this.state!.session.queuedInputs ?? [];
      if (!root.draggable || !source || !this.rows.get(source)?.root.draggable) return;
      event.preventDefault();
      const ids = queue.filter(input => input.id !== source).map(input => input.id); ids.splice(ids.indexOf(id), 0, source);
      this.options.reorder(ids);
    });
    return { root, images, imageSignature: '[]', label, status, edit, up, send, remove, error, errorText, retry };
  }

  private renderImages(row: QueueRow, input: ConversationQueuedInput): void {
    const photos: [string, string][] = [];
    for (const file of input.attachments) {
      const url = attachmentImageUrl(file);
      if (url) photos.push([file.name, url]);
    }
    const local = this.pickerImages.get(this.key(input.id));
    for (const file of input.references ?? []) {
      const url = local?.get(file.path);
      if (url) photos.push([file.name, url]);
    }
    const signature = JSON.stringify(photos);
    if (row.imageSignature === signature) return;
    row.imageSignature = signature;
    row.images.hidden = !photos.length;
    row.images.replaceChildren(...photos.map(([name, url]) => {
      const image = document.createElement('img');
      image.alt = name; image.draggable = false; image.decoding = 'async'; image.loading = 'lazy';
      image.addEventListener('error', () => {
        image.remove(); row.images.hidden = !row.images.childElementCount;
      }, { once: true });
      image.src = url;
      return image;
    }));
  }

  private render(): void {
    const state = this.state;
    if (!state) return;
    const conversationId = state.session.agentConversationId ?? state.session.agent?.conversationId;
    const agent = state.session.agent;
    const foreground = agent?.contexts.find(context => context.conversationId === conversationId)?.foreground
      ?? (agent?.conversationId === conversationId ? agent?.foreground : false);
    const executing = foreground || agent?.turns.some(turn => turn.conversationId === conversationId && turn.status === 'placed');
    const queue = [...(state.session.queuedInputs ?? [])];
    for (const action of this.actions.values()) {
      if (action.projectUri === state.projectUri && action.sessionId === state.session.id && action.phase === 'failed'
        && !queue.some(input => this.matches(action, input))) queue.splice(Math.min(action.index, queue.length), 0, action.input);
    }
    const visible = queue.filter(input => {
      const action = this.actionFor(input);
      const steering = state.session.agent?.turns.some(turn => turn.conversationId === conversationId
        && turn.requestId === (input.requestId ?? input.id) && turn.mode === 'steer');
      return action?.phase === 'failed' || !action && !(steering && executing);
    });
    this.root.hidden = !visible.length;
    this.title.textContent = t('Queued messages ({0})', visible.length);
    this.resume.hidden = state.durable && !state.session.queuePaused || sessionRunning(state.session) || this.promoting(state.projectUri, state.session)
      || state.session.messages.some(message => message.pendingInput);
    this.resume.disabled = !state.ready || state.canExecute === false || queue.some(input => state.pendingIds.has(input.requestId ?? input.id));
    for (const [id, row] of this.rows) if (!visible.some(input => input.id === id)) { row.root.remove(); this.rows.delete(id); }
    for (const [index, input] of visible.entries()) {
      let row = this.rows.get(input.id);
      if (!row) { row = this.createRow(input.id); this.rows.set(input.id, row); }
      // Keep untouched rows in place while snapshots stream in.
      if (this.list.children[index] !== row.root) this.list.insertBefore(row.root, this.list.children[index] ?? null);
      const action = this.actionFor(input);
      this.renderImages(row, input);
      const text = input.text || [...input.attachments, ...(input.references ?? [])].map(file => file.name).join(', ');
      if (row.label.textContent !== text) row.label.textContent = text;
      row.label.title = text;
      row.status.hidden = true;
      row.root.setAttribute('aria-busy', 'false');
      row.edit.hidden = row.up.hidden = state.durable;
      row.edit.disabled = row.up.disabled = !state.ready || state.pendingIds.has(input.requestId ?? input.id);
      row.up.disabled ||= index === 0;
      row.send.disabled = !state.ready || state.canExecute === false;
      row.remove.disabled = !state.ready;
      row.retry.disabled = !state.ready || action?.type === 'queue-promote' && state.canExecute === false;
      row.root.draggable = !state.durable && state.ready && !state.pendingIds.has(input.requestId ?? input.id);
      row.error.hidden = !action?.error;
      const errorText = action?.error ? diagnosticText(action.error) : '';
      if (row.errorText.textContent !== errorText) row.errorText.textContent = errorText;
    }
    for (const action of this.actions.values()) {
      if (action.projectUri !== state.projectUri || action.phase !== 'waiting' || !state.ready || action.type === 'queue-promote' && state.canExecute === false) continue;
      const request: QueueAction = { projectUri: action.projectUri, sessionId: action.sessionId, id: action.id, requestId: action.requestId, type: action.type };
      if (state.pendingIds.has(action.input.requestId ?? action.id)) {
        if (this.options.pendingAction?.(request)) action.phase = 'accepted';
        continue;
      }
      action.phase = 'sending';
      this.options.action(request);
    }
  }
}
