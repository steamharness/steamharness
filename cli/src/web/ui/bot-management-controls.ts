import { t } from '../localization';
import { iconButton, iconHtml } from './ui';

/** The current page changes only after its request succeeds. Cursors belong to one filter/scope. */
export class BotListPager {
  readonly element = document.createElement('nav');
  private readonly previous: HTMLButtonElement;
  private readonly next: HTMLButtonElement;
  private readonly label = document.createElement('span');
  private cursors: (number | undefined)[] = [undefined];
  index = 0;

  constructor(select: (index: number) => void) {
    this.previous = iconButton('chevron-left', t('Previous page'), () => select(this.index - 1));
    this.next = iconButton('chevron-right', t('Next page'), () => select(this.index + 1));
    this.element.className = 'bot-list-pager'; this.element.ariaLabel = t('Pagination');
    this.label.setAttribute('aria-live', 'polite');
    this.element.append(this.previous, this.label, this.next); this.reset();
  }
  reset() { this.cursors = [undefined]; this.show(0); }
  cursor(index: number) { return this.cursors[index]; }
  show(index: number, next?: number, totalPages?: number) {
    this.index = index;
    this.cursors.length = index + 1;
    if (next !== undefined) this.cursors.push(next);
    this.label.textContent = totalPages === undefined ? t('Page {0}', index + 1) : t('Page {0} of {1}', index + 1, totalPages);
    this.element.hidden = !index && next === undefined;
    this.previous.disabled = !index; this.next.disabled = next === undefined;
  }
}

export type BotRowAction = { label: string; icon: string; run(): void; danger?: boolean; available?(): boolean };

/** Keep the menu inside its row so removing or replacing a page also dismisses it. */
export function botRowMenu(row: HTMLElement, name: string, actions: BotRowAction[]) {
  const label = t('Actions for {0}', name);
  const menu = document.createElement('div'); menu.className = 'session-menu'; menu.popover = 'auto'; menu.role = 'menu'; menu.ariaLabel = label;
  const trigger = iconButton('more', label, () => { if (trigger.ariaExpanded === 'true') close(); else open(); });
  trigger.setAttribute('aria-haspopup', 'menu'); trigger.ariaExpanded = 'false';
  const close = () => { menu.hidePopover(); trigger.focus({ preventScroll: true }); };
  const items = actions.map(action => {
    const item = document.createElement('button'); item.type = 'button'; item.tabIndex = -1; item.role = 'menuitem'; item.className = 'session-action';
    if (action.danger) item.dataset.action = 'delete';
    item.innerHTML = iconHtml(action.icon); item.append(action.label);
    item.onclick = () => { close(); if (!trigger.disabled && !trigger.hidden && action.available?.() !== false) action.run(); };
    return item;
  });
  function open(point?: MouseEvent) {
    if (trigger.disabled || trigger.hidden) return;
    items.forEach((item, index) => { item.hidden = actions[index].available?.() === false; });
    const first = items.find(item => !item.hidden);
    if (!first) return;
    menu.showPopover();
    const rect = trigger.getBoundingClientRect();
    menu.style.left = `${Math.max(4, Math.min(point?.clientX ?? rect.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 4))}px`;
    menu.style.top = `${Math.max(4, Math.min(point?.clientY ?? rect.bottom, innerHeight - menu.offsetHeight - 4))}px`;
    first.focus();
  }
  menu.addEventListener('beforetoggle', event => { trigger.ariaExpanded = String((event as ToggleEvent).newState === 'open'); });
  menu.addEventListener('keydown', event => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const visible = items.filter(item => !item.hidden);
    const index = visible.indexOf(document.activeElement as HTMLButtonElement);
    if (!event.shiftKey && ['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
      event.preventDefault(); visible[event.key === 'Home' ? 0 : event.key === 'End' ? visible.length - 1 : (index + (event.key === 'ArrowUp' ? -1 : 1) + visible.length) % visible.length].focus();
    } else if (event.key === 'Escape' && !event.shiftKey || event.key === 'Tab') { event.preventDefault(); event.stopPropagation(); close(); }
  });
  row.addEventListener('contextmenu', event => { event.preventDefault(); event.stopPropagation(); open(event.button === 2 ? event : undefined); });
  row.addEventListener('keydown', event => {
    if (!event.ctrlKey && !event.metaKey && !event.altKey && (event.key === 'ContextMenu' && !event.shiftKey || event.shiftKey && event.key === 'F10')) { event.preventDefault(); event.stopPropagation(); open(); }
  });
  menu.append(...items); row.append(menu);
  return trigger;
}

export function botEditorHeading(title: string, back: () => void) {
  const header = document.createElement('div'); header.className = 'bot-editor-heading';
  const link = iconButton('arrow-left', t('Back to list'), back); link.append(t('Back to list'));
  const heading = document.createElement('h3'); heading.textContent = title;
  header.append(link, heading); return header;
}

export function finishBotForm(form: HTMLFormElement, cancel: () => void) {
  const fields = document.createElement('div'); fields.className = 'bot-editor-fields';
  fields.append(...form.children);
  const footer = document.createElement('footer'); footer.className = 'bot-editor-footer';
  const back = document.createElement('button'); back.type = 'button'; back.className = 'prompt-button'; back.textContent = t('Cancel'); back.onclick = cancel;
  const save = document.createElement('button'); save.type = 'submit'; save.className = 'prompt-button primary'; save.textContent = t('Save');
  footer.append(back, save); form.append(fields, footer);
}
