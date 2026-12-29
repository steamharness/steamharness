import type { GitRepository, GitStart } from '../bot-git-types';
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

/** A choice is a starting point, not a checkout command. The host creates the worktree on first send. */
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
  private requestId?: string;
  private readonly choices = new Map<string, GitStart | undefined>();
  private active = 0;
  private visible = true;
  private lastReport = '';
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly post: (request: object) => void,
    private readonly report?: (value: Pick<GitRepository, 'changed' | 'ahead' | 'behind'> & { branch: string } | undefined) => void) {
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
      this.popup.showPopover(); this.button.setAttribute('aria-expanded', 'true');
      this.render();
      this.refresh();
      if (this.popup.dataset.fixed !== 'true') this.search.focus();
    };
    this.popup.addEventListener('toggle', () => {
      if (!this.popup.matches(':popover-open')) this.button.setAttribute('aria-expanded', 'false');
    });
    window.addEventListener('resize', () => this.position());
    window.addEventListener('focus', () => this.schedule());
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.schedule(); });
    if (this.report) {
      const poll = setInterval(() => {
        if (this.repository && this.visible && !document.hidden) this.refresh();
      }, 12_000);
      window.addEventListener('pagehide', event => { if (!event.persisted) clearInterval(poll); });
    }
    window.addEventListener('pagehide', () => { clearTimeout(this.timer); this.close(); });
  }

  get start(): GitStart | undefined {
    return this.context && !this.context.locked ? this.choices.get(this.context.scope) : undefined;
  }

  retryStart(previous?: GitStart) {
    // After a reload the saved submission may be the only record of an isolated checkout.
    // Never silently retry it in the original working folder.
    return this.context && this.choices.has(this.context.scope) ? this.start : previous;
  }

  update(next?: Context): void {
    const previous = this.context;
    this.context = next;
    if (next?.scope !== previous?.scope) {
      this.close(); this.requestId = this.repository = undefined; this.button.hidden = true;
      clearTimeout(this.timer);
      this.lastReport = '';
      this.report?.(undefined);
    }
    if (!next) return;
    this.button.disabled = !next.ready || !!next.creating;
    this.button.setAttribute('aria-busy', String(!!next.creating));
    if (!next.ready) { this.requestId = undefined; this.close(); return; }
    if (next.scope !== previous?.scope || !previous.ready) this.refresh();
    else if (previous.running && !next.running) this.schedule();
    if (previous?.locked !== next.locked || previous?.creating !== next.creating) { this.close(); this.render(); }
  }

  private schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.refresh(), 160);
  }

  setVisible(visible: boolean) { this.visible = visible; if (visible) this.schedule(); }

  refresh() {
    if (!this.context?.ready || this.requestId) return;
    this.requestId = crypto.randomUUID();
    this.status.textContent = t('Reading Git branches…');
    this.post({ type: 'bot-git-repository', requestId: this.requestId, workdir: this.context.workdir, listBranches: this.popup.matches(':popover-open') || !this.repository });
  }

  receive(message: Record<string, any>): boolean {
    if (message.type !== 'bot-git-repository-result' && !(message.type === 'error' && message.requestType === 'bot-git-repository')) return false;
    if (!this.context || !this.requestId || this.requestId !== message.requestId) return true;
    this.requestId = undefined;
    this.status.textContent = '';
    if (message.type === 'error') { this.status.textContent = message.message; return true; }
    const repo: GitRepository | undefined = message.repository;
    if (repo && !repo.branches.length && repo.id === this.repository?.id && !this.popup.matches(':popover-open')) {
      repo.branches = this.repository.branches;
    }
    this.repository = repo;
    const report = repo && { branch: branchName(repo), changed: repo.changed, ahead: repo.ahead, behind: repo.behind };
    const signature = JSON.stringify(report ?? null);
    if (signature !== this.lastReport) { this.report?.(report); this.lastReport = signature; }
    this.render();
    return true;
  }

  private choose(choice?: GitStart) {
    const key = this.context!.scope;
    this.choices.set(key, choice);
    if (this.choices.size > 64) this.choices.delete(this.choices.keys().next().value!);
    this.render();
  }

  private render() {
    const repo = this.repository, context = this.context;
    if (!repo || !context) { this.button.hidden = true; this.close(); return; }
    const choice = this.start;
    const name = startLabel(repo, choice);
    this.button.hidden = false;
    this.label.textContent = context.creating ? t('Creating worktree…') : choice ? t('New worktree · {0}', name) : name;
    this.button.dataset.dirty = String(choice ? !!choice.local : repo.dirty);
    this.button.title = [t('Branch'), name, repo.dirty && !choice && t('Local changes'), context.workdir].filter(Boolean).join(' · ');
    this.button.setAttribute('aria-label', this.button.title);
    if (!this.popup.matches(':popover-open')) return;
    const fixed = context.locked || !repo.head;
    this.popup.dataset.fixed = String(fixed);
    this.toggle.hidden = fixed;
    this.toggle.setAttribute('aria-checked', String(!!choice));
    this.branch.querySelector('strong')!.textContent = name;
    this.branch.disabled = fixed;
    this.hint.textContent = !repo.head ? t('Create a commit before starting a new worktree.')
      : context.locked ? [context.workdir, t('Start a new conversation to choose a Git worktree.')].filter(Boolean).join('\n')
        : choice?.local ? t('Copy local changes to a new worktree on first send.')
          : choice ? t('Start from the selected commit in a new worktree on first send.')
            : t('Use the current folder. Choosing another branch creates a new worktree.');
    if (!fixed) this.renderChoices();
    this.position();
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

  private renderChoices() {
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
      button.onclick = () => { this.choose(start); this.close(); this.button.focus(); };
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
    this.highlight(checked, true);
    this.position();
  }
}
