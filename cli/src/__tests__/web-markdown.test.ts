// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { bindOutputFileLinks } from '../web/ui/output-file-links';
import { setDocumentMarkdown } from '../web/ui/markdown-links';
import { markdownHtml } from '../web/ui/ui';

function preview(text: string) {
  const root = document.createElement('article');
  root.innerHTML = markdownHtml(text);
  return root;
}

it.each(['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION'])('formats a standalone %s marker while keeping its rich content', marker => {
  const root = preview(`> [!${marker}]\n> **Read** $x$.\n\n> [!NOTE] in prose\n\n> \`[!WARNING]\``);
  expect(root.querySelectorAll('blockquote[data-alert]')).toHaveLength(1);
  expect(root.querySelector('blockquote')?.dataset.alert).toBe(marker);
  expect(root.querySelector('.markdown-alert-title')?.textContent).toBeTruthy();
  expect(root.querySelector('blockquote p strong')?.textContent).toBe('Read');
  expect(root.querySelector('blockquote math')).not.toBeNull();
  expect(root.textContent).toContain('[!NOTE] in prose');
  expect(root.querySelector('code')?.textContent).toBe('[!WARNING]');
});

it('preserves heading levels, numbering, inline notation and task states', () => {
  const root = preview([
    '##### Phase', '###### Details', '3. H<sub>2</sub>O, m<sup>2</sup>', '4. Press <kbd>Enter</kbd>',
    '', '- [x] <mark>Done</mark>', '- [ ] <u>Pending</u>',
  ].join('\n'));
  expect(root.querySelector('h5')?.textContent).toBe('Phase');
  expect(root.querySelector('h6')?.textContent).toBe('Details');
  expect(root.querySelector('ol')?.start).toBe(3);
  expect([...root.querySelectorAll('sub,sup,kbd,mark,u')].map(n => n.textContent)).toEqual(['2', '2', 'Enter', 'Done', 'Pending']);
  expect([...root.querySelectorAll('input')].map(n => [n.checked, n.disabled])).toEqual([[true, true], [false, true]]);
});

it('retains column alignment and the meaning of escaped pipes in GFM tables', () => {
  const root = preview('| Name | Unit | Value |\n| :--- | :---: | ---: |\n| A\\|B | m<sup>2</sup> | 123.45 |');
  for (const tag of ['th', 'td']) expect([...root.querySelectorAll(tag)].map(cell => cell.getAttribute('align'))).toEqual(['left', 'center', 'right']);
  expect(root.querySelector('td')?.textContent).toBe('A|B');
  expect(root.querySelector('td sup')?.textContent).toBe('2');
});

it('decodes Markdown entities once in links and plain-text image descriptions without admitting HTML', () => {
  const root = preview([
    '[query](https://example.org/?x=1&amp;y=2 "A &amp; B")',
    '![**Figure** &amp; `id`](https://example.org/a.png?x=1&amp;y=2 "A &quot;quote&quot;")',
    '[bad](javascript&colon;alert%281%29) <kbd onclick="bad()" style="color: red">F1</kbd>',
    '<script>bad()</script><iframe src="about:blank"></iframe>',
  ].join('\n'));
  expect(root.querySelector('a')?.getAttribute('href')).toBe('https://example.org/?x=1&y=2');
  expect(root.querySelector('a')?.title).toBe('A & B');
  expect(root.querySelector('img')?.alt).toBe('Figure & id');
  expect(root.querySelector('img')?.title).toBe('A "quote"');
  expect(root.querySelector('img')?.getAttribute('src')).toBe('https://example.org/a.png?x=1&y=2');
  expect(root.querySelectorAll('a[href]')).toHaveLength(1);
  expect(root.querySelector('[onclick], [style], script, iframe')).toBeNull();
});

it('keeps fragment links inside their own response and opens folded headings', () => {
  const markdown = [
    '[first](#%E7%BB%93%E8%AE%BA) [next](#结论-1) [api](#api-details) [bad](#%ZZ)',
    '', '## 结论', '', '<details><summary>More</summary>', '', '## 结论', '', '</details>', '', '### API **Details**',
  ].join('\n');
  const browser = vi.fn(), checkPaths = vi.fn(async () => new Set<string>());
  for (const root of [preview(markdown), preview(markdown)]) {
    bindOutputFileLinks(root, { file() {}, path() {}, browser, checkPaths });
    const links = [...root.querySelectorAll('a')];
    const headings = [...root.querySelectorAll<HTMLElement>('h2,h3')];
    for (const [index, heading] of headings.entries()) {
      heading.scrollIntoView = vi.fn();
      expect(links[index].target).toBe('');
      expect(links[index].dispatchEvent(new MouseEvent('click', { cancelable: true }))).toBe(false);
      expect(heading.scrollIntoView).toHaveBeenCalledOnce();
    }
    expect(root.querySelector('details')?.open).toBe(true);
    expect(links[3].hasAttribute('href')).toBe(false);
  }
  expect(browser).not.toHaveBeenCalled();
  expect(checkPaths).not.toHaveBeenCalled();
});

it('loads only scoped local images in document previews and falls back to the caption', () => {
  const root = document.createElement('article');
  const html = markdownHtml('![plot](./plot.png) ![missing](/api/private.png) [external](https://example.org/) [local](/api/message)');
  setDocumentMarkdown(root, html, [{ href: './plot.png', url: '/resource-assets/preview/image-0' }]);
  expect(root.querySelectorAll('img')).toHaveLength(1);
  const image = root.querySelector('img')!;
  expect(image.getAttribute('src')).toBe('/resource-assets/preview/image-0');
  expect(root.textContent).toContain('missing');
  expect(root.querySelector('a')?.rel).toContain('noopener');
  expect(root.querySelector('a[href^="/"]')).toBeNull();
  image.dispatchEvent(new Event('error'));
  expect(root.textContent).toContain('plot');
  setDocumentMarkdown(root, html);
  expect(root.querySelector('img')).toBeNull();
});
