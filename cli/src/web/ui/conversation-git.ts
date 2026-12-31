import type { GitBranchSwitch, GitRepository, GitStart } from '../bot-git-types';
import { t } from '../localization';
import { iconHtml } from './ui';
import './conversation-git.css';

interface Context {
  scope: string;
  workdir?: string;
  ready: boolean;
  locked: boolean;
  creating?: boolean;
  running: boolean;
}

const branchName = (repository: GitRepository) => repository.branch || repository.head?.slice(0, 9) || t('No commits');
const startLabel = (repo: GitRepository, start?: GitStart) => !start || start.ref === 'HEAD'
  ? branchName(repo) : start.ref.replace(/^refs\/(heads|remotes)\//, '');

/** Only an explicitly enabled worktree is deferred until first send. */
export class ConversationGit {
  readonly button = document.createElement('button');
  private readonly popup = document.createElement('div');
  private readonly toggle = document.createElement('button');
  private readonly search = document.createElement('input');
  private readonly list = document.createElement('div');
  private readonly label = document.createElement('span');
  private readonly branch = document.createElement('button');
  private readonly hint = document.createElement('div');
  private readonly status = document.createElement('div');
  private context?: Context;
  private repository?: GitRepository;
  private pending?: { id: string; type: 'bot-git-repository' | 'bot-git-switch' };
  private refreshPending = false;
  private readonly choices = new Map<string, GitStart | undefined>();
  private active = 0;
  private visible = true;
  private lastReport = '';
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly post: (request: object) => void,
    private readonly report?: (value: Pick<GitRepository, 'changed' | 'ahead' | 'behind'> & { branch: string; repository: string } | undefined) => void,
    private readonly onSwitch?: (error?: string) => void) {
    this.button.type = 'button'; this.button.className = 'git-picker'; this.button.hidden = true;
    this.button.innerHTML = iconHtml('git-branch');
    this.label.className = 'git-picker-name';
    this.button.append(this.label);
    this.button.insertAdjacentHTML('beforeend', iconHtml('chevron-down'));
    this.button.setAttribute('aria-haspopup', 'dialog');
    this.button.setAttribute('aria-controls', 'git-options');
    this.button.setAttribute('aria-expanded', 'false');
    this.popup.id = 'git-options'; this.popup.className = 'git-options'; this.popup.popover = 'auto';
    this.popup.setAttribute('role', 'dialog'); this.popup.setAttribute('aria-label', t('Git settings'));
    const settings = document.createElement('div'); settings.className = 'git-settings';
    const title = document.createElement('div'); title.className = 'git-caption'; title.textContent = t('Git settings');
    this.toggle.type = 'button'; this.toggle.setAttribute('role', 'switch');
    this.toggle.innerHTML = iconHtml('git-pull-request');
    this.toggle.append(t('New worktree'), document.createElement('i'));
    this.toggle.onclick = () => {
      const repo = this.repository!;
      this.status.textContent = '';
      this.choose(this.start ? undefined : { repository: repo.id, ref: 'HEAD', commit: repo.head! });
      this.search.focus();
    };
    this.branch.type = 'button'; this.branch.innerHTML = iconHtml('git-branch');
    this.branch.append(t('Branch'), document.createElement('strong'));
    this.branch.insertAdjacentHTML('beforeend', iconHtml('chevron-right'));
    this.branch.onclick = () => this.search.focus();
    this.hint.className = 'git-hint';
    this.status.className = 'git-caption'; this.status.setAttribute('role', 'status');
    settings.append(title, this.toggle, this.branch, this.hint, this.status);
    const panel = document.createElement('div'); panel.className = 'git-branches';
    const filter = document.createElement('label'); filter.innerHTML = iconHtml('search');
    this.search.type = 'search'; this.search.placeholder = t('Search branches');
    this.search.setAttribute('aria-label', this.search.placeholder);
    this.search.setAttribute('role', 'combobox'); this.search.setAttribute('aria-controls', 'git-branch-list');
    this.search.setAttribute('aria-expanded', 'true'); this.search.autocomplete = 'off';
    this.list.id = 'git-branch-list'; this.list.setAttribute('role', 'listbox');
    this.list.setAttribute('aria-label', t('Branch'));
    filter.append(this.search); panel.append(filter, this.list);
    this.popup.append(settings, panel); document.body.append(this.popup);
    this.search.oninput = () => this.renderChoices();
    this.search.onkeydown = event => {
      const choices = this.rows();
      if (event.isComposing || !choices.length) return;
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault();
        this.highlight((this.active + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length, true);
      } else if (event.key === 'Enter') {
        event.preventDefault(); choices[this.active]?.click();
      }
    };
    this.button.onclick = () => {
      if (this.popup.matches(':popover-open')) { this.close(); return; }
      this.search.value = '';
      this.status.textContent = '';
      this.popup.showPopover(); this.button.setAttribute('aria-expanded', 'true');
      this.render();
      if (this.popup.dataset.fixed !== 'true') this.search.focus();
    };
    this.popup.addEventListener('toggle', () => {
      if (!this.popup.matches(':popover-open')) this.button.setAttribute('aria-expanded', 'false');
    });
    window.addEventListener('resize', () => this.position());
    window.addEventListener('focus', () => { if (!this.pending) this.schedule(); });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.schedule(); });
    window.addEventListener('pagehide', () => { clearTimeout(this.timer); this.close(); });
  }

  get switching() { return this.pending?.type === 'bot-git-switch'; }

  get start(): GitStart | undefined {
    return this.context && !this.context.locked ? this.choices.get(this.context.scope) : undefined;
  }

  retryStart(previous?: GitStart) {
    // After a reload the saved submission may be the only record of an isolated checkout.
    // Never silently retry it in the original working folder.
    return this.context && !this.context.locked && this.choices.has(this.context.scope) ? this.start : previous;
  }

  update(next?: Context): void {
    const previous = this.context;
    this.context = next;
    if (next?.scope !== previous?.scope) {
      this.close(); this.pending = this.repository = undefined; this.button.hidden = true;
      this.refreshPending = false;
      clearTimeout(this.timer);
      this.status.textContent = '';
      this.lastReport = '';
      this.report?.(undefined);
    }
    if (!next) return;
    if (!next.ready) { clearTimeout(this.timer); this.pending = undefined; this.close(); }
    this.updateBusy();
    if (!next.ready) return;
    if (next.scope !== previous?.scope || !previous.ready) this.refresh();
    else if ((previous.running && !next.running) || (previous.locked && !next.locked)) this.schedule();
    if (previous?.locked !== next.locked || previous?.creating !== next.creating) { this.close(); this.render(); }
  }

  private updateBusy() {
    this.button.disabled = !this.context?.ready || !!this.context.creating || this.switching;
    this.button.setAttribute('aria-busy', String(!!this.context?.creating || this.switching));
    this.toggle.disabled = this.list.inert = this.search.readOnly = this.switching;
  }

  private schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.refresh(), 160);
  }

  setVisible(visible: boolean) {
    if (visible === this.visible) return;
    this.visible = visible;
    if (visible) this.schedule();
    else clearTimeout(this.timer);
  }

  // Opening the picker only reads the snapshot. Refresh on navigation, return to
  // the conversation, turn completion and explicit Git actions, never on a timer.
  refresh() {
    clearTimeout(this.timer);
    if (!this.context?.ready || !this.visible || document.hidden || (this.context.locked && !this.report)) return;
    if (this.switching) return;
    this.refreshPending = !!this.pending;
    if (this.pending) return;
    this.pending = { type: 'bot-git-repository', id: crypto.randomUUID() };
    this.post({ type: this.pending.type, requestId: this.pending.id, workdir: this.context.workdir, listBranches: !this.context.locked });
  }

  receive(message: Record<string, any>): boolean {
    const type = message.type === 'error' ? message.requestType
      : message.type === 'bot-git-switch-result' ? 'bot-git-switch'
        : message.type === 'bot-git-repository-result' ? 'bot-git-repository' : undefined;
    if (type !== 'bot-git-switch' && type !== 'bot-git-repository') return false;
    if (!this.context || !this.pending || this.pending.type !== type || this.pending.id !== message.requestId) return true;
    this.pending = undefined;
    if (this.refreshPending) this.schedule();
    if (type === 'bot-git-switch') {
      this.updateBusy();
      const open = this.popup.matches(':popover-open');
      if (message.type === 'error' || !message.repository) {
        const error = message.message || t('The Git selection changed. Select a branch again.');
        this.status.textContent = error;
        this.onSwitch?.(open ? undefined : error);
        this.refresh();
        return true;
      }
      if (open) { this.close(); this.button.focus(); }
      this.choose(undefined);
      this.onSwitch?.();
    }
    if (message.type === 'error') { this.status.textContent = message.message; return true; }
    const repo: GitRepository | undefined = message.repository;
    const previous = this.repository;
    this.repository = repo;
    const report = repo && { branch: branchName(repo), repository: repo.id, changed: repo.changed, ahead: repo.ahead, behind: repo.behind };
    const signature = JSON.stringify(report ?? null);
    if (signature !== this.lastReport) { this.report?.(report); this.lastReport = signature; }
    // A new file count may update the Studio toolbar without changing any option.
    if (repo?.id !== previous?.id || repo?.head !== previous?.head || repo?.branch !== previous?.branch ||
        repo?.dirty !== previous?.dirty || JSON.stringify(repo?.branches) !== JSON.stringify(previous?.branches)) {
      this.render(true);
    }
    return true;
  }

  private selectBranch(target?: GitStart) {
    const repo = this.repository, context = this.context;
    if (!repo || !context?.ready || context.locked || context.running || this.switching) return;
    const worktree = this.start;
    if (worktree || !target || (repo.branch && target.ref === 'refs/heads/' + repo.branch)) {
      this.choose(worktree ? target : undefined);
      this.close();
      this.button.focus();
      return;
    }
    // Discard any older status read. The switch response contains the refreshed repository.
    clearTimeout(this.timer);
    this.refreshPending = false;
    this.status.textContent = '';
    this.pending = { type: 'bot-git-switch', id: crypto.randomUUID() };
    const selection: GitBranchSwitch = { ...target, head: repo.head, branch: repo.branch };
    this.updateBusy();
    this.post({ type: this.pending.type, requestId: this.pending.id, workdir: context.workdir, selection });
    this.onSwitch?.();
  }

  private choose(choice?: GitStart) {
    const key = this.context!.scope;
    this.choices.set(key, choice);
    if (this.choices.size > 64) this.choices.delete(this.choices.keys().next().value!);
    this.render();
  }

  private render(preserveSelection = false) {
    const repo = this.repository, context = this.context;
    if (!repo || !context || context.locked) { this.button.hidden = true; this.close(); return; }
    const choice = this.start;
    const name = startLabel(repo, choice);
    this.button.hidden = false;
    this.label.textContent = context.creating ? t('Creating worktree…') : choice ? t('New worktree · {0}', name) : name;
    this.button.dataset.dirty = String(choice ? !!choice.local : repo.dirty);
    this.button.title = [t('Branch'), name, !choice && (repo.dirty ? t('With local changes') : t('Working tree clean')), context.workdir].filter(Boolean).join(' · ');
    this.button.setAttribute('aria-label', this.button.title);
    if (!this.popup.matches(':popover-open')) return;
    const fixed = !repo.head;
    this.popup.dataset.fixed = String(fixed);
    this.toggle.hidden = fixed;
    this.toggle.setAttribute('aria-checked', String(!!choice));
    this.branch.querySelector('strong')!.textContent = name;
    this.branch.disabled = fixed;
    this.hint.textContent = !repo.head ? t('Create a commit before starting a new worktree.')
      : choice?.local ? t('On first send, copy local changes to a new worktree without creating a branch.')
        : choice ? t('On first send, create a worktree at the selected commit without creating a branch.')
          : t('Selecting a branch switches to it in the current folder.');
    if (!fixed) this.renderChoices(preserveSelection);
    else this.position();
  }

  private position() {
    if (!this.popup.matches(':popover-open')) return;
    const rect = this.button.getBoundingClientRect();
    this.popup.style.left = Math.max(8, Math.min(rect.left, innerWidth - this.popup.offsetWidth - 8)) + 'px';
    this.popup.style.bottom = Math.max(8, Math.min(innerHeight - rect.top + 6, innerHeight - this.popup.offsetHeight - 8)) + 'px';
  }

  private close() { if (this.popup.matches(':popover-open')) this.popup.hidePopover(); }

  private rows() { return Array.from(this.list.querySelectorAll<HTMLButtonElement>('[role=option]')); }
  private highlight(index: number, scroll = false) {
    this.active = index;
    const rows = this.rows();
    for (const [i, row] of rows.entries()) row.dataset.active = String(i === index);
    this.search.removeAttribute('aria-activedescendant');
    if (rows[index]) {
      this.search.setAttribute('aria-activedescendant', rows[index].id);
      if (scroll) rows[index].scrollIntoView({ block: 'nearest' });
    }
  }

  private renderChoices(preserveSelection = false) {
    const activeRef = preserveSelection ? this.rows()[this.active]?.dataset.ref : undefined;
    const scrollTop = this.list.scrollTop;
    const repo = this.repository!;
    const query = this.search.value.toLocaleLowerCase().trim();
    const selected = this.start;
    const filter = (text: string) => text.toLocaleLowerCase().includes(query);
    let count = 0, checked = 0;
    this.list.replaceChildren();
    const caption = (text: string) => {
      const element = document.createElement('div'); element.className = 'git-caption'; element.textContent = text;
      this.list.append(element);
    };
    const row = (label: string, start: GitStart | undefined, current: boolean, detail?: string) => {
      const button = document.createElement('button');
      button.dataset.ref = start?.ref ?? 'HEAD';
      button.id = 'git-ref-' + count; button.type = 'button'; button.tabIndex = -1;
      button.setAttribute('role', 'option'); button.setAttribute('aria-selected', String(current));
      button.innerHTML = iconHtml('git-branch');
      const text = document.createElement('span'); text.textContent = label; text.title = label;
      if (detail) {
        const small = document.createElement('small'); small.textContent = detail; text.append(small);
        button.dataset.dirty = String(repo.dirty);
      }
      button.append(text);
      if (current) { checked = count; button.insertAdjacentHTML('beforeend', iconHtml('check')); }
      const index = count++;
      button.onpointermove = () => { if (this.active !== index) this.highlight(index); };
      button.onclick = () => this.selectBranch(start);
      this.list.append(button);
    };
    const current = branchName(repo);
    if (filter(current) || filter(t('Local file state'))) {
      caption(t('Local file state'));
      row(current, selected ? { repository: repo.id, ref: 'HEAD', commit: repo.head!, local: true } : undefined,
        !selected || !!selected.local, repo.dirty ? t('With local changes') : t('Working tree clean'));
    }
    let group = '';
    for (const branch of repo.branches) {
      if (!filter(branch.name)) continue;
      if (count >= 200) { caption(t('Search to narrow the branch list.')); break; }
      const next = branch.ref.startsWith('refs/heads/') ? t('Local branches') : t('Remote branches');
      if (next !== group) { caption(next); group = next; }
      const ref = selected?.ref === 'HEAD' && !selected.local ? 'refs/heads/' + repo.branch : selected?.ref;
      row(branch.name, { repository: repo.id, ref: branch.ref, commit: branch.commit }, ref === branch.ref);
    }
    if (!count) caption(t('No matching branches'));
    const active = activeRef ? this.rows().findIndex(row => row.dataset.ref === activeRef) : -1;
    this.highlight(active < 0 ? checked : active, !preserveSelection);
    if (preserveSelection) this.list.scrollTop = scrollTop;
    this.position();
  }
}
