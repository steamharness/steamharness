import { historyItemPinned, type HistoryPin } from '../history-pins';
import { t } from '../localization';
import type { AccountState } from '../workflow-auth-client';
import type { Project } from '../workflow-types';
import { HistoryMenu, placeHistoryRow, translateHistory } from './history-menu';
import { historyLimitFor, historyPager, historyPageSize } from './history-row';
import { iconButton } from './ui';

const conversationBatchSize = 30;

type RecordItem = HistoryPin & { id: string; title: string };
interface Options<Row extends RecordItem> {
  kind: 'bot' | 'workflow';
  action: (action: string, id: string, item: Row) => void;
  select: (id: string) => void;
  status: (item: Row) => string | undefined;
  protectedReason: (item: Row) => string | undefined;
  readOnly?: (item: Row) => boolean;
  embedded?: boolean;
  extra?: (button: HTMLButtonElement, item: Row) => void;
  refresh: () => void;
}

// Browser-local visibility only. Project data and the Studio account archive remain host-owned.
export class HistoryList<Row extends RecordItem> {
  readonly menu: HistoryMenu<Row>;
  private scope = '';
  private archived = new Set<string>();
  private limit = historyPageSize;
  private readonly conversationObserver?: IntersectionObserver;
  private observedRow: Element | null = null;
  private readonly toggle: HTMLButtonElement;
  private records = new Map<string, Row>();

  constructor(private readonly options: Options<Row>) {
    const bot = options.kind === 'bot';
    if (bot && typeof IntersectionObserver !== 'undefined') {
      // Watching each new last row also fills tall sidebars without a scroll event.
      this.conversationObserver = new IntersectionObserver(entries => {
        if (!entries.some(entry => entry.target === this.observedRow && entry.isIntersecting)) return;
        this.limit += conversationBatchSize;
        options.refresh();
      }, { root: document.getElementById('chats'), rootMargin: '0px 0px 80px' });
    }
    this.toggle = iconButton('archive', t('Archived records'), () => {
      this.menu.close();
      this.toggle.setAttribute('aria-pressed', String(!this.showArchived));
      options.refresh();
    });
    this.toggle.classList.add('history-archive-toggle');
    this.toggle.setAttribute('aria-pressed', 'false');
    this.toggle.hidden = !!options.embedded;
    document.getElementById('close-history')!.before(this.toggle);
    this.menu = new HistoryMenu<Row>(document.getElementById(bot ? 'session-menu' : 'run-menu')!,
      id => this.records.get(id), (action, id, item) => {
        if (action !== 'archive' && action !== 'restore') return options.action(action, id, item);
        if (action === 'archive') this.archived.add(id);
        else this.archived.delete(id);
        this.saveArchive();
        options.refresh();
      }, (action, item) => {
        if (options.readOnly?.(item)) return action === 'export';
        if (options.embedded) return ['rename', 'pin', 'delete'].includes(action);
        if (this.archived.has(item.id)) return ['restore', 'export', 'delete'].includes(action);
        return action !== 'restore' && action !== 'delete';
      }, (action, item) => action === 'archive' || action === 'delete' ? options.protectedReason(item) : undefined);
  }

  get showArchived(): boolean { return this.toggle.getAttribute('aria-pressed') === 'true'; }

  private saveArchive(): void {
    try {
      if (this.archived.size) localStorage.setItem(this.scope, JSON.stringify([...this.archived]));
      else localStorage.removeItem(this.scope);
    } catch { /* Storage is optional in sandboxed frames. */ }
  }

  update(project: Project, account: AccountState | undefined, records: Row[]): void {
    const scope = 'steamharness-web:archive:' + JSON.stringify([account?.serverUrl, account?.user?.userId, project.id, project.uri, project.entryId, this.options.kind]);
    if (this.scope !== scope) {
      this.menu.close();
      this.scope = scope;
      this.archived.clear();
      this.limit = historyPageSize;
      this.toggle.setAttribute('aria-pressed', 'false');
      if (!this.options.embedded) {
        try {
          const saved: unknown = JSON.parse(localStorage.getItem(scope) ?? '[]');
          if (Array.isArray(saved)) this.archived = new Set(saved.filter(id => typeof id === 'string'));
        } catch { /* A missing or invalid index never hides project data. */ }
      }
    }
    this.records = new Map(records.map(item => [item.id, item]));
    // A pending approval or a resumed task must be reachable even after an earlier archive.
    let restored = false;
    for (const item of records) {
      if (this.archived.has(item.id) && (this.options.protectedReason(item) || this.options.readOnly?.(item))) {
        this.archived.delete(item.id);
        restored = true;
      }
    }
    if (restored) this.saveArchive();
  }

  visible(records: Row[], search = false): Row[] {
    return records.filter(item => this.archived.has(item.id) === (search && this.showArchived));
  }

  sidebar(root: HTMLElement, records: Row[], active: string | undefined, reveal: boolean, more?: () => void): void {
    const pinned = records.filter(historyItemPinned);
    const regular = records.filter(item => !historyItemPinned(item));
    if (this.options.kind === 'bot') {
      this.limit = Math.max(conversationBatchSize, this.limit, regular.findIndex(item => item.id === active) + 1);
      const hasMore = this.conversationObserver && regular.length > this.limit;
      this.render(root, hasMore ? [...pinned, ...regular.slice(0, this.limit)] : records, active);
      const last = hasMore ? root.lastElementChild : null;
      if (last !== this.observedRow) {
        this.conversationObserver?.disconnect();
        this.observedRow = last;
        if (last) this.conversationObserver?.observe(last);
      }
      return;
    }
    if (reveal) this.limit = historyLimitFor(regular.findIndex(item => item.id === active), this.limit);
    const visible = [...pinned, ...regular.slice(0, this.limit)];
    this.render(root, visible, active);
    const holder = document.getElementById('history-paging')!;
    const focused = holder.contains(document.activeElement);
    const pager = historyPager(historyPageSize, this.limit, regular.length + (more ? 1 : 0), translateHistory, limit => {
      this.limit = limit;
      this.options.refresh();
      holder.querySelector('button')?.focus({ preventScroll: true });
      holder.querySelector('button')?.scrollIntoView?.({ block: 'nearest' });
    });
    holder.replaceChildren(...(pager ? [pager] : []));
    if (focused) holder.querySelector('button')?.focus({ preventScroll: true });
    if (more && regular.length < this.limit) more();
  }

  render(root: HTMLElement, entries: Row[], active: string | undefined): void {
    const key = this.options.kind === 'bot' ? 'sessionId' : 'runId';
    const existing = new Map(Array.from(root.querySelectorAll<HTMLButtonElement>('.session'), button => [button.dataset[key]!, button]));
    for (const [index, entry] of entries.entries()) {
      let button = existing.get(entry.id);
      if (!button) {
        button = document.createElement('button');
        button.type = 'button';
        button.dataset[key] = entry.id;
        button.className = 'session';
        const label = document.createElement('span');
        label.className = 'session-title';
        button.append(label);
        const id = entry.id;
        button.onclick = () => this.options.select(id);
        this.menu.bind(button, id);
      }
      existing.delete(entry.id);
      button.classList.toggle('active', entry.id === active);
      button.setAttribute('aria-current', String(entry.id === active));
      this.menu.renderRow(button, entry, this.options.status(entry));
      this.options.extra?.(button, entry);
      placeHistoryRow(root, button, index);
    }
    for (const button of existing.values()) button.parentElement!.remove();
    if (root.id === 'search-results' || root.id === 'all-session-list') {
      const empty = document.getElementById('history-empty')!;
      empty.hidden = entries.length > 0;
      empty.textContent = this.showArchived ? t('No matching archived records') :
        this.options.kind === 'bot' ? t('No matching conversations') : t('No runs');
    }
    this.menu.refresh();
  }
}
