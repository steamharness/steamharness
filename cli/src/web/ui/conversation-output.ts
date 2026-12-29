import { entryIconSource, resourceIconSource, setEntryIcon } from './entry-icon';
import { InlineEntry } from './entry-preview';
import { activityRecord, activityRecordFiles, renderActivityRecord } from './activity-record';
import { t, locale } from '../localization';
import type { ConversationMessage, Attachment, OutputItem, ResolvedInput, TimerRecord, Project } from '../workflow-types';
import { conversationResourceCards, type ResourceCard } from '../resource-cards';
import { captureSelection, escapeHtml, iconHtml, iconButton, markdownFor, mediaUrl, updateIcon } from './ui';
import { agentActivity, activeAgentActivity, activityGroupSummary, activityValueText, retryStatus, visibleConversationItem, type AgentActivity } from './agent-activity';
import { diagnosticText } from './model-notice';
import { RingOutput, ringOutputContent } from './output-display';
import { attachmentSignature } from './attachment-state';
import { bindOutputFileLinks, type CheckOutputPaths, type FileLinkTarget } from './output-file-links';
import { ConversationSubagents, type ConversationSubagentsState } from './conversation-subagents';
import { ConversationPlan, conversationPlan, type ConversationPlanState } from './conversation-plan';
import { renderResultCard } from './result-card';
import { imageKey, ReplyImages, reuseMarkdownImages, type LoadReplyImage } from './reply-images';
import { extractLocalUrls, stripAnsi } from './process-log';

interface OutputOptions {
  entryLinks?: boolean;
  project?(): Project | undefined;
  composer?: boolean;
  runningIconOnly?: boolean;
  neutralActivities?: boolean;
  displayText?(text: string): string;
  copy(text: string, button: HTMLButtonElement): void;
  plan(text: string): void;
  downloadPlan?(text: string): void;
  file(id: string): void;
  artifact?(item: OutputItem): HTMLElement;
  path?(target: FileLinkTarget): void;
  checkPaths?: CheckOutputPaths;
  browser?(url: string): void;
  subagent?(conversationId: number, ownerId: string): void;
  image(src: string, title: string): void;
  loadImage?: LoadReplyImage;
  resource(card: ResourceCard, action?: 'open' | 'inline' | 'window' | 'project' | 'check', requestId?: string, bridge?:object): void;
}
interface OutputView { root: HTMLElement; signature: string; filesSignature: string }
interface OutputEntry { key: string; item?: OutputItem; answer?: ResolvedInput; card?: ResourceCard; text?: string; timer?: TimerRecord; activity?: AgentActivity }
interface ActivityGroup { root: HTMLDetailsElement; list: HTMLDivElement }
interface ActiveRetry { label: HTMLElement; activity: AgentActivity }

function setRetryTitle(label: HTMLElement, value: string): void {
  if (label.textContent === value) return;
  label.textContent = value;
  if (label.hasAttribute('title')) label.title = value;
  const summary = label.closest('summary')!;
  summary.title = value;
  summary.setAttribute('aria-label', value);
}
type OutputBlock = OutputEntry | { key: string; entries: OutputEntry[] };

const memoryWriteTools = new Set(['memory_save', 'memory_update', 'memory_delete', 'memory_link', 'memory_unlink']);

function isMemoryMaintenance(block: OutputBlock): boolean {
  if (!('entries' in block)) return false;
  let hasWrite = false;
  for (const { item, activity } of block.entries) {
    if (activity?.kind === 'reasoning') continue;
    const tool = activity?.toolName;
    if (item?.metadata?.kind !== 'agent-part' || !tool) return false;
    if (memoryWriteTools.has(tool)) hasWrite = true;
    else if (tool !== 'memory_get' && tool !== 'memory_search') return false;
  }
  return hasWrite;
}

export class ConversationOutput {
  readonly processToggle: HTMLButtonElement;
  private readonly views = new Map<string, OutputView>();
  private readonly groups = new Map<string, ActivityGroup>();
  private readonly activities = new Map<string, AgentActivity>();
  private readonly replyImages: ReplyImages;
  private readonly displays = new Map<HTMLElement, RingOutput>();
  private readonly planCards = new Map<HTMLElement, { update(text: string, streaming: boolean): void; observer?: ResizeObserver }>();
  private readonly processCards = new Map<HTMLElement, { update(item: OutputItem, runStatus?: string): void }>();
  private pending?: HTMLDivElement;
  private activeRetry?: ActiveRetry;
  private subagents?: ConversationSubagents;
  private plan?: ConversationPlan;
  private planState?: ConversationPlanState;
  private connected = true;
  private readonly entries = new Map<HTMLElement,InlineEntry>();
  private readonly inlineLoaders = new WeakMap<HTMLElement, () => void>();
  private readonly progressSummary = document.createElement('div');
  private process?: { root: HTMLDetailsElement; list: HTMLDivElement };
  private readonly resourceTheme = new MutationObserver(() => this.syncResourceTheme());
  private syncResourceTheme(): void {
    for (const frame of this.root.querySelectorAll<HTMLIFrameElement>('.resource-inline > iframe')) {
      frame.contentWindow?.postMessage({ type: 'workflow-host', theme: document.documentElement.dataset.theme }, location.origin);
    }
  }
  private readonly resourceReply = (event: MessageEvent) => {
    const reply = event.data;
    if (event.source !== null || !reply?.requestId) { return; }
    const card = Array.from(this.root.querySelectorAll<HTMLElement>('.resource-card')).find(card => card.dataset.requestId === reply.requestId);
    if (!card) { return; }
    const preview = card.querySelector<HTMLElement>('.resource-inline')!;
    if (reply.type !== 'error' && !(reply.type === 'resource-preview' && reply.action === 'inline')) { return; }
    if (reply.type === 'error' && reply.connectionError && !this.connected) return;
    delete card.dataset.requestId;
    const refresh = card.querySelector<HTMLButtonElement>('[data-action="refresh"]');
    if (refresh) { refresh.disabled = false; updateIcon(refresh, 'refresh'); }
    if (reply.type === 'error') { preview.textContent = reply.message; preview.setAttribute('role', 'alert'); }
    if (reply.type === 'resource-preview' && reply.action === 'inline') {
      const frame = document.createElement('iframe'); frame.title = card.querySelector('.resource-title')!.textContent ?? '';
      const address = new URL(reply.url, location.href); address.searchParams.set('resourcePresentation', 'card');
      const target = card.querySelector<HTMLElement>('.resource-target');
      if (target && reply.project?.projectType) {
        target.querySelector(':scope > .codicon')?.remove();
        setEntryIcon(target, entryIconSource(reply.project.projectType, reply.project));
      }
      const source = card.querySelector<HTMLElement>('.resource-source');
      if (source) {
        const name = reply.project?.name;
        const origin = reply.card?.target?.source === 'server' ? t('Server') : t('Local');
        source.title = [origin, name].filter(Boolean).join(' / ');
        source.textContent = name === frame.title ? origin : source.title;
      }
      frame.src = address.href; frame.sandbox.add('allow-scripts', 'allow-same-origin');
      frame.addEventListener('load', () => this.syncResourceTheme());
      preview.replaceChildren(frame); preview.removeAttribute('role');
    }
  };
  constructor(private readonly root: HTMLElement, private readonly options: OutputOptions) {
    this.replyImages = new ReplyImages(options.loadImage, image => this.imageFallback(image));
    root.className = options.neutralActivities ? 'message-output neutral-activities' : 'message-output';
    window.addEventListener('message', this.resourceReply);
    this.resourceTheme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    this.processToggle = document.createElement('button'); this.processToggle.type = 'button';
    this.processToggle.className = 'icon-button conversation-process-toggle'; this.processToggle.hidden = true;
    this.processToggle.innerHTML = iconHtml('chevron-right');
    this.processToggle.addEventListener('click', () => {
      if (!this.process || this.processToggle.hidden) return;
      this.process.root.open = !this.process.root.open; this.syncProcessToggle();
    });
    this.syncProcessToggle();
  }
  dispose(): void {
    for (const view of this.entries.values()) view.dispose();
    this.entries.clear();
    this.replyImages.dispose();
    window.removeEventListener('message', this.resourceReply); this.resourceTheme.disconnect();
    this.processToggle.remove();
    this.subagents?.remove();
    this.plan?.remove(); this.progressSummary.remove();
    for (const display of this.displays.values()) { display.dispose(); } this.displays.clear();
    for (const card of this.planCards.values()) card.observer?.disconnect();
    this.planCards.clear();
    this.processCards.clear();
  }

  private syncProcessToggle(): void {
    const open = this.process?.root.open ?? false;
    this.processToggle.setAttribute('aria-expanded', String(open));
    this.processToggle.title = this.processToggle.ariaLabel = open ? t('Hide intermediate steps') : t('Show intermediate steps');
  }

  private release(root: HTMLElement): void {
    this.entries.get(root)?.dispose(); this.entries.delete(root);
    this.displays.get(root)?.dispose(); this.displays.delete(root);
    this.planCards.get(root)?.observer?.disconnect(); this.planCards.delete(root);
    this.processCards.delete(root);
  }

  update(message: ConversationMessage, projectId: string, entryId: string, conversationId: string, files: Attachment[], storageSource: 'local' | 'server' = 'local', filesSignature = attachmentSignature(files), collapseIntermediate = false, displaySignature = '', progressMessage = message): void {
    const restoreSelection = captureSelection(this.root);
    const focusedPlan = !!this.plan && (this.plan.button.contains(document.activeElement) || this.plan.panel.contains(document.activeElement));
    const focusedProgress = focusedPlan || !!this.subagents && (this.subagents.button.contains(document.activeElement) || this.subagents.panel.contains(document.activeElement))
      ? document.activeElement as HTMLElement : undefined;
    const items = (message.items ?? []).filter(item => visibleConversationItem(item, !!this.options.composer));
    const cards = conversationResourceCards(items, projectId, entryId, conversationId, storageSource);
    const cardByItem = new Map(cards.map((card) => [card.itemId, card]));
    const answers = [...new Map([...(message.resolvedInputs ?? []), ...(message.submittingInput ? [message.submittingInput] : [])]
      .filter(answer => !answer.request?.credentialUse && answer.nodeName !== 'bot-credential-use')
      .map(answer => [answer.requestId, answer])).values()];
    const ordered: OutputEntry[] =
      (message.timers ?? []).map((timer) => ({ key: `timer:${timer.timerId}`, timer }));
    let remaining = items.map((item, index) => ({ key: item.id ?? String(index), item, card: cardByItem.get(item.id ?? String(index)) }));
    if (!items.length && message.content) { ordered.push({ key: 'fallback', text: message.content }); }
    for (const answer of answers) {
      const preceding = answer.precedingOutputItemIds && new Set(answer.precedingOutputItemIds);
      ordered.push(...remaining.filter((entry) => preceding === undefined || preceding.has(entry.key)));
      remaining = remaining.filter((entry) => preceding !== undefined && !preceding.has(entry.key));
      ordered.push({ key: `answer:${answer.requestId}`, answer });
    }
    ordered.push(...remaining);
    const active = new Set<string>();
    const blocks: OutputBlock[] = [];
    const viewed = new Map<string, string>();
    for (const entry of ordered) {
      const content = entry.item?.content as { tool?: string; status?: string } | undefined;
      if (content?.tool === 'workflow-ui_present_card' && content.status === 'success' && !entry.card) { continue; }
      if (entry.item && !activityRecord(entry.item) && (content?.tool !== 'workflow-ui_present_card' || content.status !== 'success')) { entry.activity = agentActivity(entry.item, message); }
      if (entry.item && content?.tool !== 'workflow-ui_present_card' && !entry.card) { entry.card = conversationResourceCards([entry.item], projectId, entryId, conversationId, storageSource)[0]; }
      if (entry.card && entry.card.kind !== 'file') { blocks.push({ key: `resource:${message.id}:${entry.key}`, card: entry.card, item: entry.item }); continue; }
      // Context changes stay visible even when the surrounding tool steps are collapsed.
      if (entry.activity?.kind === 'compaction') { blocks.push(entry); continue; }
      if (entry.activity) {
        const last = blocks.at(-1);
        const images = !!entry.activity.images;
        if (entry.activity.images?.length === 1 && entry.activity.images[0].path) {
          const { path, src } = entry.activity.images[0]; viewed.set(imageKey(path), src);
        }
        const prior = last && 'entries' in last ? last.entries.at(-1)?.activity : undefined;
        const retry = entry.activity.retry;
        const sameSequence = retry ? prior?.retry?.configuration === retry.configuration && retry.attempt !== 1 : !prior?.retry;
        if (last && 'entries' in last && !!prior?.images === images && sameSequence) { last.entries.push(entry); }
        else { blocks.push({ key: `${images ? 'images' : 'activity'}:${entry.key}`, entries: [entry] }); }
        if (entry.card && !(entry.activity.kind === 'read' && entry.card.kind === 'file')) {
          blocks.push({ key: `resource:${entry.key}`, card: entry.card });
        }
      } else { blocks.push(entry); }
    }
    let planIndex = 0;
    const renderEntry = (entry: OutputEntry): HTMLElement => {
      // Committing a draft replaces its temporary item ID with a ledger ID.
      // Keep the card stable without changing the IDs used by input receipts.
      const plan = entry.item?.metadata?.plan === true && (entry.item.metadata.status !== 'running' || message.status === 'running');
      if (plan) entry.key = `plan-card:${planIndex++}`;
      active.add(entry.key);
      const { activity, ...content } = entry;
      // Don't stringify megabytes of image bytes again on every following text delta.
      const images = activity?.images, previous = images && this.activities.get(entry.key)?.images;
      const imageChanged = images && (images.length !== previous?.length || images.some(({ src, path }, i) => src !== previous[i].src || path !== previous[i].path));
      // A run status change updates process logs, but must not remount an unchanged preview.
      const processLog = entry.item?.metadata?.kind === 'process-log' && !activity && !entry.card;
      const signature = JSON.stringify([images ? [activity.title, activity.sections] : content, activity?.status, processLog ? message.status : undefined, message.submittingInput?.requestId === entry.answer?.requestId, displaySignature]);
      let view = this.views.get(entry.key);
      const entryFilesSignature = entry.item && activityRecord(entry.item) ? attachmentSignature(activityRecordFiles(entry.item, files)) : filesSignature;
      const changed = !view || imageChanged || view.signature !== signature || view.filesSignature !== entryFilesSignature;
      const display = view && this.displays.get(view.root);
      if (plan && entry.item) {
        if (!view) {
          view = { root: this.planCard(), signature, filesSignature: entryFilesSignature };
          this.views.set(entry.key, view);
        }
        if (changed) {
          this.planCards.get(view.root)!.update(String(entry.item.content ?? ''), entry.item.metadata?.status === 'running');
          view.signature = signature;
        }
      } else if (processLog && entry.item) {
        if (!view) {
          view = { root: this.processCard(), signature, filesSignature: entryFilesSignature };
          this.views.set(entry.key, view);
        }
        if (changed) {
          this.processCards.get(view.root)!.update(entry.item, message.status);
          view.signature = signature;
        }
      } else if (view && display && entry.item && !activity && !entry.card && ringOutputContent(entry.item)) {
        if (changed) { display.update(entry.item); view.signature = signature; }
      } else if (view?.root instanceof HTMLDetailsElement && view.root.classList.contains('agent-activity-item') && activity && !activity.images) {
        if (changed) { this.updateActivity(view.root, activity); view.signature = signature; }
      } else if (!view || changed) {
        const root = entry.answer ? this.answer(entry.answer, message.submittingInput?.requestId === entry.answer.requestId)
          : entry.timer ? this.timer(entry.timer) : activity ? this.activity(activity, entry.key) : entry.card ? this.card(entry.card, entry.item) : entry.item ? this.item(entry.item, files) : this.markdown(entry.text ?? '', files);
        if (view?.root instanceof HTMLDetailsElement && root instanceof HTMLDetailsElement) { root.open = view.root.open; }
        if (view) {
          reuseMarkdownImages(view.root, root);
          this.release(view.root); view.root.replaceWith(root);
        }
        view = { root, signature, filesSignature: entryFilesSignature }; this.views.set(entry.key, view);
      }
      view.filesSignature = entryFilesSignature;
      return view.root;
    };
    // Keep final prose/plans and deliverable cards visible. A trailing tool or usage
    // item is not a final answer. Without a result, leave the full output accessible.
    const isFinal = (block: OutputBlock): boolean => !('entries' in block) && !block.card && !block.activity && !!(
      block.text?.trim() || block.item && typeof block.item.content === 'string' && block.item.content.trim()
      && (block.item.metadata?.plan === true || !block.item.collapsed && ['markdown', 'text', undefined].includes(block.item.contentType))
    );
    const isDelivery = (block: OutputBlock): boolean => !('entries' in block) && block.item?.metadata?.kind === 'bot-artifact';
    let finalIndex = -1, lastCardIndex = -1;
    for (const [index, block] of blocks.entries()) {
      if (isFinal(block)) finalIndex = index;
      if (isDelivery(block) || !('entries' in block) && (block.card || block.answer?.resultCard)) lastCardIndex = index;
    }
    if (finalIndex < 0) finalIndex = lastCardIndex;
    const isAgentProse = (block: OutputBlock | undefined): boolean => !!block && !('entries' in block)
      && block.item?.metadata?.kind === 'agent-part' && block.item.metadata.partType === 'text' && isFinal(block);
    const finalIsAgentProse = isAgentProse(blocks[finalIndex]);
    let firstFinalIndex = finalIndex;
    // Late memory writes can split a reply into prose and a follow-up. Keep both
    // visible without treating ordinary tool work or a recall-only lookup as part of the reply.
    if (finalIsAgentProse) {
      while (firstFinalIndex >= 2 && isMemoryMaintenance(blocks[firstFinalIndex - 1]) && isAgentProse(blocks[firstFinalIndex - 2])) {
        firstFinalIndex -= 2;
      }
    }
    // A failed turn keeps its separate error message visible; all prior output
    // belongs to its process. Without an error, keep the available diagnostics.
    const failed = (message.status === 'failed' || message.status === 'timed_out') && !!message.error?.trim();
    const intermediate = new Set(blocks.filter((block, index) => {
      if (isDelivery(block)) return false;
      if (!('entries' in block) && block.activity?.kind === 'compaction') return false;
      if (!('entries' in block) && block.answer?.resultCard) return false;
      if (failed) return true;
      if (!('entries' in block) && (block.card || block.item && ringOutputContent(block.item))) return false;
      return index < firstFinalIndex || 'entries' in block || !!block.answer || !!block.timer;
    }));
    const hasFinal = finalIndex >= 0 && !blocks.slice(finalIndex + 1).some(block => 'entries' in block
      && !(finalIsAgentProse && isMemoryMaintenance(block) && block.entries.every(entry => entry.activity?.status === 'success')));
    const reviewingPlan = message.pendingInput?.metadata?.type === 'agent-plan-approval' && items.some(item => item.metadata?.plan === true);
    const fold = collapseIntermediate && !message.submittingInput && !message.cancelRequested && intermediate.size > 0
      && (message.pendingInput ? reviewingPlan && hasFinal && !message.error : failed || message.status === 'success' && !message.error && hasFinal);
    if (fold && !this.process) {
      const root = document.createElement('details'); root.className = 'conversation-process';
      root.id = `conversation-process-${crypto.randomUUID()}`;
      // Keep native details semantics for search, with the visible control in the header.
      const summary = document.createElement('summary'); summary.hidden = true; summary.textContent = t('Intermediate steps');
      const list = document.createElement('div'); list.className = 'conversation-process-content';
      root.append(summary, list); this.process = { root, list };
      root.addEventListener('toggle', () => this.syncProcessToggle());
      this.processToggle.setAttribute('aria-controls', root.id);
    }
    this.processToggle.hidden = !fold;
    const activeGroups = new Set<string>();
    const previousRetry = this.activeRetry;
    this.activeRetry = undefined;
    const visibleRoots: HTMLElement[] = [], processRoots: HTMLElement[] = [];
    for (const block of blocks) {
      let root: HTMLElement;
      let followList: HTMLDivElement | undefined;
      if ('entries' in block) {
        activeGroups.add(block.key);
        const images = !!block.entries[0].activity?.images;
        const latest = block.entries.at(-1)!.activity!;
        const retry = latest.retry;
        let group = this.groups.get(block.key);
        if (!group) {
          const root = document.createElement('details'); root.className = 'activity-group'; root.open = !retry;
          root.classList.toggle('viewed-images', images);
          root.innerHTML = `<summary class="activity-group-summary">${iconHtml(images ? 'file-media' : retry ? 'refresh' : 'search')}<span class="activity-group-title"></span>${iconHtml('chevron-down')}</summary>`;
          const list = document.createElement('div'); list.className = 'activity-list'; root.append(list);
          group = { root, list }; this.groups.set(block.key, group);
        }
        const summary = activityGroupSummary(block.entries.map((entry) => entry.activity!), this.options.neutralActivities);
        group.root.dataset.state = summary.status;
        if (retry && block.entries.length > 1 && group.root.classList.contains('single-activity') && !group.list.querySelector('details[open]')) group.root.open = false;
        if (retry) group.root.dataset.kind = 'retries';
        group.root.classList.toggle('single-activity', !images && block.entries.length === 1);
        if (!images && block.entries.length === 1) { group.root.open = true; }
        const title = group.root.querySelector<HTMLSpanElement>('.activity-group-title')!;
        if (retry) setRetryTitle(title, summary.title);
        else {
          title.textContent = title.title = summary.title;
          group.root.querySelector('summary')!.setAttribute('aria-label', summary.title);
        }
        const follow = message.status === 'running' && group.list.scrollHeight - group.list.scrollTop - group.list.clientHeight <= 24;
        const keep = new Set<HTMLElement>();
        for (const [index, entry] of block.entries.entries()) {
          const row = renderEntry(entry); keep.add(row);
          const current = group.list.children[index] ?? null;
          if (current !== row) { group.list.insertBefore(row, current); }
        }
        for (const child of Array.from(group.list.children)) { if (!keep.has(child as HTMLElement)) { child.remove(); } }
        if (retry && block === blocks.at(-1) && message.status === 'running' && !message.cancelRequested && !message.pendingInput) {
          this.activeRetry = {label: block.entries.length === 1 ? group.list.querySelector<HTMLElement>('.activity-title')! : title, activity:latest};
        }
        if (follow) { followList = group.list; }
        root = group.root;
      } else { root = renderEntry(block); }
      if (fold && intermediate.has(block)) {
        processRoots.push(root);
        if (!visibleRoots.includes(this.process!.root)) visibleRoots.push(this.process!.root);
      } else { visibleRoots.push(root); }
      if (followList) { followList.scrollTop = followList.scrollHeight; }
    }
    if (previousRetry && previousRetry.label !== this.activeRetry?.label && previousRetry.label.classList.contains('activity-title')) {
      setRetryTitle(previousRetry.label, previousRetry.activity.title);
    }
    const move = (parent: HTMLElement, root: HTMLElement, before: Element | null): void => {
      // Preserve live previews when a failed turn moves them into/out of its process.
      if (parent.moveBefore && parent.isConnected && root.isConnected) parent.moveBefore(root, before);
      else parent.insertBefore(root, before);
    };
    const place = (parent: HTMLElement, roots: HTMLElement[]): void => {
      let index = 0;
      for (const root of roots) {
        let current = parent.children[index] ?? null;
        if (!fold && current && current === this.process?.root) current = parent.children[++index] ?? null;
        if (current !== root) move(parent, root, current);
        index++;
      }
    };
    for (const [key, view] of this.views) { if (!active.has(key)) { this.release(view.root); view.root.remove(); this.views.delete(key); this.activities.delete(key); } }
    for (const [key, group] of this.groups) { if (!activeGroups.has(key)) { group.root.remove(); this.groups.delete(key); } }
    if (fold) {
      if (this.process!.root.parentElement !== this.root) {
        this.root.insertBefore(this.process!.root, processRoots.find(root => root.parentElement === this.root) ?? null);
      }
      place(this.process!.list, processRoots);
    }
    place(this.root, visibleRoots);
    this.replyImages.update(this.root, conversationId, message.id, viewed);
    if (!fold && this.process) { this.process.root.remove(); this.process.root.open = false; }
    this.syncProcessToggle();
    if ((message.status === 'running' || message.status === 'sending') && !message.pendingInput) {
      if (!this.pending) {
        this.pending = document.createElement('div'); this.pending.className = 'pending';
        this.pending.innerHTML = `${iconHtml('loading')}<span class="pending-label"${this.options.runningIconOnly ? ' role="status"' : ''}></span>`;
      }
      const label = this.pending.querySelector('.pending-label')!;
      const iconOnly = this.options.runningIconOnly === true && message.status === 'running' && !message.cancelRequested;
      const text = this.activeRetry ? retryStatus(this.activeRetry.activity.retry!) : iconOnly ? t('Running') : message.cancelRequested ? t('Stopping...')
        : message.status === 'sending' ? t('Sending message...') : activeAgentActivity(message, !!this.options.composer)?.title ?? t('Responding...');
      label.classList.toggle('sr-only', iconOnly);
      if (label.textContent !== text) { label.textContent = text; }
      if (this.pending.parentElement !== this.root) { this.root.append(this.pending); }
    } else { this.pending?.remove(); }
    this.planState = message.status === 'interrupted' ? undefined : conversationPlan(progressMessage);
    if (this.planState) {
      this.plan ??= new ConversationPlan(); this.plan.update(this.planState, this.connected);
    } else if (this.plan) {
      this.plan.remove(); this.plan = undefined;
      if (focusedPlan) { this.root.tabIndex = -1; this.root.focus({ preventScroll: true }); }
    }
    this.placeProgress();
    if (focusedProgress?.isConnected && document.activeElement !== focusedProgress) focusedProgress.focus({ preventScroll: true });
    restoreSelection?.();
    this.tick();
  }

  updateSubagents(state?: ConversationSubagentsState): void {
    if (!state || !this.options.subagent) { this.subagents?.remove(); this.subagents = undefined; this.placeProgress(); return; }
    this.subagents ??= new ConversationSubagents(this.options.subagent);
    this.subagents.update(state); this.placeProgress();
  }

  setConnected(connected: boolean): void {
    if (this.connected === connected) return;
    this.connected = connected;
    for (const view of this.entries.values()) view.setConnected(connected);
    if (this.planState) this.plan?.update(this.planState, connected);
    // Only incomplete, still-open previews need a fresh read after recovery.
    if (connected) {
      for (const card of this.root.querySelectorAll<HTMLElement>('.resource-card[data-request-id]')) this.inlineLoaders.get(card)?.();
    }
  }

  moveSubagentsTo(output: ConversationOutput): void {
    if (output === this || !this.subagents) return;
    output.subagents?.remove(); output.subagents = this.subagents; this.subagents = undefined;
    output.placeProgress(); this.placeProgress();
  }

  private placeProgress(): void {
    const panels = [this.plan, this.subagents].filter(panel => panel !== undefined);
    if (!panels.length) { this.progressSummary.remove(); return; }
    const focused = panels.some(({ button, panel }) => button.contains(document.activeElement) || panel.contains(document.activeElement))
      ? document.activeElement as HTMLElement : undefined;
    const place = (parent: HTMLElement, child: HTMLElement, before: Element | null = null): void => {
      if (parent.moveBefore && parent.isConnected && child.isConnected) parent.moveBefore(child, before);
      else {
        const scrollers = Array.from(child.querySelectorAll<HTMLElement>('.plan-list, .subagents-list'),
          element => ({ element, top: element.scrollTop, left: element.scrollLeft }));
        parent.insertBefore(child, before);
        for (const { element, top, left } of scrollers) { element.scrollTop = top; element.scrollLeft = left; }
      }
    };
    this.progressSummary.className = `conversation-progress-summary${this.subagents ? ' subagents-summary' : ''}`;
    const row = this.pending?.parentElement === this.root ? this.pending : this.progressSummary;
    const offset = row === this.pending ? 2 : 0;
    panels.forEach(({ button }, index) => {
      const before = row.children[offset + index] ?? null;
      if (before !== button) place(row, button, before);
    });
    if (row === this.progressSummary && row.parentElement !== this.root) place(this.root, row);
    else if (row !== this.progressSummary) this.progressSummary.remove();
    let previous: HTMLElement = row;
    for (const { panel } of panels) {
      if (previous.nextElementSibling !== panel) place(this.root, panel, previous.nextElementSibling);
      previous = panel;
    }
    if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
  }

  needsTick(): boolean {
    return !!this.subagents || !!this.activeRetry;
  }

  tick(): void {
    this.subagents?.tick();
    if (this.activeRetry) {
      const {label,activity} = this.activeRetry;
      const {cause,progress,retryAt,configuration} = activity.retry!;
      const now = Date.now();
      const seconds = retryAt ? Math.ceil((retryAt - now) / 1000) : 0;
      const state = seconds > 0 ? t('Retry {0} in {1}s',progress,seconds) : t('Retrying {0}',progress).trim();
      setRetryTitle(label, configuration ? `${t('Rechecking permissions')} ${progress}` : `${cause} · ${state}`);
      const pending = this.pending?.querySelector('.pending-label');
      const status = retryStatus(activity.retry!, now);
      if (pending && pending.textContent !== status) pending.textContent = status;
    }
    for (const label of Array.from(this.root.querySelectorAll<HTMLElement>('.timer-duration[data-started]'))) {
      const duration = Math.max(0, Date.now() - new Date(label.dataset.started!).getTime());
      label.textContent = `${(duration / 1000).toFixed(1)}s`;
    }
  }

  private activity(activity: AgentActivity, key: string): HTMLElement {
    const root = document.createElement('details'); root.className = 'agent-activity-item'; root.dataset.itemId = key;
    root.innerHTML = '<summary><span class="activity-icon" aria-hidden="true"></span><span class="activity-title"></span><span class="activity-chevron" aria-hidden="true"></span><span class="activity-state" aria-hidden="true"></span></summary><div class="activity-body"></div>';
    root.querySelector('.activity-chevron')!.innerHTML = iconHtml('chevron-right');
    root.addEventListener('toggle', () => { if (root.open) { this.activityDetails(root, root.dataset.itemId!); } });
    this.updateActivity(root, activity);
    if (!activity.images) return root;
    const row = document.createElement('div'); row.className = 'viewed-image-entry';
    for (const { src, path } of activity.images) {
      const image = document.createElement('img'); image.decoding = 'async';
      image.alt = path?.split(/[\\/]/).at(-1) || t('Image'); image.title = path || image.alt;
      row.append(image); this.bindImage(image); image.src = src;
    }
    const summary = root.querySelector('summary')!;
    summary.title = summary.ariaLabel = `${t('Tool call details')}: ${activity.title}`;
    summary.innerHTML = iconHtml('info');
    row.append(root); return row;
  }

  private updateActivity(root: HTMLDetailsElement, activity: AgentActivity): void {
    this.activities.set(root.dataset.itemId!, activity);
    root.dataset.kind = activity.kind; root.dataset.state = activity.status;
    updateIcon(root.querySelector<HTMLElement>('.activity-icon')!, activity.icon);
    const summary = root.querySelector('summary')!;
    const command = this.options.neutralActivities && activity.kind === 'command'
      && activity.status !== 'waiting' && activity.status !== 'stopped';
    const heading = command ? t('Ran {0}', activity.target ?? activity.action).replace(/\s+/g, ' ').trim() : activity.title;
    summary.title = heading; summary.setAttribute('aria-label', heading);
    root.querySelector('.activity-title')!.textContent = heading;
    updateIcon(root.querySelector<HTMLElement>('.activity-state')!, activity.status === 'running' ? 'loading'
      : activity.status === 'failed' && !this.options.neutralActivities ? 'error'
        : activity.status === 'waiting' ? 'question' : activity.status === 'stopped' ? 'circle-slash' : undefined);
    if (root.open) { this.activityDetails(root, root.dataset.itemId!); }
  }

  private activityDetails(root: HTMLDetailsElement, key: string): void {
    const activity = this.activities.get(key);
    if (!activity) { return; }
    const body = root.querySelector<HTMLElement>('.activity-body')!;
    const scroll = body.scrollTop;
    if (activity.sections.length && !body.querySelector('section')) { body.replaceChildren(); }
    for (const [index, section] of activity.sections.entries()) {
      let content = body.children[index] as HTMLElement | undefined;
      if (!content || content.dataset.label !== section.label) {
        const replacement = document.createElement('section'); replacement.dataset.label = section.label;
        const header = document.createElement('header'); const label = document.createElement('span'); label.textContent = section.label;
        const pre = document.createElement('pre');
        const copy = iconButton('copy', t("Copy {0}", section.label), () => this.options.copy(pre.textContent ?? '', copy));
        header.append(label, copy); replacement.append(header, pre);
        if (content) { content.replaceWith(replacement); } else { body.append(replacement); }
        content = replacement;
      }
      content.className = `activity-section${section.error ? ' activity-error' : ''}`;
      const pre = content.querySelector('pre')!;
      const value = activityValueText(section.value);
      const text = section.error ? diagnosticText(value) : value;
      if (pre.textContent !== text) { pre.textContent = text; }
    }
    while (body.children.length > activity.sections.length) { body.lastElementChild!.remove(); }
    if (!activity.sections.length) { body.textContent = activity.status === 'running' ? t("Waiting for tool results...") : t("No additional details"); }
    body.scrollTop = scroll;
  }

  private timer(timer: TimerRecord): HTMLElement {
    const root = document.createElement('details'); root.className = 'output-detail timer-record';
    const summary = document.createElement('summary'); const title = document.createElement('span'); title.textContent = timer.title;
    const duration = document.createElement('span'); duration.className = 'timer-duration'; duration.textContent = `${((timer.durationMs ?? 0) / 1000).toFixed(1)}s`;
    if (timer.status === 'running') { duration.dataset.started = timer.startedAt; }
    summary.innerHTML = iconHtml(timer.status === 'running' ? 'loading' : timer.status === 'failed' ? 'error' : 'watch'); summary.append(title, duration); root.append(summary);
    const details = document.createElement('p'); details.className = 'timer-details';
    details.textContent = [t("Started: {0}", new Date(timer.startedAt).toLocaleString(locale())), timer.endedAt ? t("Ended: {0}", new Date(timer.endedAt).toLocaleString(locale())) : '', timer.message ?? ''].filter(Boolean).join('\n');
    root.append(details); return root;
  }

  private bindImage(image: HTMLImageElement): void {
    image.loading = 'lazy'; image.tabIndex = 0; image.classList.add('preview-image'); image.setAttribute('role', 'button');
    if (image.dataset.workflowImage || image.closest('.viewed-image-entry')) image.addEventListener('error', () => this.imageFallback(image), { once: true });
    const open = () => { if (image.src) this.options.image(image.src, image.alt); };
    image.addEventListener('click', open);
    image.addEventListener('keydown', event => { if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && !event.isComposing && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); open(); } });
  }

  private imageFallback(image: HTMLImageElement): void {
    const fallback = document.createElement('span'); fallback.className = 'image-unavailable';
    const path = image.dataset.workflowImage;
    const label = document.createElement('a'); label.textContent = image.alt || t('Image');
    if (path) label.dataset.workflowPath = path;
    fallback.title = [t('Unable to load image.'), path].filter(Boolean).join(' ');
    fallback.innerHTML = iconHtml('file-media'); fallback.append(label); image.replaceWith(fallback);
    if (path) bindOutputFileLinks(fallback, this.options);
  }

  private markdown(text: string, files: Attachment[]): HTMLDivElement {
    const root = document.createElement('div'); root.className = 'message-content'; root.innerHTML = markdownFor(root, text, files, true);
    if (this.options.displayText && /@[a-z][a-z0-9_-]*:/.test(text)) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode as Text;
        if (node.parentElement?.closest('pre,code,a,kbd,.katex,.math-source')) continue;
        const value = this.options.displayText(node.data);
        if (value !== node.data) node.data = value;
      }
    }
    bindOutputFileLinks(root, this.options);
    for (const image of root.querySelectorAll('img')) this.bindImage(image);
    for (const pre of Array.from(root.querySelectorAll('pre'))) {
      const block = document.createElement('div'); block.className = 'code-block';
      const toolbar = document.createElement('div'); toolbar.className = 'code-toolbar';
      const language = document.createElement('span'); language.textContent = pre.querySelector('code')?.className.replace('language-', '') || t("Code");
      const button = iconButton('copy', t("Copy code"), () => this.options.copy(pre.textContent || '', button));
      toolbar.append(language, button); pre.replaceWith(block); block.append(toolbar, pre);
    }
    return root;
  }

  private planCard(): HTMLElement {
    let text = '', streaming = false, follow = true;
    const card = document.createElement('section'); card.className = 'plan-card';
    const header = document.createElement('header');
    const label = document.createElement('span'); label.className = 'plan-caption';
    label.innerHTML = iconHtml('lightbulb'); label.append(t('Plan'));
    const expand = iconButton('screen-full', t('View full plan'), () => this.options.plan(text));
    expand.setAttribute('aria-haspopup', 'dialog');
    const copy = iconButton('copy', t('Copy plan'), () => this.options.copy(text, copy));
    header.append(label);
    const download = this.options.downloadPlan;
    if (download) header.append(iconButton('cloud-download', t('Download plan as Markdown'), () => download(text)));
    header.append(copy, expand);
    const preview = document.createElement('div'); preview.className = 'plan-preview';
    const article = document.createElement('article'); article.className = 'message-content plan-markdown';
    preview.append(article); card.append(header, preview);
    preview.addEventListener('scroll', () => {
      if (streaming) follow = preview.scrollHeight - preview.clientHeight - preview.scrollTop <= 24;
    });
    preview.addEventListener('click', event => {
      event.preventDefault();
      if (streaming || window.getSelection()?.isCollapsed === false) return;
      expand.focus({ preventScroll: true }); this.options.plan(text);
    });
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
      preview.classList.toggle('clipped', article.offsetHeight > preview.clientHeight);
      if (streaming && follow) preview.scrollTop = preview.scrollHeight;
    });
    observer?.observe(preview); observer?.observe(article);
    this.planCards.set(card, { observer, update(next, busy) {
      if (busy !== streaming) {
        streaming = busy; follow = true;
        card.setAttribute('aria-busy', String(streaming));
        for (const button of header.querySelectorAll('button')) button.disabled = streaming;
        if (!streaming) preview.scrollTop = 0;
      }
      if (text === next) return;
      text = next;
      article.innerHTML = markdownFor(article, text);
      // The preview opens the full document. Do not leave clipped links in the tab order.
      for (const image of article.querySelectorAll('img')) image.replaceWith(image.alt);
      for (const link of article.querySelectorAll('a')) link.removeAttribute('href');
      for (const summary of article.querySelectorAll('summary')) summary.tabIndex = -1;
    } });
    return card;
  }

  private processCard(): HTMLElement {
    let text = '', urlsSignature = '', iconName = '';
    const card = document.createElement('section'); card.className = 'process-log-card';
    const header = document.createElement('header'); header.className = 'process-log-header';
    const caption = document.createElement('span'); caption.className = 'process-log-caption';
    const icon = document.createElement('span'); icon.className = 'process-log-icon';
    const title = document.createElement('span'); title.className = 'process-log-title';
    const command = document.createElement('code'); command.className = 'process-log-command'; command.hidden = true;
    caption.append(icon, title, command);
    const statusLabel = document.createElement('span'); statusLabel.className = 'process-log-status';
    const copy = iconButton('copy', t('Copy logs'), () => this.options.copy(text, copy));
    header.append(caption, statusLabel, copy);
    const urlsRow = document.createElement('div'); urlsRow.className = 'process-log-urls'; urlsRow.hidden = true;
    const pre = document.createElement('pre'); pre.className = 'process-log-output';
    card.append(header, urlsRow, pre);
    this.processCards.set(card, {
      update: (item, runStatus) => {
        const meta = item.metadata ?? {};
        const rawStatus = typeof meta.status === 'string' ? meta.status : undefined;
        let effective = rawStatus ?? (runStatus === 'running' ? 'running' : 'success');
        if (effective === 'running' && runStatus && runStatus !== 'running') {
          effective = runStatus === 'failed' || runStatus === 'timed_out' ? 'failed'
            : runStatus === 'aborted' || runStatus === 'interrupted' ? 'stopped' : 'success';
        }
        card.dataset.status = effective;
        card.setAttribute('aria-busy', String(effective === 'running'));
        const nextIcon = effective === 'running' ? 'loading' : effective === 'failed' ? 'error' : effective === 'stopped' ? 'debug-stop' : 'pass';
        if (nextIcon !== iconName) {
          iconName = nextIcon;
          icon.innerHTML = iconHtml(nextIcon);
        }
        const nextTitle = item.title || t('Live logs');
        if (title.textContent !== nextTitle) title.textContent = nextTitle;
        const nextCommand = typeof meta.command === 'string' ? meta.command : '';
        command.hidden = !nextCommand || nextCommand === nextTitle;
        if (command.textContent !== nextCommand) command.textContent = command.title = nextCommand;
        const nextStatus = effective === 'running' ? t('Running') : effective === 'stopped' ? t('Stopped')
          : effective === 'failed' ? t('Failed') : t('Completed');
        if (statusLabel.textContent !== nextStatus) statusLabel.textContent = nextStatus;
        const nextText = stripAnsi(typeof item.content === 'string' ? item.content : JSON.stringify(item.content, null, 2) ?? '');
        if (nextText !== text) {
          text = nextText;
          pre.textContent = nextText || (effective === 'running' ? t('Running...') : t('No logs'));
          pre.classList.toggle('is-empty', !nextText);
        }
        const metaUrls = Array.isArray(meta.urls) ? meta.urls.filter((entry): entry is string => typeof entry === 'string' && /^https?:\/\//i.test(entry)) : [];
        const urls = metaUrls.length ? metaUrls : extractLocalUrls(nextText);
        const nextUrlsSignature = JSON.stringify(urls);
        if (nextUrlsSignature !== urlsSignature) {
          urlsSignature = nextUrlsSignature;
          urlsRow.hidden = urls.length === 0;
          urlsRow.replaceChildren(...urls.map(url => {
            const link = document.createElement('button');
            link.type = 'button';
            link.className = 'process-log-url';
            link.title = t('Open {0}', url);
            link.innerHTML = `${iconHtml('globe')}<span>${escapeHtml(url)}</span>`;
            link.onclick = () => this.options.browser?.(url);
            return link;
          }));
        }
      },
    });
    return card;
  }

  private item(item: OutputItem, files: Attachment[]): HTMLElement {
    if (item.metadata?.kind === 'bot-artifact') {
      if (this.options.artifact) return this.options.artifact(item);
      const hidden = document.createElement('div'); hidden.hidden = true; return hidden;
    }
    const record = activityRecord(item);
    if (record) return renderActivityRecord(record, files, this.options);
    if (ringOutputContent(item)) {
      const display = new RingOutput(item); this.displays.set(display.root, display); return display.root;
    }
    const text = typeof item.content === 'string' ? item.content : JSON.stringify(item.content, null, 2) ?? '';
    if (!item.collapsed && ['markdown', 'text', undefined].includes(item.contentType)) {
      if (item.contentType === 'text') {
        const root = document.createElement('div'); root.className = 'message-content plain-output'; root.textContent = this.options.displayText?.(text) ?? text;
        bindOutputFileLinks(root, this.options); return root;
      }
      return this.markdown(text, files);
    }
    const root = document.createElement('details'); root.className = 'output-detail'; root.open = !item.collapsed;
    const content = item.content && typeof item.content === 'object' ? item.content as { tool?: string; status?: string; src?: string; name?: string } : undefined;
    const status = String(content?.status ?? item.metadata?.status ?? '');
    const summary = document.createElement('summary'); summary.innerHTML = `${iconHtml(status === 'running' ? 'loading' : status === 'failed' ? 'error' : status === 'success' ? 'check' : 'chevron-right')}<span>${escapeHtml(content?.tool ?? item.title ?? t("Details"))}</span>`;
    root.append(summary);
    if (['audio', 'video'].includes(item.contentType ?? '') && typeof content?.src === 'string') {
      const src = mediaUrl(content.src, item.contentType === 'audio' ? 'audio' : 'video', files, location.href);
      if (src) {
        const media = document.createElement(item.contentType === 'audio' ? 'audio' : 'video'); media.controls = true; media.preload = 'metadata'; media.src = src;
        const label = document.createElement('p'); label.textContent = content.name ?? item.title ?? ''; root.append(media, label); return root;
      }
    }
    if (item.contentType === 'markdown') { root.append(this.markdown(text, files)); }
    else { const pre = document.createElement('pre'); pre.textContent = text; root.append(pre); }
    return root;
  }

  private answer(answer: ResolvedInput, submitting: boolean): HTMLElement {
    const root = document.createElement('div'); root.className = 'resolved-inputs'; root.dataset.requestId = answer.requestId;
    if (answer.resultCard && !submitting) { root.append(renderResultCard(answer.resultCard)); return root; }
    const entry = document.createElement('div'); entry.className = 'resolved-input';
    for (const field of answer.request?.params ?? []) {
      const value = answer.values[field.name]; if (value === undefined || value === '' || value === null || Array.isArray(value) && !value.length) { continue; }
      const label = document.createElement('strong'); label.textContent = field.label || field.name;
      const text = document.createElement('p');
      text.textContent = (Array.isArray(value) ? value : [value]).map((entry) => {
        if (entry && typeof entry === 'object') { return field.type === 'file' && 'name' in entry ? String(entry.name) : JSON.stringify(entry); }
        return field.options?.find((option) => option.value === String(entry))?.label ?? (typeof entry === 'boolean' ? entry ? t("Yes") : t("No") : String(entry));
      }).join(', ');
      entry.append(label, text);
    }
    if (submitting) { const status = document.createElement('span'); status.className = 'pending'; status.innerHTML = `${iconHtml('loading')}<span>${t("Submitting...")}</span>`; entry.append(status); }
    root.append(entry); return root;
  }

  private card(card: ResourceCard, item?: OutputItem): HTMLElement {
    const root = document.createElement('section'); root.className = 'resource-card'; root.dataset.cardId = card.id;
    const row = document.createElement('div'); row.className = 'resource-card-row';
    const button = document.createElement('button'); button.className = 'resource-target'; button.title = t('Open resource');
    const src = resourceIconSource(card, this.options.project?.());
    const icon = src ? '' : iconHtml(card.kind === 'browser' ? 'globe' : card.kind === 'file' ? 'file' : 'folder');
    button.innerHTML = `${icon}<span class="resource-title">${escapeHtml(card.title)}</span>`;
    if (src) setEntryIcon(button, src);
    const kanban = card.kind === 'kanban';
    if (kanban) {
      row.classList.add('kanban-card-row');
      const source = document.createElement('span'); source.className = 'resource-source';
      source.textContent = card.target.source === 'server' ? t('Server') : t('Local');
      button.querySelector<HTMLElement>('.resource-title')!.title = card.title;
      button.append(source);
    }
    if (card.entryLink && this.options.entryLinks === false) {
      button.disabled = true; button.title = t('The resource project is unavailable.');
      row.append(button); root.append(row); return root;
    }
    if (card.entryLink) {
      row.append(button);
      const view = new InlineEntry(root,row,card,(action,id,bridge)=>this.options.resource(card,action,id,bridge));
      button.addEventListener('click', () => view.open('open'));
      this.entries.set(root,view); view.setConnected(this.connected);
      return root;
    }
    button.addEventListener('click', () => this.options.resource(card, 'open'));
    if (card.kind === 'run' || card.kind === 'bot') {
      const open = iconButton('link-external',t('Open resource'),() => this.options.resource(card,'open'));
      open.dataset.action = `open-${card.kind}`; row.append(button,open); root.append(row); return root;
    }
    const preview = document.createElement('div'); preview.className = 'resource-inline'; preview.hidden = true;
    const loadInline = () => {
      if (refresh) { refresh.disabled = true; updateIcon(refresh, 'loading'); }
      const requestId = crypto.randomUUID(); root.dataset.requestId = requestId; preview.textContent = t('Loading...'); preview.setAttribute('role', 'status');
      if (this.connected) this.options.resource(card, 'inline', requestId);
    };
    this.inlineLoaders.set(root, loadInline);
    const refresh = kanban ? iconButton('refresh', t('Refresh'), loadInline) : undefined;
    const toggle = iconButton('eye', t('Show in conversation'), () => {
      preview.hidden = !preview.hidden; toggle.setAttribute('aria-expanded', String(!preview.hidden));
      toggle.title = toggle.ariaLabel = preview.hidden ? t('Show in conversation') : t('Hide preview');
      if (refresh) { refresh.hidden = preview.hidden; }
      if (preview.hidden) { preview.replaceChildren(); delete root.dataset.requestId; return; }
      loadInline();
    });
    toggle.setAttribute('aria-expanded', 'false'); toggle.dataset.action = 'inline';
    const separate = iconButton('open-preview', t('Open beside'), () => this.options.resource(card, 'window'));
    separate.dataset.action = 'window'; row.append(button);
    if (refresh) { refresh.hidden = true; refresh.dataset.action = 'refresh'; row.append(refresh); }
    row.append(toggle, separate); root.append(row, preview);
    if (!card.entryLink && (card.kind === 'project' || card.kind === 'kanban')) { row.append(iconButton('folder-opened', t('Open project'), () => this.options.resource(card, 'project'))); }
    if (item && !card.entryLink) {
      const details = document.createElement('div'); details.className = 'resource-call-details'; details.hidden = true;
      const data = document.createElement('pre'); data.textContent = JSON.stringify(item.content, null, 2); details.append(data);
      const inspect = iconButton('info', t('Tool call details'), () => { details.hidden = !details.hidden; inspect.setAttribute('aria-expanded', String(!details.hidden)); });
      inspect.setAttribute('aria-expanded', 'false'); row.append(inspect); root.append(details);
    }
    if (card.preview && ['project', 'kanban', 'browser'].includes(card.kind)) { queueMicrotask(() => { if (root.isConnected) { toggle.click(); } }); }
    return root;
  }
}
