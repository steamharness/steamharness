import { t } from '../localization';

// Keep the original Markdown and resolved file destinations out of model-controlled HTML.
export const markdownSources = new WeakMap<HTMLElement, string>();
export const markdownPaths = new WeakMap<HTMLAnchorElement, string>();

const labels = {
  open: () => t('Open'),
  openLink: () => t('Open Link'),
  copy: () => t('Copy'),
  copyLink: () => t('Copy Link Address'),
  copyLinkText: () => t('Copy Link Text'),
  copyPath: () => t('Copy Path'),
  copyCode: () => t('Copy code'),
  copyFormula: () => t('Copy LaTeX'),
  copyMarkdown: () => t('Copy Markdown'),
  selectAll: () => t('Select All'),
};
type Action = keyof typeof labels;
type Actions = Map<Action, () => void>;
export interface MarkdownMenuRequest { requestId: string; actions: Action[]; x: number; y: number }

function actionsFor(root: HTMLElement, target: Element, copy: (text: string) => void): Actions {
  const actions: Actions = new Map();
  const selection = window.getSelection();
  const text = selection && !selection.isCollapsed && selection.rangeCount && selection.getRangeAt(0).intersectsNode(target)
    ? selection.toString() : '';
  const link = target.closest<HTMLAnchorElement>('a');
  if (link) {
    const path = markdownPaths.get(link), href = link.getAttribute('href');
    if (path || link.dataset.workflowFile) {
      if (href) actions.set('open', () => link.click());
      if (path) actions.set('copyPath', () => copy(path));
    } else if (href && (/^https?:\/\//i.test(href) || href.startsWith('#'))) {
      actions.set('openLink', () => link.click());
      actions.set('copyLink', () => copy(href));
    }
    const label = link.innerText ?? link.textContent;
    if (label && actions.size) actions.set('copyLinkText', () => copy(label));
  }
  const image = target.closest<HTMLImageElement>('img');
  if (image && !link) {
    if (image.classList.contains('preview-image') && image.src) actions.set('open', () => image.click());
    const path = image.dataset.workflowImage;
    const src = image.getAttribute('src');
    if (path) actions.set('copyPath', () => copy(path));
    else if (src && /^https?:\/\//i.test(src)) actions.set('copyLink', () => copy(src));
  }
  if (text) actions.set('copy', () => copy(text));
  const code = (target.closest('pre,code') ?? target.closest('.code-block')?.querySelector('pre'))?.textContent;
  if (code) actions.set('copyCode', () => copy(code));
  const formula = target.closest('.katex')?.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
  if (formula) actions.set('copyFormula', () => copy(formula));
  const source = markdownSources.get(root);
  if (source) actions.set('copyMarkdown', () => copy(source));
  else if (!text && !actions.size && root.textContent) actions.set('copy', () => copy(root.innerText ?? root.textContent ?? ''));
  actions.set('selectAll', () => {
    const range = document.createRange();
    range.selectNodeContents(root);
    const current = window.getSelection();
    current?.removeAllRanges();
    current?.addRange(range);
  });
  return actions;
}

/** The host chooses an action by ID. It never supplies a URL, path or text to copy. */
export class MarkdownContextMenu {
  private pending?: { requestId: string; target: Element; root: HTMLElement; actions: Actions };
  private popup?: HTMLElement;

  constructor(private readonly copy: (text: string) => void) {}

  open(event: MouseEvent, native?: (request: MarkdownMenuRequest) => void): boolean {
    this.close();
    const target = event.target;
    if (event.defaultPrevented || !(target instanceof Element) || target.closest('button,input,textarea,[contenteditable=true]')) return false;
    const root = target.closest<HTMLElement>('.message-content');
    if (!root) return false;
    const actions = actionsFor(root, target, this.copy);
    const requestId = crypto.randomUUID();
    this.pending = { requestId, target, root, actions };
    event.preventDefault();
    const request = { requestId, actions: [...actions.keys()], x: event.clientX, y: event.clientY };
    if (native) native(request);
    else this.show(request, root);
    return true;
  }

  run(requestId: string, action: string): void {
    const pending = this.pending;
    if (!pending || pending.requestId !== requestId) return;
    const execute = pending.actions.get(action as Action);
    if (!execute) return;
    this.close();
    if (pending.root.isConnected && pending.root.contains(pending.target) && !pending.root.closest('[hidden],dialog:not([open])')) execute();
  }

  close(): void {
    this.pending = undefined;
    this.popup?.remove();
    this.popup = undefined;
  }

  private show({ requestId, actions, x, y }: MarkdownMenuRequest, root: HTMLElement): void {
    const popup = document.createElement('div');
    this.popup = popup;
    popup.className = 'markdown-context-menu';
    popup.role = 'menu';
    popup.ariaLabel = t('Markdown actions');
    popup.popover = 'auto';
    const items = actions.map(action => {
      if (popup.childElementCount && (action === 'selectAll' || action === 'copyLink' || action === 'copyPath' && actions.includes('open'))) {
        const separator = document.createElement('div'); separator.role = 'separator'; popup.append(separator);
      }
      const item = document.createElement('button');
      item.type = 'button'; item.role = 'menuitem'; item.tabIndex = -1; item.dataset.action = action;
      item.textContent = labels[action]();
      item.onclick = () => this.run(requestId, action);
      popup.append(item);
      return item;
    });
    popup.addEventListener('keydown', event => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === 'Escape' && !event.shiftKey || event.key === 'Tab') this.close();
      else if (event.shiftKey) return;
      else if (event.key === 'Home') items[0].focus();
      else if (event.key === 'End') items.at(-1)!.focus();
      else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        items[(index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length].focus();
      } else return;
      event.preventDefault(); event.stopPropagation();
    });
    popup.addEventListener('beforetoggle', event => {
      if ((event as ToggleEvent).newState === 'closed' && this.popup === popup) this.close();
    });
    const dialog = root.closest('dialog[open]');
    (dialog ?? document.body).append(popup);
    popup.showPopover();
    popup.style.left = `${Math.max(4, Math.min(x, innerWidth - popup.offsetWidth - 4))}px`;
    popup.style.top = `${Math.max(4, Math.min(y, innerHeight - popup.offsetHeight - 4))}px`;
    items[0].focus({ preventScroll: true });
  }
}
