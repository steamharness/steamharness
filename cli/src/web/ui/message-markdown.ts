import { t } from '../localization';
import type { Attachment, ConversationMessage } from '../workflow-types';
import { bindOutputFileLinks, type CheckOutputPaths, type FileLinkTarget } from './output-file-links';
import { iconButton, iconHtml, markdownFor } from './ui';

export interface MessageMarkdownOptions {
  displayText?(text: string): string;
  copy(text: string, button: HTMLButtonElement): void;
  file(id: string): void;
  path?(target: FileLinkTarget): void;
  checkPaths?: CheckOutputPaths;
  browser?(url: string): void;
  image(src: string, title: string): void;
}

export function bindMessageImage(image: HTMLImageElement, options: MessageMarkdownOptions): void {
  image.loading = 'lazy'; image.tabIndex = 0; image.classList.add('preview-image'); image.setAttribute('role', 'button');
  if (image.dataset.workflowImage || image.closest('.viewed-image-entry')) image.addEventListener('error', () => imageFallback(image, options), { once: true });
  const open = () => { if (image.src) options.image(image.src, image.alt); };
  image.addEventListener('click', open);
  image.addEventListener('keydown', event => { if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && !event.isComposing && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); open(); } });
}

export function imageFallback(image: HTMLImageElement, options: MessageMarkdownOptions): void {
  const fallback = document.createElement('span'); fallback.className = 'image-unavailable';
  const path = image.dataset.workflowImage;
  const label = document.createElement('a'); label.textContent = image.alt || t('Image');
  if (path) label.dataset.workflowPath = path;
  fallback.title = [t('Unable to load image.'), path].filter(Boolean).join(' ');
  fallback.innerHTML = iconHtml('file-media'); fallback.append(label); image.replaceWith(fallback);
  if (path) bindOutputFileLinks(fallback, options);
}

export function renderMessageMarkdown(root: HTMLElement, role: ConversationMessage['role'], text: string, files: Attachment[], options: MessageMarkdownOptions): void {
  root.innerHTML = markdownFor(root, text, files, true).trim();
  if (options.displayText && /@[a-z][a-z0-9_-]*:/.test(text)) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      if (node.parentElement?.closest('pre,code,a,kbd,.katex,.math-source')) continue;
      const value = options.displayText(node.data);
      if (value !== node.data) node.data = value;
    }
  }
  bindOutputFileLinks(root, options);
  for (const image of root.querySelectorAll('img')) {
    // Local image reads are scoped to assistant replies. User attachments already have preview URLs.
    if (role === 'user' && image.dataset.workflowImage) imageFallback(image, options);
    else bindMessageImage(image, options);
  }
  for (const pre of Array.from(root.querySelectorAll('pre'))) {
    const block = document.createElement('div'); block.className = 'code-block';
    const toolbar = document.createElement('div'); toolbar.className = 'code-toolbar';
    const language = document.createElement('span'); language.textContent = pre.querySelector('code')?.className.replace('language-', '') || t("Code");
    const button = iconButton('copy', t("Copy code"), () => options.copy(pre.textContent || '', button));
    toolbar.append(language, button); pre.replaceWith(block); block.append(toolbar, pre);
  }
}
