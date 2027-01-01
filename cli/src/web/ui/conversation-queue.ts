import { t } from '../localization';
import { attachmentImageUrl } from './attachment-state';
import { diagnosticText } from './model-notice';
import { compactionAccepted, compactionInput, compactionRunning, conversationMessageRequestId, conversationModelName,
  projectParameters, projectParamEffectiveValue, sessionRunning, type ConversationQueuedInput, type ConversationSession,
  type Field, type Project } from '../workflow-types';
import { effortLabel } from './parameter-actions';
import { botRowMenu } from './bot-management-controls';
import { iconButton, iconHtml } from './ui';

interface QueueState {
  projectUri: string;
  project?: Project;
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
  metadata: HTMLSpanElement;
  model: HTMLSpanElement;
  effort: HTMLSpanElement;
  handle: HTMLSpanElement;
  more: HTMLButtonElement;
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

function queuedEffort(input: ConversationQueuedInput, fields: Field[], fallback?: string): string | undefined {
  const field = fields.find(field => field.name === 'effort');
  const state = input.states?.effort;
  if (state?.visible === false) return;
  const raw = input.params.effort ?? state?.value ?? undefined;
  const value = field ? projectParamEffectiveValue(field, raw) : raw ?? fallback;
  if (typeof value !== 'string' || !value) return;
  const option = (state?.resolvedOptions ?? field?.options)?.find(option => option.value === value);
  return effortLabel(value, option?.label);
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
    pendingModel?(id: string): string | undefined;
    pendingAction?(action: QueueAction): boolean;
    edit(id: string): void;
    reorder(ids: string[]): void;
    resume(): void;
    changed?(): void;
  }) {
    this.heading.className = 'queue-heading';
    this.root.setAttribute('role', 'group');
    this.list.className = 'queue-list';
    this.list.setAttribute('role', 'list');
    this.resume = iconButton('play', t('Resume queue'), options.resume);
    this.resume.append(t('Resume queue'));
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

  private move(id: string, offset: number): void {
    const ids = this.state?.session.queuedInputs?.map(input => input.id) ?? [];
    const index = ids.indexOf(id);
    if (index < 0 || !this.rows.get(id)?.handle.draggable || !this.rows.get(ids[index + offset])?.handle.draggable) return;
    ids.splice(index, 1);
    ids.splice(index + offset, 0, id);
    this.options.reorder(ids);
  }

  private createRow(id: string): QueueRow {
    const root = document.createElement('div'); root.className = 'queued-input'; root.dataset.id = id;
    root.setAttribute('role', 'listitem');
    const handle = document.createElement('span'); handle.className = 'queued-input-handle';
    handle.innerHTML = iconHtml('gripper') + iconHtml('list-tree');
    const summary = document.createElement('span'); summary.className = 'queued-input-summary';
    const images = document.createElement('span'); images.className = 'queued-input-images'; images.hidden = true;
    const label = document.createElement('span'); label.className = 'queued-input-label';
    summary.append(images, label);
    const metadata = document.createElement('span'); metadata.className = 'queued-input-metadata';
    const model = document.createElement('span'); model.className = 'queued-input-model';
    const effort = document.createElement('span'); effort.className = 'queued-input-effort';
    metadata.append(model, effort);
    const controls = document.createElement('div'); controls.className = 'queued-input-actions';
    const send = iconButton('newline', t('Send now'), () => this.act(id, 'queue-promote'));
    send.classList.add('queue-send');
    const caption = document.createElement('span'); caption.textContent = t('Send now'); send.append(caption);
    const remove = iconButton('trash', t('Withdraw input'), () => this.act(id, 'queue-remove'));
    remove.classList.add('queue-remove');
    const more = botRowMenu(root, t('Queued message'), [
      { label: t('Edit queued message'), icon: 'edit', run: () => this.options.edit(id) },
      { label: t('Move up'), icon: 'arrow-up', available: () => handle.draggable && !!root.previousElementSibling, run: () => this.move(id, -1) },
      { label: t('Move down'), icon: 'arrow-down', available: () => handle.draggable && !!root.nextElementSibling, run: () => this.move(id, 1) },
    ]);
    const error = document.createElement('div'); error.className = 'queued-input-error'; error.setAttribute('role', 'alert');
    const errorText = document.createElement('span');
    const retry = iconButton('refresh', t('Retry'), () => {
      const input = this.state?.session.queuedInputs?.find(input => input.id === id);
      const action = this.actionFor(input ?? { id });
      if (action?.phase === 'failed') this.act(id, action.type);
    });
    error.append(errorText, retry);
    controls.append(send, remove, more); root.append(handle, summary, metadata, controls, error);
    const dropAfter = (event: DragEvent) => {
      const rect = root.getBoundingClientRect();
      return event.clientY >= rect.top + rect.height / 2;
    };
    handle.addEventListener('dragstart', event => {
      if (!handle.draggable || !event.dataTransfer) return;
      event.dataTransfer.setData('application/x-studio-queue', id);
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setDragImage?.(root, 12, root.offsetHeight / 2);
    });
    handle.addEventListener('dragend', () => {
      for (const row of this.rows.values()) delete row.root.dataset.drop;
    });
    root.addEventListener('dragover', event => {
      if (!handle.draggable || !event.dataTransfer?.types.includes('application/x-studio-queue')) return;
      event.preventDefault();
      root.dataset.drop = dropAfter(event) ? 'after' : 'before';
    });
    root.addEventListener('dragleave', event => {
      if (!(event.relatedTarget instanceof Node) || !root.contains(event.relatedTarget)) delete root.dataset.drop;
    });
    root.addEventListener('drop', event => {
      delete root.dataset.drop;
      const source = event.dataTransfer?.getData('application/x-studio-queue');
      const queue = this.state!.session.queuedInputs ?? [];
      if (!handle.draggable || !source || !this.rows.get(source)?.handle.draggable || source === id) return;
      event.preventDefault();
      const from = queue.findIndex(item => item.id === source), to = queue.findIndex(item => item.id === id);
      const offset = to - from + Number(dropAfter(event)) - Number(from < to);
      if (offset) this.move(source, offset);
    });
    return { root, images, imageSignature: '[]', label, metadata, model, effort, handle, more, send, remove, error, errorText, retry };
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
    const context = agent?.contexts.find(context => context.conversationId === conversationId);
    const foreground = context?.foreground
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
    const title = t('Queued messages ({0})', visible.length);
    this.root.ariaLabel = this.title.textContent = title;
    const running = sessionRunning(state.session);
    this.resume.hidden = state.durable && !state.session.queuePaused || running || this.promoting(state.projectUri, state.session)
      || state.session.messages.some(message => message.pendingInput);
    this.heading.hidden = this.resume.hidden;
    const pending = queue.some(input => state.pendingIds.has(input.requestId ?? input.id));
    const compacting = compactionRunning(state.session);
    this.resume.disabled = !state.ready || state.canExecute === false || pending || !!state.session.draft?.editingQueueId;
    // Only the host queue can be reordered. An Agent-owned submission already
    // has its own position, and optimistic rows don't yet have a stable row ID.
    const hostInput = (input: ConversationQueuedInput) => !state.durable || input.hostQueued === true
      && !agent?.turns.some(turn => turn.conversationId === conversationId && turn.requestId === (input.requestId ?? input.id));
    const reorderable = state.ready && !pending && visible.length > 1 && visible.length === state.session.queuedInputs?.length
      && visible.every((input, index) => hostInput(input) && state.session.queuedInputs?.[index] === input);
    for (const [id, row] of this.rows) if (!visible.some(input => input.id === id)) { row.root.remove(); this.rows.delete(id); }
    const configuration = context?.configuration ?? agent?.configuration;
    const activeModel = configuration?.model;
    const modelOptions = state.project?.fields.find(field => field.name === 'model')?.options;
    const activeLabel = activeModel && (modelOptions?.find(option => option.value === activeModel || option.description === activeModel)?.label || activeModel);
    let precedingModel = activeLabel;
    for (const [index, input] of visible.entries()) {
      let row = this.rows.get(input.id);
      if (!row) { row = this.createRow(input.id); this.rows.set(input.id, row); }
      // Keep untouched rows in place while snapshots stream in.
      if (this.list.children[index] !== row.root) this.list.insertBefore(row.root, this.list.children[index] ?? null);
      const action = this.actionFor(input);
      this.renderImages(row, input);
      const compact = compactionInput(input);
      const text = compact ? `${t('Compact context')} · ${input.text}`
        : input.text || [...input.attachments, ...(input.references ?? [])].map(file => file.name).join(', ');
      if (row.label.textContent !== text) row.label.textContent = text;
      row.label.title = text;
      // Trace compacts the resident Agent. Composer commands carry their own
      // selection, just like messages, even if the picker has changed since.
      const fields = state.project ? projectParameters(state.project, input.entrypointId).fields : [];
      const model = input.compactControl ? precedingModel : this.options.pendingModel?.(input.id)
        ?? conversationModelName(input, fields) ?? activeLabel;
      const effort = compact ? undefined : queuedEffort(input, fields, configuration?.effort);
      if (model) precedingModel = model;
      if (row.model.textContent !== (model ?? '')) row.model.textContent = model ?? '';
      if (row.effort.textContent !== (effort ?? '')) row.effort.textContent = effort ?? '';
      row.model.hidden = !model;
      row.effort.hidden = !effort;
      row.metadata.hidden = !model && !effort;
      row.metadata.title = [model, effort].filter(Boolean).join(' · ');
      row.more.hidden = !hostInput(input);
      row.root.setAttribute('aria-busy', 'false');
      row.more.disabled = !state.ready || !!state.session.draft?.editingQueueId || state.pendingIds.has(input.requestId ?? input.id)
        || !!action && !state.session.queuedInputs?.includes(input);
      row.handle.draggable = reorderable;
      row.handle.title = reorderable ? t('Drag to reorder') : '';
      if (!reorderable) delete row.root.dataset.drop;
      row.send.disabled = !state.ready || state.canExecute === false || !!state.session.draft?.editingQueueId || compacting || compact && running;
      row.remove.disabled = !state.ready;
      row.retry.disabled = !state.ready || action?.type === 'queue-promote' && row.send.disabled;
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
