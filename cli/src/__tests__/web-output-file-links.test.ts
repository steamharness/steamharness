// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { bindOutputFileLinks, fileLinkTarget, webLinkTarget, type CheckOutputPaths } from '../web/ui/output-file-links';
import { markdownHtml } from '../web/ui/ui';

afterEach(() => { document.body.replaceChildren(); window.getSelection()?.removeAllRanges(); });
const checkPaths: CheckOutputPaths = async paths => new Set(paths);

it.each([
  ['configuration.json', { path: 'configuration.json' }],
  ['../src/main.ts:12:3', { path: '../src/main.ts', line: 12, column: 3 }],
  ['configuration.json:12', { path: 'configuration.json', line: 12 }],
  ['/work/a%20b/%E6%8A%A5%E5%91%8A.md#L24C5', { path: '/work/a b/报告.md', line: 24, column: 5 }],
  ['file:///work/a%20b%23c.md#L4-L8', { path: '/work/a b#c.md', line: 4 }],
  ['file://localhost/tmp/a.txt', { path: '/tmp/a.txt' }],
  ['C:\\Work\\main.ts:19:2', { path: 'C:\\Work\\main.ts', line: 19, column: 2 }],
  ['file:///C:/Work/a%20b.ts#L8', { path: 'C:/Work/a b.ts', line: 8 }],
  ['\\\\server\\share\\a.txt', { path: '\\\\server\\share\\a.txt' }],
  ['file://server/share/a%20b.txt', { path: '\\\\server\\share\\a b.txt' }],
] as const)('interprets local link %s without the page origin', (href, expected) => {
  expect(fileLinkTarget(href)).toEqual(expected);
});

it.each([
  '', '#section', '?tab=files', 'https://example.com/a.ts#L2', '//example.com/a.ts', 'mailto:user@example.com',
  'command:workbench.action.closeWindow', 'javascript:1', 'javascript:alert(1)', 'data:text/html,hello',
  'vscode://file/tmp/a.ts', 'javascript%3Aalert(1)', 'file:///tmp/a.ts?download=1', '/tmp/%00file', '/tmp/a\nfile',
  '/tmp/bad%escape', '/tmp/a.ts:0', '/tmp/a.ts:1:0', '/tmp/a.ts#L9007199254740992', '/'.repeat(4097),
])('does not treat %s as an editor file link', href => { expect(fileLinkTarget(href)).toBeUndefined(); });

it('retains sanitized file URI targets, opens managed attachments first, and keeps Web links external', async () => {
  const root = document.createElement('div'), file = vi.fn(), path = vi.fn(); document.body.append(root);
  root.innerHTML = markdownHtml('[config](file:///work/a%20b.json#L2C4) [managed](/work/attachment.pdf) [web](https://example.com/a.ts) [bad](javascript:alert%281%29)', [
    { id: 'wf_' + 'a'.repeat(32), path: '/work/attachment.pdf', name: 'attachment.pdf', mimeType: 'application/pdf',
      size: 1, kind: 'file', storage: 'local', createdAt: '', previewUrl: '/api/file/attachment' },
  ]);
  bindOutputFileLinks(root, { file, path, checkPaths });
  await Promise.resolve();
  const [local, managed, web, bad] = Array.from(root.querySelectorAll('a'));
  expect(local.hasAttribute('href')).toBe(true); local.click();
  expect(path).toHaveBeenLastCalledWith({ path: '/work/a b.json', line: 2, column: 4 });
  managed.click(); expect(file).toHaveBeenCalledWith('wf_' + 'a'.repeat(32)); expect(path).toHaveBeenCalledOnce();
  expect(web.target).toBe('_blank'); expect(web.rel).toBe('noopener noreferrer'); expect(bad.getAttribute('href')).toBeNull();
  expect(root.querySelector('script')).toBeNull();
});

it('links inline filenames and plain absolute paths while preserving code blocks, nested links and copied text', async () => {
  const text = '`configuration.json` and `src/main.ts:12:3` and `C:\\Work\\a b.ts`\n\nFile: /work/main.ts:4, 报告 /work/报告.md。\n\n`npm run build`\n\n```sh\ncat /work/main.ts\n```\n\n[already linked `src/main.ts`](/work/main.ts)';
  const root = document.createElement('div'), file = vi.fn(), path = vi.fn(); document.body.append(root);
  root.innerHTML = markdownHtml(text); const original = root.textContent;
  bindOutputFileLinks(root, { file, path, checkPaths });
  await Promise.resolve();
  expect(root.textContent).toBe(original); expect(root.querySelectorAll('a a')).toHaveLength(0);
  expect(root.querySelector('pre a')).toBeNull(); expect(root.querySelectorAll('a')).toHaveLength(6);
  root.querySelectorAll('a')[1].click(); expect(path).toHaveBeenLastCalledWith({ path: 'src/main.ts', line: 12, column: 3 });
  root.querySelectorAll('a')[2].click(); expect(path).toHaveBeenLastCalledWith({ path: 'C:\\Work\\a b.ts' });
  root.querySelectorAll('a')[3].click(); expect(path).toHaveBeenLastCalledWith({ path: '/work/main.ts', line: 4 });
  root.querySelectorAll('a')[4].click(); expect(path).toHaveBeenLastCalledWith({ path: '/work/报告.md' });
  const link = root.querySelector('a')!, selection = window.getSelection()!;
  const range = document.createRange(); range.selectNodeContents(link); selection.addRange(range);
  path.mockClear(); link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })); expect(path).not.toHaveBeenCalled();
  selection.removeAllRanges(); link.click(); expect(path).toHaveBeenCalledWith({ path: 'configuration.json' });
});

it('keeps Markdown rendering reusable by consumers without an editor callback', () => {
  const root = document.createElement('div'); root.innerHTML = markdownHtml('`configuration.json` [file](./configuration.json)');
  bindOutputFileLinks(root, { file() {} });
  expect(root.querySelectorAll('a[href]')).toHaveLength(0);
  expect(root.textContent?.trim()).toBe('configuration.json file');
});

it.each([
  ['raw.communitydragon.org', 'https://raw.communitydragon.org/'],
  ['wiki.leagueoflegends.com', 'https://wiki.leagueoflegends.com/'],
  ['op.gg/lol', 'https://op.gg/lol'],
  ['example.com:8443/data.json#L2', 'https://example.com:8443/data.json#L2'],
  ['www.example.md/guide', 'https://www.example.md/guide'],
  ['//example.com/file.ts', 'https://example.com/file.ts'],
  ['https://example.com/a%20b.json?q=1#L3', 'https://example.com/a%20b.json?q=1#L3'],
  ['https://example.com/a b.json', 'https://example.com/a%20b.json'],
  ['http://localhost:3000/path', 'http://localhost:3000/path'],
  ['localhost:3000/path', 'http://localhost:3000/path'],
  ['127.0.0.1:3000/path', 'http://127.0.0.1:3000/path'],
  ['[::1]:3000/path', 'http://[::1]:3000/path'],
])('routes website reference %s to the browser instead of the filesystem', (value, expected) => {
  expect(webLinkTarget(value)).toBe(expected);
  expect(fileLinkTarget(value)).toBeUndefined();
});

it.each([
  'configuration.json', 'README.md', 'settings.ini', 'project.config', 'main.test.ts', 'src/main.ts:12:3',
  'dbCmd.in', 'uni-app.framework', 'console.log', 'Array.prototype.map', 'user.name', 'module.exports',
  './example.com', '/tmp/raw.communitydragon.org', 'file:///tmp/example.com', 'C:\\Work\\main.ts',
  '\\\\server\\share\\file.txt', '#heading', 'javascript:alert(1)', 'data:text/html,hello', 'command:workbench.action.closeWindow',
  'javascript%3Aalert(1)', 'https://example.com/a\nfile', 'https://', 'https://example.com:invalid',
])('does not turn %s into a website', value => { expect(webLinkTarget(value)).toBeUndefined(); });

it.each([true, false])('keeps dotted identifiers inert in inline code (with editor: %s)', async editor => {
  const root = document.createElement('div'), browser = vi.fn(), path = vi.fn(), file = vi.fn();
  const check = vi.fn(checkPaths);
  document.body.append(root);
  root.innerHTML = markdownHtml([
    '子模块 `uni-app.framework`，查询条件 **`dbCmd.in`**。',
    '- `user.id` and `db.command.in`',
    '- `Array.prototype.map` and `Object.keys`',
    '', '| API | Field |', '| --- | --- |', '| `console.warn` | `item.module_path` |',
  ].join('\n'));
  const original = root.textContent;
  bindOutputFileLinks(root, { file, browser, ...(editor ? { path, checkPaths: check } : {}) });
  await Promise.resolve();
  expect(root.querySelectorAll('code')).toHaveLength(8);
  expect(root.querySelector('a')).toBeNull();
  for (const code of root.querySelectorAll('code')) {
    code.click();
    code.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
  }
  expect(root.textContent).toBe(original);
  expect(check).not.toHaveBeenCalled();
  expect(browser).not.toHaveBeenCalled();
  expect(path).not.toHaveBeenCalled();
  expect(file).not.toHaveBeenCalled();
});

it('distinguishes web and file references from code in the same reply', async () => {
  const root = document.createElement('div'), browser = vi.fn(), path = vi.fn();
  document.body.append(root);
  root.innerHTML = markdownHtml('`dbCmd.in` `uni-app.framework` `modules.json` `issue.js:11` `example.com` `https://example.in` [docs](example.in) [`dbCmd.in`](https://example.org/api)');
  bindOutputFileLinks(root, { file() {}, browser, path, checkPaths });
  await Promise.resolve();
  for (const link of root.querySelectorAll<HTMLAnchorElement>('a[href]')) link.click();
  expect(path.mock.calls).toEqual([[{ path: 'modules.json' }], [{ path: 'issue.js', line: 11 }]]);
  expect(browser.mock.calls).toEqual([['https://example.com/'], ['https://example.in/'], ['https://example.in/'], ['https://example.org/api']]);
});

it('opens inline and Markdown websites through the browser callback while retaining files, copying and code blocks', async () => {
  const root = document.createElement('div'), file = vi.fn(), path = vi.fn(), browser = vi.fn(); document.body.append(root);
  root.innerHTML = markdownHtml('`raw.communitydragon.org` [wiki](wiki.leagueoflegends.com) `op.gg/lol` `README.md` `./example.com` https://example.com/path\n\n```text\nraw.communitydragon.org\n```');
  const text = root.textContent;
  bindOutputFileLinks(root, { file, path, checkPaths, browser });
  await Promise.resolve();
  expect(root.textContent).toBe(text);
  expect(root.querySelector('pre a')).toBeNull();
  const links = Array.from(root.querySelectorAll('a'));
  links[0].click(); links[1].click(); links[2].click();
  expect(browser.mock.calls).toEqual([['https://raw.communitydragon.org/'], ['https://wiki.leagueoflegends.com/'], ['https://op.gg/lol']]);
  expect(path).not.toHaveBeenCalled();
  links[3].click(); links[4].click();
  expect(path.mock.calls).toEqual([[{ path: 'README.md' }], [{ path: './example.com' }]]);
  links[5].click(); expect(browser).toHaveBeenLastCalledWith('https://example.com/path');
  const selection = window.getSelection()!, range = document.createRange(); range.selectNodeContents(links[0]); selection.addRange(range);
  browser.mockClear(); links[0].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
  expect(browser).not.toHaveBeenCalled();
  selection.removeAllRanges();
  links[0].dispatchEvent(new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
  expect(browser).toHaveBeenCalledWith('https://raw.communitydragon.org/');
});

it('normalizes website links without an editor callback and keeps managed attachments ahead of website detection', () => {
  const root = document.createElement('div'), file = vi.fn(), browser = vi.fn(); document.body.append(root);
  root.innerHTML = markdownHtml('`raw.communitydragon.org` [attachment](https://example.com/attachment.pdf)', [{
    id: 'wf_' + 'b'.repeat(32), path: '/work/attachment.pdf', url: 'https://example.com/attachment.pdf', name: 'attachment.pdf',
    mimeType: 'application/pdf', size: 1, kind: 'file', storage: 'local', createdAt: '', previewUrl: '/api/file/attachment',
  }]);
  bindOutputFileLinks(root, { file, browser });
  const links = root.querySelectorAll('a');
  expect(links[0].href).toBe('https://raw.communitydragon.org/'); links[0].click();
  links[1].click(); expect(file).toHaveBeenCalledWith('wf_' + 'b'.repeat(32)); expect(browser).toHaveBeenCalledOnce();
});


it('links only confirmed paths in an older reply and keeps unresolved references as copyable text', async () => {
  const root = document.createElement('div'), open = vi.fn(); document.body.append(root);
  const absolute = '/work/handbook/01_入门.md';
  root.innerHTML = markdownHtml([
    '- `handbook/01_入门.md`', '- `2.1_只给文件名.md`', '- `handbook/`',
    `- [第一章](${absolute}#L3C2)`, `- ${absolute}:4`, '- [档案](/work/missing.pdf)', '- https://example.com/',
  ].join('\n'));
  const original = root.textContent;
  let respond!: (paths: ReadonlySet<string>) => void;
  const checkPaths = vi.fn((_paths: readonly string[]) => new Promise<ReadonlySet<string>>(resolve => { respond = resolve; }));
  bindOutputFileLinks(root, { file() {}, path: open, checkPaths });
  expect(checkPaths).toHaveBeenCalledOnce();
  expect(new Set(checkPaths.mock.lastCall?.[0])).toEqual(new Set(['handbook/01_入门.md', '2.1_只给文件名.md', 'handbook/', absolute, '/work/missing.pdf']));
  expect([...root.querySelectorAll('a[href]')].map(link => link.textContent)).toEqual(['https://example.com/']);
  const selection = window.getSelection()!, first = root.querySelector('a:not([href]) code')!.firstChild!;
  selection.setBaseAndExtent(first, 0, first, 3);
  respond(new Set([absolute, 'handbook/'])); await Promise.resolve();
  const links = [...root.querySelectorAll<HTMLAnchorElement>('a[href]')];
  expect(links.map(link => link.textContent)).toEqual(['handbook/', '第一章', `${absolute}:4`, 'https://example.com/']);
  expect(root.textContent).toBe(original);
  expect(selection.anchorNode).toBe(first); expect(selection.toString()).toBe('han');
  selection.removeAllRanges(); links[0].click(); links[1].click(); links[2].click();
  expect(open.mock.calls).toEqual([[{ path: 'handbook/' }], [{ path: absolute, line: 3, column: 2 }], [{ path: absolute, line: 4 }]]);
});

it('ignores availability results for replaced streaming output and leaves host failures as text', async () => {
  const root = document.createElement('div'), open = vi.fn(); document.body.append(root);
  root.innerHTML = markdownHtml('[old](/work/old.md)');
  const old = root.querySelector('a')!;
  bindOutputFileLinks(root, { file() {}, path: open, checkPaths });
  root.innerHTML = markdownHtml('[new](/work/new.md)');
  bindOutputFileLinks(root, { file() {}, path: open, checkPaths: async () => { throw new Error('unavailable'); } });
  await Promise.resolve();
  expect(old.hasAttribute('href')).toBe(false);
  expect(root.querySelector('a[href]')).toBeNull();
  root.querySelector('a')!.click(); expect(open).not.toHaveBeenCalled();
});
