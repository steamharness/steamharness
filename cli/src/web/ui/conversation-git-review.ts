import type { GitAction, GitFileChange, GitReview, GitWorkspace } from '../bot-git-types';
import { t } from '../localization';
import { iconButton, iconHtml } from './ui';

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) {
  const el = document.createElement(tag); el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function stats(files: GitFileChange[]) {
  const counts = element('span', 'git-counts');
  const additions = files.reduce((n, f) => n + f.additions, 0), deletions = files.reduce((n, f) => n + f.deletions, 0);
  counts.append(element('span', 'git-add', '+' + additions), element('span', 'git-delete', '−' + deletions));
  counts.setAttribute('aria-label', t('{0} additions, {1} deletions', additions, deletions));
  return counts;
}

function title(review: GitReview) {
  return review.files.length === 1 ? t('Edited 1 file') : t('Edited {0} files', review.files.length);
}

function status(file: GitFileChange) {
  return file.status === 'added' ? t('Added') : file.status === 'deleted' ? t('Deleted') : t('Modified');
}

function note(file: GitFileChange) {
  switch (file.note) {
    case 'binary': return t('Binary file');
    case 'empty': return t('Empty file');
    case 'unchanged': return t('No file content differs from HEAD.');
    case 'protected': return t('Preview hidden');
    case 'mode': return t('File permissions changed');
    default: return t('Preview size limit reached');
  }
}

function fileRow(file: GitFileChange, open: () => void) {
  const row = element('button', 'git-file');
  row.type = 'button'; row.title = status(file) + ' · ' + file.path;
  const names = element('span', 'git-file-name'), split = file.path.lastIndexOf('/') + 1;
  if (split) names.append(element('span', 'git-directory', file.path.slice(0, split)));
  names.append(element('span', 'git-basename', file.path.slice(split)));
  row.append(names);
  if (file.fileId) row.append(element('span', 'git-note', status(file)));
  else if (file.note && !file.additions && !file.deletions) row.append(element('span', 'git-note', note(file)));
  else row.append(stats([file]));
  row.onclick = open;
  return row;
}

/** Plain text only. Neither file names nor patch lines are interpreted as links, HTML or Markdown. */
export function renderGitFile(file: GitFileChange): HTMLElement {
  const content = element('div', 'git-patch'); content.tabIndex = 0;
  content.setAttribute('aria-label', file.path);
  if (!file.hunks?.length) {
    content.append(element('div', 'git-placeholder', note(file)));
    return content;
  }
  const code = element('div', 'git-code');
  for (const hunk of file.hunks) {
    let left = hunk.oldStart, right = hunk.newStart;
    const heading = '@@ -' + left + ' +' + right + ' @@';
    code.append(element('div', 'git-hunk', heading));
    for (const line of hunk.lines) {
      const added = line.startsWith('+'), removed = line.startsWith('-'), meta = line.startsWith('\\');
      const row = element('div', 'git-line' + (added ? ' added' : removed ? ' deleted' : ''));
      const oldNumber = element('span', 'git-line-number', added || meta ? '' : String(left++));
      const newNumber = element('span', 'git-line-number', removed || meta ? '' : String(right++));
      oldNumber.ariaHidden = newNumber.ariaHidden = 'true';
      const text = element('span', 'git-line-text');
      if (meta) text.textContent = t('No newline at end of file');
      else text.append(element('span', 'git-marker', line.slice(0, 1)), line.slice(1));
      row.append(oldNumber, newNumber, text);
      code.append(row);
    }
  }
  content.append(code);
  return content;
}

export class ConversationGitReview {
  private requestId?: string;
  private dialog?: HTMLElement;
  private readTimer?: ReturnType<typeof setTimeout>;
  private fileRequest?: { id: string; finish: (file?: GitFileChange) => void };
  private pending?: { messageId?: string; workdir?: string; index: number };
  private actionId?: string;
  private actionTimer?: ReturnType<typeof setTimeout>;
  private notice = '';
  private readonly rendered = new WeakMap<HTMLElement, string>();

  constructor(private readonly post: (request: object) => void, private readonly refreshGit: () => void,
    private readonly options: {
      openTurn?: (messageId: string, index: number) => boolean;
      panel?: HTMLElement;
      action?: (request: { requestId: string; ticket: string; action: GitAction }) => void;
    } = {}) {}

  update(root: HTMLElement, messageId?: string, review?: GitReview) {
    if (!review || !messageId || !review.files.length && !review.truncated) {
      root.hidden = true;
      if (this.rendered.delete(root)) root.replaceChildren();
      return;
    }
    const signature = JSON.stringify([messageId, review]);
    if (this.rendered.get(root) === signature) return;
    this.rendered.set(root, signature);
    root.className = 'git-review'; root.hidden = false;
    const header = element('div', 'git-review-heading');
    const glyph = element('span', 'git-review-icon'); glyph.innerHTML = iconHtml('diff');
    const information = element('div', 'git-review-summary');
    information.append(element('strong', '', title(review)), stats(review.files));
    const open = element('button', 'git-view', t('View changes')); open.type = 'button';
    const openTurn = (index: number) => { if (!this.options.openTurn?.(messageId, index)) this.open(messageId, index); };
    open.onclick = () => openTurn(0);
    open.hidden = !review.files.length;
    header.append(glyph, information, open);
    const list = element('div', 'git-files');
    review.files.forEach((file, index) => list.append(fileRow(file, () => openTurn(index))));
    root.replaceChildren(header, list);
    if (review.truncated) root.append(element('div', 'git-notice', t('Only part of this change could be captured.')));
  }

  openWorkspace(workdir?: string) { this.open(undefined, 0, workdir); }

  open(messageId: string | undefined, index: number, workdir?: string) {
    this.close();
    const dialog = this.dialog = this.options.panel ? element('section', 'git-dialog git-docked') : element('dialog', 'conversation-dialog git-dialog');
    dialog.setAttribute('aria-label', t('View changes'));
    const header = document.createElement('header');
    header.append(element('h2', '', t('View changes')));
    if (!this.options.panel) header.append(iconButton('close', t('Close'), () => this.close()));
    const body = element('div', 'git-dialog-body');
    dialog.append(header, body);
    if (dialog instanceof HTMLDialogElement) {
      dialog.onclose = () => { if (this.dialog === dialog) this.close(); };
      document.body.append(dialog); dialog.showModal();
    } else this.options.panel!.append(dialog);
    this.pending = { messageId, index, workdir };
    this.load();
  }

  refreshWorkspace() {
    if (this.pending && !this.pending.messageId && !this.actionId) this.load();
  }

  private load() {
    if (!this.dialog || !this.pending) return;
    this.fileRequest = undefined;
    const placeholder = element('div', 'git-placeholder', t('Loading changes…'));
    placeholder.setAttribute('role', 'status');
    const feedback = this.dialog.querySelector<HTMLElement>('.git-workspace-notice');
    if (feedback) {
      feedback.textContent = t('Loading changes…');
      for (const button of this.dialog.querySelectorAll<HTMLButtonElement>('.git-workspace button')) button.disabled = true;
    } else this.dialog.querySelector('.git-dialog-body')!.replaceChildren(placeholder);
    const requestId = this.requestId = crypto.randomUUID();
    clearTimeout(this.readTimer);
    this.readTimer = setTimeout(() => this.receive({ type: 'error', requestType: 'bot-git-review', requestId,
      message: t('Loading changes timed out. Try again.') }), 60_000);
    this.post(this.pending.messageId ? { type: 'bot-git-review', requestId: this.requestId, messageId: this.pending.messageId }
      : { type: 'bot-git-workspace', requestId: this.requestId, workdir: this.pending.workdir });
  }

  receive(message: Record<string, any>): boolean {
    if (!['bot-git-review-result', 'bot-git-workspace-result'].includes(message.type)
      && !(message.type === 'error' && ['bot-git-review', 'bot-git-workspace'].includes(message.requestType))) return false;
    if (this.fileRequest && this.fileRequest.id === message.requestId) {
      clearTimeout(this.readTimer);
      const { finish } = this.fileRequest;
      this.fileRequest = undefined;
      finish(message.file);
      return true;
    }
    if (!this.dialog || !this.requestId || this.requestId !== message.requestId) return true;
    clearTimeout(this.readTimer);
    this.requestId = undefined;
    const body = this.dialog.querySelector<HTMLElement>('.git-dialog-body')!;
    const workspace: GitWorkspace | undefined = message.workspace;
    const review: GitReview | undefined = workspace?.review ?? message.review;
    this.dialog.querySelector('.git-workspace')?.remove();
    if (workspace) this.workspaceControls(workspace);
    if (!review || !review.files.length && !workspace) {
      const error = element('div', 'git-placeholder', message.message || t('This comparison is no longer available.'));
      error.setAttribute('role', 'alert');
      const retry = element('button', 'git-view', t('Retry')); retry.onclick = () => this.load();
      error.append(retry); body.replaceChildren(error); return true;
    }
    const heading = this.dialog.querySelector('h2')!;
    heading.textContent = workspace ? t('Working tree changes') : title(review);
    const deferred = review.files.some(file => file.fileId);
    if (!deferred) heading.append(stats(review.files));
    if (!review.files.length) {
      body.replaceChildren(element('div', 'git-placeholder', review.truncated ? t('Only part of this change could be captured.')
        : workspace?.repository.dirty ? t('No file content differs from HEAD.') : t('Working tree clean')));
      return true;
    }
    const previous = body.querySelector<HTMLSelectElement>('.git-file-select')?.selectedOptions[0]?.textContent;
    const previousPatch = body.querySelector<HTMLElement>('.git-patch');
    const top = previousPatch?.scrollTop ?? 0, left = previousPatch?.scrollLeft ?? 0;
    const nav = element('nav', 'git-navigation');
    nav.setAttribute('aria-label', t('Changed files'));
    const main = element('section', 'git-comparison');
    const bar = element('div', 'git-file-bar');
    const select = element('select', 'git-file-select');
    select.setAttribute('aria-label', t('Changed files'));
    const state = element('span', 'git-file-status');
    const files = iconButton('list-unordered', t('Changed files'), () => {
      const expanded = nav.classList.toggle('expanded');
      files.setAttribute('aria-expanded', String(expanded));
      if (expanded) nav.querySelector<HTMLButtonElement>('[aria-current=true]')?.focus();
    });
    files.classList.add('git-toggle-files'); files.setAttribute('aria-expanded', 'false');
    if (this.options.panel) bar.append(files);
    const prev = iconButton('chevron-up', t('Previous file'), () => show(select.selectedIndex - 1));
    const next = iconButton('chevron-down', t('Next file'), () => show(select.selectedIndex + 1));
    bar.append(state, select, prev, next);
    const cache = new Map<string, GitFileChange>();
    const show = (index: number) => {
      const file = review.files[index];
      if (!file || this.requestId) return;
      clearTimeout(this.readTimer); this.fileRequest = undefined;
      this.pending!.index = select.selectedIndex = index;
      if (nav.classList.contains('expanded')) {
        nav.classList.remove('expanded'); files.setAttribute('aria-expanded', 'false'); files.focus();
      }
      state.textContent = status(file); state.dataset.status = file.status;
      prev.disabled = index === 0; next.disabled = index === review.files.length - 1;
      for (const [i, button] of Array.from(nav.children).entries()) button.setAttribute('aria-current', String(i === index));
      nav.children[index].scrollIntoView({ block: 'nearest' });
      bar.querySelector('.git-counts')?.remove();
      const display = (change: GitFileChange) => {
        if (deferred && !change.note) bar.insertBefore(stats([change]), prev);
        main.replaceChildren(bar, renderGitFile(change));
        if (previous === change.path) {
          const patch = main.lastElementChild!;
          patch.scrollTop = top; patch.scrollLeft = left;
        }
      };
      const { fileId } = file;
      if (!fileId || cache.has(fileId)) { display(fileId ? cache.get(fileId)! : file); return; }
      const loading = element('div', 'git-placeholder', t('Loading changes…'));
      loading.setAttribute('role', 'status');
      main.replaceChildren(bar, loading);
      const requestId = crypto.randomUUID();
      this.fileRequest = { id: requestId, finish: change => {
        if (!change || change.path !== file.path) {
          loading.textContent = t('This comparison is no longer available.');
          const retry = element('button', 'git-view', t('Refresh'));
          retry.onclick = () => this.load(); loading.append(retry);
          return;
        }
        cache.set(fileId, change);
        if (cache.size > 8) cache.delete(cache.keys().next().value!);
        const item = fileRow(change, () => show(index));
        item.setAttribute('aria-current', 'true');
        nav.children[index].replaceWith(item);
        display(change);
      } };
      this.readTimer = setTimeout(() => this.receive({ type: 'error', requestType: 'bot-git-workspace', requestId }), 15_000);
      this.post({ type: 'bot-git-workspace', requestId, fileId });
    };
    review.files.forEach((file, i) => {
      nav.append(fileRow(file, () => show(i)));
      select.append(new Option(file.path, String(i)));
    });
    select.onchange = () => show(select.selectedIndex);
    body.replaceChildren(nav, main);
    const active = previous ? review.files.findIndex(file => file.path === previous) : -1;
    show(active < 0 ? Math.min(this.pending!.index, review.files.length - 1) : active);
    if (deferred && this.options.panel && !previous) {
      nav.classList.add('expanded'); files.setAttribute('aria-expanded', 'true');
    }
    return true;
  }

  private workspaceControls(workspace: GitWorkspace) {
    const { repository: repo, ticket, actions } = workspace;
    const tools = element('div', 'git-workspace');
    const branch = element('div', 'git-workspace-branch');
    branch.innerHTML = iconHtml('git-branch');
    branch.append(element('strong', '', repo.branch || repo.head?.slice(0, 10) || t('No commits')));
    if (workspace.target) branch.append(element('span', 'git-note', '→ ' + workspace.target));
    branch.append(element('span', 'git-workspace-count', t('{0} changed files', repo.changed)));
    const refresh = iconButton('refresh', t('Refresh'), () => { this.notice = ''; this.load(); this.refreshGit(); });
    branch.append(refresh);
    const buttons = element('div', 'git-workspace-actions');
    const feedback = element('div', 'git-workspace-notice'); feedback.setAttribute('role', 'status');
    const labels: Record<GitAction, string> = {
      fetch: t('Fetch'), pull: t('Pull'), push: t('Push'), sync: t('Sync changes'), publish: t('Publish branch'),
    };
    const history = element('details', 'git-commits');
    history.append(element('summary', '', t('↓ {0} incoming · ↑ {1} outgoing', repo.behind, repo.ahead)));
    for (const text of workspace.incoming) history.append(element('div', '', '↓ ' + text));
    for (const text of workspace.outgoing) history.append(element('div', '', '↑ ' + text));
    if (repo.upstream) buttons.append(history);
    const group = element('div', 'git-workspace-commands'); buttons.append(group);
    const visibleActions: GitAction[] = repo.upstream ? ['fetch', 'pull', 'push', 'sync'] : actions;
    for (const action of visibleActions) {
      const button = element('button', 'git-view', labels[action]);
      button.type = 'button'; button.dataset.action = action;
      button.disabled = !ticket || !actions.includes(action);
      button.onclick = () => {
        if (!ticket || this.actionId || this.requestId) return;
        for (const item of tools.querySelectorAll<HTMLButtonElement>('button')) item.disabled = true;
        feedback.textContent = t('Waiting for Studio to confirm the Git operation…');
        const requestId = this.actionId = crypto.randomUUID();
        this.actionTimer = setTimeout(() => this.actionResult({ requestId, status: 'failed' }), 180_000);
        if (this.options.action) this.options.action({ ticket, requestId, action });
        else window.parent.postMessage({ type: 'workflow-git-action', version: 1, ticket, requestId, action }, '*');
      };
      group.append(button);
    }
    feedback.textContent = this.notice || (repo.ahead && repo.behind ? t('Branches have diverged. Resolve them in Git before syncing.')
      : repo.upstream && !actions.length ? t('Git actions are unavailable in this view.')
        : repo.dirty && repo.upstream ? t('Commit or stash changes before pulling or syncing.')
          : !repo.upstream ? t('No upstream branch configured.') : '');
    tools.append(branch, buttons, feedback);
    if (workspace.review.truncated) tools.append(element('div', 'git-notice', t('Only part of this change could be captured.')));
    this.dialog!.querySelector('header')!.after(tools);
  }

  actionResult(result: { requestId: string; status: string }) {
    if (!this.actionId || this.actionId !== result.requestId) return;
    clearTimeout(this.actionTimer); this.actionId = undefined;
    this.notice = result.status === 'done' ? t('Git operation completed.') : result.status === 'cancelled' ? t('Cancelled')
      : t('Git operation failed. Check the branch, remote access and working tree, then refresh.');
    if (!this.options.panel) this.refreshGit();
    this.load();
  }

  close() {
    clearTimeout(this.actionTimer); clearTimeout(this.readTimer);
    this.actionId = undefined; this.notice = '';
    const dialog = this.dialog;
    this.fileRequest = undefined;
    this.dialog = this.requestId = this.pending = undefined;
    if (dialog instanceof HTMLDialogElement) { dialog.onclose = null; dialog.close(); }
    dialog?.remove();
  }
}
