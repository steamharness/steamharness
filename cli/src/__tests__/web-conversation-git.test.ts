// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FolderGitBadges } from '../web/ui/conversation-folder-git';
import { ConversationGitTool } from '../web/ui/conversation-git-tool';
import { ConversationGit } from '../web/ui/conversation-git';
import { ConversationGitReview, renderGitFile } from '../web/ui/conversation-git-review';
import type { GitRepository, GitReview } from '../web/bot-git-types';

const repository: GitRepository = {
  id: 'one', branch: 'dev', head: 'tip', dirty: true, changed: 1, ahead: 2, behind: 3,
  branches: [{ name: 'dev', ref: 'refs/heads/dev', commit: 'tip' }, { name: 'origin/main', ref: 'refs/remotes/origin/main', commit: 'main' }],
};
const review: GitReview = { files: [
  { path: 'app/<img src=x>.ts', status: 'modified', additions: 1, deletions: 1, hunks: [
    { oldStart: 20, newStart: 21, lines: ['-left', '+<script>bad()</script>', ' same'] },
  ] },
  { path: 'image.png', status: 'added', additions: 0, deletions: 0, note: 'binary' },
] };
const context = { scope: 'a', workdir: '/repo', ready: true, locked: false, running: false };
const remove: (() => void)[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  for (const target of [window, document]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, 'addEventListener').mockImplementation((type, listener, options) => {
      if (listener) remove.push(() => target.removeEventListener(type, listener, options));
      add(type, listener, options);
    });
  }
  const matches = Element.prototype.matches;
  vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector) {
    return selector === ':popover-open' ? this.hasAttribute('data-open') : matches.call(this, selector);
  });
  Object.assign(HTMLElement.prototype, {
    showPopover(this: HTMLElement) { this.setAttribute('data-open', ''); }, hidePopover(this: HTMLElement) { this.removeAttribute('data-open'); }, scrollIntoView() {},
  });
  Object.assign(HTMLDialogElement.prototype, { showModal(this: HTMLDialogElement) { this.open = true; }, close(this: HTMLDialogElement) { this.open = false; } });
});
afterEach(() => {
  window.dispatchEvent(new Event('pagehide'));
  for (const clear of remove.splice(0)) clear();
  for (const key of ['showPopover', 'hidePopover', 'scrollIntoView']) Reflect.deleteProperty(HTMLElement.prototype, key);
  for (const key of ['showModal', 'close']) Reflect.deleteProperty(HTMLDialogElement.prototype, key);
  vi.restoreAllMocks(); vi.useRealTimers(); document.body.replaceChildren();
});

it('limits folder reads to visible rows, reuses results while filtering and ignores stale replies', () => {
  const list = document.createElement('div');
  document.body.append(list);
  const post = vi.fn(), badges = new FolderGitBadges(list, post);
  const options = Array.from({ length: 30 }, (_, i) => ({ id: String(i) }));
  const show = (scope: string, rows = options) => {
    list.innerHTML = rows.map(row => '<button><span class="folder-selection-name">' + row.id + '</span></button>').join('');
    badges.show(scope, rows);
    vi.advanceTimersByTime(100);
  };
  show('a');
  const stale = post.mock.calls[0][0];
  expect(stale.ids).toHaveLength(8);
  show('b', options.slice(0, 3));
  const request = post.mock.calls[1][0];
  const row = list.children[0];
  const reply = (requestId: string) => badges.receive({ type: 'bot-git-folders-result', requestId, statuses: [
    { id: '0', branch: 'branch/<img>', dirty: true }, { id: '2', branch: 'main', dirty: false },
  ] });
  reply(stale.requestId);
  expect(list.querySelector('.folder-git')).toBeNull();
  reply(request.requestId);
  expect(list.children[0]).toBe(row);
  expect(list.querySelectorAll('.folder-git')).toHaveLength(2);
  expect(row.querySelector('img')).toBeNull();
  expect(row.querySelector('[data-dirty=true] bdi')?.textContent).toBe('branch/<img>');
  expect(list.children[2].querySelector('[data-dirty=false] bdi')?.textContent).toBe('main');
  show('b', options.slice(1, 3));
  expect(list.querySelectorAll('.folder-git')).toHaveLength(1);
  vi.advanceTimersByTime(60000);
  expect(post).toHaveBeenCalledTimes(2);
  show('b', options.slice(3, 5));
  badges.close(); reply(post.mock.calls[2][0].requestId);
  expect(list.querySelector('.folder-git')).toBeNull();
});

it('ignores stale repository replies, scopes choices and defers linked worktrees until submission', () => {
  const post = vi.fn(), report = vi.fn();
  const git = new ConversationGit(post, report); document.body.append(git.button);
  git.update(context);
  const restored = { repository: 'one', ref: 'HEAD', commit: 'tip' };
  expect(git.retryStart(restored)).toEqual(restored);
  const [initial] = post.mock.calls[0];
  expect(initial.type).toBe('bot-git-repository');
  git.update({ ...context, scope: 'b' });
  const respond = (requestId: string, repo?: GitRepository) => git.receive({ type: 'bot-git-repository-result', requestId, repository: repo });
  respond(initial.requestId, repository);
  expect(git.button.hidden).toBe(true);
  respond(post.mock.calls.at(-1)![0].requestId, repository);
  expect(report).toHaveBeenLastCalledWith({ changed: 1, branch: 'dev', repository: 'one', ahead: 2, behind: 3 });
  expect(git.start).toBeUndefined();
  git.button.click();
  const toggle = document.querySelector<HTMLButtonElement>('#git-options [role=switch]')!;
  toggle.click(); expect(git.start).toEqual({ repository: 'one', ref: 'HEAD', commit: 'tip' });
  document.querySelector<HTMLButtonElement>('#git-branch-list button')!.click();
  expect(git.start?.local).toBe(true);
  git.button.click();
  const filter = document.querySelector<HTMLInputElement>('.git-branches input')!;
  filter.value = 'origin'; filter.dispatchEvent(new Event('input'));
  expect(document.querySelectorAll('#git-branch-list [role=option]')).toHaveLength(1);
  filter.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
  expect(git.start).toEqual({ repository: 'one', ref: 'refs/remotes/origin/main', commit: 'main' });
  expect(post.mock.calls.every(([message]) => message.type === 'bot-git-repository')).toBe(true);
  git.update({ ...context, scope: 'b', locked: true, creating: true });
  expect(git.button.disabled).toBe(true); expect(git.button.getAttribute('aria-busy')).toBe('true');
  git.update({ ...context, scope: 'b', locked: true });
  expect(git.button.disabled).toBe(false);
  expect(git.button.hidden).toBe(true);
  expect(git.retryStart(restored)).toEqual(restored);
  expect(git.start).toBeUndefined();
  git.update({ ...context, scope: 'other' });
  respond(post.mock.calls.at(-1)![0].requestId);
  expect(git.button.hidden).toBe(true);
  expect(report).toHaveBeenLastCalledWith(undefined);
});

it('switches immediately without opting into a worktree and ignores outdated status and checkout replies', () => {
  const post = vi.fn(), report = vi.fn(), changed = vi.fn();
  const git = new ConversationGit(post, report, changed);
  document.body.append(git.button);
  git.update(context);
  const reply = (requestId: string, repo: GitRepository) => git.receive({ type: 'bot-git-repository-result', requestId, repository: repo });
  reply(post.mock.calls[0][0].requestId, repository);
  const pick = (ref: string) => document.querySelector<HTMLButtonElement>('#git-branch-list [data-ref="' + ref + '"]')!.click();
  const toggle = document.querySelector<HTMLButtonElement>('#git-options [role=switch]')!;
  git.button.click(); pick('refs/heads/dev');
  expect(post).toHaveBeenCalledTimes(1);
  git.refresh();
  const stale = post.mock.calls[1][0];
  git.button.click();
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  pick('refs/remotes/origin/main');
  const request = post.mock.calls[2][0];
  expect(request).toMatchObject({ type: 'bot-git-switch', workdir: '/repo', selection: {
    repository: 'one', branch: 'dev', head: 'tip', ref: 'refs/remotes/origin/main', commit: 'main',
  } });
  expect(git.switching).toBe(true);
  expect(toggle.disabled).toBe(true);
  expect(git.start).toBeUndefined();
  pick('refs/heads/dev'); git.refresh();
  expect(post).toHaveBeenCalledTimes(3);
  git.receive({ type: 'bot-git-switch-result', requestId: request.requestId, repository: { ...repository, branch: 'main', head: 'main' } });
  reply(stale.requestId, repository);
  expect(git.button.textContent).toBe('main');
  expect(git.switching).toBe(false);
  expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ branch: 'main' }));
  expect(git.start).toBeUndefined();
  git.button.click();
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  toggle.click(); pick('refs/heads/dev');
  expect(git.start).toEqual({ repository: 'one', ref: 'refs/heads/dev', commit: 'tip' });
  expect(post).toHaveBeenCalledTimes(3);
  git.button.click(); toggle.click(); pick('refs/heads/dev');
  expect(git.start).toBeUndefined();
  const old = post.mock.calls[3][0];
  git.update({ ...context, workdir: '/other', scope: 'b' });
  reply(post.mock.calls[4][0].requestId, { ...repository, id: 'two', branch: 'next' });
  git.receive({ type: 'bot-git-switch-result', requestId: old.requestId, repository });
  expect(git.button.textContent).toBe('next');
  expect(git.switching).toBe(false);
});

it('keeps the original branch and shows an actionable error when an in-place switch fails', () => {
  const post = vi.fn();
  const git = new ConversationGit(post);
  document.body.append(git.button);
  git.update(context);
  const reply = () => git.receive({ type: 'bot-git-repository-result', requestId: post.mock.calls.at(-1)![0].requestId, repository });
  reply();
  git.button.click();
  document.querySelector<HTMLButtonElement>('[data-ref="refs/remotes/origin/main"]')!.click();
  const request = post.mock.calls.at(-1)![0];
  git.receive({ type: 'error', requestType: request.type, requestId: request.requestId, message: 'Branch in use' });
  expect(post.mock.calls.at(-1)![0].type).toBe('bot-git-repository');
  reply();
  expect(git.button.textContent).toBe('dev');
  expect(git.start).toBeUndefined();
  expect(git.switching).toBe(false);
  expect(document.querySelector('.git-settings [role=status]')!.textContent).toBe('Branch in use');
  expect(document.querySelector('.git-settings [role=switch]')!.getAttribute('aria-checked')).toBe('false');
});

it('reuses branch choices while the popup stays open and only refreshes on relevant events', () => {
  const post = vi.fn(), report = vi.fn();
  const git = new ConversationGit(post, report);
  document.body.append(git.button);
  git.update(context);
  const reply = (repo: GitRepository) => git.receive({
    type: 'bot-git-repository-result', requestId: post.mock.calls.at(-1)![0].requestId, repository: repo,
  });
  expect(post.mock.calls[0][0].listBranches).toBe(true);
  reply(repository);
  git.button.click();
  const input = document.querySelector<HTMLInputElement>('.git-branches input')!;
  const list = document.querySelector<HTMLElement>('#git-branch-list')!;
  input.value = 'origin'; input.dispatchEvent(new Event('input'));
  const row = list.querySelector('button');
  list.scrollTop = 45;
  git.setVisible(true);
  vi.advanceTimersByTime(90_000);
  expect(post).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 3; i++) window.dispatchEvent(new Event('focus'));
  vi.advanceTimersByTime(200);
  expect(post).toHaveBeenCalledTimes(2);
  expect(document.querySelector('.git-settings [role=status]')!.textContent).toBe('');
  reply({ ...structuredClone(repository), changed: 3 });
  expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ changed: 3 }));
  expect(git.button.dataset.dirty).toBe('true');
  expect(git.button.textContent).toBe('dev');
  expect(list.querySelector('button')).toBe(row);
  expect(list.scrollTop).toBe(45);
  git.refresh();
  reply({ ...repository, branches: [{ name: 'origin/dev', ref: 'refs/remotes/origin/dev', commit: 'other' }, ...repository.branches] });
  expect(input.value).toBe('origin');
  expect(document.activeElement).toBe(input);
  expect(list.querySelector('[data-active=true]')?.textContent).toBe('origin/main');
  expect(list.scrollTop).toBe(45);
  git.button.click(); git.button.click();
  expect(post).toHaveBeenCalledTimes(3);
  git.setVisible(false);
  window.dispatchEvent(new Event('focus'));
  vi.advanceTimersByTime(60_000);
  expect(post).toHaveBeenCalledTimes(3);
  git.setVisible(true); git.setVisible(true);
  git.update({ ...context, running: true, locked: true });
  vi.advanceTimersByTime(200);
  expect(post).toHaveBeenCalledTimes(4);
  expect(post.mock.calls.at(-1)![0].listBranches).toBe(false);
  git.update({ ...context, locked: true });
  vi.advanceTimersByTime(200);
  reply({ ...repository, branches: [] });
  vi.advanceTimersByTime(60_000);
  expect(post).toHaveBeenCalledTimes(5);
  expect(post.mock.calls.at(-1)![0].listBranches).toBe(false);
});

it('routes only the active conversation to the Studio tool and keeps its own workdir and ticket checks', () => {
  const host = vi.fn(), post = vi.fn(), refresh = vi.fn();
  const bridge = new ConversationGitTool(host, post, () => ({ id: 'a', workdir: '/current' }), refresh);
  expect(bridge.openTurn('turn', 2)).toBe(false);
  bridge.handle({ action: 'git-tool-ready', id: 'a' });
  expect(bridge.openTurn('turn', 2)).toBe(true);
  expect(host).toHaveBeenLastCalledWith({ type: 'workflow-git-open', version: 1, id: 'a', messageId: 'turn', index: 2 });
  bridge.handle({ action: 'git-read', id: 'b', requestId: 'other' });
  expect(post).not.toHaveBeenCalled();
  bridge.handle({ action: 'git-read', id: 'a', requestId: 'workspace', workdir: '/wrong' });
  expect(post).toHaveBeenLastCalledWith({ type: 'bot-git-workspace', requestId: 'workspace', workdir: '/current', lazy: true });
  bridge.handle({ action: 'git-read', id: 'a', requestId: 'snapshot', messageId: 'turn' });
  expect(post).toHaveBeenLastCalledWith({ type: 'bot-git-review', requestId: 'snapshot', messageId: 'turn' });
  expect(bridge.receive({ type: 'bot-git-workspace-result', requestId: 'workspace' })).toBe(false);
  expect(bridge.receive({ type: 'bot-git-review-result', requestId: 'snapshot', review })).toBe(true);
  expect(host.mock.calls.at(-1)![0]).toMatchObject({ type: 'workflow-git-reply', id: 'a', requestId: 'snapshot', result: { review } });
  bridge.handle({ action: 'git-run', id: 'a', requestId: 'run', ticket: 'key', operation: 'pull', confirmed: true });
  expect(host).toHaveBeenLastCalledWith({ type: 'workflow-git-action', version: 1, requestId: 'run', ticket: 'key', action: 'pull' });
  expect(bridge.actionResult({ requestId: 'run', status: 'cancelled' })).toBe(true);
  expect(refresh).toHaveBeenCalledTimes(1);
  bridge.handle({ action: 'git-read', id: 'a', requestId: 'old' });
  bridge.reset();
  expect(bridge.receive({ type: 'bot-git-workspace-result', requestId: 'old' })).toBe(false);
  expect(bridge.openTurn('turn', 2)).toBe(false);
});

it('requests a saved comparison only on click and displays text, line numbers and binary notices safely', () => {
  const post = vi.fn(), card = new ConversationGitReview(post, vi.fn());
  const root = document.createElement('section'); document.body.append(root);
  card.update(root, 'answer', review);
  const button = root.querySelector<HTMLButtonElement>('.git-file')!;
  card.update(root, 'answer', structuredClone(review));
  expect(root.querySelector('.git-file')).toBe(button);
  expect(root.querySelectorAll('img')).toHaveLength(0);
  expect(post).not.toHaveBeenCalled();
  button.click();
  expect(post.mock.calls[0][0]).toMatchObject({ type: 'bot-git-review', messageId: 'answer' });
  card.receive({ type: 'bot-git-review-result', requestId: post.mock.calls[0][0].requestId, review });
  expect(document.querySelector('.git-code script')).toBeNull();
  expect(document.querySelector('.git-line.added .git-line-text')?.textContent).toBe('+<script>bad()</script>');
  expect(Array.from(document.querySelectorAll('.git-line-number'), span => span.textContent)).toEqual(['20', '', '', '21', '21', '22']);
  document.querySelectorAll<HTMLButtonElement>('.git-navigation button')[1].click();
  expect(document.querySelector('.git-patch .git-placeholder')).toBeTruthy();
  card.close(); expect(document.querySelector('dialog')).toBeNull();
  expect(renderGitFile(review.files[1]).querySelector('.git-line')).toBeNull();
});

it('refreshes a docked workspace in place, preserves file selection, and recovers from an interrupted read', () => {
  const post = vi.fn(), panel = document.createElement('main');
  document.body.append(panel);
  const card = new ConversationGitReview(post, vi.fn(), { panel });
  const reply = (files: GitReview['files']) => card.receive({
    type: 'bot-git-workspace-result', requestId: post.mock.calls.at(-1)![0].requestId,
    workspace: { repository, review: { files }, actions: [], incoming: [], outgoing: [] },
  });
  card.openWorkspace();
  expect(document.querySelector('dialog')).toBeNull();
  reply(review.files);
  panel.querySelectorAll<HTMLButtonElement>('.git-navigation button')[1].click();
  const patch = panel.querySelector<HTMLElement>('.git-patch')!;
  patch.scrollTop = 23;
  card.refreshWorkspace();
  expect(panel.querySelector('.git-patch')).toBe(patch);
  reply([...review.files].reverse());
  expect(panel.querySelector('select')?.selectedIndex).toBe(0);
  expect(panel.querySelector('.git-patch')?.scrollTop).toBe(23);
  card.open('answer', 0);
  vi.advanceTimersByTime(61_000);
  expect(panel.querySelector('[role=alert]')).toBeTruthy();
  panel.querySelector<HTMLButtonElement>('[role=alert] button')!.click();
  expect(post.mock.calls.at(-1)![0]).toMatchObject({ type: 'bot-git-review', messageId: 'answer' });
  card.close();
  expect(panel.childElementCount).toBe(0);
});

it('reads only the selected working file, drops late responses and reuses viewed patches', () => {
  const post = vi.fn(), panel = document.createElement('main');
  document.body.append(panel);
  const card = new ConversationGitReview(post, vi.fn(), { panel });
  const files = review.files.map(({ hunks: _hunks, ...file }, i) => ({ ...file, fileId: 'key-' + i }));
  card.openWorkspace();
  card.receive({ type: 'bot-git-workspace-result', requestId: post.mock.calls.at(-1)![0].requestId,
    workspace: { repository, review: { files }, actions: [], incoming: [], outgoing: [] } });
  const first = post.mock.calls.at(-1)![0];
  expect(first).toEqual({ type: 'bot-git-workspace', requestId: expect.any(String), fileId: 'key-0' });
  panel.querySelectorAll<HTMLButtonElement>('.git-navigation button')[1].click();
  const second = post.mock.calls.at(-1)![0];
  expect(second.fileId).toBe('key-1');
  card.receive({ type: 'bot-git-workspace-result', requestId: first.requestId, file: review.files[0] });
  expect(panel.querySelector('.git-code')).toBeNull();
  card.receive({ type: 'bot-git-workspace-result', requestId: second.requestId, file: review.files[1] });
  expect(panel.querySelector('.git-patch')?.ariaLabel).toBe('image.png');
  panel.querySelectorAll<HTMLButtonElement>('.git-navigation button')[1].click();
  expect(post).toHaveBeenCalledTimes(3);
  card.close();
});

it('sends only preview tickets to the parent and ignores a late action after closing a different view', () => {
  const parent = vi.spyOn(window.parent, 'postMessage').mockImplementation(() => {});
  const post = vi.fn(), refresh = vi.fn(), card = new ConversationGitReview(post, refresh);
  card.openWorkspace('/repo');
  const request = post.mock.calls.at(-1)![0];
  expect(request).toMatchObject({ type: 'bot-git-workspace', workdir: '/repo' });
  card.receive({ type: 'bot-git-workspace-result', requestId: request.requestId,
    workspace: { repository: { ...repository, dirty: false, ahead: 0, upstream: 'origin/dev' }, review: { files: [] }, ticket: 'key', actions: ['sync'], incoming: [], outgoing: [] } });
  const sync = document.querySelector<HTMLButtonElement>('[data-action=sync]')!;
  expect(document.querySelector<HTMLButtonElement>('[data-action=push]')!.disabled).toBe(true);
  sync.click(); sync.click();
  expect(parent).toHaveBeenCalledTimes(1);
  const [action] = parent.mock.calls[0];
  expect(action).toEqual({ type: 'workflow-git-action', version: 1, ticket: 'key', action: 'sync', requestId: expect.any(String) });
  card.close();
  card.actionResult({ requestId: action.requestId, status: 'done' });
  expect(refresh).not.toHaveBeenCalled();
});
