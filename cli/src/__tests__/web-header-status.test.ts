// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';
import { updateRunningCount } from '../web/ui/history-status';
import type { ConversationSession, Project } from '../web/workflow-types';

const host = vi.hoisted(() => ({ postMessage: vi.fn(), getState: vi.fn(), setState: vi.fn(), reloadProject: vi.fn(), checkOutputPaths: vi.fn(async (paths: readonly string[]) => new Set(paths)) }));
vi.mock('../web/ui/host', () => ({ acquireProjectHost: () => host }));
const listeners: { target: EventTarget; type: string; listener: EventListenerOrEventListenerObject; options?: boolean | AddEventListenerOptions }[] = [];

function renderPage(name: string): HTMLElement {
  const source = ts.createSourceFile(name, readFileSync(path.join(import.meta.dirname, '../web/ui', `${name}.ts`), 'utf8'), ts.ScriptTarget.Latest, true);
  let template: ts.TemplateExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && ts.isPropertyAccessExpression(node.left) && node.left.expression.getText(source) === 'app'
      && node.left.name.text === 'innerHTML' && ts.isTemplateExpression(node.right)) { template = node.right; }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!template) { throw new Error(`Missing ${name} page template`); }
  // Interpolations contain labels and icons; the literal fragments define the layout.
  document.body.innerHTML = `<div id="app">${template.head.text}${template.templateSpans.map(span => span.literal.text).join('')}</div>`;
  const style = document.createElement('style');
  style.textContent = readFileSync(path.join(import.meta.dirname, '../web/ui/style.css'), 'utf8'); document.head.append(style);
  return document.querySelector<HTMLElement>('#app')!;
}

afterEach(() => {
  window.dispatchEvent(new Event('pagehide'));
  for (const { target, type, listener, options } of listeners.splice(0)) target.removeEventListener(type, listener, options);
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
  document.documentElement.removeAttribute('lang');
  document.body.replaceChildren(); document.head.replaceChildren();
});

it('keeps the assistant on the project background with a distinct history menu in both themes', () => {
  const app = renderPage('main');
  const theme = document.createElement('style');
  theme.textContent = readFileSync(path.join(import.meta.dirname, '../web/theme.css'), 'utf8');
  document.head.append(theme);
  const root = document.documentElement;
  const menu = app.querySelector<HTMLElement>('#project-menu')!;
  app.classList.add('menu-open');
  menu.hidden = false;
  try {
    for (const mode of ['light', 'dark']) {
      root.dataset.theme = mode;
      const colors = getComputedStyle(root);
      const main = colors.getPropertyValue('--vscode-editor-background').trim();
      const side = colors.getPropertyValue('--vscode-sideBar-background').trim();
      expect(main).toBe(mode === 'light' ? '#ffffff' : '#121314');
      expect(side).toBe(mode === 'light' ? '#f8f8f8' : '#171819');
      delete document.body.dataset.surface;
      const project = getComputedStyle(document.body).background;
      document.body.dataset.surface = 'assistant';
      expect(getComputedStyle(document.body).background).toBe(project);
      expect(getComputedStyle(menu).background).not.toBe(project);
    }
  } finally {
    delete root.dataset.theme;
    delete document.body.dataset.surface;
  }
});

it('keeps text input focus quiet only inside Studio and its Bot panels', () => {
  renderPage('main');
  const field = document.createElement('input');
  field.type = 'search';
  document.body.append(field);
  field.focus();
  const outline = () => getComputedStyle(field).outline;
  const standalone = outline();
  expect(standalone).not.toBe('none');
  try {
    document.body.dataset.accountHost = 'true';
    expect(outline()).toBe('none');
    document.body.dataset.remoteViewer = 'true';
    expect(outline()).toBe(standalone);
    delete document.body.dataset.accountHost;
    delete document.body.dataset.remoteViewer;
    document.body.classList.add('studio-embedded-bot-panel');
    expect(outline()).toBe('none');
  } finally {
    delete document.body.dataset.accountHost;
    delete document.body.dataset.remoteViewer;
    document.body.classList.remove('studio-embedded-bot-panel');
  }
});

it('keeps the composer disabled until its first conversation state can preserve a draft', () => {
  const app = renderPage('main');
  expect(app.querySelector<HTMLTextAreaElement>('#message')!.disabled).toBe(true);
  expect(app.querySelector<HTMLButtonElement>('#send')!.disabled).toBe(true);
});

it.each(['main', 'workflow-main'])('keeps the %s running count in the page header when the sidebar is hidden', name => {
  const app = renderPage(name), counter = app.querySelector<HTMLElement>('#running-count')!;
  const toolbar = app.querySelector<HTMLElement>('header.toolbar')!, sidebar = app.querySelector<HTMLElement>('#project-menu')!;
  expect(app.querySelectorAll('#running-count')).toHaveLength(1);
  expect(counter.parentElement).toBe(toolbar.querySelector(name === 'main' ? '.project-context' : '.toolbar-actions'));
  expect(sidebar.contains(counter)).toBe(false);
  updateRunningCount(counter, 2, 'Running: 2');
  const glyph = counter.firstElementChild;
  for (const open of [true, false, true]) {
    app.classList.toggle('menu-open', open);
    sidebar.hidden = !open;
    expect(counter.closest('[hidden]')).toBeNull();
    expect(getComputedStyle(counter).display).toBe('inline-flex');
    expect(getComputedStyle(counter).flexShrink).toBe('0');
    expect(getComputedStyle(counter).height).toBe(name === 'main' ? '16px' : '28px');
    expect(counter.textContent).toBe('2'); expect(counter.firstElementChild).toBe(glyph);
  }
  updateRunningCount(counter, 0, 'Running: 0'); expect(counter.hidden).toBe(true);
});

async function renderConversation(localWorkingFolders = false) {
  vi.resetModules(); vi.useFakeTimers(); host.getState.mockReturnValue(undefined);
  for (const target of [window, document]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, 'addEventListener').mockImplementation((type, listener, options) => {
      if (listener) listeners.push({ target, type, listener, options }); add(type, listener, options);
    });
  }
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }));
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  const matches = Element.prototype.matches;
  vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector) { return selector === ':popover-open' ? false : matches.call(this, selector); });
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  document.body.innerHTML = '<div id="app"></div>'; await import('../web/ui/main');
  const project: Project = { id: 'header', uri: 'studio-assistant:workspace', folderPath: '/assistant', name: 'steamharness assistant', projectType: 'bot', fields: [], entrypoints: [],
    entryId: 'main', aggregateName: 'Test', defaultEntry: 'main', entryRoot: '/assistant', entries: [],
    assistant: { workdir: '/workspace', roots: [{ uri: 'file:///workspace', folderPath: '/workspace', name: 'steamharness-lol' }] } };
  const sessions: ConversationSession[] = [
    { id: 'active', title: 'Find game information', activeRunId: 'run-one', messages: [{ id: 'input', role: 'user', content: 'Find information' }] },
    { id: 'other', title: 'Other conversation', activeRunId: 'run-two', messages: [] },
  ];
  const emit = (override: { project?: Project; sessions?: ConversationSession[]; activeId?: string; running?: boolean } = {}) => {
    const nextProject = override.project ?? project;
    const nextSessions = override.sessions ?? sessions;
    const activeId = override.activeId ?? 'active';
    const running = override.running ?? !!nextSessions.find(entry => entry.id === activeId)?.activeRunId;
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', project: nextProject, sessions: nextSessions, localWorkingFolders, activeId, running } }));
    for (const frame of frames.splice(0)) frame(0);
  };
  emit();
  return { project, sessions, emit };
}

it.each([
  ['en', 'Import Project', 'Opened folder: /other', 'Open working folder: /other'],
  ['zh-CN', '导入项目', '已打开文件夹：/other', '打开工作文件夹：/other'],
])('shows the selected folder in the transcript and opens it from history (%s)', async (language, importLabel, notice, openLabel) => {
  document.documentElement.lang = language;
  const { project, sessions, emit } = await renderConversation(true);
  project.conversation = {
    folderSelection: {
      enabled: true,
      options: [
        { id: '/workspace', name: 'Workspace', path: '/workspace' },
        { id: '/other', name: 'Other project', path: '/other' },
      ],
    },
  };
  sessions[0].messages = [];
  sessions[0].activeRunId = undefined;
  emit();

  const composer = document.querySelector<HTMLElement>('.composer')!;
  const composerWithFolderSelection = document.querySelector<HTMLElement>('.composer-with-folder-selection')!;
  const folderSelection = document.querySelector<HTMLElement>('#folder-selection')!;
  const current = document.querySelector<HTMLButtonElement>('#folder-selection-current')!;
  const clear = document.querySelector<HTMLButtonElement>('#folder-selection-clear')!;
  const popover = document.querySelector<HTMLElement>('#folder-selection-popover')!;
  const search = document.querySelector<HTMLInputElement>('#folder-selection-search')!;
  const list = document.querySelector<HTMLElement>('#folder-selection-list')!;
  const empty = document.querySelector<HTMLElement>('#folder-selection-empty')!;
  const importProject = document.querySelector<HTMLButtonElement>('#folder-selection-import-project')!;

  expect(document.querySelector('#folder-selection-computer')).toBeNull();
  expect(document.querySelector('#folder-selection-more')).toBeNull();
  expect(document.querySelector('#folder-selection-close')).toBeNull();
  expect(folderSelection.hidden).toBe(false);
  const contextBar = document.querySelector<HTMLElement>('.git-context')!;
  expect(contextBar.hidden).toBe(false);
  expect(composerWithFolderSelection.contains(folderSelection)).toBe(true);
  expect(composerWithFolderSelection.contains(composer)).toBe(true);
  expect(importProject.textContent).toContain(importLabel);
  expect(current.disabled).toBe(false);
  expect(clear.hidden).toBe(true);
  expect(clear.ariaLabel).toBe(language === 'en' ? 'Clear working folder' : '清除工作目录');
  expect(popover.hidden).toBe(true);
  expect(getComputedStyle(composer).overflow).not.toMatch(/hidden|clip/);

  current.click();
  expect(popover.hidden).toBe(false);
  expect(current.getAttribute('aria-expanded')).toBe('true');
  expect(list.querySelectorAll('.folder-selection-row')).toHaveLength(2);
  expect(document.querySelectorAll('.folder-selection-action')).toHaveLength(2);
  expect(document.activeElement).toBe(search);

  search.value = 'does-not-exist';
  search.dispatchEvent(new Event('input', { bubbles: true }));
  expect(list.querySelectorAll('.folder-selection-row')).toHaveLength(0);
  expect(empty.hidden).toBe(false);
  search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  expect(popover.hidden).toBe(false);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  expect(popover.hidden).toBe(true);
  expect(current.getAttribute('aria-expanded')).toBe('false');

  current.click();
  expect(popover.hidden).toBe(false);
  search.value = 'other';
  search.dispatchEvent(new Event('input', { bubbles: true }));
  search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
  expect(popover.hidden).toBe(false);
  search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  expect(folderSelection.hidden).toBe(false);
  expect(clear.hidden).toBe(false);
  expect(popover.hidden).toBe(true);
  expect(current.getAttribute('aria-expanded')).toBe('false');

  const input = document.querySelector<HTMLTextAreaElement>('#message')!;
  expect(document.activeElement).toBe(input);
  input.value = 'hello';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  host.postMessage.mockClear();
  document.querySelector<HTMLButtonElement>('#send')!.click();
  const sent = host.postMessage.mock.calls.find(([message]) => message.type === 'send')?.[0];
  expect(sent).toMatchObject({
    type: 'send', sessionId: 'active', text: 'hello', workdir: '/other',
  });

  expect(contextBar.hidden).toBe(true);
  expect(document.querySelector('.conversation-opened-folder')).toBeNull();
  sessions[0].workdir = sent.workdir;
  sessions[0].messages = [{ id: sent.requestId, role: 'user', content: sent.text, createdAt: Date.now() }];
  emit();
  expect(folderSelection.hidden).toBe(true);
  expect(contextBar.hidden).toBe(true);
  const transcript = document.getElementById('transcript-content')!;
  const openedFolder = transcript.firstElementChild!;
  expect(openedFolder.textContent).toBe(notice);
  expect(openedFolder.nextElementSibling?.querySelector('.message-content')?.textContent).toBe('hello');
  emit();
  expect(transcript.firstElementChild).toBe(openedFolder);
  expect(transcript.querySelectorAll('.conversation-opened-folder')).toHaveLength(1);
  const open = document.querySelector<HTMLButtonElement>('#session-list .conversation-folder-action')!;
  expect(open.ariaLabel).toBe(openLabel);
  expect(open.closest('.session')).toBeNull();
  const conversationRow = open.nextElementSibling as HTMLButtonElement;
  expect(conversationRow.querySelector('.session-title')?.textContent).toBe(sessions[0].title);
  expect(conversationRow.title).toBe(`${sessions[0].title}\n/other`);
  expect(conversationRow.ariaDescription).toBe('/other');
  host.postMessage.mockClear();
  open.click();
  expect(host.postMessage.mock.calls).toEqual([[{ type: 'conversation-open-folder', id: 'active', sessionId: 'active', projectUri: project.uri }]]);

  delete sessions[0].workdir;
  emit();
  expect(transcript.firstElementChild?.classList.contains('message')).toBe(true);
  expect(document.querySelector('#session-list .conversation-folder-action')).toBeNull();
  expect(conversationRow.title).toBe(sessions[0].title);
  expect(conversationRow.ariaDescription).toBeNull();
});

it.each(['en', 'zh-CN'])('shows worktree paths and creation details and opens the linked directory (%s)', async language => {
  document.documentElement.lang = language;
  const { sessions, emit } = await renderConversation(true);
  const tree = { source: '/Projects/example', id: '1a2b3c4d-abc', baseRef: 'refs/remotes/origin/topic', baseCommit: 'a'.repeat(40) };
  const workdir = '/storage/git-worktrees/project/1a2b3c4d-abc';
  sessions[0].workdir = workdir; sessions[0].gitWorktree = tree;
  emit();
  const folder = document.querySelector<HTMLButtonElement>('#assistant-folder')!;
  expect(folder.textContent).toBe('example (1a2b3c4d-abc)');
  expect(folder.title).toBe(workdir);
  const details = document.querySelector('.conversation-worktree')!;
  expect(Array.from(details.querySelectorAll('dd'), node => node.textContent)).toEqual([
    workdir, tree.source, 'origin/topic', language === 'en' ? 'Detached HEAD (no branch created)' : '未创建分支（分离 HEAD）', tree.id, tree.baseCommit,
  ]);
  expect(details.textContent).toContain(language === 'en' ? 'Starting branch' : '起始分支');
  const marker = document.querySelector('#session-list .session.active .sh-history-worktree');
  expect(marker?.getAttribute('aria-label')).toBe(language === 'en' ? 'Git worktree' : 'Git 工作树');
  expect(document.querySelectorAll('#session-list .sh-history-worktree')).toHaveLength(1);
  expect(document.querySelector('#session-list .session.active .sh-history-result')).toBeTruthy();
  emit();
  expect(document.querySelector('.conversation-worktree')).toBe(details);
  expect(document.querySelector('#session-list .sh-history-worktree')).toBe(marker);
  host.postMessage.mockClear(); folder.click();
  expect(host.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'conversation-open-folder', id: 'active' }));
  sessions[0].gitWorktree = { source: 'C:\\Projects\\example', branch: 'steamharness/' + tree.id };
  emit();
  expect(folder.textContent).toBe('example (1a2b3c4d-abc)');
  expect(document.querySelectorAll('.conversation-worktree dd')).toHaveLength(4);
  expect(document.querySelector('.conversation-worktree')?.textContent).toContain('steamharness/' + tree.id);
  delete sessions[0].gitWorktree;
  sessions[0].workdir = '/workspace';
  emit();
  expect(document.querySelector('.conversation-worktree')).toBeNull();
  expect(document.querySelector('#session-list .sh-history-worktree')).toBeNull();
  expect(folder.textContent).toBe('steamharness-lol');
});

it('ranks folder matches, keeps search focus during Arrow navigation, and confirms the highlighted item on Enter', async () => {
  const { project, sessions, emit } = await renderConversation(true);
  project.conversation = {
    folderSelection: {
      enabled: true,
      options: [
        { id: '/users/demo/files/sub', name: 'sub', path: '/users/demo/files/sub' },
        { id: '/users/demo/my-files', name: 'my-files', path: '/users/demo/my-files' },
        { id: '/users/demo/files-extra', name: 'files-extra', path: '/users/demo/files-extra' },
        { id: '/users/demo/files', name: 'files', path: '/users/demo/files' },
      ],
    },
  };
  sessions[0].messages = [];
  sessions[0].activeRunId = undefined;
  emit();

  const current = document.querySelector<HTMLButtonElement>('#folder-selection-current')!;
  const label = document.querySelector<HTMLElement>('#folder-selection-label')!;
  const popover = document.querySelector<HTMLElement>('#folder-selection-popover')!;
  const search = document.querySelector<HTMLInputElement>('#folder-selection-search')!;
  const list = document.querySelector<HTMLElement>('#folder-selection-list')!;
  const input = document.querySelector<HTMLTextAreaElement>('#message')!;

  current.click();
  expect(search.getAttribute('aria-expanded')).toBe('true');
  expect(search.getAttribute('aria-activedescendant')).toBe('folder-selection-option-0');

  search.value = 'files';
  search.dispatchEvent(new Event('input', { bubbles: true }));
  const rows = [...list.querySelectorAll<HTMLButtonElement>('.folder-selection-row')];
  expect(rows.map(row => row.textContent)).toEqual(['files', 'files-extra', 'my-files', 'sub']);
  expect(rows[0].dataset.active).toBe('true');
  expect(search.getAttribute('aria-activedescendant')).toBe('folder-selection-option-0');

  // ArrowDown and ArrowUp cycle the highlighted option while keeping focus in the search input.
  search.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  expect(document.activeElement).toBe(search);
  expect(rows[1].dataset.active).toBe('true');
  expect(search.getAttribute('aria-activedescendant')).toBe('folder-selection-option-1');

  search.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
  search.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
  expect(document.activeElement).toBe(search);
  expect(rows[3].dataset.active).toBe('true');
  expect(search.getAttribute('aria-activedescendant')).toBe('folder-selection-option-3');

  // Pointer hover syncs the highlighted item, and modifier/IME Enter does not confirm prematurely.
  rows[2].dispatchEvent(new Event('pointermove', { bubbles: true }));
  expect(rows[2].dataset.active).toBe('true');
  search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }));
  expect(popover.hidden).toBe(false);
  search.dispatchEvent(new Event('compositionstart', { bubbles: true }));
  search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  expect(popover.hidden).toBe(false);
  search.dispatchEvent(new Event('compositionend', { bubbles: true }));

  search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  expect(popover.hidden).toBe(true);
  expect(label.textContent).toBe('my-files');
  expect(document.activeElement).toBe(input);

  // Reopening highlights the currently selected folder by default.
  current.click();
  const reopenedRows = [...list.querySelectorAll<HTMLButtonElement>('.folder-selection-row')];
  expect(reopenedRows[1].dataset.active).toBe('true');
  expect(search.getAttribute('aria-activedescendant')).toBe('folder-selection-option-1');

  // Clicking the trailing clear button resets back to the unselected default state.
  const clear = document.querySelector<HTMLButtonElement>('#folder-selection-clear')!;
  expect(clear.hidden).toBe(false);
  clear.click();
  expect(clear.hidden).toBe(true);
  expect(popover.hidden).toBe(true);
  expect(label.textContent).toBe('Bot default working folder');
  expect(document.activeElement).toBe(current);
});

it('remembers the last selected working folder per project across new conversations and clears it on reset', async () => {
  const { project, sessions, emit } = await renderConversation(true);
  const options = [
    { id: '/workspace', name: 'Workspace', path: '/workspace' },
    { id: '/other', name: 'Other project', path: '/other' },
  ];
  project.conversation = { folderSelection: { enabled: true, options, lastWorkdir: '/workspace' } };
  sessions[0].messages = [];
  sessions[0].activeRunId = undefined;
  emit();

  const current = document.querySelector<HTMLButtonElement>('#folder-selection-current')!;
  const clear = document.querySelector<HTMLButtonElement>('#folder-selection-clear')!;
  const label = document.querySelector<HTMLElement>('#folder-selection-label')!;
  const list = document.querySelector<HTMLElement>('#folder-selection-list')!;
  const newButton = document.querySelector<HTMLButtonElement>('#new')!;

  // Restores the server-remembered working folder on an empty conversation.
  expect(label.textContent).toBe('Workspace');
  expect(current.title).toBe('/workspace');
  expect(clear.hidden).toBe(false);

  // Selecting another folder notifies the server and carries over into a new conversation in the same project.
  host.postMessage.mockClear();
  current.click();
  const rows = [...list.querySelectorAll<HTMLButtonElement>('.folder-selection-row')];
  expect(list.querySelector('[aria-selected="true"]')).toBe(rows[0]);
  rows[1].click();
  expect(label.textContent).toBe('Other project');
  expect(clear.hidden).toBe(false);
  const savedCall = host.postMessage.mock.calls.find(([message]) => message.type === 'set-last-workdir')?.[0];
  expect(savedCall).toMatchObject({ type: 'set-last-workdir', workdir: '/other' });

  // Stale server broadcast with the previous lastWorkdir must not override the pending selection.
  emit();
  expect(label.textContent).toBe('Other project');
  project.conversation.folderSelection!.lastWorkdir = '/other';
  emit();

  // Starting a new conversation in the same project automatically pre-selects /other.
  newButton.click();
  expect(label.textContent).toBe('Other project');
  expect(clear.hidden).toBe(false);

  // Switching to a different project must not leak the first project's remembered folder.
  const otherProject: Project = {
    ...project,
    id: 'different-bot',
    uri: 'file:///different-bot',
    folderPath: '/different-bot',
    name: 'Different Bot',
    conversation: { folderSelection: { enabled: true, options, lastWorkdir: null } },
  };
  const otherSessions: ConversationSession[] = [{ id: 'diff-1', title: 'New conversation', messages: [] }];
  emit({ project: otherProject, sessions: otherSessions, activeId: 'diff-1', running: false });
  expect(label.textContent).toBe('Bot default working folder');
  expect(clear.hidden).toBe(true);

  // Returning to the original project restores /other on an empty conversation, while existing conversations keep their own workdir.
  sessions[0].messages = [{ id: 'm1', role: 'user', content: 'Old message' }];
  sessions[0].workdir = undefined;
  sessions[1].messages = [];
  sessions[1].activeRunId = undefined;
  sessions[1].workdir = undefined;
  emit({ project, sessions, activeId: 'other', running: false });
  expect(label.textContent).toBe('Other project');
  expect(clear.hidden).toBe(false);
  expect(clear.disabled).toBe(false);

  // Clearing via the trailing x resets the remembered folder and prevents new conversations from reviving it.
  host.postMessage.mockClear();
  clear.click();
  expect(label.textContent).toBe('Bot default working folder');
  expect(clear.hidden).toBe(true);
  expect(host.postMessage.mock.calls.find(([message]) => message.type === 'set-last-workdir')?.[0]).toMatchObject({
    type: 'set-last-workdir', workdir: null,
  });

  // Even if a stale state with the old lastWorkdir arrives before confirmation, the cleared state stays cleared.
  emit({ project, sessions, activeId: 'other', running: false });
  expect(label.textContent).toBe('Bot default working folder');
  host.postMessage.mockClear();
  newButton.click();
  expect(label.textContent).toBe('Bot default working folder');
  expect(clear.hidden).toBe(true);

  // After clearing, sending in the new conversation omits workdir instead of reusing the cleared folder.
  const navigated = host.postMessage.mock.calls.find(([message]) => message.type === 'navigate')?.[0];
  expect(navigated?.id).toEqual(expect.any(String));
  window.dispatchEvent(new MessageEvent('message', { data: { type: 'navigated', requestId: navigated.requestId, activeId: navigated.id } }));
  emit({
    project: { ...project, conversation: { folderSelection: { enabled: true, options, lastWorkdir: null } } },
    sessions: [...sessions, { id: navigated.id, title: 'New conversation', messages: [] }],
    activeId: navigated.id,
    running: false,
  });
  const input = document.querySelector<HTMLTextAreaElement>('#message')!;
  input.value = 'default folder check';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  host.postMessage.mockClear();
  document.querySelector<HTMLButtonElement>('#send')!.click();
  const sent = host.postMessage.mock.calls.find(([message]) => message.type === 'send')?.[0];
  expect(sent).toMatchObject({ type: 'send', sessionId: navigated.id, text: 'default folder check' });
  expect(sent.workdir).toBeUndefined();
});

it('resolves relative output file links against the selected conversation workdir', async () => {
  const { project, sessions, emit } = await renderConversation(true);
  project.conversation = {
    folderSelection: {
      enabled: true,
      options: [{ id: '/other', name: 'Other project', path: '/other' }],
    },
  };
  sessions[0].workdir = '/other';
  sessions[0].messages = [
    { id: 'user-1', role: 'user', content: 'list files', createdAt: Date.now() },
    { id: 'assistant-1', role: 'assistant', content: 'See [note.md](note.md) and `sub/app.ts`', items: [{ id: 'agent-answer', kind: 'text', label: 'Response', content: 'See [note.md](note.md) and `sub/app.ts`' }], status: 'success', createdAt: Date.now() },
  ] as never;
  host.checkOutputPaths.mockClear();
  emit();
  await vi.waitFor(() => {
    expect(host.checkOutputPaths).toHaveBeenCalled();
  });
  const checked = host.checkOutputPaths.mock.calls.flatMap(([paths]) => paths);
  expect(checked).toContain('/other/note.md');
  expect(checked).toContain('/other/sub/app.ts');

  const link = [...document.querySelectorAll<HTMLAnchorElement>('.message a')].find(anchor => anchor.textContent === 'note.md')!;
  await vi.waitFor(() => expect(link.getAttribute('href')).toBe('#'));
  host.postMessage.mockClear();
  link.click();
  expect(host.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'open-path', path: '/other/note.md' }));
});

it('groups the assistant name and running count beside the workspace while preserving the conversation title', async () => {
  const { project, sessions, emit } = await renderConversation();
  const identity = document.querySelector<HTMLElement>('#project-identity')!, counter = document.querySelector<HTMLElement>('#running-count')!;
  expect(identity.textContent).toBe('steamharness-lol(steamharness assistant)');
  expect(identity.title).toBe(identity.textContent); expect(identity.hidden).toBe(false);
  expect(identity.nextElementSibling).toBe(counter); expect(counter.textContent).toBe('2');
  expect(document.querySelector('#conversation-title')!.textContent).toBe('Find game information');
  expect(document.querySelector('.toolbar-actions')!.contains(counter)).toBe(false);
  const glyph = counter.firstElementChild;
  project.assistant!.roots[0].name = 'Another workspace'; sessions[1].activeRunId = undefined; emit();
  expect(identity.textContent).toBe('Another workspace(steamharness assistant)');
  expect(counter.textContent).toBe('1'); expect(counter.firstElementChild).toBe(glyph);
  sessions[0].activeRunId = undefined; emit(); expect(counter.hidden).toBe(true);
  sessions[0].messages = []; emit();
  expect(identity.hidden).toBe(false); expect(identity.textContent).toBe('Another workspace(steamharness assistant)');
  project.assistant = undefined; project.name = 'Regular Bot'; emit();
  expect(identity.hidden).toBe(true); expect(document.querySelector('#conversation-title')!.textContent).toBe('Regular Bot');
  sessions[0].messages = [{ id: 'new', role: 'user', content: 'New message' }]; emit();
  expect(identity.hidden).toBe(false); expect(identity.textContent).toBe('Regular Bot');
  expect(document.querySelector<HTMLElement>('#assistant-folder')!.hidden).toBe(true);
});

it('places project reload immediately before the conversation avatar and prevents duplicate requests', async () => {
  await renderConversation();
  const actions = document.querySelector('.toolbar-actions')!;
  expect([...actions.children].map(element => element.id || element.className)).toEqual(['new', 'aggregate-navigation', 'project-toolbar-buttons']);
  expect(actions.querySelector('.aggregate-navigation > .entry-windows-button')).not.toBeNull();
  const button = actions.querySelector<HTMLButtonElement>('#project-reload')!;
  expect(button.nextElementSibling?.id).toBe('project-info');
  let fail!: (error: Error) => void;
  host.reloadProject.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  button.click(); button.click();
  expect(button.getAttribute('aria-busy')).toBe('true');
  expect(host.reloadProject).toHaveBeenCalledOnce();
  fail(new Error('Project is busy.')); await vi.advanceTimersByTimeAsync(0);
  expect(document.querySelector('#error')!.textContent).toBe('Project is busy.');
  expect(button.disabled).toBe(false);
});
