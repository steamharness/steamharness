// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { bindOutputFileLinks } from '../web/ui/output-file-links';
import { markdownHtml } from '../web/ui/ui';

function preview(markdown: string) {
  const article = document.createElement('article');
  article.innerHTML = markdownHtml(markdown);
  return article;
}

it('renders inline, display and fenced math in Markdown previews', () => {
  const article = preview([
    String.raw`**系数 $x_1$**，角频率 \(\omega\)，行内 \[x^2\]。`,
    '$$', String.raw`\begin{aligned} a &= b \\ c &= d \end{aligned}`, '$$',
    '', '```math', String.raw`\sqrt{x}`, '```',
  ].join('\n'));
  expect(article.querySelector('strong math msub')).not.toBeNull();
  expect(article.querySelectorAll('math')).toHaveLength(5);
  expect(article.querySelectorAll('.katex-display')).toHaveLength(3);
  expect(article.querySelectorAll('math mtr')).toHaveLength(2);
  expect(article.querySelector('math msqrt')).not.toBeNull();
});

it('leaves escaped dollars, prices, code and link destinations alone', () => {
  const article = preview([
    String.raw`\$x\$ costs $5 or $10. Price $8.50, tax $1.00.`,
    '`$x$` and [link](https://example.org/$path$)',
    '', '```js', String.raw`const value = "$x$ and \(y\)";`, '```',
    '', 'Title', '===', '', 'Only $x^2$ is math.',
  ].join('\n'));
  expect(article.querySelectorAll('math')).toHaveLength(1);
  expect(article.textContent).toContain('$x$ costs $5 or $10. Price $8.50, tax $1.00.');
  expect(article.querySelector('a')?.getAttribute('href')).toBe('https://example.org/$path$');
  expect(article.querySelector('code')?.textContent).toBe('$x$');
  expect(article.querySelector('pre')?.textContent).toContain(String.raw`$x$ and \(y\)`);
  expect(article.querySelector('h1')?.textContent).toBe('Title');
});

it('keeps invalid formulas readable and untrusted markup inert', () => {
  const article = preview(String.raw`\(\frac{1}{\) and \(y_2\)
\[\href{javascript:alert(1)}{link}\]
\[\includegraphics{https://example.org/x}\]
\[\text{<img src=x onerror=alert(1)>}\]
<span style="color:red" onclick="alert(1)">text</span><script>alert(1)</script>`);
  expect(article.textContent).toContain(String.raw`\(\frac{1}{\)`);
  expect(article.querySelector('math msub')).not.toBeNull();
  expect(article.querySelector('a, img, script, [onclick], [onerror]')).toBeNull();
});

it('does not consume later paragraphs, inline code or Markdown links with unmatched delimiters', () => {
  const article = preview([
    '\\[', '\\frac{1}{2}', '', 'After **this**: \\[x^2\\] and [link](https://example.org)',
    'Use $PATH or `echo $HOME` and $x$.',
  ].join('\n'));
  expect(article.querySelector('strong')?.textContent).toBe('this');
  expect(article.querySelector('a')?.textContent).toBe('link');
  expect(article.querySelector('code')?.textContent).toBe('echo $HOME');
  expect(article.querySelectorAll('math')).toHaveLength(2);
});

it('does not look up paths from the TeX source or typeset math as local files', () => {
  const article = preview(String.raw`View /work/note.md and \(a /b\) or \(\text{/work/formula.md}\).`);
  const checkPaths = vi.fn(async () => new Set<string>());
  bindOutputFileLinks(article, { file() {}, path() {}, checkPaths });
  expect(checkPaths).toHaveBeenCalledExactlyOnceWith(['/work/note.md']);
  expect(article.querySelector('.katex a')).toBeNull();
});
