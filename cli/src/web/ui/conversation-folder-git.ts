import type { GitFolderStatus } from '../bot-git-types';
import { t } from '../localization';
import { iconHtml } from './ui';

/** Only read rows visible in the open folder menu. A result must never rebuild
 * the list or change the active option, scroll position or keyboard focus. */
export class FolderGitBadges {
  private scope?: string;
  private readonly cache = new Map<string, GitFolderStatus | undefined>();
  private readonly rows = new Map<string, HTMLButtonElement>();
  private request?: { id: string; folders: string[] };
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly list: HTMLElement, private readonly post: (message: Record<string, unknown>) => void) {
    list.addEventListener('scroll', () => this.schedule(), { passive: true });
    window.addEventListener('resize', () => this.schedule());
    window.addEventListener('pagehide', () => this.close());
  }

  close() {
    clearTimeout(this.timer);
    this.scope = this.request = undefined;
    this.cache.clear();
    this.rows.clear();
  }

  show(scope: string, options: readonly { id: string }[]) {
    if (this.scope !== scope) this.close();
    this.scope = scope;
    this.rows.clear();
    for (const [i, option] of options.entries()) {
      const row = this.list.children[i] as HTMLButtonElement;
      this.rows.set(option.id, row);
      const status = this.cache.get(option.id);
      if (status) this.paint(row, status);
    }
    this.schedule();
  }

  private schedule() {
    if (!this.scope || this.request) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (!this.scope || this.request || this.list.closest('[hidden]')) return;
      const { top, bottom } = this.list.getBoundingClientRect();
      const folders: string[] = [];
      for (const [id, row] of this.rows) {
        if (this.cache.has(id)) continue;
        const rect = row.getBoundingClientRect();
        if (rect.top >= bottom && bottom > top) break;
        if (rect.bottom <= top && bottom > top) continue;
        folders.push(id);
        if (folders.length === 8) break;
      }
      if (!folders.length) return;
      this.request = { id: crypto.randomUUID(), folders };
      this.post({ type: 'bot-git-folders', requestId: this.request.id, ids: folders });
    }, 60);
  }

  receive(message: Record<string, any>): boolean {
    if (message.type !== 'bot-git-folders-result' && !(message.type === 'error' && message.requestType === 'bot-git-folders')) return false;
    if (!this.request || message.requestId !== this.request.id) return true;
    const { folders } = this.request;
    this.request = undefined;
    for (const id of folders) this.cache.set(id, undefined);
    if (Array.isArray(message.statuses)) {
      for (const status of message.statuses) {
        if (!folders.includes(status?.id) || typeof status.branch !== 'string' || typeof status.dirty !== 'boolean') continue;
        this.cache.set(status.id, status);
        const row = this.rows.get(status.id);
        if (row) this.paint(row, status);
      }
    }
    this.schedule();
    return true;
  }

  private paint(row: HTMLButtonElement, status: GitFolderStatus) {
    const badge = document.createElement('small');
    badge.className = 'folder-git';
    badge.dataset.dirty = String(status.dirty);
    const detail = status.dirty ? t('With local changes') : t('Working tree clean');
    badge.title = badge.ariaLabel = [t('Branch'), status.branch, detail].join(' · ');
    badge.innerHTML = iconHtml('git-branch');
    const name = document.createElement('bdi');
    name.textContent = status.branch;
    badge.append(name);
    row.querySelector('.folder-selection-name')!.after(badge);
  }
}
