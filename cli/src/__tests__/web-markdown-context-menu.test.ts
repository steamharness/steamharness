// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { initI18n } from '@steamharness/i18n';
import { MarkdownContextMenu, type MarkdownMenuRequest } from '../web/ui/markdown-context-menu';
import { bindOutputFileLinks } from '../web/ui/output-file-links';
import { markdownFor } from '../web/ui/ui';
import { setDocumentMarkdown } from '../web/ui/markdown-links';

afterEach(() => {
  document.body.replaceChildren(); window.getSelection()?.removeAllRanges();
  vi.restoreAllMocks(); initI18n({ preference: 'en' });
});

function fixture(source: string) {
  const root = document.createElement('div'), copy = vi.fn(), browser = vi.fn(), path = vi.fn(), file = vi.fn();
  root.className = 'message-content'; document.body.append(root);
  root.innerHTML = markdownFor(root, source);
  bindOutputFileLinks(root, { browser, file, path, checkPaths: async () => new Set(['src/hello world.ts']) });
  const menu = new MarkdownContextMenu(copy);
  let last: MarkdownMenuRequest;
  const open = (selector: string) => {
    const target = root.querySelector<HTMLElement>(selector)!;
    target.addEventListener('contextmenu', event => menu.open(event, request => { last = request; }), { once: true });
    expect(target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 32, clientY: 56 }))).toBe(false);
    return last;
  };
  return { root, copy, browser, path, file, menu, open };
}

it('routes the exact confirmed file reference, and keeps missing paths and code identifiers inert', async () => {
  const { path, browser, copy, menu, open } = fixture('[**source**](src/hello%20world.ts#L9C2) [missing](no.ts) `uni-app.framework` `dbCmd.in`');
  expect(open('strong').actions).not.toContain('open');
  await Promise.resolve();
  const confirmed = open('strong');
  expect(confirmed.actions).toContain('copyPath');
  expect(JSON.stringify(confirmed)).not.toContain('hello');
  menu.run(confirmed.requestId, 'open'); menu.run(confirmed.requestId, 'open');
  expect(path).toHaveBeenCalledExactlyOnceWith({ path: 'src/hello world.ts', line: 9, column: 2 });
  menu.run(open('strong').requestId, 'copyPath');
  expect(copy).toHaveBeenCalledWith('src/hello world.ts');
  expect(open('a:nth-of-type(2)').actions).not.toContain('open');
  for (const selector of ['code:first-of-type', 'code:last-of-type']) {
    const request = open(selector);
    expect(request.actions).toEqual(['copyCode', 'copyMarkdown', 'selectAll']);
    menu.run(request.requestId, 'openLink');
  }
  expect(browser).not.toHaveBeenCalled();
});

it('snapshots selection even when menu focus clears it, keeps links functional and selects only the current response', () => {
  const source = '正文 [**API 参考**](https://example.org/api) 结束';
  const { root, copy, browser, menu, open } = fixture(source);
  document.body.append('other message');
  const selection = window.getSelection()!, node = root.querySelector('strong')!.firstChild!;
  selection.setBaseAndExtent(node, 0, node, 3);
  const request = open('strong');
  expect(request.actions).toEqual(expect.arrayContaining(['copy', 'openLink', 'copyLink', 'copyLinkText']));
  expect(JSON.stringify(request)).not.toContain('example.org');
  selection.removeAllRanges();
  menu.run(request.requestId, 'copy'); expect(copy).toHaveBeenLastCalledWith('API');
  menu.run(open('strong').requestId, 'copyLink'); expect(copy).toHaveBeenLastCalledWith('https://example.org/api');
  menu.run(open('strong').requestId, 'copyLinkText'); expect(copy).toHaveBeenLastCalledWith('API 参考');
  menu.run(open('strong').requestId, 'openLink'); expect(browser).toHaveBeenCalledExactlyOnceWith('https://example.org/api');
  menu.run(open('p').requestId, 'copyMarkdown'); expect(copy).toHaveBeenLastCalledWith(source);
  menu.run(open('p').requestId, 'selectAll'); expect(selection.toString().trim()).toBe('正文 API 参考 结束');
});

it('copies code and math from the right-clicked content, ignoring replaced, closed and unrelated menus', () => {
  const { root, copy, menu, open } = fixture('```js\n  first();\n  second();\n```\n\n$x^2$');
  menu.run(open('code').requestId, 'copyCode');
  expect(copy).toHaveBeenCalledWith('  first();\n  second();\n');
  const stale = open('code'), current = open('.katex-html');
  menu.run(stale.requestId, 'copyCode');
  menu.run(current.requestId, 'copyFormula');
  expect(copy).toHaveBeenLastCalledWith('x^2');
  const cancelled = open('pre'); menu.close(); menu.run(cancelled.requestId, 'copyMarkdown');
  const detached = open('code'); root.replaceChildren(); menu.run(detached.requestId, 'copyCode');
  expect(copy).toHaveBeenCalledTimes(2);
});

it('opens anchored headings and document links through their existing handlers', () => {
  const { root, menu, open, browser, copy } = fixture('');
  const source = '[TOC](#intro) [file](../other.md) [external](https://example.org/docs)\n\n# Intro';
  setDocumentMarkdown(root, markdownFor(root, source), [], browser);
  const heading = root.querySelector('h1')!; heading.scrollIntoView = vi.fn();
  menu.run(open('a').requestId, 'openLink'); expect(heading.scrollIntoView).toHaveBeenCalledOnce();
  const local = open('a:nth-of-type(2)');
  expect(local.actions).not.toContain('open');
  menu.run(local.requestId, 'copyPath'); expect(copy).toHaveBeenCalledWith('../other.md');
  menu.run(open('a:last-child').requestId, 'openLink'); expect(browser).toHaveBeenCalledWith('https://example.org/docs');
});

it.each(['en', 'zh-CN'] as const)('provides a keyboard-accessible fallback without a Studio host (%s)', language => {
  initI18n({ preference: language });
  const { root, menu, copy } = fixture('`const value = 1;`');
  Object.defineProperty(HTMLElement.prototype, 'showPopover', { value: () => {}, configurable: true });
  try {
    root.addEventListener('contextmenu', event => menu.open(event));
    root.querySelector('code')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    const buttons = document.querySelectorAll<HTMLButtonElement>('.markdown-context-menu button');
    expect(buttons[0].textContent).toBe(language === 'en' ? 'Copy code' : '复制代码');
    expect(document.activeElement).toBe(buttons[0]);
    buttons[0].dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'End' }));
    expect(document.activeElement).toBe(buttons[2]);
    buttons[1].click();
    expect(copy).toHaveBeenCalledWith('`const value = 1;`');
    expect(document.querySelector('.markdown-context-menu')).toBeNull();
  } finally { Reflect.deleteProperty(HTMLElement.prototype, 'showPopover'); }
});
