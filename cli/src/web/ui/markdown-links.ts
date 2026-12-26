import { markdownPaths } from './markdown-context-menu';

function headingSlug(text: string): string {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, '').replace(/\s+/g, '-');
}

// Multiple replies can have the same headings. Resolve locally without changing the host URL.
export function bindMarkdownAnchors(root: HTMLElement): void {
  const links = root.querySelectorAll<HTMLAnchorElement>('a[href^="#"]:not([data-workflow-file])');
  if (!links.length) return;
  const headings = new Map<string, HTMLElement>();
  const counts = new Map<string, number>();
  for (const heading of root.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')) {
    const label = heading.cloneNode(true) as HTMLElement;
    for (const hidden of label.querySelectorAll('.katex-mathml')) hidden.remove();
    const base = headingSlug(label.textContent ?? '');
    if (!base) continue;
    let index = counts.get(base) ?? 0, key = base;
    while (headings.has(key)) key = `${base}-${++index}`;
    counts.set(base, index);
    headings.set(key, heading);
  }
  for (const link of links) {
    let target: HTMLElement | undefined;
    try { target = headings.get(headingSlug(decodeURIComponent(link.getAttribute('href')!.slice(1)))); }
    catch { /* Malformed fragments stay plain text. */ }
    if (!target) { link.removeAttribute('href'); continue; }
    link.addEventListener('click', event => {
      event.preventDefault();
      for (let node = target.parentElement; node && node !== root; node = node.parentElement) {
        if (node instanceof HTMLDetailsElement) node.open = true;
      }
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'start' });
    });
  }
}

/** Only activate local images that the preview host resolved for this document. */
export function setDocumentMarkdown(root: HTMLElement, html: string, images?: readonly { href: string; url: string }[], browser?: (url: string) => void): void {
  const template = document.createElement('template');
  template.innerHTML = html;
  const assets = new Map(images?.map(image => [image.href, image.url]));
  for (const image of template.content.querySelectorAll('img')) {
    const src = image.getAttribute('src') ?? '';
    const asset = assets.get(src);
    if (asset) image.src = asset;
    else if (!/^https?:\/\//i.test(src) && !(images && /^data:image\//i.test(src))) {
      image.replaceWith(image.alt);
      continue;
    }
    image.addEventListener('error', () => image.replaceWith(image.alt), { once: true });
  }
  root.replaceChildren(template.content);
  bindMarkdownAnchors(root);
  // A read-only document may copy a written file reference, but cannot open it via the page origin.
  for (const link of root.querySelectorAll<HTMLAnchorElement>('a[data-workflow-path]')) {
    link.removeAttribute('href');
    markdownPaths.set(link, link.dataset.workflowPath!);
    delete link.dataset.workflowPath;
  }
  for (const link of root.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    const href = link.getAttribute('href')!;
    if (href.startsWith('#')) continue;
    if (!/^https?:\/\//i.test(href)) { link.removeAttribute('href'); continue; }
    link.target = '_blank'; link.rel = 'noopener noreferrer';
    if (browser) link.addEventListener('click', event => { event.preventDefault(); browser(href); });
  }
}
