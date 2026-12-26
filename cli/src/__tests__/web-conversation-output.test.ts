// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { initI18n } from '@steamharness/i18n';
import { ConversationOutput } from '../web/ui/conversation-output';
import { activeAgentActivity } from '../web/ui/agent-activity';
import type { Attachment, ConversationMessage, OutputItem } from '../web/workflow-types';
import { markdownHtml } from '../web/ui/ui';

const outputs: ConversationOutput[] = [];
afterEach(() => { for (const output of outputs.splice(0)) output.dispose(); document.body.replaceChildren(); });

it('keeps streamed Bot equations together even when = and - look like Markdown blocks', () => {
  const root = document.createElement('div');
  const output = new ConversationOutput(root, { copy() {}, plan() {}, file() {}, image() {}, resource() {} });
  outputs.push(output);
  const render = (content: string) => output.update({ role: 'assistant', id: 'reply', status: 'running',
    content: '', items: [{ id: 'answer', contentType: 'markdown', content }] }, 'p', 'main', 's', []);
  const start = String.raw`### 3. \(\omega x_i\) 和 \(-\omega x_r\) 是从哪里来的
GSSA 的微分性质是：
\[
\frac{d x_n}{dt}
=
\left\langle\frac{dx}{dt}\right\rangle_n
- jn\omega x_n`;
  render(start);
  expect(root.querySelector('h1, ul')).toBeNull();
  expect(root.textContent).toContain(String.raw`\frac{d x_n}{dt}`);
  render(start + '\n\\]\n对基波 (n=1)：');
  expect(root.querySelectorAll('h3 .katex')).toHaveLength(2);
  expect(root.querySelector('h1, ul')).toBeNull();
  expect(root.querySelectorAll('.katex-display math mfrac')).toHaveLength(2);
  expect(root.querySelector('.katex-display math msub')).not.toBeNull();
  expect(root.querySelector('p:last-child')?.textContent).toBe('对基波 (n=1)：');
});

it('toggles read details from the filename and only opens the checked link in the reply', async () => {
  const root = document.createElement('div'); document.body.append(root);
  const path = vi.fn(), resource = vi.fn(), copy = vi.fn();
  const output = new ConversationOutput(root, { copy, plan() {}, file() {}, image() {}, resource, path,
    checkPaths: async paths => new Set(paths) }); outputs.push(output);
  const file = 'src/example.js';
  const read = (status: string): OutputItem => ({ id: 'read', collapsed: true, metadata: { kind: 'agent-part', partType: 'tool' },
    content: { tool: 'read', status, input: { path: file }, output: status === 'success' ? 'export const value = 1;' : undefined } });
  output.update({ role: 'assistant', content: '', status: 'running', items: [read('running')] }, 'p', 'main', 's', []);
  output.update({ role: 'assistant', content: '', status: 'success', items: [read('success'),
    { id: 'reply', contentType: 'markdown', content: 'See `src/example.js:42`' }] }, 'p', 'main', 's', []);

  const row = root.querySelector<HTMLDetailsElement>('.agent-activity-item')!;
  const title = row.querySelector<HTMLElement>('.activity-title')!;
  expect(title.textContent).toContain(file);
  expect(row.querySelector('summary :is(a, button)')).toBeNull();
  expect(root.querySelector('.resource-card')).toBeNull();
  title.click();
  expect(row.open).toBe(true);
  await vi.waitFor(() => expect(row.querySelector('.activity-body pre')?.textContent).toContain(file));
  expect(row.querySelector('.activity-body a')).toBeNull();
  row.querySelector<HTMLButtonElement>('.activity-section:last-child button')!.click();
  expect(copy).toHaveBeenCalledWith('export const value = 1;', expect.any(HTMLButtonElement));
  title.click();
  expect(row.open).toBe(false);
  expect(resource).not.toHaveBeenCalled();
  expect(path).not.toHaveBeenCalled();
  root.querySelector<HTMLAnchorElement>('.message-content a[href]')!.click();
  expect(path).toHaveBeenCalledExactlyOnceWith({ path: file, line: 42 });
});

const imagePart = { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' };
function readImage(id: string, path: string, status = 'success', parts = [imagePart]): OutputItem {
  return { id, metadata: { kind: 'agent-part', partType: 'tool', status }, collapsed: true, contentType: 'json',
    content: { tool: 'read', input: { path }, status, output: { content: parts, details: { path } } } };
}

it.each(['en', 'zh-CN'] as const)('groups only consecutive successful image results and reuses the viewed bytes in the reply (%s)', language => {
  initI18n({ preference: language });
  try {
    const root = document.createElement('div'), image = vi.fn(), loadImage = vi.fn(); document.body.append(root);
    const output = new ConversationOutput(root, { copy() {}, plan() {}, file() {}, image, loadImage, resource() {} }); outputs.push(output);
    const first = readImage('first', '/work/Light mode (final).png'), second = readImage('second', 'C:\\Work\\dark.png');
    const message: ConversationMessage = { role: 'assistant', id: 'answer', content: '', status: 'running', items: [readImage('first', 'a.png', 'running')] };
    const render = (items: OutputItem[]) => output.update({ ...message, items }, 'p', 'main', 'session', []);
    render(message.items!); expect(root.querySelector('.viewed-images')).toBeNull();
    render([first]);
    const group = root.querySelector<HTMLDetailsElement>('.viewed-images')!;
    expect(group.open).toBe(true);
    expect(group.querySelector('summary')?.textContent).toBe(language === 'en' ? 'Viewed 1 image' : '已查看 1 张图片');
    group.open = false;
    const thumbnail = group.querySelector('img')!;
    const text: OutputItem = { id: 'text', contentType: 'markdown', content: '![Light](</work/Light mode (final).png>)\n\n![Dark](C:/Work/dark.png)' };
    const items = [first, second, readImage('fail', 'failed.png', 'failed'), readImage('third', 'both.png', 'success', [imagePart, imagePart]), text];
    render(items);
    expect(root.querySelectorAll('.viewed-images')).toHaveLength(2);
    expect(group.open).toBe(false); group.open = true;
    expect(group.querySelector('summary')?.textContent).toBe(language === 'en' ? 'Viewed 2 images' : '已查看 2 张图片');
    expect(group.querySelector('img')).toBe(thumbnail);
    expect(group.querySelectorAll('img')).toHaveLength(2);
    expect(root.querySelector('[data-item-id=fail]')?.closest('.viewed-images')).toBeNull();
    expect(root.querySelector('.viewed-images:last-of-type')?.querySelectorAll('img')).toHaveLength(2);
    const details = group.querySelector('details')!; details.open = true; details.dispatchEvent(new Event('toggle'));
    expect(details.textContent).toContain('/work/Light mode (final).png'); expect(details.textContent).not.toContain(imagePart.data);
    const previews = root.querySelectorAll<HTMLImageElement>('.message-content img');
    expect(previews).toHaveLength(2); expect(loadImage).not.toHaveBeenCalled();
    const src = `data:image/png;base64,${imagePart.data}`;
    expect(previews[0].src).toBe(src); expect(previews[1].src).toBe(src);
    thumbnail.click(); expect(image).toHaveBeenCalledWith(src, 'Light mode (final).png');
    previews[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })); expect(image).toHaveBeenCalledWith(src, 'Dark');
    output.update({ ...message, status: 'success', items }, 'p', 'main', 'session', [], 'local', undefined, true);
    expect(root.querySelector('.conversation-process .viewed-images')).toBe(group);
    expect(root.querySelector(':scope > .message-content img')).toBe(previews[0]);
    const history = document.createElement('div'); document.body.append(history);
    const replay = new ConversationOutput(history, { copy() {}, plan() {}, file() {}, image, loadImage, resource() {} }); outputs.push(replay);
    replay.update({ ...message, status: 'success', items: structuredClone(items) }, 'p', 'main', 'session', []);
    expect(history.querySelectorAll('.viewed-images img')).toHaveLength(4);
    expect(history.querySelector<HTMLImageElement>('.message-content img')?.src).toBe(src);
    expect(loadImage).not.toHaveBeenCalled();
  } finally { initI18n({ preference: 'en' }); }
});

it('defers offscreen reply images, cancels discarded requests and ignores results from a previous turn', async () => {
  const root = document.createElement('div'); document.body.append(root);
  let enter: (target: Element) => void;
  const disconnect = vi.fn();
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (entries: { target: Element; isIntersecting: boolean }[]) => void) {
      enter = target => callback([{ target, isIntersecting: true }]);
    }
    observe() {} unobserve() {} disconnect = disconnect;
  });
  try {
    let finish: (value: Blob) => void;
    const loadImage = vi.fn((_session: string, _message: string, _path: string, _signal: AbortSignal) => new Promise<Blob>(resolve => { finish = resolve; }));
    const output = new ConversationOutput(root, { copy() {}, plan() {}, file() {}, image() {}, loadImage, resource() {} });
    const update = (content: string) => output.update({ role: 'assistant', id: 'reply', content }, 'p', 'main', 's', []);
    const preview = '![Preview](/work/preview.png)';
    update(preview);
    const deferred = root.querySelector('img')!;
    update(preview + ' continued');
    expect(root.querySelector('img')).toBe(deferred);
    expect(loadImage).not.toHaveBeenCalled();
    enter!(deferred);
    expect(loadImage).toHaveBeenCalledTimes(1);
    update('Replaced');
    expect(loadImage.mock.calls[0][3].aborted).toBe(true);
    finish!(new Blob(['stale'], { type: 'image/png' })); await Promise.resolve();
    expect(root.textContent?.trim()).toBe('Replaced');
    output.dispose(); expect(disconnect).toHaveBeenCalledOnce();
  } finally { vi.unstubAllGlobals(); }
});

it('loads a generated image once while streaming, keeps ordinary links and code intact, and releases the object URL', async () => {
  const root = document.createElement('div'), image = vi.fn(); document.body.append(root);
  const loadImage = vi.fn(async () => new Blob(['png'], { type: 'image/png' }));
  const revoke = vi.fn();
  vi.stubGlobal('URL', class extends URL { static createObjectURL() { return 'blob:preview'; } static revokeObjectURL = revoke; });
  try {
    const output = new ConversationOutput(root, { copy() {}, plan() {}, file() {}, image, loadImage, resource() {} }); outputs.push(output);
    const content = '![外观](</work/图%20片.png>)\n\n[link](/work/other.png)\n\n`![code](/work/other.png)`';
    const render = (text: string) => output.update({ role: 'assistant', id: 'reply', status: 'running', content: text }, 'p', 'main', 's', []);
    render(content);
    const preview = root.querySelector('img')!;
    render(content + '\n\nNext');
    expect(root.querySelector('img')).toBe(preview);
    expect(loadImage).toHaveBeenCalledTimes(1);
    expect(loadImage).toHaveBeenCalledWith('s', 'reply', '/work/图 片.png', expect.any(AbortSignal));
    expect(root.querySelector('img')!.hasAttribute('src')).toBe(false);
    await vi.waitFor(() => expect(root.querySelector('img')?.src).toBe('blob:preview'));
    render(content + '\n\nNext paragraph');
    expect(root.querySelector('img')).toBe(preview);
    expect(preview.src).toBe('blob:preview');
    preview.click(); expect(image).toHaveBeenCalledExactlyOnceWith('blob:preview', '外观');
    expect(root.querySelector('code')?.textContent).toContain('![code]');
    render('Done'); expect(revoke).toHaveBeenCalledWith('blob:preview');
  } finally { vi.unstubAllGlobals(); }
});

it('keeps distinct previews in a streaming Markdown item and replaces only changed sources', () => {
  const root = document.createElement('div'), image = vi.fn(); document.body.append(root);
  const output = new ConversationOutput(root, { copy() {}, plan() {}, file() {}, image, resource() {} }); outputs.push(output);
  const render = (content: string, status = 'running') => output.update({ role: 'assistant', id: 'answer', content: '', status,
    items: [readImage('read', '/work/mobile.png'), { id: 'text', contentType: 'markdown', content }] }, 'p', 'main', 's', []);
  const previews = () => [...root.querySelectorAll<HTMLImageElement>('.message-content img')];
  const mobile = '![Mobile](/work/mobile.png)', dark = '![Dark](https://example.com/dark.png)';
  render(`${mobile}\n\n${dark}\n\n${mobile}`);
  const [first, second, third] = previews();
  render(`${mobile}\n\n${dark}\n\n${mobile} continued`);
  expect(previews()[0]).toBe(first); expect(previews()[1]).toBe(second); expect(previews()[2]).toBe(third);
  render(`${mobile}\n\n![Light](https://example.com/light.png)\n\n${mobile} continued\n\nDone`, 'success');
  expect(previews()[0]).toBe(first); expect(previews()[2]).toBe(third);
  expect(previews()[1].src).toBe('https://example.com/light.png');
  expect(second.isConnected).toBe(false);
  third.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
  expect(image).toHaveBeenCalledExactlyOnceWith(`data:image/png;base64,${imagePart.data}`, 'Mobile');
});

it('falls back to a checked file link without issuing browser requests to local paths', async () => {
  const root = document.createElement('div'); document.body.append(root);
  const loadImage = vi.fn().mockRejectedValue(new Error('Missing')), path = vi.fn();
  const output = new ConversationOutput(root, { copy() {}, plan() {}, file() {}, image() {}, loadImage, resource() {}, path,
    checkPaths: async paths => new Set(paths) }); outputs.push(output);
  const content = '![missing](/work/no.png)\n\n![invalid](/work/../private.png)\n\n![doc](/work/file.txt)';
  const render = (suffix: string) => output.update({ role: 'assistant', id: 'reply', content: content + suffix }, 'p', 'main', 's', []);
  render('');
  expect(loadImage).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(root.querySelector('.image-unavailable a[href]')).not.toBeNull());
  root.querySelector('a')!.click(); expect(path).toHaveBeenCalledWith({ path: '/work/no.png' });
  expect(root.querySelector('img')).toBeNull();
  const next = '\n\n![Next](https://example.com/next.png)';
  render(next);
  await vi.waitFor(() => expect(root.querySelector('.image-unavailable')).not.toBeNull());
  const preview = root.querySelector('img')!;
  render(next + ' more');
  expect(root.querySelector('img:last-child[src]')).toBe(preview);
  expect(loadImage).toHaveBeenCalledTimes(1);
});

it.each(['en', 'zh-CN'] as const)('uses one stable Bot spinner without repeating the active command in %s', language => {
  initI18n({ preference: language });
  try {
    const root = document.createElement('div'); document.body.append(root);
    const output = new ConversationOutput(root, { runningIconOnly: true, copy() {}, plan() {}, file() {}, image() {}, resource() {} }); outputs.push(output);
    const render = (status: string, items: OutputItem[] = [], cancelRequested = false) =>
      output.update({ role: 'assistant', status, content: '', items, cancelRequested }, 'project', 'main', 'session', []);
    render('sending');
    const label = root.querySelector('.pending-label')!;
    const spinner = root.querySelector('.pending > .codicon-loading')!;
    expect(label.classList.contains('sr-only')).toBe(false);
    expect(spinner.getAttribute('aria-hidden')).toBe('true');
    render('running');
    expect(label.classList.contains('sr-only')).toBe(true);
    expect(label.getAttribute('role')).toBe('status');
    expect(label.textContent).toBe(language === 'en' ? 'Running' : '运行中');
    const command: OutputItem = { id: 'tool', metadata: { kind: 'agent-part', partType: 'tool', status: 'running' },
      content: { tool: 'bash', input: { command: 'echo fixture' } } };
    render('running', [command]);
    expect(root.querySelector('.pending > .codicon-loading')).toBe(spinner);
    expect(root.querySelector('.pending-label.sr-only')).toBe(label);
    expect(root.querySelector('.pending')?.textContent).not.toContain('echo fixture');
    expect(root.querySelector('[data-kind="command"] summary')?.textContent).toContain('echo fixture');
    render('running', [command], true);
    expect(label.classList.contains('sr-only')).toBe(false);
    expect(label.textContent).toBe(language === 'en' ? 'Stopping...' : '正在停止...');
    render('aborted', [command]);
    expect(root.querySelector('.pending')).toBeNull();
  } finally { initI18n({ preference: 'en' }); }
});

it('replaces live progress with a large inline image, clears running state and restores the image from history', () => {
  const root = document.createElement('div'), image = vi.fn(); document.body.append(root);
  const output = new ConversationOutput(root, { copy() {}, plan() {}, file() {}, image, resource() {} }); outputs.push(output);
  const item: OutputItem = { id: 'grid-result', title: 'Output', contentType: 'markdown', collapsed: false, content: 'Completed 16 / 16 tiles' };
  output.update({ role: 'assistant', status: 'running', content: '', items: [item] }, 'project', 'main', 'run', []);
  expect(root.querySelector('.pending')).not.toBeNull();
  const src = `data:image/png;base64,${'A'.repeat(8 * 1024 * 1024)}`;
  const message: ConversationMessage = { role: 'assistant', status: 'success', content: '', items: [
    { ...item, content: `## Highlighted map\n\n![Highlighted map](${src})\n\n16 regions analyzed.` },
    { id: 'grid-details', title: 'Coordinates', contentType: 'json', collapsed: true, content: { cells: 16 } },
  ] };
  expect(() => output.update(message, 'project', 'main', 'run', [])).not.toThrow();
  expect(root.querySelector('.pending')).toBeNull();
  expect(root.querySelector('img')?.getAttribute('src')).toBe(src);
  root.querySelector('img')!.click(); expect(image).toHaveBeenCalledWith(src, 'Highlighted map');
  const replayRoot = document.createElement('div'); document.body.append(replayRoot);
  const replay = new ConversationOutput(replayRoot, { copy() {}, plan() {}, file() {}, image() {}, resource() {} }); outputs.push(replay);
  replay.update(message, 'project', 'main', 'run', []);
  expect(replayRoot.querySelector('img')?.getAttribute('src')).toBe(src);
  expect(replayRoot.querySelector('.pending')).toBeNull();
}, 15000);

it('preserves embedded URLs in references, HTML and code while sanitizing the restored HTML', () => {
  const src = 'data:image/png;base64,QUJDRA==';
  const html = markdownHtml(`![map][frame]\n\n[frame]: ${src}\n\n<img src="${src}" onerror="alert(1)">\n\n\`\`\`text\n${src}\n\`\`\`\n\n<a href="data:text/html;base64,PHNjcmlwdD4=">unsafe</a>`);
  const root = document.createElement('div'); root.innerHTML = html;
  expect([...root.querySelectorAll('img')].map(image => image.getAttribute('src'))).toEqual([src, src]);
  expect(root.querySelector('pre')?.textContent).toContain(src);
  expect(root.querySelector('a')?.hasAttribute('href')).toBe(false);
  expect(root.querySelector('[onerror]')).toBeNull();
  expect(html).not.toContain('STEAMHARNESSMEDIA');
});

it.each(['en', 'zh-CN'] as const)('shows sleep end times during the wait and after completion and replay in %s', async language => {
  const { initI18n } = await import('@steamharness/i18n'); initI18n({ preference: language });
  try {
    const wakeAt = Date.parse('2026-11-06T10:03:00Z'), endedAt = wakeAt + 125;
    const item = (status: 'running' | 'success'): OutputItem => ({ id: 'sleep', title: 'sleep', metadata: { kind: 'agent-part', partType: 'tool', status },
      content: { tool: 'sleep', input: { seconds: 180 }, output: { content: [{ type: 'text', text: status === 'running' ? 'Waiting' : 'Finished' }],
        details: { seconds: 180, wakeAt, ...(status === 'success' ? { endedAt } : {}) } } } });
    const root = document.createElement('div'); document.body.append(root);
    const output = new ConversationOutput(root, { copy() {}, plan() {}, file() {}, image() {}, resource() {} }); outputs.push(output);
    output.update({ role: 'assistant', status: 'running', content: '', items: [item('running')] }, 'project', 'main', 'session', []);
    const waiting = root.querySelector<HTMLDetailsElement>('[data-kind=sleep]')!;
    expect(waiting.querySelector('summary')?.textContent).toContain(language === 'en' ? 'Waiting until' : '预计结束');
    expect(waiting.querySelector('summary')?.textContent).toContain('2026');
    expect(waiting.querySelector('summary')?.getAttribute('aria-label')).toContain(language === 'en' ? 'Waiting until' : '预计结束');
    waiting.open = true; waiting.dispatchEvent(new Event('toggle'));
    expect(waiting.textContent).toContain(language === 'en' ? 'Expected end time' : '预计结束时间');
    expect(waiting.textContent).not.toContain(language === 'en' ? 'Actual end time' : '实际结束时间');
    const message: ConversationMessage = { role: 'assistant', status: 'success', content: '', items: [item('success')] };
    output.update(message, 'project', 'main', 'session', []);
    expect(root.querySelector('[data-kind=sleep]')).toBe(waiting);
    expect(waiting.querySelector('summary')?.textContent).toContain(language === 'en' ? 'Wait completed at' : '结束时间');
    expect(waiting.textContent).toContain(language === 'en' ? 'Actual end time' : '实际结束时间');
    const replayRoot = document.createElement('div'); document.body.append(replayRoot);
    const replay = new ConversationOutput(replayRoot, { copy() {}, plan() {}, file() {}, image() {}, resource() {} }); outputs.push(replay);
    replay.update(message, 'project', 'main', 'session', []);
    expect(replayRoot.querySelector('summary')?.textContent).toBe(root.querySelector('summary')?.textContent);
  } finally { initI18n({ preference: 'en' }); }
});

it('checks file links through streaming, collapsed output and history replay', async () => {
  const path = vi.fn();
  const checkPaths = async (paths: readonly string[]) => new Set(paths.filter(path => path !== './missing.md'));
  const render = () => {
    const root = document.createElement('div'); document.body.append(root);
    const output = new ConversationOutput(root, { copy() {}, plan() {}, file() {}, path, checkPaths, image() {}, resource() {} });
    outputs.push(output);
    return { root, output };
  };
  let view = render();
  for (const [index, status] of (['running', 'success', 'success'] as const).entries()) {
    if (index === 2) view = render();
    const { root, output } = view;
    output.update({ role: 'assistant', status, content: '', items: [
      { id: 'body', content: '[configuration](./configuration.json:5:2) [missing](./missing.md)', contentType: 'markdown' },
      { id: 'detail', content: '`src/main.ts`', contentType: 'markdown', collapsed: true },
      { id: 'plain', content: 'File: /work/main.ts:8', contentType: 'text' },
    ] }, 'project', 'main', 'session', []);
    await Promise.resolve();
    root.querySelector<HTMLAnchorElement>('a[href]')!.click(); expect(path).toHaveBeenLastCalledWith({ path: './configuration.json', line: 5, column: 2 });
    root.querySelector<HTMLAnchorElement>('details a[href]')!.click(); expect(path).toHaveBeenLastCalledWith({ path: 'src/main.ts' });
    root.querySelector<HTMLAnchorElement>('.plain-output a[href]')!.click(); expect(path).toHaveBeenLastCalledWith({ path: '/work/main.ts', line: 8 });
    expect(root.querySelector('a:not([href])')?.textContent).toBe('missing');
  }
  expect(path).toHaveBeenCalledTimes(9);
});

it('signs a shared attachment list once per update and invalidates unchanged Markdown when a preview changes', () => {
  const root = document.createElement('div'); document.body.append(root);
  const output = new ConversationOutput(root, { copy() {}, plan() {}, file() {}, image() {}, resource() {} }); outputs.push(output);
  const files: Attachment[] = [{ id: 'file', name: 'image.png', path: '/image.png', size: 1, previewUrl: '/old.png', mimeType: 'image/png', kind: 'image', storage: 'local', createdAt: '2026-10-22T00:00:00Z' }];
  const map = vi.spyOn(files, 'map');
  const message: ConversationMessage = { role: 'assistant', content: '', status: 'success', items: Array.from({ length: 100 }, (_, index) => ({
    id: `text-${index}`, content: '[image](/image.png)', contentType: 'markdown',
  })) };
  output.update(message, 'project', "main", 'session', files);
  expect(map).toHaveBeenCalledOnce();
  const first = root.firstElementChild; expect(first!.querySelector('a')!.getAttribute('href')).toBe('/old.png');
  output.update(message, 'project', "main", 'session', files); expect(root.firstElementChild).toBe(first);
  files[0].previewUrl = '/new.png'; output.update(message, 'project', "main", 'session', files);
  expect(root.firstElementChild).not.toBe(first); expect(root.firstElementChild!.querySelector('a')!.getAttribute('href')).toBe('/new.png');
});

it.each(['recovery', 'length', 'lost-call'])('silently continues %s while preserving network retry feedback and answer text', kind => {
  const root = document.createElement('div'); document.body.append(root);
  const output = new ConversationOutput(root, { copy() {}, plan() {}, file() {}, image() {}, resource() {} }); outputs.push(output);
  const retry = (id: string, kind: string): OutputItem => ({ id, content: { type: 'retry', kind, attempt: 1, maxAttempts: 10, reason: 'fixture' },
    contentType: 'json', metadata: { kind: 'agent-part', partType: 'retry', status: 'success' } });
  const items = [{ id: 'body', content: 'Partial answer', contentType: 'markdown' }, retry('internal', kind), retry('network', 'dropped')];
  output.update({ role: 'assistant', status: 'running', content: '', items }, 'project', "main", 'conversation', []);
  expect(root.querySelectorAll('[data-kind="retry"]')).toHaveLength(1);
  expect(root.querySelector('[data-item-id="internal"]')).toBeNull();
  expect(root.querySelector('[data-item-id="network"]')).not.toBeNull();
  expect(root.querySelector('.pending')?.textContent).toBe('Retrying');
  expect(root.textContent).toContain('Partial answer');
  output.update({ role: 'assistant', status: 'success', content: '', items }, 'project', "main", 'conversation', []);
  expect(root.querySelectorAll('[data-kind="retry"]')).toHaveLength(1);
  expect(root.querySelector('.pending')).toBeNull();
});

it('summarizes consecutive retries and counts down only for the current active attempt', () => {
  initI18n({preference:'zh-CN'});
  const now = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  try {
    const root = document.createElement('div'); document.body.append(root);
    const output = new ConversationOutput(root, {copy(){},plan(){},file(){},image(){},resource(){}}); outputs.push(output);
    const attempt = (n:number): OutputItem => ({id:`attempt-${n}`,metadata:{kind:'agent-part',partType:'retry',status:'success'},
      content:{type:'retry',kind:'dropped',attempt:n,maxAttempts:10,retryAt:Date.now()+17_500,reason:'provider API error (429): {"code":"rate_limit_exceeded"}'}});
    const items = [attempt(1),attempt(2)];
    const message: ConversationMessage = {role:'assistant',content:'',status:'running',items};
    const show = () => output.update(message,'p','main','c',[]);
    show();
    const group = root.querySelector<HTMLDetailsElement>('.activity-group')!;
    const summary = () => group.querySelector('summary')!.textContent;
    expect(group.open).toBe(false);
    expect(root.querySelector('.pending-label')?.textContent).toBe('等待重试');
    expect(summary()).toContain('请求受限');expect(summary()).toContain('2/10');expect(summary()).toContain('18 秒');
    group.open = true; now.mockReturnValue(Date.now()+5000); output.tick();
    expect(summary()).toContain('13 秒');expect(group.open).toBe(true);
    expect(group.querySelectorAll('[data-kind=retry]')).toHaveLength(2);
    now.mockReturnValue(Date.now()+13000); output.tick();
    expect(summary()).toContain('正在重试');expect(summary()).not.toContain('秒');
    expect(root.querySelector('.pending-label')?.textContent).toBe('正在重试');
    message.cancelRequested = true;show();expect(summary()).not.toMatch(/秒|正在/);
    message.cancelRequested = false;items.push({id:'reply',contentType:'markdown',content:'Answer'});show();
    expect(summary()).not.toMatch(/秒|正在/);expect(root.textContent).toContain('Answer');
    message.status='success';show();expect(summary()).not.toContain('秒');
    expect(group.open).toBe(true);
  } finally { now.mockRestore();initI18n({preference:'en'}); }
});

it('keeps session metadata out of the retry state and clears stale countdown tooltips after completion', () => {
  initI18n({ preference:'en' });
  const root = document.createElement('div'); document.body.append(root);
  const output = new ConversationOutput(root, {copy(){},plan(){},file(){},image(){},resource(){},runningIconOnly:true}); outputs.push(output);
  const items: OutputItem[] = [1,2].map(attempt=>({ id:`r${attempt}`, metadata:{kind:'agent-part',partType:'retry'},
    content:{type:'retry',attempt,maxAttempts:10,retryAt:Date.now()+30_000,reason:'API error (429): 429 status code (no body)'} }));
  items.push({id:'session', metadata:{kind:'agent-session'},content:{}});
  const message: ConversationMessage = {role:'assistant',content:'',status:'running',items};
  output.update(message,'p','main','c',[]);
  const summary = root.querySelector<HTMLElement>('.activity-group-summary')!;
  expect(activeAgentActivity(message)?.label).toBe('Waiting to retry');
  expect(root.querySelector('[role=status]')?.textContent).toBe('Waiting to retry');
  expect(summary.title).toContain('in ');
  message.status = 'aborted';output.update(message,'p','main','c',[]);output.tick();
  expect(summary.title).not.toContain('in ');
  expect(summary.getAttribute('aria-label')).toBe(summary.textContent);
});

it('uses neutral Bot activity rows without dropping error details or changing Workflow output', () => {
  initI18n({ preference: 'en' });
  const items: OutputItem[] = [
    { id: 'cmd', metadata: { kind: 'opencode-part', partType: 'tool' },
      content: { tool: 'shell', input: { command: 'check files' }, status: 'failed', error: 'Exit code 1' } },
    { id: 'next', metadata: { kind: 'agent-part', partType: 'tool' },
      content: { tool: 'read', input: { path: 'notes.txt' }, status: 'running' } },
  ];
  for (const neutralActivities of [true, false]) {
    const root = document.createElement('div');
    const output = new ConversationOutput(root, { neutralActivities, copy() {}, plan() {}, file() {}, image() {}, resource() {} });
    outputs.push(output);
    output.update({ role: 'assistant', status: 'running', content: '', items }, 'p', 'main', 's', []);
    expect(root.classList.contains('neutral-activities')).toBe(neutralActivities);
    expect(root.querySelector('.activity-group-title')?.textContent).toContain(neutralActivities ? '1/2 items' : '0/2 items');
    const row = root.querySelector<HTMLDetailsElement>('[data-item-id=cmd]')!;
    expect(row.querySelector('summary')?.textContent).toBe(neutralActivities ? 'Ran check files' : 'Run failed check files');
    expect(!!row.querySelector('.activity-state .codicon-error')).toBe(!neutralActivities);
    row.open = true; row.dispatchEvent(new Event('toggle'));
    expect(row.querySelector('.activity-error pre')?.textContent).toBe('Exit code 1');
    expect(row.dataset.state).toBe('failed');
  }
});

it('does not re-expose the unmasked error through an expanded agent activity', () => {
  const root = document.createElement('div'); document.body.append(root);
  const copy = vi.fn();
  const output = new ConversationOutput(root,{copy,plan(){},file(){},image(){},resource(){}}); outputs.push(output);
  const message = 'API error (401): Authorization: Bearer secret-detail';
  const item = {id:'error', metadata:{kind:'agent-error',partType:'error'},content:{type:'error',message,error:{message}}};
  output.update({role:'assistant',content:'',status:'failed',error:message,items:[item]},'p','main','c',[]);
  const detail=root.querySelector<HTMLDetailsElement>('[data-kind=error]')!;detail.open=true;detail.dispatchEvent(new Event('toggle'));
  expect(detail.textContent).not.toContain('secret-detail');expect(detail.textContent).toContain('[redacted]');
  detail.querySelector<HTMLButtonElement>('section header button')!.click();
  expect(copy.mock.calls[0][0]).toBe(detail.querySelector('pre')!.textContent);
  expect(item.content.message).toBe(message);
});

it('keeps separate retry budgets and does not guess a delay for an old record', () => {
  initI18n({ preference:'en' });
  const root = document.createElement('div'); document.body.append(root);
  const output = new ConversationOutput(root, {copy(){},plan(){},file(){},image(){},resource(){}}); outputs.push(output);
  const items = [1,2,1].map((attempt,index) => ({id:`r${index}`, metadata:{kind:'agent-part',partType:'retry'},
    content:{type:'retry',kind:'dropped',attempt,maxAttempts:10,reason:'API error (503): 503 status code (no body)'}}));
  output.update({role:'assistant',content:'',status:'running',items},'p','main','c',[]);
  const groups = root.querySelectorAll('.activity-group');
  expect(groups).toHaveLength(2);
  expect(groups[0].textContent).not.toContain('Retrying');
  expect(groups[1].querySelector('.activity-title')?.textContent).toBe('Model service temporarily unavailable · Retrying 1/10');
  output.update({role:'assistant',content:'',status:'aborted',items},'p','main','c',[]);
  expect(root.textContent).not.toContain('Retrying');
});

it('keeps the retry at its interruption point through completion, expansion and history replay', () => {
  const items: OutputItem[] = [
    { id: 'before', content: 'Before interruption', contentType: 'markdown', metadata: { kind: 'agent-part', partType: 'text' } },
    { id: 'retry', content: { type: 'retry', status: 'success', attempt: 1, maxAttempts: 10, reason: 'terminated' },
      contentType: 'json', collapsed: true, metadata: { kind: 'agent-part', partType: 'retry', status: 'success' } },
    { id: 'after', content: 'Resumed answer', contentType: 'markdown', metadata: { kind: 'agent-part', partType: 'text' } },
  ];
  const message: ConversationMessage = { role: 'assistant', status: 'running', content: '', items: items.slice(0, 2) };
  for (const replay of [false, true]) {
    const root = document.createElement('div'); document.body.append(root);
    const output = new ConversationOutput(root, { copy() {}, plan() {}, file() {}, image() {}, resource() {} }); outputs.push(output);
    output.update(message, 'project', "main", 'conversation', []);
    const retry = root.querySelector<HTMLDetailsElement>('[data-kind="retry"]')!;
    retry.open = true; retry.dispatchEvent(new Event('toggle'));
    output.update({ ...message, status: 'success', items }, 'project', "main", 'conversation', []);
    expect(root.querySelectorAll('[data-kind="retry"]')).toHaveLength(1);
    expect(root.querySelector('[data-kind="retry"]')).toBe(retry);
    expect(retry.open).toBe(true);
    expect(retry.querySelector('pre')?.textContent).toContain('terminated');
    expect(Array.from(root.children, child => child.className)).toEqual(['message-content', 'activity-group single-activity', 'message-content']);
    expect(root.firstElementChild?.textContent).toContain('Before interruption');
    expect(root.lastElementChild?.textContent).toContain('Resumed answer');
    if (!replay) { message.status = 'success'; message.items = items; }
  }
});

it.each(['en', 'zh-CN'] as const)('labels the second resource action for a side editor in %s', async language => {
  const { initI18n } = await import('@steamharness/i18n'); initI18n({preference:language});
  const root=document.createElement('div');document.body.append(root);const resource=vi.fn();
  const output=new ConversationOutput(root,{copy(){},plan(){},file(){},image(){},resource});outputs.push(output);
  output.update({role:'assistant',status:'success',content:'',items:[{id:'tool',metadata:{kind:'agent-part',partType:'tool'},content:{type:'tool',tool:'workflow-desktop_open_project',status:'success',input:{},output:{details:{resourceCard:{kind:'project',title:'Guide',target:{source:'local',projectId:'project',entryId:'main'}}}}}}]},'project','main','session',[]);
  const button=root.querySelector<HTMLButtonElement>('[data-action=window]')!;
  expect(button.title).toBe(language==='en'?'Open beside':'在侧边编辑器中打开');
  expect(button.getAttribute('aria-label')).toBe(button.title);button.click();expect(resource).toHaveBeenCalledWith(expect.objectContaining({kind:'project'}),'window');
  initI18n({preference:'en'});
});

it('updates process-log cards in place with live logs, clickable URLs, and stopped state on run abort', () => {
  const root = document.createElement('div'); document.body.append(root);
  const browser = vi.fn();
  const output = new ConversationOutput(root, { copy() {}, plan() {}, file() {}, image() {}, resource() {}, browser }); outputs.push(output);
  const item: OutputItem = {
    id: 'dev-1',
    title: 'Dev Server',
    contentType: 'text',
    collapsed: false,
    content: '\u001b[32mStarting Vite...\u001b[0m\n',
    metadata: { kind: 'process-log', command: 'npm run dev', status: 'running', persistent: true, urls: [] },
  };
  output.update({ role: 'assistant', status: 'running', content: '', items: [item] }, 'project', 'main', 'run-1', []);
  const card = root.querySelector<HTMLElement>('.process-log-card')!;
  expect(card).not.toBeNull();
  expect(card.dataset.status).toBe('running');
  expect(card.querySelector('.process-log-command')?.textContent).toBe('npm run dev');
  expect(card.querySelector('.process-log-output')?.textContent).toBe('Starting Vite...\n');

  const updated: OutputItem = {
    ...item,
    content: `${item.content}Local: http://localhost:5173/\n`,
    metadata: { ...item.metadata, urls: ['http://localhost:5173/'] },
  };
  output.update({ role: 'assistant', status: 'running', content: '', items: [updated] }, 'project', 'main', 'run-1', []);
  expect(root.querySelector('.process-log-card')).toBe(card);
  expect(card.querySelector('.process-log-output')?.textContent).toContain('http://localhost:5173/');
  const urlButton = card.querySelector<HTMLButtonElement>('.process-log-url')!;
  expect(urlButton.textContent).toContain('http://localhost:5173/');
  urlButton.click();
  expect(browser).toHaveBeenCalledWith('http://localhost:5173/');

  output.update({ role: 'assistant', status: 'aborted', content: '', items: [updated] }, 'project', 'main', 'run-1', []);
  expect(root.querySelector('.process-log-card')).toBe(card);
  expect(card.dataset.status).toBe('stopped');
});
