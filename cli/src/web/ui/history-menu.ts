import { historyItemPinned, type HistoryPin } from '../history-pins';
import { t } from '../localization';
import { escapeHtml, iconButton, iconHtml, updateIcon } from './ui';

export function historyMenuItems(labels: { export: string; delete: string }): string {
  const item = (action: string, icon: string, label: string) =>
    `<button type="button" class="session-action" data-action="${action}" role="menuitem" tabindex="-1">${iconHtml(icon)}<span>${escapeHtml(label)}</span></button>`;
  return `${item('rename', 'edit', t('Rename'))}
    ${item('pin', 'pin', t('Pin to top'))}
    ${item('export', 'export', labels.export)}
    <div class="session-menu-separator" role="separator"></div>
    ${item('delete', 'trash', labels.delete)}`;
}

function renderHistoryTitle(label: HTMLElement, item: HistoryPin & { title: string }): void {
  if (!historyItemPinned(item)) {
    if (label.firstElementChild || label.textContent !== item.title) label.textContent = item.title;
    return;
  }
  if (!label.firstElementChild) {
    const pin = document.createElement('span');
    pin.className = 'history-pin';
    pin.title = t('Pinned');
    pin.setAttribute('role', 'img');
    pin.setAttribute('aria-label', pin.title);
    pin.innerHTML = iconHtml('pinned');
    label.replaceChildren(pin, document.createTextNode(item.title));
  } else if (label.lastChild!.nodeValue !== item.title) {
    label.lastChild!.nodeValue = item.title;
  }
}

export function placeHistoryRow(list: HTMLElement, button: HTMLButtonElement, index: number): void {
  const row = button.parentElement!;
  const current = list.children[index] ?? null;
  if (current === row) return;
  const focused = document.activeElement;
  const restoreFocus = focused && row.contains(focused);
  list.insertBefore(row, current);
  if (restoreFocus && focused instanceof HTMLElement && document.activeElement !== focused) focused.focus({ preventScroll: true });
}

function pinPresentation(pinned: boolean): { icon: string; label: string } {
  return pinned ? { icon: 'pinned', label: t('Unpin') } : { icon: 'pin', label: t('Pin to top') };
}

export class HistoryMenu<Row extends HistoryPin & { title: string }> {
  private id?: string;
  private trigger?: HTMLButtonElement;
  private readonly parent: HTMLElement;
  private readonly actions: HTMLButtonElement[];
  private readonly shortcuts = new WeakMap<HTMLButtonElement, HTMLButtonElement>();

  constructor(readonly element: HTMLElement, private readonly find: (id: string) => Row | undefined,
    private readonly activate: (action: string, id: string, row: Row) => void, private readonly visible = (_action: string, _row: Row) => true,
    private readonly disabledReason: (action: string, row: Row) => string | undefined = () => undefined) {
    this.parent = element.parentElement!;
    this.actions = Array.from(element.querySelectorAll<HTMLButtonElement>('button[data-action]'));
    for (const button of this.actions) {
      button.addEventListener('click', () => {
        const id = this.id;
        this.close(true);
        const item = id && this.find(id);
        if (id && item && !button.hidden && !button.disabled) this.activate(button.dataset.action!, id, item);
      });
    }
    element.addEventListener('keydown', event => this.keydown(event));
    const dismissOutside = (event: Event) => {
      if (this.trigger && !element.contains(event.target as Node)) this.close();
    };
    document.addEventListener('pointerdown', dismissOutside);
    document.addEventListener('focusin', dismissOutside);
    window.addEventListener('blur', () => this.close());
    window.addEventListener('resize', () => this.close());
    window.addEventListener('scroll', event => {
      if (this.trigger && event.target instanceof Node && event.target.contains(this.trigger)) this.close();
    }, true);
  }

  get open(): boolean { return this.element.matches(':popover-open'); }

  bind(button: HTMLButtonElement, id: string): void {
    const row = document.createElement('div');
    row.className = 'history-row';
    const shortcut = iconButton('pin', t('Pin to top'), () => {
      const item = this.find(id);
      if (item && this.visible('pin', item)) this.activate('pin', id, item);
    });
    shortcut.classList.add('history-pin-action');
    row.append(button, shortcut);
    this.shortcuts.set(button, shortcut);
    button.setAttribute('aria-haspopup', 'menu');
    button.setAttribute('aria-controls', this.element.id);
    button.setAttribute('aria-expanded', 'false');
    row.addEventListener('contextmenu', event => {
      event.preventDefault();
      this.show(id, button, event);
    });
    row.addEventListener('keydown', event => {
      if (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10') {
        event.preventDefault();
        this.show(id, button);
      }
    });
  }

  renderRow(button: HTMLButtonElement, label: HTMLElement, item: Row): void {
    renderHistoryTitle(label, item);
    const shortcut = this.shortcuts.get(button)!;
    shortcut.hidden = !this.visible('pin', item);
    const pin = pinPresentation(historyItemPinned(item));
    if (shortcut.title !== pin.label) {
      updateIcon(shortcut, pin.icon);
      shortcut.title = pin.label;
      shortcut.setAttribute('aria-label', pin.label);
    }
  }

  refresh(): void {
    if (!this.id) return;
    const item = this.find(this.id);
    if (!item || !this.trigger?.isConnected || !this.trigger.getClientRects().length) { this.close(); return; }
    const pinned = historyItemPinned(item);
    for (const button of this.actions) {
      const action = button.dataset.action!;
      button.hidden = !this.visible(action, item);
      const disabledReason = this.disabledReason(action, item);
      button.disabled = !!disabledReason;
      button.title = disabledReason ?? '';
      if (action === 'pin' && button.dataset.pinned !== String(pinned)) {
        button.dataset.pinned = String(pinned);
        const pin = pinPresentation(pinned);
        button.innerHTML = `${iconHtml(pin.icon)}<span>${pin.label}</span>`;
      }
    }
    const separator = this.element.querySelector<HTMLElement>('.session-menu-separator');
    if (separator) separator.hidden = !this.actions.some(button => button.dataset.action === 'delete' && !button.hidden);
  }

  close(restoreFocus = false): void {
    const trigger = this.trigger;
    this.id = undefined;
    this.trigger = undefined;
    trigger?.setAttribute('aria-expanded', 'false');
    trigger?.classList.remove('context-active');
    if (this.open) this.element.hidePopover();
    if (restoreFocus && trigger?.isConnected) trigger.focus({ preventScroll: true });
  }

  private show(id: string, trigger: HTMLButtonElement, pointer?: MouseEvent): void {
    this.close();
    this.id = id;
    this.trigger = trigger;
    // Keep the action menu inside a history popover or modal so it stays interactive.
    (trigger.closest('dialog, [popover]') ?? this.parent).append(this.element);
    this.refresh();
    if (!this.trigger) return;
    trigger.setAttribute('aria-expanded', 'true');
    trigger.classList.add('context-active');
    this.element.showPopover();
    const anchor = trigger.getBoundingClientRect();
    const x = pointer && (pointer.clientX || pointer.clientY) ? pointer.clientX : anchor.left;
    const y = pointer && (pointer.clientX || pointer.clientY) ? pointer.clientY : anchor.bottom;
    const margin = 8;
    const { offsetWidth: width, offsetHeight: height, style } = this.element;
    style.left = `${Math.max(margin, Math.min(x + width + margin <= innerWidth ? x : x - width, innerWidth - width - margin))}px`;
    style.top = `${Math.max(margin, Math.min(y + height + margin <= innerHeight ? y : y - height, innerHeight - height - margin))}px`;
    this.element.scrollTop = 0;
    this.focus(this.availableActions()[0]);
  }

  private availableActions(): HTMLButtonElement[] {
    return this.actions.filter(button => !button.hidden && !button.disabled);
  }

  private focus(target?: HTMLButtonElement): void {
    this.actions.forEach(button => { button.tabIndex = button === target ? 0 : -1; });
    target?.focus({ preventScroll: true });
  }

  private keydown(event: KeyboardEvent): void {
    if (!this.open) return;
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); }
      this.close(true);
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const actions = this.availableActions();
    if (!actions.length) return;
    const index = actions.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'Home') this.focus(actions[0]);
    else if (event.key === 'End') this.focus(actions.at(-1));
    else this.focus(actions[(index + (event.key === 'ArrowDown' ? 1 : -1) + actions.length) % actions.length]);
  }
}
